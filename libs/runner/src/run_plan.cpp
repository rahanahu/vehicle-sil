// SPDX-License-Identifier: MIT
//
// plan_run(), planned_outcome(): what is settled about a run before it begins. Pure.
#include "vehicle_sil/runner/run_plan.hpp"

#include "vehicle_sil/can_log/can_log.hpp"
#include "vehicle_sil/can_netsim/can_bus_simulator.hpp"
#include "vehicle_sil/config/connect.hpp"
#include "vehicle_sil/config/detail/seen_ecu.hpp"

#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/core/registry_uri.hpp"
#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/runner/detail/run_detail.hpp"
#include "vehicle_sil/scenario/scenario_result.hpp"
#include "vehicle_sil/process/paths.hpp"

#include <algorithm>
#include <cmath>
#include <span>
#include <stdexcept>
#include <utility>

namespace vehicle_sil::runner {

namespace {

std::optional<double> starting_speed(const config::TimeLock& lock, const RunChoices& choices)
{
    if (choices.speed_is_default)
    {
        return config::planned_speed(lock, {}, choices.speed.value_or(std::nullopt));
    }
    return config::planned_speed(lock, choices.speed, {});
}

std::string autonomous_batch_start_disabled_reason(const config::CheckReport& check, const RunPlan& plan)
{
    std::vector<std::string> reasons;
    const auto add = [&reasons](std::string reason) {
        if (std::find(reasons.begin(), reasons.end(), reason) == reasons.end())
        {
            reasons.push_back(std::move(reason));
        }
    };

    const bool has_scenario_peer_actions = plan.scenario() != nullptr && plan.scenario()->has_peer_actions;
    if (plan.scenario() != nullptr)
    {
        if (!has_scenario_peer_actions)
        {
            add("fixed scenario run");
        }
        else
        {
            if (plan.detailed_can)
            {
                add("detailed CAN simulation with scenario peer actions");
            }
            if (!check.outside.empty())
            {
                add("connected external buses with scenario peer actions");
            }
            if (check.time_lock.locked)
            {
                add("real-time lock with scenario peer actions");
            }
            if (plan.after_scenario == config::AfterScenario::Pause)
            {
                add("--after-scenario pause (handover)");
            }
        }
    }
    if (!plan.external_registry_uri.empty())
    {
        add("--external-registry is set");
    }
    if (!plan.faults.empty())
    {
        add("CAN faults are configured");
    }
    if (config::registry_on_network(*check.config))
    {
        add("fixed network registry_uri is configured");
    }
    else if (check.config->registry_uri.has_value() && !check.config->registry_uri->empty())
    {
        add("fixed registry_uri is configured");
    }
    if (check.outside.empty())
    {
        if (plan.detailed_can && !can::silkit_supports_netsim_departure())
        {
            add("detailed CAN simulation requires SIL Kit NetSim departure support");
        }
        if (check.time_lock.locked && !has_scenario_peer_actions)
        {
            add("real-time lock is active");
        }
    }
    else
    {
        if (!check.time_lock.locked)
        {
            add("connected external buses without real-time lock (--time-policy free)");
        }
        if (plan.detailed_can && !has_scenario_peer_actions)
        {
            add("detailed CAN simulation with connected external buses");
        }
        for (const config::NetworkOutside& outside : check.outside)
        {
            const auto net =
                std::find_if(check.config->networks.begin(), check.config->networks.end(),
                             [&outside](const config::NetworkConfig& n) { return n.name == outside.network; });
            if (net == check.config->networks.end() || !net->valid || net->kind != NetworkKind::Can ||
                !config::is_can_bridge_tool(outside.tool))
            {
                add("connected external network '" + outside.network + "' is not a CAN bridge");
            }
        }
    }
    bool any_enabled = false;
    bool any_required = false;
    for (std::size_t i = 0; i < check.config->participants.size(); ++i)
    {
        const config::ParticipantConfig& p = check.config->participants[i];
        if (!p.enabled)
        {
            continue;
        }
        any_enabled = true;
        if (p.required)
        {
            any_required = true;
        }
        bool participant_incompatible = false;
        if (!p.required && (!check.outside.empty() || has_scenario_peer_actions))
        {
            add("enabled participant '" + p.name + "' is optional (required: false)");
            participant_incompatible = true;
        }
        if (p.manual)
        {
            add("enabled participant '" + p.name + "' is manual");
            participant_incompatible = true;
        }
        if (p.role != config::ParticipantRole::Ecu)
        {
            add("enabled participant '" + p.name + "' is not an ECU");
            participant_incompatible = true;
        }
        if (!p.describe)
        {
            add("enabled participant '" + p.name + "' has describe: false");
            participant_incompatible = true;
        }
        if (!participant_incompatible)
        {
            if (i >= check.participants.size() ||
                check.participants[i].status != config::ParticipantStatus::Described || !check.participants[i].ecu)
            {
                add("enabled participant '" + p.name + "' was not described");
            }
            else
            {
                const config::SeenEcu seen(p, *check.participants[i].ecu);
                if (!seen.step() || *seen.step() <= SimDuration::zero())
                {
                    add("enabled participant '" + p.name + "' has no virtual-time step");
                }
                if (!seen.takes(ecu_executable::kFeatureAutonomousBatchStart))
                {
                    add("enabled participant '" + p.name + "' does not support autonomous-batch-start");
                }
            }
        }
    }
    if (!any_enabled)
    {
        add("no enabled participants");
    }
    else if (!any_required)
    {
        add("no enabled required participants");
    }

    std::string out;
    for (std::size_t i = 0; i < reasons.size(); ++i)
    {
        if (i > 0)
        {
            out += "; ";
        }
        out += reasons[i];
    }
    return out;
}

void apply_recording_and_can_choices(RunPlan& plan, const RunChoices& choices,
                                     std::span<const config::NetworkConfig> networks)
{
    plan.recorded_variables = choices.recorded_variables;
    plan.record_events = choices.record_events;
    plan.record_can = choices.record_can;
    plan.can_max_bytes = choices.can_max_bytes > 0 ? choices.can_max_bytes : can_log::kDefaultCanMaxBytes;
    plan.allow_scenarios = choices.allow_scenarios;
    plan.sample_every_step_all = choices.samples.mode == SamplesSelection::Mode::EveryStep;
    plan.live_can = choices.live_can;
    for (const config::NetworkConfig& net : networks)
    {
        if (net.valid && net.kind == NetworkKind::Can)
        {
            plan.can_networks.push_back(net.name);
        }
    }
}

void apply_output_and_limit_fields(RunPlan& plan, const RunChoices& choices, const RunLimits& limits)
{
    plan.log_dir = choices.log_dir;
    plan.timeline = process::path_from_utf8(choices.timeline);
    plan.timeline_shown = choices.timeline;
    plan.poll = limits.poll;
    plan.outside_lost_after = limits.outside_lost_after;
    plan.timeout = choices.timeout;
    plan.control_hello_timeout = limits.control_hello_timeout;
    plan.ecu_start_margin = limits.ecu_start_margin;
}

} // namespace

RunPlan plan_run(const config::CheckReport& check, const scenario::ScenarioCheck* scenario, std::filesystem::path base,
                 const RunChoices& choices, const RunLimits& limits, bool control_server)
{
    if (!check.config)
    {
        throw std::invalid_argument("plan_run: the check has no configuration (CheckReport::config is empty); call it only "
                                    "with a check that passed (CheckReport::passed())");
    }
    if (!check.passed())
    {
        throw std::invalid_argument("plan_run: the check did not pass; call it only with a passing CheckReport");
    }
    config::TimingValues values;
    values.stop_at_ms = choices.stop_at_ms;
    values.late_tolerance_ms = choices.late_tolerance_ms;
    values.speed = choices.speed;
    values.start_timeout_ms = choices.start_timeout_ms;
    values.stop_timeout_ms = choices.stop_timeout_ms;
    if (choices.timeout)
    {
        values.timeout_ms = choices.timeout->count();
    }
    values.time_step_ms = check.config->time_step_ms;
    if (!config::valid_timing_values(values))
    {
        throw std::invalid_argument("plan_run: timing values are outside their allowed ranges");
    }
    if (check.config->time_step_ms && !config::stop_on_time_step(choices.stop_at_ms, *check.config->time_step_ms))
    {
        throw std::invalid_argument("plan_run: stop_at_ms is not a multiple of time_step_ms");
    }
    if (check.run_timing &&
        (check.stop_at_ms != choices.stop_at_ms || check.checked_speed != choices.speed ||
         check.checked_start_paused != choices.start_paused ||
         check.checked_after_scenario != choices.after_scenario ||
         check.run_timing->late_tolerance_ms != choices.late_tolerance_ms ||
         check.run_timing->speed != starting_speed(check.time_lock, choices) ||
         !config::valid_positive_millis(check.run_timing->time_step_ms) ||
         check.start_timeout_ms != choices.start_timeout_ms || check.stop_timeout_ms != choices.stop_timeout_ms))
    {
        throw std::invalid_argument("plan_run: timing choices differ from the checked run; check the request again");
    }
    if (check.run_timing && !config::stop_on_time_step(choices.stop_at_ms, check.run_timing->time_step_ms))
    {
        throw std::invalid_argument("plan_run: checked time step does not divide stop_at_ms");
    }
    if (choices.after_scenario == config::AfterScenario::Pause)
    {
        if (scenario == nullptr || !scenario->scenario)
        {
            throw std::invalid_argument("plan_run: after_scenario=pause requires a valid scenario");
        }
        if (choices.stop_at_ms)
        {
            throw std::invalid_argument("plan_run: after_scenario=pause cannot be combined with stop_at_ms");
        }
        if (check.time_lock.locked)
        {
            throw std::invalid_argument("plan_run: after_scenario=pause cannot be used when time is locked (outside-real-time)");
        }
    }
    if (choices.record_after_fail)
    {
        if (choices.record_after_fail->count() < 1 || choices.record_after_fail->count() > config::kMaxRecordAfterFailMs)
        {
            throw std::invalid_argument("plan_run: record_after_fail must be between 1 and " +
                                        std::to_string(config::kMaxRecordAfterFailMs) + " ms");
        }
        if (scenario == nullptr || !scenario->scenario)
        {
            throw std::invalid_argument("plan_run: record_after_fail requires a valid scenario");
        }
    }
    if (choices.allow_scenarios && scenario != nullptr && scenario->scenario)
    {
        throw std::invalid_argument("plan_run: allow_scenarios cannot be combined with a static scenario");
    }
    if (choices.derived_manifest.has_value())
    {
        if (scenario == nullptr || !scenario->scenario)
        {
            throw std::invalid_argument("plan_run: derived_manifest requires a static scenario");
        }
        if (choices.allow_scenarios)
        {
            throw std::invalid_argument("plan_run: derived_manifest cannot be combined with allow_scenarios");
        }
    }
    if (choices.samples.is_explicit())
    {
        if (scenario != nullptr && scenario->scenario)
        {
            throw std::invalid_argument("plan_run: explicit samples selection cannot be combined with a static scenario");
        }
        if (choices.samples.mode == SamplesSelection::Mode::Participants)
        {
            if (choices.samples.participants.empty())
            {
                throw std::invalid_argument("plan_run: samples participant list cannot be empty");
            }
            for (const std::string& name : choices.samples.participants)
            {
                if (name.empty())
                {
                    throw std::invalid_argument("plan_run: samples participant name cannot be empty");
                }
                const auto it = std::find_if(check.config->participants.begin(), check.config->participants.end(),
                                             [&name](const config::ParticipantConfig& p) { return p.name == name; });
                if (it == check.config->participants.end())
                {
                    throw std::invalid_argument("plan_run: samples names unknown participant '" + name + "'");
                }
                const std::size_t idx = static_cast<std::size_t>(it - check.config->participants.begin());
                const config::ParticipantConfig& p = *it;
                if (!p.enabled)
                {
                    throw std::invalid_argument("plan_run: samples names disabled participant '" + name + "'");
                }
                if (!p.describe || idx >= check.participants.size() ||
                    check.participants[idx].status != config::ParticipantStatus::Described ||
                    !check.participants[idx].ecu)
                {
                    throw std::invalid_argument("plan_run: samples names unsupported participant '" + name +
                                                "' (not described)");
                }
                const config::SeenEcu seen(p, *check.participants[idx].ecu);
                if (!seen.step().has_value())
                {
                    throw std::invalid_argument("plan_run: samples names real-time participant '" + name +
                                                "' without a virtual-time step");
                }
                if (!seen.control())
                {
                    throw std::invalid_argument("plan_run: samples names participant '" + name +
                                                "' which does not offer a control link");
                }
                if (seen.control()->transport != "silkit")
                {
                    throw std::invalid_argument("plan_run: samples names participant '" + name +
                                                "' with unsupported control transport '" + seen.control()->transport +
                                                "'");
                }
                if (seen.control()->wire_version != static_cast<int>(control::wire::kVersion))
                {
                    throw std::invalid_argument("plan_run: samples names participant '" + name +
                                                "' with incompatible control wire version " +
                                                std::to_string(seen.control()->wire_version));
                }
                if (!seen.takes(ecu_executable::kFeatureSampleEveryStep))
                {
                    throw std::invalid_argument("plan_run: samples names participant '" + name +
                                                "' which does not support --sample-every-step");
                }
            }
        }
    }
    if (!choices.external_registry_uri.empty())
    {
        if (const std::string err = external_registry_uri_error(choices.external_registry_uri); !err.empty())
        {
            throw std::invalid_argument("plan_run: " + err);
        }
        if (check.config->registry_uri.has_value())
        {
            throw std::invalid_argument("plan_run: external_registry_uri cannot be combined with SimulationConfig::registry_uri");
        }
    }
    RunPlan plan;
    if (!check.outside.empty())
    {
        // Preserve the pre-bridge vehicle configuration so mid-run peer start sees the original
        // file participants without synthetic `--connect` bridge rows.
        plan.fixed_config = *check.config;
    }
    plan.check = detail::with_bridges(check);
    if (scenario != nullptr)
    {
        plan.scenario_check = *scenario;
    }
    // with_bridges() adds one participant for each network outside, in their order, after those of
    // the file.
    plan.members.resize(check.config->participants.size());
    for (const config::NetworkOutside& outside : check.outside)
    {
        plan.members.emplace_back().outside = outside;
    }
    apply_recording_and_can_choices(plan, choices, check.config->networks);
    plan.record_after_fail = choices.record_after_fail;
    for (std::size_t i = 0; i < check.config->faults.size(); ++i)
    {
        plan.faults.push_back(config::FaultEntry{check.config->faults[i], {}, i});
    }
    if (const scenario::Scenario* read_faults = plan.scenario(); read_faults != nullptr)
    {
        for (std::size_t i = 0; i < read_faults->faults.size(); ++i)
        {
            plan.faults.push_back(config::FaultEntry{read_faults->faults[i], plan.scenario_check->file, i});
        }
    }
    for (std::size_t i = 0; i < choices.faults.size(); ++i)
    {
        const std::string file =
            !choices.intent_faults_file.empty() && choices.faults[i].line > 0 ? choices.intent_faults_file : std::string{};
        plan.faults.push_back(config::FaultEntry{choices.faults[i], file, i});
    }
    if (!plan.faults.empty())
    {
        plan.can_bus_simulator_executable = choices.can_bus_simulator_executable;
    }
    plan.detailed_can = choices.detailed_can;
    plan.derived_manifest = choices.derived_manifest;
    plan.allowed_derived_plugins = choices.allowed_derived_plugins;
    if (plan.detailed_can && !plan.faults.empty())
    {
        throw std::invalid_argument("plan_run: detailed_can cannot be combined with selective CAN fault rules");
    }
    if (plan.detailed_can && !can::silkit_supports_netsim_departure())
    {
        throw std::invalid_argument(
            "plan_run: detailed_can requires patched SIL Kit with NetSim controller departure support");
    }
    if (const scenario::Scenario* read = plan.scenario(); read != nullptr)
    {
        const std::span<const scenario::RecordedVariable> recordedForSampling =
            choices.timeline.empty() ? std::span<const scenario::RecordedVariable>{}
                                     : std::span<const scenario::RecordedVariable>(plan.recorded_variables);
        const std::vector<bool> asked = scenario::sample_every_step_participants(check, *read, recordedForSampling);
        for (std::size_t i = 0; i < asked.size(); ++i)
        {
            plan.members[i].sample_every_step = asked[i];
        }
    }
    else
    {
        const auto merge_mask = [&](const std::vector<bool>& mask) {
            for (std::size_t i = 0; i < mask.size() && i < plan.members.size(); ++i)
            {
                if (mask[i])
                {
                    plan.members[i].sample_every_step = true;
                }
            }
        };
        if (plan.allow_scenarios)
        {
            merge_mask(scenario::sample_every_step_all_participants(check));
        }
        if (!choices.timeline.empty() && !plan.recorded_variables.empty())
        {
            merge_mask(scenario::sample_every_step_participants(check, plan.recorded_variables));
        }
        if (choices.samples.mode == SamplesSelection::Mode::EveryStep)
        {
            merge_mask(scenario::sample_every_step_all_participants(check));
        }
        else if (choices.samples.mode == SamplesSelection::Mode::Participants)
        {
            for (const std::string& name : choices.samples.participants)
            {
                for (std::size_t i = 0; i < check.config->participants.size(); ++i)
                {
                    if (check.config->participants[i].name == name)
                    {
                        plan.members[i].sample_every_step = true;
                        break;
                    }
                }
            }
        }
    }
    plan.base = std::move(base);
    plan.stop_at_ms = choices.stop_at_ms;
    plan.start_timeout_ms = choices.start_timeout_ms;
    plan.stop_timeout_ms = choices.stop_timeout_ms;
    plan.collect_control_metrics = choices.collect_control_metrics;
    plan.external_registry_uri = choices.external_registry_uri;
    plan.after_scenario = choices.after_scenario;
    if (check.run_timing)
    {
        plan.timing = *check.run_timing;
    }
    else
    {
        plan.timing = config::detail::plan_time_step(*check.config, check, plan.stop_at_ms);
        plan.timing.speed = starting_speed(plan.check.time_lock, choices);
        plan.timing.late_tolerance_ms = choices.late_tolerance_ms;
    }
    plan.timing.coarse_step_checked = std::any_of(plan.check.findings.begin(), plan.check.findings.end(),
                                                  [](const config::Finding& f) { return f.code == "coarse-time-step"; });
    plan.strict = choices.strict;
    plan.control_server = control_server;
    plan.holds_before_start = choices.start_paused && control_server;
    plan.peer_control_disabled_reason = autonomous_batch_start_disabled_reason(check, plan);
    plan.autonomous_batch_start = plan.peer_control_disabled_reason.empty();
    apply_output_and_limit_fields(plan, choices, limits);
    return plan;
}

RunPlan plan_individual_initial_run(IndividualInitialStartInput input, const RunChoices& choices,
                                    const RunLimits& limits, bool control_server)
{
    config::TimingValues values;
    values.stop_at_ms = choices.stop_at_ms;
    values.late_tolerance_ms = choices.late_tolerance_ms;
    values.speed = choices.speed;
    values.start_timeout_ms = choices.start_timeout_ms;
    values.stop_timeout_ms = choices.stop_timeout_ms;
    if (choices.timeout)
    {
        values.timeout_ms = choices.timeout->count();
    }
    values.time_step_ms = input.fixed_config.time_step_ms;
    if (!config::valid_timing_values(values))
    {
        throw std::invalid_argument("plan_individual_initial_run: timing values are outside their allowed ranges");
    }
    if (choices.after_scenario == config::AfterScenario::Pause || choices.record_after_fail.has_value())
    {
        throw std::invalid_argument("plan_individual_initial_run: static scenario options are not supported");
    }
    if (!choices.external_registry_uri.empty() || input.fixed_config.registry_uri.has_value() ||
        config::registry_on_network(input.fixed_config))
    {
        throw std::invalid_argument(
            "plan_individual_initial_run: fixed registry_uri, --external-registry, or network registry is not supported");
    }
    if (!input.fixed_config.faults.empty() || !choices.faults.empty())
    {
        throw std::invalid_argument("plan_individual_initial_run: CAN fault injection is not supported");
    }
    if (choices.detailed_can && !can::silkit_supports_netsim_departure())
    {
        throw std::invalid_argument(
            "plan_individual_initial_run: detailed_can requires patched SIL Kit with NetSim controller departure support");
    }
    const config::ParticipantConfig& p = input.effective_participant;
    if (p.name.empty() || !p.enabled || p.manual || p.role != config::ParticipantRole::Ecu || !p.describe ||
        input.result.status != config::ParticipantStatus::Described || !input.result.ecu)
    {
        throw std::invalid_argument("plan_individual_initial_run: target must be an enabled, described standard ECU");
    }
    const config::SeenEcu seen(p, *input.result.ecu);
    if (!seen.step() || *seen.step() <= SimDuration::zero() ||
        !seen.takes(ecu_executable::kFeatureAutonomousBatchStart))
    {
        throw std::invalid_argument(
            "plan_individual_initial_run: target must be a virtual-time ECU supporting autonomous-batch-start");
    }
    if (!config::valid_positive_millis(input.initial_timing.time_step_ms) ||
        !config::stop_on_time_step(choices.stop_at_ms, input.initial_timing.time_step_ms) ||
        (input.fixed_config.time_step_ms &&
         !config::stop_on_time_step(choices.stop_at_ms, *input.fixed_config.time_step_ms)))
    {
        throw std::invalid_argument("plan_individual_initial_run: stop_at_ms is not aligned with the planned time step");
    }
    if (choices.samples.mode == SamplesSelection::Mode::Participants)
    {
        if (choices.samples.participants.empty())
        {
            throw std::invalid_argument("plan_individual_initial_run: samples participant list cannot be empty");
        }
        for (const std::string& name : choices.samples.participants)
        {
            if (name != p.name)
            {
                throw std::invalid_argument("plan_individual_initial_run: samples names non-active participant '" +
                                            name + "'");
            }
            if (!seen.control() || seen.control()->transport != "silkit" ||
                seen.control()->wire_version != static_cast<int>(control::wire::kVersion) ||
                !seen.takes(ecu_executable::kFeatureSampleEveryStep))
            {
                throw std::invalid_argument("plan_individual_initial_run: participant '" + name +
                                            "' does not support --sample-every-step over silkit control");
            }
        }
    }

    RunPlan plan;
    plan.individual_initial_start = true;
    plan.fixed_config = std::move(input.fixed_config);

    config::SimulationConfig view_config;
    view_config.variant = plan.fixed_config->variant;
    view_config.params = plan.fixed_config->params;
    view_config.time_step_ms = plan.fixed_config->time_step_ms;
    view_config.networks = plan.fixed_config->networks;
    const std::string initial_name = input.effective_participant.name;
    view_config.participants.push_back(std::move(input.effective_participant));

    plan.check.file = std::move(input.file);
    plan.check.findings = std::move(input.findings);
    plan.check.run_timing = input.initial_timing;
    plan.check.stop_at_ms = choices.stop_at_ms;
    plan.check.checked_speed = choices.speed;
    plan.check.checked_start_paused = choices.start_paused;
    plan.check.checked_after_scenario = choices.after_scenario;
    plan.check.start_timeout_ms = choices.start_timeout_ms;
    plan.check.stop_timeout_ms = choices.stop_timeout_ms;
    plan.check.participants.push_back(std::move(input.result));

    for (const config::ParticipantConfig& defined : plan.fixed_config->participants)
    {
        if (defined.name.empty() || defined.name == initial_name)
        {
            continue;
        }
        const bool already_present = std::any_of(
            view_config.participants.begin(), view_config.participants.end(),
            [&](const config::ParticipantConfig& existing) { return existing.name == defined.name; });
        if (already_present)
        {
            continue;
        }
        config::ParticipantConfig standby = defined;
        standby.enabled = false;
        view_config.participants.push_back(std::move(standby));
        config::ParticipantResult standby_result;
        standby_result.status = config::ParticipantStatus::Disabled;
        plan.check.participants.push_back(std::move(standby_result));
    }

    plan.check.config = std::move(view_config);

    plan.members.resize(plan.check.config->participants.size());
    apply_recording_and_can_choices(plan, choices, plan.fixed_config->networks);

    if (input.sample_every_step)
    {
        plan.members[0].sample_every_step = true;
    }
    const auto merge_mask = [&](const std::vector<bool>& mask) {
        if (!mask.empty() && mask[0])
        {
            plan.members[0].sample_every_step = true;
        }
    };
    if (plan.allow_scenarios)
    {
        merge_mask(scenario::sample_every_step_all_participants(plan.check));
    }
    if (!choices.timeline.empty() && !plan.recorded_variables.empty())
    {
        merge_mask(scenario::sample_every_step_participants(plan.check, plan.recorded_variables));
    }
    if (choices.samples.mode == SamplesSelection::Mode::EveryStep)
    {
        merge_mask(scenario::sample_every_step_all_participants(plan.check));
    }
    else if (choices.samples.mode == SamplesSelection::Mode::Participants)
    {
        plan.members[0].sample_every_step = true;
    }

    plan.base = std::move(input.participant_base);
    plan.stop_at_ms = choices.stop_at_ms;
    plan.start_timeout_ms = choices.start_timeout_ms;
    plan.stop_timeout_ms = choices.stop_timeout_ms;
    plan.collect_control_metrics = choices.collect_control_metrics;
    plan.after_scenario = choices.after_scenario;
    plan.timing = input.initial_timing;
    plan.timing.speed = config::planned_speed(plan.check.time_lock, choices.speed, {});
    plan.timing.late_tolerance_ms = choices.late_tolerance_ms;
    plan.timing.coarse_step_checked = std::any_of(
        plan.check.findings.begin(), plan.check.findings.end(),
        [](const config::Finding& f) { return f.code == "coarse-time-step"; });
    plan.strict = choices.strict;
    plan.control_server = control_server;
    plan.holds_before_start = choices.start_paused && control_server;
    plan.autonomous_batch_start = true;
    plan.detailed_can = choices.detailed_can;
    plan.derived_manifest = choices.derived_manifest;
    plan.allowed_derived_plugins = choices.allowed_derived_plugins;
    plan.initial_working_directory = std::move(input.working_directory);
    plan.initial_mapped_variables = std::move(input.mapped_variables);
    plan.initial_inputs = std::move(input.initial_inputs);
    apply_output_and_limit_fields(plan, choices, limits);
    return plan;
}

RunOutcome planned_outcome(const RunPlan& plan)
{
    const config::SimulationConfig& config = plan.config();
    const config::CheckReport& check = plan.check;
    RunOutcome outcome;
    outcome.start.timeout_ms = plan.start_timeout_ms;
    outcome.end.stop_timeout_ms = plan.stop_timeout_ms;
    outcome.start.control_hello_timeout_ms = plan.control_hello_timeout.count();
    outcome.end.stop_at_ms = plan.stop_at_ms;
    outcome.time_lock = check.time_lock;
    outcome.real_time_peers = config::detail::real_time_peers(config, check);
    if (const scenario::Scenario* scenario = plan.scenario(); scenario != nullptr)
    {
        outcome.scenario.result = scenario::scenario_not_run(*scenario);
        outcome.scenario.result->file = plan.scenario_check->file;
    }
    outcome.scenario.allow_scenarios = plan.allow_scenarios;
    outcome.timing = plan.timing;
    if (plan.timeout)
    {
        outcome.end.timeout_ms = plan.timeout->count();
    }
    for (std::size_t i = 0; i < config.participants.size(); ++i)
    {
        const config::ParticipantConfig& p = config.participants[i];
        // Made in place: MinGW's GCC took the fields of a local that was then moved for uninitialized
        // (-Wmaybe-uninitialized), although every one has its initializer.
        ParticipantRun& run = outcome.participants.emplace_back();
        run.name = p.name;
        run.required = p.required;
        run.describe = p.describe;
        run.enabled = p.enabled;
        run.manual = p.manual;
        if (i < plan.members.size() && plan.members[i].outside)
        {
            run.for_network = plan.members[i].outside->network;
        }
        run.line = p.line;
        if (p.enabled)
        {
            run.effective_participant = p;
        }
        if (p.describe && i < check.participants.size() && check.participants[i].ecu)
        {
            run.step = config::SeenEcu(p, *check.participants[i].ecu).step();
        }
        if (plan.individual_initial_start && i == 0 && !plan.initial_working_directory.empty())
        {
            run.working_directory = plan.initial_working_directory;
        }
    }
    for (const config::NetworkOutside& o : check.outside)
    {
        outcome.outside.push_back(
            RunOutside{o.network, o.target, o.participant, std::nullopt, std::nullopt, o.tool,
                       o.resolved_device, {}, o.virtual_target});
    }
    return outcome;
}

} // namespace vehicle_sil::runner
