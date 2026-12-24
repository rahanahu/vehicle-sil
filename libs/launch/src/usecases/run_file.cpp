// SPDX-License-Identifier: MIT
//
// vehicle_sil_launch run as a use case: run_file() checks the file, makes the run's controls and
// its control server when the caller lends none, drives a Runner (detail/runner.hpp) through its two
// stages, and makes the timeline file of what the run left. What a run is given, the threads
// and the control server's lifetime: the comment at the top of run.cpp.
#include "vehicle_sil/launch/run.hpp"

#include "endpoints/run_control_server.hpp"
#include "usecases/sha256.hpp"

#include "vehicle_sil/runner/detail/run_detail.hpp"
#include "vehicle_sil/runner/detail/runner.hpp"
#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/core/registry_uri.hpp"
#include "vehicle_sil/launch/control_metrics_format.hpp"
#include "vehicle_sil/launch/probe.hpp"
#include "vehicle_sil/launch/run_sink.hpp"
#include "vehicle_sil/launch/timeline_format.hpp"
#include "vehicle_sil/scenario/scenario.hpp"
#include "vehicle_sil/scenario/scenario_run.hpp"

#include "vehicle_sil/process/child_process.hpp"
#include "vehicle_sil/process/paths.hpp"

#include <filesystem>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <utility>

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

} // namespace

RunReport run_file(const RunRequest& request, const runner::RunObservers& observers, const RunLent& lent, const runner::RunLimits& limits,
                   const CheckOptions& check_options)
{
    if (request.host.control && lent.controls == nullptr && lent.control_endpoint == nullptr)
    {
        throw std::invalid_argument(
          "RunHost::control is set, but RunLent::controls is null: the control server's time operations go to the "
          "caller's controls, whose rules also say what a client may do during a scenario; make a RunControls for "
          "this run (with RunControls::set_control_server(true)) and lend it, or leave `control` empty.");
    }
    // The run has a control server: its own, made from the request, or the caller's.
    const bool control_server = request.host.control.has_value() || lent.control_endpoint != nullptr;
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
    const struct EndServer
    {
        ControlEndpoint* server;
        ~EndServer()
        {
            if (server != nullptr)
            {
                server->end(); // every call of a client returns, none comes any more
            }
        }
    } end_own_server{own_server.get()};
    ControlEndpoint* const server_of_run = lent.control_endpoint != nullptr ? lent.control_endpoint : own_server.get();
    controls.set_phase(runner::Phase::Checking);
    // Whatever leaves run_file() by an exception from here on (an internal error of the launcher),
    // the run ends as every run does before the caller writes the result: the time commands are
    // refused (each that waited with its command event), then the phase `ended`. Declared before
    // the Runner, so this comes after the Runner has gone (its participants have ended), and
    // before the control server ends.
    const struct EndOnException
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
    } end_on_exception{controls};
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
    report.check = check_file(request, check, [&controls](const config::TimeLock& lock) { controls.set_time_lock(lock); });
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
    // Destroyed when run_file() returns, also if the run's closing thread was left at its limit
    // (OutcomeClose::not_closed_ms): that thread uses nothing of the Runner.
    // What the run is given, in three kinds: the plan (a value, settled here), the observers (the
    // caller's functions) and what it borrows (the controls; the event sink and the
    // control server stay here).
    // The run tells through the interface it knows (RunEvents), which RunEventSink extends; the
    // sink's own members (check(), phase(), state()) are called here only.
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
        const scenario::ScenarioCatalog catalog = scenario::scenario_catalog(report.check);
        scenario::ScenarioContext can_base_context;
        scenario::populate_scenario_can_context(
            report.check, can_base_context,
            files_in_directory(base, "the codec file", "the configuration file's directory"));
        std::vector<config::ParamValue> fallback_params = report.check.config->params;
        for (config::ParamValue param : request.intent.params)
        {
            param.source = config::ParamSource::RequestFile;
            fallback_params.push_back(std::move(param));
        }
        const config::CheckReport* const checked_ptr = &report.check;
        const std::string variant = report.check.config->variant;
        const std::vector<std::string> variants = report.check.variants;
        const bool strict = request.intent.strict;
        run_observers.prepare_dynamic_scenario =
            [base, catalog, can_networks = std::move(can_base_context.can_networks),
             non_can_networks = std::move(can_base_context.non_can_networks),
             network_codecs = std::move(can_base_context.network_codecs),
             fallback_params = std::move(fallback_params), checked_ptr, variant, variants, strict](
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
                add_findings(scenario::scenario_samples_findings(*checked_ptr, *read.scenario, version()));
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
                const std::optional<SimDuration> align =
                    scenario::scenario_origin_align(*read.scenario, std::chrono::milliseconds(step_ms));
                const std::int64_t align_ms =
                    align ? std::chrono::duration_cast<std::chrono::milliseconds>(*align).count() : 0;
                const std::optional<std::int64_t> approx_origin =
                    (align && align_ms > 0) ? scenario::align_origin_ms(*current_sim_ms + step_ms, align_ms)
                                            : std::nullopt;
                const std::int64_t max_nominal = scenario::scenario_max_nominal_ms(*read.scenario);
                const bool fits_max =
                    approx_origin && *approx_origin <= config::kMaxMillis &&
                    max_nominal <= config::kMaxMillis - *approx_origin &&
                    scenario::scenario_fits_within_max_time(
                        *read.scenario, SimTime{} + std::chrono::milliseconds(*approx_origin));
                if (!fits_max)
                {
                    const std::int64_t shown_ms = (approx_origin && *approx_origin <= config::kMaxMillis)
                                                      ? *approx_origin
                                                      : (*current_sim_ms + step_ms);
                    out.error = "the scenario anchored at " + std::to_string(shown_ms) +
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
    runner::detail::Runner runner(
        runner::plan_run(report.check, detail::scenario_of(report.check), report.check.participant_base,
                         choices, limits, server_of_run != nullptr),
        run_observers, lent.events, controls);
    // The control server between the Runner's two stages: after the run's files are open, before
    // the registry listens. The Runner does not know the server; it is told what became of it.
    runner::detail::ControlServerStart server;
    // What else leaves here (not a std::exception of the server's start) leaves run_file():
    // end_on_exception ends the run.
    if (const std::shared_ptr<control::Hub> hub = runner.prepare(); hub && server_of_run != nullptr)
    {
        try
        {
            server_of_run->set_can_log(runner.can_log());
            server.listening = server_of_run->start(hub);
        }
        catch (const std::exception& e)
        {
            server.error = e.what();
        }
    }
    report.run = runner.run(server);
    if (!report.run->setup.error.empty())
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
        const scenario::ScenarioCatalog catalog = scenario::scenario_catalog(report.check);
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
    return report;
}

} // namespace vehicle_sil::launch
