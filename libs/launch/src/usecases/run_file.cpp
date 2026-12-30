// SPDX-License-Identifier: MIT
//
// vehicle_sil_launch run as a use case: run_file() checks the file, makes the run's controls and
// its control server when the caller lends none, drives a Runner (detail/runner.hpp) through its two
// stages, and makes the timeline file of what the run left. What a run is given, the threads
// and the control server's lifetime: the comment at the top of run.cpp.
#include "vehicle_sil/launch/run.hpp"

#include "endpoints/run_control_server.hpp"
#include "usecases/peer_start.hpp"
#include "usecases/sha256.hpp"

#include "vehicle_sil/runner/detail/run_detail.hpp"
#include "vehicle_sil/runner/detail/runner.hpp"
#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/config/detail/seen_ecu.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/core/registry_uri.hpp"
#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/launch/control_metrics_format.hpp"
#include "vehicle_sil/launch/probe.hpp"
#include "vehicle_sil/launch/run_sink.hpp"
#include "vehicle_sil/launch/timeline_format.hpp"
#include "vehicle_sil/scenario/scenario.hpp"
#include "vehicle_sil/scenario/scenario_run.hpp"

#include "vehicle_sil/process/child_process.hpp"
#include "vehicle_sil/process/paths.hpp"

#include <algorithm>
#include <filesystem>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::launch {

namespace {

using runner::detail::ControlServerStart;
using runner::detail::Runner;

/// The controls of a run that was given none (RunLent::controls): made by run_file() for that
/// run, on the caller's stop requests if there are any. Its phases go to RunLent::events.
struct OwnControls
{
    static runner::RunControls::Observers observers(RunEventSink* events)
    {
        runner::RunControls::Observers out;
        if (events != nullptr)
        {
            out.on_phase = [events](runner::Phase phase) { events->phase(phase); };
            out.on_state = [events](const runner::RunState& state) { events->state(state); };
        }
        return out;
    }

    OwnControls(runner::StopRequests* stops, const RunIntent& intent, const runner::RunObservers& given, RunEventSink* events,
                bool control_server) :
      controls(stops != nullptr ? *stops : none, intent.start_paused, observers(events), intent.scenario.has_value(),
               intent.allow_scenarios)
    {
        if (given.interrupt_name)
        {
            controls.set_stop_name(given.interrupt_name);
        }
        controls.set_control_server(control_server);
    }

    runner::StopRequests none; ///< without RunLent::stops: nothing ever asks
    runner::RunControls controls;
};

} // namespace

runner::RunChoices run_choices(const RunRequest& request)
{
    runner::RunChoices choices;
    choices.speed = request.intent.speed;
    choices.start_paused = request.intent.start_paused;
    choices.strict = request.intent.strict;
    choices.log_dir = request.host.log_dir;
    choices.timeline = request.host.timeline;
    choices.timeout = request.host.timeout;
    choices.stop_at_ms = request.intent.stop_at_ms;
    choices.late_tolerance_ms = request.intent.late_tolerance_ms.value_or(config::kDefaultLateToleranceMs);
    choices.start_timeout_ms = request.host.start_timeout_ms;
    choices.stop_timeout_ms = request.host.stop_timeout_ms;
    choices.collect_control_metrics = !request.host.control_metrics.empty();
    choices.external_registry_uri = request.host.external_registry_uri;
    choices.after_scenario = request.intent.after_scenario;
    if (request.intent.record_after_fail_ms)
    {
        choices.record_after_fail = std::chrono::milliseconds(*request.intent.record_after_fail_ms);
    }
    choices.record_events = request.intent.record_events;
    choices.record_can = request.intent.record_can;
    choices.can_max_bytes = request.intent.can_max_bytes.value_or(kDefaultCanMaxBytes);
    choices.allow_scenarios = request.intent.allow_scenarios;
    switch (request.intent.samples.mode)
    {
    case SamplesSelection::Mode::Default:
        choices.samples.mode = runner::SamplesSelection::Mode::Default;
        break;
    case SamplesSelection::Mode::EveryStep:
        choices.samples.mode = runner::SamplesSelection::Mode::EveryStep;
        break;
    case SamplesSelection::Mode::Participants:
        choices.samples.mode = runner::SamplesSelection::Mode::Participants;
        choices.samples.participants = request.intent.samples.participants;
        break;
    }
    choices.faults = request.intent.faults;
    if (request.origin.has("faults") && !request.origin.file.empty())
    {
        choices.intent_faults_file = request.origin.file;
    }
    choices.detailed_can = request.intent.detailed_can;
    return choices;
}

namespace {

/// Checks whether `request.host.control_metrics` collides with any input or sibling output file
/// of the run. Returns an empty string if there is no collision, else a diagnostic message.
std::string control_metrics_collision(const RunRequest& request)
{
    if (request.host.control_metrics.empty())
    {
        return {};
    }
    const std::filesystem::path metrics = process::path_from_utf8(request.host.control_metrics);
    const std::filesystem::path config = process::path_from_utf8(request.host.config);
    if (!request.host.config.empty() && same_file_path(metrics, config))
    {
        return "--control-metrics cannot write to the same file as the configuration file (" + request.host.config +
               "): choose a different output path";
    }
    if (request.intent.scenario && !request.intent.scenario->empty())
    {
        std::filesystem::path scenario = process::path_from_utf8(*request.intent.scenario);
        if (request.origin.has("scenario") && scenario.is_relative() && !config.parent_path().empty())
        {
            scenario = config.parent_path() / scenario;
        }
        if (same_file_path(metrics, scenario))
        {
            return "--control-metrics cannot write to the same file as --scenario (" + *request.intent.scenario +
                   "): choose a different output path";
        }
    }
    if (!request.host.timeline.empty() && same_file_path(metrics, process::path_from_utf8(request.host.timeline)))
    {
        return "--control-metrics cannot write to the same file as --timeline (" + request.host.timeline +
               "): choose a different output path";
    }
    if (!request.host.log_dir.empty() && same_file_path(metrics, request.host.log_dir))
    {
        return "--control-metrics cannot write to the same path as --log-dir: choose a different output path";
    }
    if (request.host.control)
    {
        const auto check_control = [&metrics](const std::string& value, const char* option) -> std::string {
            if (!value.empty() && same_file_path(metrics, process::path_from_utf8(value)))
            {
                return std::string("--control-metrics cannot write to the same file as ") + option + " (" + value +
                       "): choose a different output path";
            }
            return {};
        };
        if (std::string msg = check_control(request.host.control->credentials, "--control-credentials"); !msg.empty())
        {
            return msg;
        }
        if (std::string msg = check_control(request.host.control->tls_cert, "--control-tls-cert"); !msg.empty())
        {
            return msg;
        }
        if (std::string msg = check_control(request.host.control->tls_key, "--control-tls-key"); !msg.empty())
        {
            return msg;
        }
        if (std::string msg = check_control(request.host.control->audit_log, "--control-audit-log"); !msg.empty())
        {
            return msg;
        }
    }
    return {};
}

void validate_lent_controls(const RunRequest& request, const RunLent& lent, bool control_server)
{
    if (request.host.control && lent.controls == nullptr && lent.control_endpoint == nullptr)
    {
        throw std::invalid_argument(
          "RunHost::control is set, but RunLent::controls is null: the control server's time operations go to the "
          "caller's controls, whose rules also say what a client may do during a scenario; make a RunControls for "
          "this run (with RunControls::set_control_server(true)) and lend it, or leave `control` empty.");
    }
    if (lent.controls != nullptr)
    {
        if (lent.stops != nullptr && lent.stops != &lent.controls->stops())
        {
            throw std::invalid_argument(
              "RunLent: both `controls` and `stops` are set, and the run reads only the stop requests of `controls`; "
              "make the RunControls on the same StopRequests and leave `stops` null.");
        }
        if (lent.events != nullptr && (!lent.controls->has_phase_observer() || !lent.controls->has_command_observer() ||
                                       !lent.controls->has_state_observer()))
        {
            throw std::invalid_argument(
              "RunLent::controls and RunLent::events are both set, but the controls have no observer for the "
              "events the run leaves to them; set RunControls::Observers::on_phase to call RunEventSink::phase(), "
              "Observers::on_command to call RunEventSink::command() and Observers::on_state to call "
              "RunEventSink::state(), or leave `events` null.");
        }
        const bool scenario = request.intent.scenario.has_value();
        if (lent.controls->start_paused() != request.intent.start_paused || lent.controls->scenario() != scenario ||
            lent.controls->allow_scenarios() != request.intent.allow_scenarios)
        {
            const auto yes_no = [](bool b) { return std::string(b ? "true" : "false"); };
            // What goes wrong, for each that differs.
            std::string why;
            if (lent.controls->scenario() != scenario)
            {
                why = "while a scenario plays, a control server's client must not write variables";
            }
            if (lent.controls->allow_scenarios() != request.intent.allow_scenarios)
            {
                why += std::string(why.empty() ? "" : "; ") +
                       "only a run with allow_scenarios: true accepts dynamic run_scenario commands";
            }
            if (lent.controls->start_paused() != request.intent.start_paused)
            {
                why += std::string(why.empty() ? "" : "; ") +
                       "only a run with --start-paused takes a step before anything has been paused";
            }
            // Without controls the run makes its own, unless a control server of its own needs the caller's.
            const bool may_leave_null = !request.host.control || lent.control_endpoint != nullptr;
            throw std::invalid_argument(
              "RunLent::controls were made with start_paused " + yes_no(lent.controls->start_paused()) + ", scenario " +
              yes_no(lent.controls->scenario()) + " and allow_scenarios " + yes_no(lent.controls->allow_scenarios()) +
              ", but the request has start_paused " + yes_no(request.intent.start_paused) + ", scenario " +
              yes_no(scenario) + " and allow_scenarios " + yes_no(request.intent.allow_scenarios) +
              " (RunIntent): the controls' rules would answer for another run (" + why +
              "); make the RunControls with RunIntent::start_paused, RunIntent::scenario.has_value() and "
              "RunIntent::allow_scenarios" +
              (may_leave_null ? ", or leave `controls` null." : "."));
        }
        if (lent.controls->control_server() != control_server)
        {
            throw std::invalid_argument(
              control_server
                ? "RunLent::controls say that the run has no control server (RunControls::set_control_server()), but "
                  "the request has one (RunHost::control or RunLent::control_endpoint): the state would refuse every "
                  "write with no-control-server while the server's clients can write; call "
                  "RunControls::set_control_server(true) before the run."
                : "RunLent::controls say that the run has a control server (RunControls::set_control_server(true)), "
                  "but the request has none (neither RunHost::control nor RunLent::control_endpoint): the state would "
                  "offer writes that nothing can send; call RunControls::set_control_server(false), or leave "
                  "`controls` null.");
        }
    }
}

struct EndServer
{
    ControlEndpoint* server;
    ~EndServer()
    {
        if (server != nullptr)
        {
            server->end(); // every call of a client returns, none comes any more
        }
    }
};

struct EndOnException
{
    runner::RunControls& controls;
    ~EndOnException()
    {
        if (controls.phase() == runner::Phase::Ended)
        {
            return; // every way out that returns has ended the run
        }
        try
        {
            controls.set_phase(runner::Phase::Ended);
        }
        catch (...)
        {
            // The exception that leaves run_file() is the one to report; nothing more is told.
        }
    }
};

std::function<runner::PreparedDynamicScenario(const runner::DynamicScenarioRequest&, std::int64_t,
                                              std::optional<std::int64_t>)>
make_dynamic_scenario_preparer(std::shared_ptr<const config::CheckReport> catalog_check,
                               std::filesystem::path base,
                               const std::vector<config::ParamValue>& request_params,
                               std::vector<std::string> variants,
                               bool strict)
{
    const scenario::ScenarioCatalog catalog = scenario::scenario_catalog(*catalog_check);
    scenario::ScenarioContext can_base_context;
    scenario::populate_scenario_can_context(
        *catalog_check, can_base_context,
        files_in_directory(base, "the codec file", "the configuration file's directory"));
    std::vector<config::ParamValue> fallback_params;
    if (catalog_check->config)
    {
        fallback_params = catalog_check->config->params;
    }
    for (config::ParamValue param : request_params)
    {
        param.source = config::ParamSource::RequestFile;
        fallback_params.push_back(std::move(param));
    }
    const std::string variant = catalog_check->config ? catalog_check->config->variant : std::string{};
    return [base = std::move(base), catalog, can_networks = std::move(can_base_context.can_networks),
            non_can_networks = std::move(can_base_context.non_can_networks),
            network_codecs = std::move(can_base_context.network_codecs),
            fallback_params = std::move(fallback_params), catalog_check = std::move(catalog_check), variant,
            variants = std::move(variants), strict](
               const runner::DynamicScenarioRequest& req, std::int64_t step_ms,
               std::optional<std::int64_t> current_sim_ms) -> runner::PreparedDynamicScenario {
        runner::PreparedDynamicScenario out;
        std::string text;
        std::string file_label;
        std::filesystem::path files_dir = base;
        if (!req.scenario.empty())
        {
            std::filesystem::path sc_path = process::path_from_utf8(req.scenario);
            if (sc_path.is_relative())
            {
                sc_path = base / sc_path;
            }
            if (const std::string err = read_scenario_file(sc_path, text); !err.empty())
            {
                out.error = err;
                return out;
            }
            file_label = req.scenario;
            files_dir = sc_path.parent_path();
        }
        else
        {
            text = req.yaml;
            file_label = "<inline>";
        }
        if (!req.files_beside.empty())
        {
            std::filesystem::path fb = process::path_from_utf8(req.files_beside);
            files_dir = fb.is_relative() ? (base / fb) : fb;
        }

        scenario::ScenarioContext context;
        context.variant = variant;
        context.variants = variants;
        context.params = fallback_params;
        context.params.insert(context.params.end(), req.params.begin(), req.params.end());
        context.scenario_file = file_label;
        context.input_format =
            req.scenario.empty() ? config::ConfigInputFormat::Yaml
                                 : config::config_input_format_for_path(process::path_from_utf8(req.scenario));
        context.read_file = files_in_directory(files_dir);
        context.read_template = files_in_directory(files_dir, "the template file");
        context.read_codec = files_in_directory(files_dir, "the codec file");
        context.can_networks = can_networks;
        context.non_can_networks = non_can_networks;
        context.network_codecs = network_codecs;
        if (!req.scenario_case.empty())
        {
            context.case_name = req.scenario_case;
        }
        context.dynamic = true;
        if (step_ms > 0)
        {
            context.controller_step = std::chrono::milliseconds(step_ms);
        }

        out.findings_file = file_label;
        const auto add_findings = [&out, &file_label](std::vector<config::Finding>&& src) {
            for (config::Finding& f : src)
            {
                if (f.file.empty())
                {
                    f.file = file_label;
                }
                out.findings.push_back(std::move(f));
            }
        };
        scenario::ScenarioRead read = scenario::read_scenario(text, catalog, context);
        if (!read.usage_errors.empty())
        {
            add_findings(std::move(read.usage_errors));
            config::sort_findings(out.findings);
            out.error = out.findings.front().message;
            return out;
        }
        add_findings(std::move(read.findings));
        if (read.scenario)
        {
            add_findings(scenario::scenario_samples_findings(*catalog_check, *read.scenario, version()));
        }
        config::sort_findings(out.findings);
        const auto first_blocking = [strict](const std::vector<config::Finding>& findings) -> const config::Finding* {
            for (const config::Finding& f : findings)
            {
                if (f.severity == config::Severity::Error)
                {
                    return &f;
                }
                if (strict && f.severity == config::Severity::Warning)
                {
                    return &f;
                }
            }
            return nullptr;
        };
        if (const config::Finding* blocking = first_blocking(out.findings); blocking != nullptr)
        {
            out.error = blocking->message;
            return out;
        }
        if (!read.scenario)
        {
            out.error = "the dynamic scenario could not be read";
            return out;
        }
        if (current_sim_ms)
        {
            // Conservative lower-bound check before live peer first_step values are queried in
            // RunScenario::run_dynamic_job(): any valid dynamic origin is at least
            // *current_sim_ms + step_ms, so reject guaranteed nominal overflows here without
            // assuming 0-origin LCM alignment for off-phase or non-coincident peers. Exact
            // phase-aware origin and reflected-write max-time validation runs in RunScenario.
            const std::int64_t max_nominal = scenario::scenario_max_nominal_ms(*read.scenario);
            const bool min_origin_ok = step_ms > 0 && *current_sim_ms >= 0 &&
                                       *current_sim_ms <= config::kMaxMillis - step_ms;
            const std::int64_t min_origin_ms = min_origin_ok ? (*current_sim_ms + step_ms) : *current_sim_ms;
            const bool fits_lower_bound =
                min_origin_ok && max_nominal <= config::kMaxMillis - min_origin_ms;
            if (!fits_lower_bound)
            {
                out.error = "the scenario anchored at " + std::to_string(min_origin_ms) +
                            " ms would exceed the maximum virtual time (" + std::to_string(config::kMaxMillis) +
                            " ms)";
                return out;
            }
        }

        scenario::ScenarioCheck sc_check;
        sc_check.file = std::move(file_label);
        sc_check.name = std::move(read.name);
        sc_check.case_name = std::move(read.case_name);
        sc_check.cases = std::move(read.cases);
        sc_check.case_details = std::move(read.case_details);
        sc_check.steps = read.steps;
        sc_check.end_ms = read.end_ms;
        sc_check.scenario = std::move(read.scenario);
        sc_check.params = std::move(read.params);
        sc_check.param_meta = std::move(read.param_meta);
        sc_check.missing_params = std::move(read.missing_params);
        sc_check.only = std::move(read.only);
        sc_check.skipped = read.skipped;
        sc_check.unchecked_expects = read.unchecked_expects;
        sc_check.not_for_variant = read.not_for_variant;
        out.check = std::move(sc_check);
        return out;
    };
}

void execute_planned_run(runner::RunPlan plan,
                         runner::RunObservers run_observers,
                         const RunLent& lent,
                         runner::RunControls& controls,
                         ControlEndpoint* server_of_run,
                         RunReport& report,
                         const std::function<void()>& maybe_write_control_metrics,
                         std::vector<detail::PreparedIndividualPeer> starts = {})
{
    struct DetachPeerControl
    {
        ControlEndpoint* endpoint = nullptr;
        std::shared_ptr<PeerControlOps> ops{};
        void detach() noexcept
        {
            if (endpoint != nullptr)
            {
                endpoint->clear_peer_control();
            }
            if (ops)
            {
                ops->detach();
            }
        }
        ~DetachPeerControl() { detach(); }
    };

    // Prepare only explicitly named registered starts. Assign final per-slot sample_every_step
    // after planning (including --record selection) and before request conversion.
    auto occupants_box = std::make_shared<std::shared_ptr<runner::detail::ActiveOccupantsTable>>();
    const bool actions = plan.scenario() != nullptr && plan.scenario()->has_peer_actions;
    if (actions)
    {
        auto cfg = std::make_shared<const config::SimulationConfig>(plan.run_fixed_config());
        const auto& participants = plan.config().participants;
        for (detail::PreparedIndividualPeer& prepared : starts)
        {
            const auto slot = std::ranges::find(participants, prepared.effective_participant.name,
                                                &config::ParticipantConfig::name);
            if (slot == participants.end())
            {
                throw std::logic_error("prepared scenario start names unknown participant '" +
                                       prepared.effective_participant.name + "'");
            }
            const auto idx = static_cast<std::size_t>(slot - participants.begin());
            if (idx >= plan.members.size())
            {
                throw std::logic_error("prepared scenario start slot out of range for participant '" +
                                       prepared.effective_participant.name + "'");
            }
            prepared.sample_every_step = plan.members[idx].sample_every_step;
            auto held_occupants = std::make_shared<std::vector<config::detail::ActiveOccupant>>();
            auto live = [cfg, base = plan.base, occupants_box, held_occupants]()
                -> detail::IndividualRevalidationContext {
                detail::IndividualRevalidationContext ctx;
                ctx.current_run_id = ctx.expected_run_id = "static";
                ctx.vehicle_config = cfg.get();
                ctx.default_base = base;
                if (const auto& table = *occupants_box)
                {
                    *held_occupants = table->snapshot();
                    ctx.occupants = *held_occupants;
                }
                else
                {
                    ctx.run_stopping = true;
                }
                return ctx;
            };
            run_observers.scenario_starts.push_back(
                detail::make_mid_run_peer_start_request(std::move(prepared), std::move(live)));
        }
    }

    runner::detail::Runner runner(std::move(plan), std::move(run_observers), lent.events, controls);
    std::shared_ptr<runner::detail::ActiveOccupantsTable> occupants;
    if (actions)
    {
        occupants = runner.enable_active_occupants();
        if (!occupants)
        {
            throw std::runtime_error("failed to enable active occupants tracking for scenario peer actions");
        }
        *occupants_box = occupants;
    }
    DetachPeerControl detach_peer_control{server_of_run, {}};
    // The control server between the Runner's two stages: after the run's files are open, before
    // the registry listens. The Runner does not know the server; it is told what became of it.
    ControlServerStart server;
    // What else leaves here (not a std::exception of the server's start) leaves run_file():
    // end_on_exception ends the run.
    if (const std::shared_ptr<control::Hub> hub = runner.prepare(); hub && server_of_run != nullptr)
    {
        try
        {
            server_of_run->set_can_log(runner.can_log());
            if (!occupants)
            {
                occupants = runner.enable_active_occupants();
            }
            if (!occupants)
            {
                throw std::runtime_error("failed to enable active occupants tracking for control server");
            }
            detach_peer_control.ops = detail::make_launch_peer_control_ops(
                detail::make_mid_run_peer_context(runner.plan()), controls, occupants);
            server_of_run->set_peer_control(detach_peer_control.ops);
            server.listening = server_of_run->start(hub);
            if (!server.listening)
            {
                detach_peer_control.detach();
            }
        }
        catch (const std::exception& e)
        {
            detach_peer_control.detach();
            server.error = e.what();
        }
    }
    report.run = runner.run(server);
    detach_peer_control.detach();
    if (!report.run->setup.error.empty() ||
        (report.run->end.simulation == runner::SimulationEnd::NotStarted &&
         !report.run->start.pre_spawn_findings.empty()))
    {
        runner.discard_timeline();
        report.run->scenario.timeline.clear();
    }
    report.findings = runner::assess_run(*report.run);
    if (report.run->setup.error.empty() && runner.timeline_open())
    {
        // run --timeline: the file is made here, of the plan and of what the run left (the
        // scenario's result and the record its engine filled); the Runner only writes the text
        // to the file it opened before anything started. The file has the scenario's findings
        // of the check and of the run.
        const bool lifecycle_catalog =
            runner.plan().scenario() != nullptr && runner.plan().scenario()->has_peer_actions;
        const scenario::ScenarioCatalog catalog = scenario::scenario_catalog(report.check, lifecycle_catalog);
        TimelineInput input;
        input.file = report.check.file;
        input.variant = runner.plan().config().variant;
        if (report.check.scenario)
        {
            input.params = report.check.scenario->params;
        }
        input.time_step_ms = runner.plan().timing.time_step_ms;
        input.scenario = runner.plan().scenario();
        input.run = report.run->scenario.result ? &*report.run->scenario.result : nullptr;
        input.catalog = &catalog;
        input.record = report.run->scenario.timeline_record.get();
        input.can_log = report.run->scenario.can_log.get();
        input.recorded_variables = runner.plan().recorded_variables;
        input.record_events = runner.plan().record_events;
        input.record_can = runner.plan().record_can;
        input.faults = report.run->faults;
        input.check = &report.check;
        input.run_aborted = report.run->end.simulation == runner::SimulationEnd::Aborted;
        input.findings = report.check.findings;
        input.findings.insert(input.findings.end(), report.findings.begin(), report.findings.end());
        const can_log::CanLogWriteResult can_write = runner.write_can_log();
        if (can_write.ok() && !can_write.sha256.empty())
        {
            input.can_log_bytes = can_write.bytes;
            input.can_log_sha256 = can_write.sha256;
        }
        else
        {
            // Never claim ownership of a sibling `.canlog` when recording was disabled or sidecar
            // write failed.
            input.can_log = nullptr;
        }
        std::string write_error = can_write.error;
        const std::string timeline_json = format_timeline_json(input);
        if (const std::string tl_error = runner.write_timeline(timeline_json);
            !tl_error.empty() && write_error.empty())
        {
            write_error = tl_error;
        }
        if (!write_error.empty())
        {
            report.run->scenario.timeline_error = write_error;
            report.findings = runner::assess_run(*report.run);
        }
        else if (report.run->scenario.timeline_error.empty() && !report.run->scenario.timeline.empty() &&
                 !runner.timeline_direct())
        {
            report.timeline_content = TimelineContent{
                static_cast<std::uint64_t>(timeline_json.size()),
                detail::sha256_hex(timeline_json),
            };
        }
    }
    runner.publish_findings(true);
    if (server_of_run != nullptr && report.run && report.run->setup.error.empty() &&
        report.run->end.simulation != runner::SimulationEnd::NotStarted)
    {
        server_of_run->drain_before_end([&controls]() {
            return controls.stops().count() >= runner::stop_level::kForce;
        });
    }
    controls.set_phase(runner::Phase::Ended);
    maybe_write_control_metrics();
}

} // namespace

RunReport run_file(const RunRequest& request, const runner::RunObservers& observers, const RunLent& lent, const runner::RunLimits& limits,
                   const CheckOptions& check_options)
{
    // The run has a control server: its own, made from the request, or the caller's.
    const bool control_server = request.host.control.has_value() || lent.control_endpoint != nullptr;
    validate_lent_controls(request, lent, control_server);
    const auto event = [&lent](auto emit) {
        if (lent.events != nullptr)
        {
            emit(*lent.events);
        }
    };
    // The controls of this run: the caller's, or its own. Declared before the Runner, which
    // borrows them: they outlive it.
    const std::unique_ptr<OwnControls> own =
        lent.controls == nullptr ? std::make_unique<OwnControls>(lent.stops, request.intent, observers, lent.events, control_server)
                              : nullptr;
    runner::RunControls& controls = own ? own->controls : *lent.controls;
    RunReport report;
    report.strict = request.intent.strict;
    if (!request.host.external_registry_uri.empty())
    {
        if (const std::string err = external_registry_uri_error(request.host.external_registry_uri); !err.empty())
        {
            report.check.file = request.host.config;
            report.check.usage = true;
            report.check.findings.push_back(config::Finding{config::Severity::Error, "usage", err, 0, "", ""});
            return report;
        }
    }
    if (std::string collision = control_metrics_collision(request); !collision.empty())
    {
        report.check.file = request.host.config;
        report.check.usage = true;
        report.check.findings.push_back(config::Finding{config::Severity::Error, "usage", std::move(collision), 0, "", ""});
        return report;
    }
    // The control server of this run: made here from the request, or the caller's. Before the
    // check and its phase: a request for a server that is wrong is a usage error, and nothing is
    // checked. The report holds the run's own from here on, for the caller to let go after the
    // result. Declared after the controls, which the server uses, and before the Runner: on every
    // way out, also with an exception, it is ended after the Runner has gone.
    std::shared_ptr<ControlEndpoint> own_server;
    if (request.host.control && lent.control_endpoint == nullptr)
    {
        detail::ControlServerOfRun made = detail::make_control_server_of_run(*request.host.control, controls);
        if (!made.findings.empty())
        {
            report.check.file = request.host.config;
            report.check.usage = true;
            report.check.findings = std::move(made.findings);
            return report;
        }
        own_server = std::move(made.server);
        report.ended_control_server = own_server;
    }
    const EndServer end_own_server{own_server.get()};
    ControlEndpoint* const server_of_run = lent.control_endpoint != nullptr ? lent.control_endpoint : own_server.get();
    controls.set_phase(runner::Phase::Checking);
    const EndOnException end_on_exception{controls};
    // The check judges the time by what this run does (its speed and --start-paused, which it
    // reads in the request). A run reads the whole, whatever the caller's options say.
    CheckOptions check = check_options;
    check.file_only = false;
    check.refuse_fixed_registry = lent.refuse_fixed_registry;
    check.live_can = lent.events != nullptr;
    if (request.host.timeline.empty())
    {
        check.note_unused_record = true;
    }
    // The controls get the time lock as soon as the configuration has been read, before any
    // --describe: the time commands that came until then wait for it, and are decided there.
    std::vector<detail::PreparedIndividualPeer> starts;
    report.check = detail::check_file_with_starts(
        request, check, [&controls](const config::TimeLock& lock) { controls.set_time_lock(lock); }, &starts);
    if (report.check.passed() && report.check.scenario && report.check.scenario->scenario &&
        report.check.scenario->scenario->has_peer_actions)
    {
        const scenario::Scenario& sc = *report.check.scenario->scenario;
        const auto first = std::ranges::find_if(sc.steps, [](const scenario::ScenarioStep& step) {
            return step.kind == scenario::StepKind::Start || step.kind == scenario::StepKind::Stop;
        });
        config::Finding refusal;
        refusal.severity = config::Severity::Error;
        refusal.code = "scenario-peer";
        refusal.message = "scenario peer actions (start/stop) execution is not yet available";
        if (first != sc.steps.end())
        {
            refusal.line = first->line;
            refusal.participant = first->ecu;
            refusal.detail = config::format_call_stack_text(first->call_stack);
            refusal.file = first->file.empty() ? report.check.scenario->file : first->file;
            refusal.call_stack = first->call_stack;
        }
        else
        {
            refusal.file = report.check.scenario->file;
        }
        report.check.findings.push_back(std::move(refusal));
        config::sort_findings(report.check.findings);
    }
    event([&report](RunEventSink& e) { e.check(report.check); });
    const auto maybe_write_control_metrics = [&request, &report]() {
        if (request.host.control_metrics.empty() || report.check.usage)
        {
            return;
        }
        report.control_metrics_error = write_control_metrics_file(
            process::path_from_utf8(request.host.control_metrics), format_control_metrics_json(report));
    };
    if (!report.check.passed())
    {
        // Nothing starts: the run ends as every run does. The phase `ended` refuses the time
        // commands from here on, also those that still wait for a lock that never came (the
        // configuration could not be read), each with its command event.
        controls.set_phase(runner::Phase::Ended);
        maybe_write_control_metrics();
        return report;
    }
    // The participants that will not start, before anything starts, in the file's order.
    event([&report](RunEventSink& e) {
        for (const auto& p : report.check.config->participants)
        {
            if (!p.enabled)
            {
                e.participant(p.name, runner::ParticipantState::Disabled);
            }
        }
    });
    const std::filesystem::path path = process::path_from_utf8(request.host.config);
    const std::filesystem::path base = path.parent_path().empty() ? std::filesystem::path(".") : path.parent_path();
    runner::RunChoices choices = run_choices(request);
    choices.live_can = request.intent.record_can && lent.events != nullptr;
    choices.recorded_variables = report.check.recorded_variables;
    const bool has_faults =
        !report.check.config->faults.empty() ||
        (report.check.scenario && report.check.scenario->scenario && !report.check.scenario->scenario->faults.empty()) ||
        !request.intent.faults.empty();
    if (has_faults)
    {
        const std::filesystem::path tool_dir = !request.host.tool_directory.empty()
                                                   ? request.host.tool_directory
                                                   : process::current_executable().parent_path();
        if (auto found = find_tool(config::kCanBusSimulatorTool, tool_dir))
        {
            choices.can_bus_simulator_executable = std::move(*found);
        }
    }
    runner::RunObservers run_observers = observers;
    if (request.intent.allow_scenarios && !run_observers.prepare_dynamic_scenario)
    {
        const auto catalog_check = std::make_shared<config::CheckReport>(report.check);
        run_observers.prepare_dynamic_scenario = make_dynamic_scenario_preparer(
            catalog_check, base, request.intent.params, report.check.variants, request.intent.strict);
    }
    execute_planned_run(
        runner::plan_run(report.check, detail::scenario_of(report.check), report.check.participant_base,
                         choices, limits, server_of_run != nullptr),
        std::move(run_observers), lent, controls, server_of_run, report, maybe_write_control_metrics,
        std::move(starts));
    return report;
}

namespace detail {

IndividualInitialRunResult run_initial_individual_peer(const IndividualStartRequest& start_request,
                                                       const RunRequest& run_request,
                                                       const runner::RunObservers& observers,
                                                       const RunLent& lent,
                                                       const runner::RunLimits& limits,
                                                       const IndividualInitialRunOptions& options)
{
    const bool effective_strict = start_request.strict || run_request.intent.strict;
    const std::string effective_vehicle_path =
        !start_request.vehicle_config_path.empty() ? start_request.vehicle_config_path : run_request.host.config;
    const bool has_vehicle_config = !effective_vehicle_path.empty();
    const std::string shown_file =
        has_vehicle_config ? effective_vehicle_path : start_request.unregistered_peer_path;

    RunRequest effective_run = run_request;
    effective_run.host.config = shown_file;
    effective_run.intent.strict = effective_strict;
    if (!effective_run.intent.stop_at_ms && start_request.stop_at_ms)
    {
        effective_run.intent.stop_at_ms = start_request.stop_at_ms;
    }
    if (!effective_run.intent.speed && start_request.speed)
    {
        effective_run.intent.speed = start_request.speed;
    }
    const std::int64_t effective_late_tolerance_ms =
        effective_run.intent.late_tolerance_ms.value_or(start_request.late_tolerance_ms);
    effective_run.intent.late_tolerance_ms = effective_late_tolerance_ms;

    const bool control_server = effective_run.host.control.has_value() || lent.control_endpoint != nullptr;
    validate_lent_controls(effective_run, lent, control_server);

    const auto event = [&lent](auto emit) {
        if (lent.events != nullptr)
        {
            emit(*lent.events);
        }
    };
    const std::unique_ptr<OwnControls> own =
        lent.controls == nullptr
            ? std::make_unique<OwnControls>(lent.stops, effective_run.intent, observers, lent.events, control_server)
            : nullptr;
    runner::RunControls& controls = own ? own->controls : *lent.controls;

    IndividualInitialRunResult out;
    out.report.strict = effective_strict;
    out.report.check.file = shown_file;
    out.report.check.strict = effective_strict;

    const auto fail_usage = [&out](std::string message) -> IndividualInitialRunResult {
        config::Finding f{config::Severity::Error, "usage", std::move(message), 0, "", ""};
        out.report.check.usage = true;
        out.report.check.findings.push_back(f);
        out.preparation.status = config::detail::IndividualStartStatus::Rejected;
        out.preparation.findings = out.report.check.findings;
        return std::move(out);
    };

    if (!start_request.vehicle_config_path.empty() && !run_request.host.config.empty() &&
        start_request.vehicle_config_path != run_request.host.config)
    {
        return fail_usage("IndividualStartRequest::vehicle_config_path ('" + start_request.vehicle_config_path +
                          "') does not match RunHost::config ('" + run_request.host.config + "')");
    }
    if (start_request.stop_at_ms && run_request.intent.stop_at_ms &&
        *start_request.stop_at_ms != *run_request.intent.stop_at_ms)
    {
        return fail_usage("IndividualStartRequest::stop_at_ms disagrees with RunIntent::stop_at_ms");
    }
    if (start_request.speed && run_request.intent.speed && *start_request.speed != *run_request.intent.speed)
    {
        return fail_usage("IndividualStartRequest::speed disagrees with RunIntent::speed");
    }
    if (run_request.intent.late_tolerance_ms &&
        start_request.late_tolerance_ms != config::kDefaultLateToleranceMs &&
        start_request.late_tolerance_ms != *run_request.intent.late_tolerance_ms)
    {
        return fail_usage("IndividualStartRequest::late_tolerance_ms disagrees with RunIntent::late_tolerance_ms");
    }
    if (!effective_run.host.external_registry_uri.empty())
    {
        if (const std::string err = external_registry_uri_error(effective_run.host.external_registry_uri); !err.empty())
        {
            return fail_usage(err);
        }
    }
    if (std::string collision = control_metrics_collision(effective_run); !collision.empty())
    {
        return fail_usage(std::move(collision));
    }
    if (!effective_run.host.control_metrics.empty() && !start_request.unregistered_peer_path.empty() &&
        same_file_path(process::path_from_utf8(effective_run.host.control_metrics),
                       process::path_from_utf8(start_request.unregistered_peer_path)))
    {
        return fail_usage("--control-metrics cannot write to the same file as the peer definition file (" +
                          start_request.unregistered_peer_path + "): choose a different output path");
    }
    if (!effective_run.intent.scenario.has_value() &&
        effective_run.intent.after_scenario == config::AfterScenario::Pause)
    {
        return fail_usage("after_scenario=pause requires a static scenario");
    }
    if (!effective_run.intent.scenario.has_value() && effective_run.intent.record_after_fail_ms.has_value())
    {
        return fail_usage("record_after_fail_ms requires a static scenario");
    }
    if (effective_run.intent.allow_scenarios && effective_run.intent.scenario.has_value())
    {
        return fail_usage("allow_scenarios cannot be combined with a static scenario");
    }
    if (effective_run.intent.samples.is_explicit() && effective_run.intent.scenario.has_value())
    {
        return fail_usage("explicit samples selection cannot be combined with a static scenario");
    }
    if (effective_run.intent.can_max_bytes)
    {
        if (*effective_run.intent.can_max_bytes < kMinCanMaxBytes ||
            *effective_run.intent.can_max_bytes > kMaxCanMaxBytes)
        {
            return fail_usage("can_max_bytes must be between " + std::to_string(kMinCanMaxBytes) + " and " +
                              std::to_string(kMaxCanMaxBytes) + " bytes");
        }
        if (!effective_run.intent.record_can)
        {
            return fail_usage("can_max_bytes requires record_can to be enabled");
        }
    }
    if (!effective_run.host.timeline.empty() && !effective_run.intent.scenario.has_value() &&
        effective_run.intent.record.empty() && !effective_run.intent.record_events && !effective_run.intent.record_can)
    {
        return fail_usage("--timeline needs --record, --record-events or --record-can");
    }

    std::shared_ptr<ControlEndpoint> own_server;
    if (effective_run.host.control && lent.control_endpoint == nullptr)
    {
        ControlServerOfRun made = make_control_server_of_run(*effective_run.host.control, controls);
        if (!made.findings.empty())
        {
            out.report.check.usage = true;
            out.report.check.findings = std::move(made.findings);
            out.preparation.status = config::detail::IndividualStartStatus::Rejected;
            out.preparation.findings = out.report.check.findings;
            return out;
        }
        own_server = std::move(made.server);
        out.report.ended_control_server = own_server;
    }
    const EndServer end_own_server{own_server.get()};
    ControlEndpoint* const server_of_run = lent.control_endpoint != nullptr ? lent.control_endpoint : own_server.get();
    controls.set_phase(runner::Phase::Checking);
    const EndOnException end_on_exception{controls};

    const auto maybe_write_control_metrics = [&effective_run, &out]() {
        if (effective_run.host.control_metrics.empty() || out.report.check.usage)
        {
            return;
        }
        out.report.control_metrics_error = write_control_metrics_file(
            process::path_from_utf8(effective_run.host.control_metrics), format_control_metrics_json(out.report));
    };

    // Initial-Run entry point refuses requests targeting an already-active Run (0 describes, 0 spawns).
    if (start_request.expected_run_id.has_value() && start_request.current_run_id.has_value() &&
        *start_request.expected_run_id == *start_request.current_run_id)
    {
        config::Finding f{config::Severity::Error, "run-active",
                          "run_initial_individual_peer only starts a new Run, but an active Run ('" +
                              *start_request.current_run_id + "') was supplied",
                          0, "", ""};
        out.report.check.config = config::SimulationConfig{};
        out.report.check.findings.push_back(f);
        out.preparation.status = config::detail::IndividualStartStatus::Rejected;
        out.preparation.findings = out.report.check.findings;
        event([&out](RunEventSink& e) { e.check(out.report.check); });
        controls.set_phase(runner::Phase::Ended);
        maybe_write_control_metrics();
        return out;
    }

    // Initial-owner interruption before preparation begins: 0 describes, 0 spawns, and clean
    // Stopped/Interrupted outcome rather than an active-Run "run-stopping" check error.
    const auto time_stop_requested = [&controls]() -> bool {
        bool requested = false;
        controls.time().look([&requested](const runner::TimeFacts& facts) {
            requested = facts.situation.stop_requested;
        });
        return requested;
    };
    const auto global_stop_requested = [&controls, &time_stop_requested]() -> bool {
        return controls.stops().requested() || time_stop_requested();
    };
    const auto is_fresh_initial_request = [&start_request]() -> bool {
        return !start_request.run_stopping && !start_request.expected_run_id.has_value() &&
               !start_request.current_run_id.has_value();
    };
    const auto finish_interrupted_before_start = [&]() -> IndividualInitialRunResult {
        out.report.check.config = config::SimulationConfig{};
        out.report.check.findings.clear();
        event([&out](RunEventSink& e) { e.check(out.report.check); });
        runner::RunOutcome interrupted;
        interrupted.start.timeout_ms = effective_run.host.start_timeout_ms;
        interrupted.end.stop_timeout_ms = effective_run.host.stop_timeout_ms;
        interrupted.end.stop_at_ms = effective_run.intent.stop_at_ms;
        interrupted.end.simulation = runner::SimulationEnd::NotStarted;
        if (controls.stops().first() != 0)
        {
            interrupted.end.interrupted_kind = runner::stop_kind(controls.stops().first());
            interrupted.end.interrupted_by =
                observers.interrupt_name ? observers.interrupt_name() : std::string("interrupt");
        }
        else
        {
            interrupted.end.interrupted_kind = runner::StopKind::Operator;
            interrupted.end.interrupted_by =
                std::string(runner::stop_source_name(runner::stop_source::kStopCommand));
        }
        out.report.run = std::move(interrupted);
        out.report.findings = runner::assess_run(*out.report.run);
        event([&out](RunEventSink& e) {
            for (const config::Finding& f : out.report.findings)
            {
                e.finding(out.report.check.file, f);
            }
        });
        controls.set_phase(runner::Phase::Ended);
        maybe_write_control_metrics();
        return std::move(out);
    };

    if (global_stop_requested() && is_fresh_initial_request())
    {
        return finish_interrupted_before_start();
    }

    // Validate host timing ranges up front before any I/O or --describe.
    {
        RunRequest timing_check_req = effective_run;
        timing_check_req.host.describe_timeout = start_request.describe_timeout;
        if (std::vector<config::Finding> bad_timing = validate_timing(timing_check_req); !bad_timing.empty())
        {
            const bool is_usage = std::any_of(bad_timing.begin(), bad_timing.end(),
                                              [](const config::Finding& f) { return f.code == "usage"; });
            out.report.check.usage = is_usage;
            if (!is_usage)
            {
                out.report.check.config = config::SimulationConfig{};
            }
            out.report.check.findings = bad_timing;
            out.preparation.status = config::detail::IndividualStartStatus::Rejected;
            out.preparation.findings = std::move(bad_timing);
            if (!is_usage)
            {
                event([&out](RunEventSink& e) { e.check(out.report.check); });
            }
            controls.set_phase(runner::Phase::Ended);
            maybe_write_control_metrics();
            return out;
        }
    }

    IndividualStartRequest prep_req = start_request;
    prep_req.vehicle_config_path = effective_vehicle_path;
    prep_req.strict = effective_strict;
    prep_req.stop_at_ms = effective_run.intent.stop_at_ms;
    prep_req.speed = effective_run.intent.speed;
    prep_req.late_tolerance_ms = effective_late_tolerance_ms;
    if (!prep_req.overrides.variant.has_value() && effective_run.intent.variant.has_value())
    {
        prep_req.overrides.variant = effective_run.intent.variant;
    }
    if (prep_req.overrides.disable.empty() && !effective_run.intent.disable.empty())
    {
        prep_req.overrides.disable = effective_run.intent.disable;
    }
    if (prep_req.overrides.enable.empty() && !effective_run.intent.enable.empty())
    {
        prep_req.overrides.enable = effective_run.intent.enable;
    }
    if (prep_req.overrides.manual.empty() && !effective_run.intent.manual.empty())
    {
        prep_req.overrides.manual = effective_run.intent.manual;
    }
    prep_req.has_fixed_scenario = start_request.has_fixed_scenario || effective_run.intent.scenario.has_value();
    prep_req.has_external_registry =
        start_request.has_external_registry || !effective_run.host.external_registry_uri.empty();
    prep_req.has_faults = start_request.has_faults || !effective_run.intent.faults.empty();

    std::vector<std::string> outside_buses(start_request.outside.begin(), start_request.outside.end());
    for (const config::ConnectRequest& cr : effective_run.intent.connect)
    {
        if (cr.target != config::kNoTarget &&
            std::find(outside_buses.begin(), outside_buses.end(), cr.network) == outside_buses.end())
        {
            outside_buses.push_back(cr.network);
        }
    }
    prep_req.outside = outside_buses;
    prep_req.sample_every_step = start_request.sample_every_step || effective_run.intent.allow_scenarios ||
                                 effective_run.intent.samples.mode == SamplesSelection::Mode::EveryStep;
    if (std::find(prep_req.required_features.begin(), prep_req.required_features.end(),
                  ecu_executable::kFeatureAutonomousBatchStart) == prep_req.required_features.end())
    {
        prep_req.required_features.emplace_back(ecu_executable::kFeatureAutonomousBatchStart);
    }

    out.preparation = prepare_individual_start(prep_req, options.prepare);
    if (global_stop_requested() && is_fresh_initial_request())
    {
        return finish_interrupted_before_start();
    }
    if (!out.preparation.ready())
    {
        out.report.check.findings = out.preparation.findings;
        const bool has_usage = std::any_of(out.preparation.findings.begin(), out.preparation.findings.end(),
                                           [](const config::Finding& f) { return f.code == "usage"; });
        const bool unreadable = std::any_of(out.preparation.findings.begin(), out.preparation.findings.end(),
                                            [](const config::Finding& f) {
                                                return f.code == "file" || f.code == "peer-file";
                                            });
        if (has_usage)
        {
            out.report.check.usage = true;
        }
        else if (!unreadable)
        {
            out.report.check.config = config::SimulationConfig{};
        }
        event([&out](RunEventSink& e) { e.check(out.report.check); });
        controls.set_phase(runner::Phase::Ended);
        maybe_write_control_metrics();
        return out;
    }

    controls.set_time_lock(config::TimeLock{});
    PreparedIndividualPeer& prepared = *out.preparation.prepared;

    std::vector<std::string> configured_variants;
    if (has_vehicle_config && prepared.run_fixed_config)
    {
        configured_variants.reserve(prepared.run_fixed_config->variants.size());
        for (const config::VariantConfig& variant : prepared.run_fixed_config->variants)
        {
            configured_variants.push_back(variant.name);
        }
    }

    // Validate explicit participant-list `samples` and `--record` against the 1-peer view before planning.
    config::CheckReport one_peer_check;
    {
        config::SimulationConfig view_config;
        view_config.variant = prepared.run_fixed_config->variant;
        view_config.params = prepared.run_fixed_config->params;
        view_config.time_step_ms = prepared.run_fixed_config->time_step_ms;
        view_config.networks = prepared.run_fixed_config->networks;
        view_config.participants.push_back(prepared.effective_participant);
        one_peer_check.file = shown_file;
        one_peer_check.strict = effective_strict;
        one_peer_check.variants = configured_variants;
        one_peer_check.config = std::move(view_config);
        one_peer_check.participants.push_back(prepared.result);
    }

    std::vector<config::Finding> extra_findings = out.preparation.findings;
    if (effective_run.intent.samples.mode == SamplesSelection::Mode::Participants)
    {
        if (effective_run.intent.samples.participants.empty())
        {
            extra_findings.push_back(config::Finding{
                config::Severity::Error, "usage", "samples participant list cannot be empty", 0, "", ""});
        }
        else
        {
            const config::SeenEcu seen(prepared.effective_participant, *prepared.result.ecu);
            for (const std::string& name : effective_run.intent.samples.participants)
            {
                if (name != prepared.effective_participant.name)
                {
                    extra_findings.push_back(config::Finding{
                        config::Severity::Error, "samples-disabled-participant",
                        "samples: participant '" + name + "' is not active in this single-participant run",
                        0, name, ""});
                }
                else if (!seen.control() || seen.control()->transport != "silkit" ||
                         seen.control()->wire_version != static_cast<int>(control::wire::kVersion) ||
                         !seen.takes(ecu_executable::kFeatureSampleEveryStep))
                {
                    extra_findings.push_back(config::Finding{
                        config::Severity::Error, "samples-unsupported-participant",
                        "samples: participant '" + name +
                            "' does not support --sample-every-step over a compatible silkit control link",
                        prepared.effective_participant.line, name, ""});
                }
            }
        }
    }

    std::vector<scenario::RecordedVariable> recorded_variables;
    if (!effective_run.intent.record.empty())
    {
        scenario::RecordedVariablesCheck rec =
            scenario::check_recorded_variables(effective_run.intent.record, scenario::scenario_catalog(one_peer_check));
        recorded_variables = std::move(rec.variables);
        for (config::Finding& f : rec.findings)
        {
            extra_findings.push_back(std::move(f));
        }
    }
    config::sort_findings(extra_findings);
    const bool blocked = std::any_of(extra_findings.begin(), extra_findings.end(), [effective_strict](const config::Finding& f) {
        return f.severity == config::Severity::Error ||
               (effective_strict && f.severity == config::Severity::Warning);
    });
    if (blocked)
    {
        out.report.check.variants = std::move(configured_variants);
        out.report.check.config = one_peer_check.config;
        out.report.check.participants = one_peer_check.participants;
        out.report.check.findings = std::move(extra_findings);
        event([&out](RunEventSink& e) { e.check(out.report.check); });
        controls.set_phase(runner::Phase::Ended);
        maybe_write_control_metrics();
        return out;
    }

    // Snapshot for pre-spawn revalidation before consuming initial_inputs once.
    const PreparedIndividualPeer revalidation_peer = prepared;
    std::vector<control::Write> initial_writes;
    if (prepared.initial_inputs)
    {
        if (auto taken = prepared.initial_inputs->take_once())
        {
            initial_writes = std::move(*taken);
        }
    }

    runner::RunChoices choices = run_choices(effective_run);
    choices.live_can = effective_run.intent.record_can && lent.events != nullptr;
    choices.recorded_variables = recorded_variables;

    runner::IndividualInitialStartInput plan_input;
    plan_input.file = shown_file;
    plan_input.fixed_config = *prepared.run_fixed_config;
    plan_input.participant_base = prepared.run_participant_base;
    plan_input.effective_participant = prepared.effective_participant;
    plan_input.result = prepared.result;
    plan_input.working_directory = prepared.executable_identity.working_directory;
    plan_input.initial_timing = *prepared.initial_timing;
    plan_input.mapped_variables = prepared.mapped_variables;
    plan_input.initial_inputs = std::move(initial_writes);
    plan_input.sample_every_step = prepared.sample_every_step;
    plan_input.findings = std::move(extra_findings);

    runner::RunPlan plan =
        runner::plan_individual_initial_run(std::move(plan_input), choices, limits, server_of_run != nullptr);

    static_cast<config::CheckReport&>(out.report.check) = plan.check;
    out.report.check.strict = effective_strict;
    out.report.check.variants = std::move(configured_variants);
    out.report.check.recorded_variables = std::move(recorded_variables);
    out.report.check.file_sha256 = prepared.file_sha256;
    out.report.check.peer_files = prepared.peer_files;
    out.report.check.inputs_sha256 = prepared.inputs_sha256;
    out.report.check.participant_base = prepared.run_participant_base;
    event([&out](RunEventSink& e) { e.check(out.report.check); });

    runner::RunObservers run_observers = observers;
    run_observers.revalidate_initial_peer =
        [&out, &options, &global_stop_requested, revalidation_peer, expected_mgr = prep_req.expected_manager_id,
         current_mgr = prep_req.current_manager_id, has_vehicle_config]() -> runner::InitialPeerRevalidation {
        if (global_stop_requested())
        {
            return runner::InitialPeerRevalidation{true, {}};
        }
        if (options.before_revalidate)
        {
            options.before_revalidate(revalidation_peer);
        }
        if (global_stop_requested())
        {
            return runner::InitialPeerRevalidation{true, {}};
        }
        IndividualRevalidationContext rev_ctx;
        rev_ctx.expected_manager_id = expected_mgr;
        rev_ctx.current_manager_id = current_mgr;
        rev_ctx.vehicle_config =
            (has_vehicle_config && revalidation_peer.run_fixed_config) ? &*revalidation_peer.run_fixed_config : nullptr;
        rev_ctx.default_base = revalidation_peer.run_participant_base;
        if (options.during_bus_revalidation)
        {
            rev_ctx.on_bus_evaluation = [&options, &revalidation_peer] {
                options.during_bus_revalidation(revalidation_peer);
            };
        }
        IndividualRevalidationResult rev = revalidate_prepared_individual_start(revalidation_peer, rev_ctx);
        if (!rev.ok && global_stop_requested())
        {
            return runner::InitialPeerRevalidation{true, {}};
        }
        runner::InitialPeerRevalidation runner_rev{rev.ok, rev.findings};
        out.revalidation = std::move(rev);
        return runner_rev;
    };

    if (effective_run.intent.allow_scenarios && !run_observers.prepare_dynamic_scenario)
    {
        // External dynamic scenarios bind only to registered checked participant definitions;
        // unregistered diagnostic peers are never completed as test targets.
        auto catalog_check = std::make_shared<config::CheckReport>();
        catalog_check->file = shown_file;
        catalog_check->strict = effective_strict;
        catalog_check->variants = out.report.check.variants;
        config::SimulationConfig cat_cfg = *prepared.run_fixed_config;
        catalog_check->participants.resize(cat_cfg.participants.size());
        for (std::size_t i = 0; i < cat_cfg.participants.size(); ++i)
        {
            if (prepared.is_registered && cat_cfg.participants[i].name == prepared.effective_participant.name)
            {
                cat_cfg.participants[i] = prepared.effective_participant;
                catalog_check->participants[i] = prepared.result;
            }
            else
            {
                cat_cfg.participants[i].enabled = false;
                catalog_check->participants[i].status = config::ParticipantStatus::Disabled;
            }
        }
        catalog_check->config = std::move(cat_cfg);
        const std::filesystem::path base =
            !prepared.run_participant_base.empty() ? prepared.run_participant_base : std::filesystem::path(".");
        run_observers.prepare_dynamic_scenario = make_dynamic_scenario_preparer(
            std::move(catalog_check), base, effective_run.intent.params, out.report.check.variants, effective_strict);
    }

    execute_planned_run(std::move(plan), std::move(run_observers), lent, controls, server_of_run, out.report,
                        maybe_write_control_metrics);
    return out;
}

} // namespace detail

} // namespace vehicle_sil::launch
