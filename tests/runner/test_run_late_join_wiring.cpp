// SPDX-License-Identifier: MIT
//
// State-machine and wiring unit tests for mid-run individual peer start (standby ECUs and
// same-name restarts of reaped ECUs) through RunControls, RunParticipants, and RunWatch.
#include "launch_test_util.hpp"
#include "participant_runtime_probe.hpp"
#include "run_support.hpp"
#include "silkit_test_util.hpp"
#include "spawn_sleeper.hpp"

#include "run_can_recorder.hpp"
#include "run_control.hpp"
#include "run_faults.hpp"
#include "run_notes.hpp"
#include "run_output.hpp"
#include "run_participants.hpp"
#include "run_recorder.hpp"
#include "run_scenario.hpp"
#include "run_start.hpp"
#include "run_watch.hpp"
#include "time_commands_internal.hpp"
#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/control_silkit/agent_transport.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/runner/detail/run_detail.hpp"
#include "vehicle_sil/runner/detail/run_samples.hpp"
#include "vehicle_sil/runner/detail/runner.hpp"
#include "vehicle_sil/runner/run_events.hpp"
#include "vehicle_sil/runner/run_plan.hpp"
#include "vehicle_sil/runner/stop_requests.hpp"

#include <silkit/SilKit.hpp>
#include <silkit/config/IParticipantConfiguration.hpp>
#include <silkit/services/orchestration/string_utils.hpp>
#include <silkit/services/pubsub/IDataPublisher.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <span>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#else
#include <cerrno>
#include <csignal>
#include <sys/types.h>
#endif

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::config;
using namespace vehicle_sil::runner;
using namespace vehicle_sil::runner::detail;
using vehicle_sil::runner::test::run_support::NullRunEvents;
using vehicle_sil::runner::test::run_support::read_file_text;
using vehicle_sil::runner::test::run_support::TempDir;
using vehicle_sil::test::scaled_timeout;
using vehicle_sil::unit::eventually;
using vehicle_sil::unit::InProcessRegistry;
using vehicle_sil::unit::throws;

struct HelperParticipantSpec
{
    std::string name;
    std::vector<std::string> command;
    bool enabled = true;
    bool required = true;
    bool describe = true;
    bool with_late_join = true;
    bool with_probe = true;
    bool with_control = true;
};

ParticipantResult make_helper_result(const HelperParticipantSpec& spec)
{
    ParticipantResult res;
    res.status = spec.with_probe ? ParticipantStatus::Described : ParticipantStatus::NotChecked;
    res.executable = VEHICLE_SIL_PROCESS_HELPER;
    if (spec.with_probe)
    {
        res.ecu.emplace();
        res.ecu->description.name = spec.name;
        res.ecu->description.step = 10ms;
        res.ecu->description.features.emplace_back(ecu_executable::kFeatureAutonomousBatchStart);
        if (spec.with_late_join)
        {
            res.ecu->description.features.emplace_back(ecu_executable::kFeatureAutonomousLateJoin);
        }
        if (spec.with_control)
        {
            res.ecu->description.control.emplace();
            res.ecu->description.control->transport = "silkit";
            res.ecu->description.control->wire_version = static_cast<int>(control::wire::kVersion);
        }
    }
    return res;
}

ParticipantConfig make_helper_config(const HelperParticipantSpec& spec)
{
    ParticipantConfig p;
    p.name = spec.name;
    p.enabled = spec.enabled;
    p.required = spec.required;
    p.describe = spec.describe;
    p.command = spec.command;
    return p;
}

void add_helper_slot(CheckReport& check, HelperParticipantSpec spec)
{
    check.config->participants.push_back(make_helper_config(spec));
    check.participants.push_back(make_helper_result(spec));
}

std::vector<std::string> helper_wait_stdin_cmd(std::string tag, bool echo_args = false, int stop_code = 0)
{
    std::vector<std::string> cmd = {VEHICLE_SIL_PROCESS_HELPER, "--on-stop", std::to_string(stop_code)};
    if (echo_args)
    {
        cmd.push_back("--echo-args");
    }
    cmd.push_back("--out");
    cmd.push_back(std::move(tag) + "\n");
    cmd.push_back("--read-stdin");
    cmd.push_back("--exit");
    cmd.push_back("0");
    return cmd;
}

std::vector<std::string> helper_immediate_exit_cmd(int code)
{
    return {VEHICLE_SIL_PROCESS_HELPER, "--exit", std::to_string(code)};
}

CheckReport make_base_standby_check(bool standby_required, std::vector<std::string> standby_cmd)
{
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    add_helper_slot(check, HelperParticipantSpec{
                               .name = "Base",
                               .command = helper_wait_stdin_cmd("base-ready"),
                               .enabled = true,
                               .required = true,
                           });
    add_helper_slot(check, HelperParticipantSpec{
                               .name = "Standby",
                               .command = std::move(standby_cmd),
                               .enabled = false,
                               .required = standby_required,
                           });
    return check;
}

struct InProcessEcu
{
    std::unique_ptr<ParticipantRuntime> runtime;
    std::unique_ptr<control::Agent> agent;
    std::unique_ptr<control_silkit::AgentTransport> transport;
    std::atomic<int> steps{0};
    std::thread starter;

    InProcessEcu(std::string name, const std::string& registry_uri, bool wait_for_controller,
                 SimDuration step = 10ms, bool emit_samples = true)
    {
        ParticipantRuntimeOptions opts;
        opts.participant_name = std::move(name);
        opts.registry_uri = registry_uri;
        opts.lifecycle_mode = LifecycleMode::Autonomous;
        opts.virtual_time = VirtualTimeOptions{step, std::nullopt};
        if (wait_for_controller)
        {
            opts.wait_for_controller_ready = std::string(config::kControllerName);
        }
        runtime = std::make_unique<ParticipantRuntime>(std::move(opts));
        agent = std::make_unique<control::Agent>();
        agent->output("v", [this] { return static_cast<std::int64_t>(steps.load()); });
        agent->complete_schema();
        runtime->set_step_handler([this, emit_samples](SimTime now, SimDuration) {
            steps.fetch_add(1, std::memory_order_relaxed);
            if (emit_samples)
            {
                agent->on_step_end(now);
            }
        });
        control_silkit::AgentTransportOptions tx_opts;
        tx_opts.step = step;
        transport = std::make_unique<control_silkit::AgentTransport>(*agent, *runtime, tx_opts);
    }

    void start_async()
    {
        starter = std::thread([this] { runtime->start(scaled_timeout(30s)); });
    }

    void join_start()
    {
        if (starter.joinable())
        {
            starter.join();
        }
    }

    void stop()
    {
        join_start();
        if (runtime)
        {
            runtime->stop("test stop");
        }
        transport.reset();
        agent.reset();
        runtime.reset();
    }

    ~InProcessEcu() { stop(); }
};

struct RecordingEvents final : NullRunEvents
{
    std::mutex mutex;
    std::vector<std::string> joined;
    std::vector<std::pair<std::string, std::string>> control_links;
    std::vector<std::string> started;
    std::vector<std::string> logs;
    std::atomic<int> findings_published{0};
    std::atomic<int> time_events{0};
    std::function<void(const std::string&)> on_participant_started_hook;
    std::function<void(const std::string&, const std::string&)> on_log_hook;

    void participant(const std::string& name, ParticipantState state) override
    {
        if (state == ParticipantState::Joined)
        {
            const std::lock_guard lock(mutex);
            joined.push_back(name);
        }
    }
    void participant_started(const std::string& name, long, const std::vector<std::string>&,
                             const std::string&) override
    {
        std::function<void(const std::string&)> hook;
        {
            const std::lock_guard lock(mutex);
            started.push_back(name);
            hook = on_participant_started_hook;
        }
        if (hook)
        {
            hook(name);
        }
    }
    void control_link(const std::string& name, std::string_view state, std::optional<std::size_t>,
                      std::optional<int>) override
    {
        const std::lock_guard lock(mutex);
        control_links.emplace_back(name, std::string(state));
    }
    void log(const std::string& source, const std::string& text) override
    {
        std::function<void(const std::string&, const std::string&)> hook;
        {
            const std::lock_guard lock(mutex);
            logs.push_back(source + ": " + text);
            hook = on_log_hook;
        }
        if (hook)
        {
            hook(source, text);
        }
    }
    void finding(const std::string&, const config::Finding&) override
    {
        findings_published.fetch_add(1, std::memory_order_release);
    }
    void time(const TimeEvent&) override
    {
        time_events.fetch_add(1, std::memory_order_release);
    }
};

struct PendingPeerStart
{
    std::shared_ptr<std::promise<PeerStartDecision>> dec_p = std::make_shared<std::promise<PeerStartDecision>>();
    std::shared_ptr<std::promise<PeerStartOutcome>> done_p = std::make_shared<std::promise<PeerStartOutcome>>();
    std::future<PeerStartDecision> dec_f = dec_p->get_future();
    std::future<PeerStartOutcome> done_f = done_p->get_future();

    PeerStartDecision wait_decision(std::chrono::seconds timeout = 10s)
    {
        CHECK(dec_f.wait_for(scaled_timeout(timeout)) == std::future_status::ready);
        return dec_f.get();
    }

    PeerStartOutcome wait_outcome(std::chrono::seconds timeout = 15s)
    {
        CHECK(done_f.wait_for(scaled_timeout(timeout)) == std::future_status::ready);
        return done_f.get();
    }
};

struct WatchHarness
{
    InProcessRegistry registry;
    RunPlan plan;
    StopRequests stops;
    RunControls controls;
    RunObservers observers;
    RecordingEvents events;
    RunContext ctx;
    RunOutcome outcome;
    RunOutput out;
    RunControl control;
    RunSamples samples;
    RunCanRecorder can_recorder;
    RunParticipants participants;
    RunNotes notes;
    RunScenario scenario;
    RunRecorder recorder;
    RunFaultSimulator fault_sim;
    RunStart start;
    RunWatch watch;
    std::unique_ptr<SimulationController> controller;
    std::unique_ptr<control_silkit::HubTransport> transport;
    std::mutex lines_mutex;
    std::vector<std::string> lines;

    WatchHarness(RunPlan planned, const std::filesystem::path& base, bool start_paused = true,
                 std::optional<int> stop_at_ms = std::nullopt) :
      plan(std::move(planned)),
      controls(stops),
      observers{[&] {
          RunObservers o;
          o.write_line = [this](std::string_view line) {
              const std::lock_guard lock(lines_mutex);
              lines.emplace_back(line);
          };
          return o;
      }()},
      ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()},
      outcome(planned_outcome(plan)),
      out(ctx),
      control(ctx, out),
      samples(
          [&] {
              std::vector<std::string> names;
              for (const auto& p : plan.config().participants)
              {
                  names.push_back(p.name);
              }
              return names;
          }(),
          TrafficPlan{}),
      participants(ctx, out, outcome, base),
      notes(ctx, participants),
      scenario(ctx, out, control, samples, can_recorder),
      recorder(ctx, control, samples, can_recorder),
      fault_sim(ctx, out),
      start(ctx, out, control, notes, scenario, recorder, can_recorder, samples, participants, fault_sim, outcome),
      watch(ctx, out, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim, outcome, {},
            control.shared_hub().get())
    {
        outcome.setup.registry_uri = registry.uri;
        participants.set_registry_uri(registry.uri);
        CHECK(out.open_logs(outcome));

        SimulationControllerOptions copts;
        copts.participant_name = std::string(config::kControllerName);
        copts.registry_uri = registry.uri;
        for (const auto& p : plan.config().participants)
        {
            if (p.enabled && p.required)
            {
                copts.required_participants.push_back(p.name);
            }
        }
        copts.time_control = TimeControlOptions{.step = 10ms, .start_paused = start_paused};
        if (stop_at_ms)
        {
            copts.stop_at = std::chrono::milliseconds(*stop_at_ms);
        }
        copts.autonomous_participants = true;
        controller = std::make_unique<SimulationController>(std::move(copts));
        transport = std::make_unique<control_silkit::HubTransport>(control.hub(), controller->runtime());
        samples.tap(control.hub(), 10ms, [this] { return controller->runtime().now(); }, false);
        controls.set_time_lock({});
        runner::detail::attach_controller(controls.time(), *controller, 10, std::nullopt);
    }

    WatchHarness(CheckReport chk, const std::filesystem::path& base, bool start_paused = true,
                 std::optional<int> stop_at_ms = std::nullopt,
                 std::optional<int> start_timeout_ms = std::nullopt,
                 std::optional<int> stop_timeout_ms = std::nullopt,
                 const std::filesystem::path& log_dir = {}) :
      WatchHarness(
          [&] {
              RunChoices choices;
              choices.stop_at_ms = stop_at_ms;
              choices.start_timeout_ms = start_timeout_ms.value_or(static_cast<int>(scaled_timeout(5s).count()));
              choices.stop_timeout_ms = stop_timeout_ms.value_or(static_cast<int>(scaled_timeout(5s).count()));
              choices.log_dir = log_dir;
              RunLimits limits;
              limits.poll = 20ms;
              RunPlan p = plan_run(chk, nullptr, base, choices, limits, /*control_server=*/true);
              p.autonomous_batch_start = true;
              return p;
          }(),
          base, start_paused, stop_at_ms)
    {
    }

    void start_initial_children_and_controller(std::vector<InProcessEcu*> ecus, std::string_view label = {})
    {
        CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
        for (InProcessEcu* e : ecus)
        {
            e->start_async();
        }
        controller->start(scaled_timeout(30s));
        for (InProcessEcu* e : ecus)
        {
            e->join_start();
        }
        std::vector<std::string> names;
        names.reserve(ecus.size());
        for (InProcessEcu* e : ecus)
        {
            names.push_back(e->runtime->name());
        }
        const control_silkit::HelloReport hellos = transport->wait_for_hellos(
            names, std::chrono::steady_clock::now() + scaled_timeout(30s));

        const auto link_state_text = [](control_silkit::LinkState state) -> const char* {
            switch (state)
            {
            case control_silkit::LinkState::Connected:
                return "Connected";
            case control_silkit::LinkState::VersionMismatch:
                return "VersionMismatch";
            case control_silkit::LinkState::Ended:
                return "Ended";
            }
            return "Unknown";
        };
        const auto fail_with_diag = [&](const InProcessEcu& ecu, const std::string& reason) {
            const std::string name = ecu.runtime->name();
            const auto link = transport->link(name);
            const PeerStatus peer = controller->runtime().peer_status(name);
            const std::string step_err = ecu.runtime->step_error();
            const auto ctrl_now_ns = controller->runtime().now().time_since_epoch().count();
            std::ostringstream os;
            os << "start_initial_children_and_controller";
            if (!label.empty())
            {
                os << " [" << label << "]";
            }
            os << " failed for '" << name << "': " << reason
               << "; runtime_state=" << SilKit::Services::Orchestration::to_string(ecu.runtime->state())
               << ", step_error='" << step_err << "'"
               << ", steps=" << ecu.steps.load(std::memory_order_relaxed)
               << ", peer_status="
               << (peer.state ? SilKit::Services::Orchestration::to_string(*peer.state) : std::string("none"))
               << ", controller_now_ns=" << ctrl_now_ns;
            if (link)
            {
                os << ", link={state=" << link_state_text(link->state) << ", ready=" << (link->ready ? "true" : "false")
                   << ", conn=" << link->connection_id << ", inc='" << link->incarnation << "'}";
            }
            else
            {
                os << ", link=none";
            }
            os << ", hellos={connected=" << hellos.connected.size() << ", missing=" << hellos.missing.size()
               << ", ended=" << hellos.ended.size() << ", mismatched=" << hellos.mismatched.size() << "}";
            throw vehicle_sil::unit::Failure(os.str());
        };

        for (InProcessEcu* e : ecus)
        {
            const std::string name = e->runtime->name();
            if (!e->runtime->step_error().empty())
            {
                fail_with_diag(*e, "participant reported non-empty step_error");
            }
            const auto link = transport->link(name);
            if (!link || link->state != control_silkit::LinkState::Connected || !link->ready)
            {
                fail_with_diag(*e, "control link did not become Connected && ready");
            }
            const auto slot = participants.find_participant_index(name);
            CHECK(slot.has_value());
            participants.record_startup_incarnation(*slot, link->incarnation);
            outcome.participants[*slot].startup_connection_id = link->connection_id;
            outcome.participants[*slot].control = ControlLink::Connected;
        }
        controls.set_phase(Phase::Running);
        RunControlsAccess::open_peer_op_intake(controls);
    }

    PendingPeerStart submit_start(PeerStartRequest req)
    {
        PendingPeerStart pending;
        req.on_decision = [p = pending.dec_p](const PeerStartDecision& d) { p->set_value(d); };
        req.on_complete = [p = pending.done_p](const PeerStartOutcome& o) { p->set_value(o); };
        CHECK(controls.request_peer_start(std::move(req)).accepted_for_watch);
        return pending;
    }

    PeerStartOutcome run_rejected_start(PeerStartRequest req, PeerStartRejection expected)
    {
        auto pending = submit_start(std::move(req));
        const PeerStartOutcome result = pending.wait_outcome(10s);
        CHECK(result.completion == PeerStartCompletion::Rejected);
        CHECK(!result.decision.accepted);
        CHECK(result.decision.rejection == expected);
        return result;
    }

    PeerStartOutcome start_in_process_late_join(std::string name, std::unique_ptr<InProcessEcu>& ecu_out,
                                                bool emit_samples = true, std::string_view ready_tag = {})
    {
        const std::size_t logs_before = [&] {
            const std::lock_guard lock(events.mutex);
            return events.logs.size();
        }();
        auto pending = submit_start({.participant = name});
        CHECK(pending.wait_decision().accepted);
        ecu_out = std::make_unique<InProcessEcu>(std::move(name), registry.uri, /*wait_for_controller=*/false, 10ms,
                                                 emit_samples);
        ecu_out->start_async();
        ecu_out->join_start();
        PeerStartOutcome result = pending.wait_outcome();
        if (!ready_tag.empty() && result.completion == PeerStartCompletion::Started)
        {
            CHECK(eventually([&] {
                const std::lock_guard lock(events.mutex);
                for (std::size_t i = logs_before; i < events.logs.size(); ++i)
                {
                    if (events.logs[i].find(ready_tag) != std::string::npos)
                    {
                        return true;
                    }
                }
                return false;
            }, 10s));
        }
        return result;
    }

    void note_late_maps()
    {
        control.note_late_maps(outcome, [this](std::size_t i, control::ConnectionId conn, std::string_view inc) {
            return participants.is_uncommitted_mid_run_peer(i, conn, inc);
        });
    }

    PeerStopOutcome stop_in_process_ecu(std::unique_ptr<InProcessEcu>& ecu, const std::string& name,
                                        control::ConnectionId conn_id, const std::string& inc)
    {
        auto dec_p = std::make_shared<std::promise<PeerStopDecision>>();
        auto done_p = std::make_shared<std::promise<PeerStopOutcome>>();
        auto dec_f = dec_p->get_future();
        auto done_f = done_p->get_future();
        PeerStopRequest req;
        req.participant = name;
        req.connection_id = conn_id;
        req.incarnation = inc;
        req.on_decision = [dec_p](const PeerStopDecision& d) { dec_p->set_value(d); };
        req.on_complete = [done_p](const PeerStopOutcome& o) { done_p->set_value(o); };
        CHECK(controls.request_peer_stop(std::move(req)).accepted_for_watch);
        CHECK(dec_f.wait_for(scaled_timeout(15s)) == std::future_status::ready);
        CHECK(dec_f.get().accepted);
        ecu->stop();
        ecu.reset();
        CHECK(done_f.wait_for(scaled_timeout(15s)) == std::future_status::ready);
        return done_f.get();
    }

    std::size_t started_event_count()
    {
        const std::lock_guard lock(events.mutex);
        return events.started.size();
    }

    void shutdown_children()
    {
        std::exception_ptr err;
        participants.end_children(/*ran=*/false, stops.count(), err);
        CHECK(!err);
    }

    ~WatchHarness()
    {
        samples.untap();
        controls.time().detach();
        transport.reset();
        controller.reset();
    }
};

struct WatchThreadGuard
{
    WatchHarness& h;
    RunWatch::Watched watched{};
    std::thread thread;
    // Run end_children() on the same thread that ran watch() so Linux PR_SET_PDEATHSIG(SIGKILL)
    // does not kill mid-run children spawned on this thread before end_children() reaps them.
    explicit WatchThreadGuard(WatchHarness& harness) :
      h(harness),
      thread([this] {
          watched = h.watch.watch(*h.controller, h.transport.get());
          h.shutdown_children();
      })
    {
    }
    void join()
    {
        if (thread.joinable())
        {
            thread.join();
        }
    }
    ~WatchThreadGuard()
    {
        if (thread.joinable())
        {
            h.stops.request(stop_source::kStopCommand);
            h.controls.publish();
            thread.join();
        }
    }
};

void finish_operator_stop_with_no_errors(WatchHarness& h, WatchThreadGuard& watch_guard)
{
    h.stops.request(stop_source::kStopCommand);
    h.controls.publish();
    watch_guard.join();
    h.outcome.end.simulation = SimulationEnd::Interrupted;
    h.outcome.end.interrupted_by = "stop command";
    h.outcome.end.interrupted_kind = StopKind::Operator;
}

void check_no_error_findings(const RunOutcome& outcome)
{
    for (const Finding& f : assess_run(outcome))
    {
        if (f.severity == Severity::Error)
        {
            std::fprintf(stderr, "unexpected error finding: %s: %s\n", f.code.c_str(), f.message.c_str());
        }
        CHECK(f.severity != Severity::Error);
    }
}

} // namespace

TEST_CASE(run_late_join_intake_validation_and_argument_exclusivity)
{
    // 1. participant_arguments rejects mutually exclusive autonomous flags and emits
    //    --autonomous-late-join strictly when requested for described participants.
    SimulationConfig cfg;
    ParticipantConfig p;
    p.name = "Aux";
    p.describe = true;
    p.command = {"aux_ecu"};
    cfg.participants.push_back(p);

    const auto batch_args =
        participant_arguments(cfg, p, "silkit://127.0.0.1:8500", false, false, 5000, 5000, 10000, true, false);
    CHECK(std::find(batch_args.begin(), batch_args.end(), ecu_executable::kAutonomousBatchStartArgument) !=
          batch_args.end());
    CHECK(std::find(batch_args.begin(), batch_args.end(), ecu_executable::kAutonomousLateJoinArgument) ==
          batch_args.end());

    const auto late_args =
        participant_arguments(cfg, p, "silkit://127.0.0.1:8500", false, false, 5000, 5000, 10000, false, true);
    CHECK(std::find(late_args.begin(), late_args.end(), ecu_executable::kAutonomousLateJoinArgument) !=
          late_args.end());
    CHECK(std::find(late_args.begin(), late_args.end(), ecu_executable::kAutonomousBatchStartArgument) ==
          late_args.end());

    CHECK(throws<std::invalid_argument>([&] {
        static_cast<void>(
            participant_arguments(cfg, p, "silkit://127.0.0.1:8500", false, false, 5000, 5000, 10000, true, true));
    }));

    // 2. RunControls::request_peer_start() intake validation & shared single-op Busy serialization
    //    with request_peer_stop().
    StopRequests stops;
    RunControls controls(stops);
    controls.set_time_lock({});

    // Empty participant name -> InvalidRequest.
    {
        PeerStartDecision seen_dec;
        PeerStartOutcome seen_out;
        PeerStartRequest req;
        req.on_decision = [&](const PeerStartDecision& d) { seen_dec = d; };
        req.on_complete = [&](const PeerStartOutcome& o) { seen_out = o; };
        const PeerStartIntake in = controls.request_peer_start(std::move(req));
        CHECK(!in.accepted_for_watch);
        CHECK(in.rejection == PeerStartRejection::InvalidRequest);
        CHECK(!seen_dec.accepted && seen_dec.rejection == PeerStartRejection::InvalidRequest);
        CHECK(seen_out.completion == PeerStartCompletion::Rejected);
    }

    // Not in Phase::Running -> NotRunning.
    {
        PeerStartRequest req;
        req.participant = "Aux";
        const PeerStartIntake in = controls.request_peer_start(std::move(req));
        CHECK(!in.accepted_for_watch);
        CHECK(in.rejection == PeerStartRejection::NotRunning);
    }

    // Attach controller, enter Running without opening intake -> UnsupportedRun.
    const InProcessRegistry reg;
    SimulationControllerOptions copts;
    copts.registry_uri = reg.uri;
    copts.required_participants = {"Base"};
    copts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    copts.autonomous_participants = true;
    SimulationController controller(copts);
    runner::detail::attach_controller(controls.time(), controller, 10, std::nullopt);
    controls.set_phase(Phase::Running);
    {
        PeerStartRequest req;
        req.participant = "Aux";
        const PeerStartIntake in = controls.request_peer_start(std::move(req));
        CHECK(!in.accepted_for_watch);
        CHECK(in.rejection == PeerStartRejection::UnsupportedRun);
    }

    // Open intake: Start accepted -> overlapping Start and overlapping Stop both get Busy.
    RunControlsAccess::open_peer_op_intake(controls);
    {
        PeerStartRequest start1;
        start1.participant = "Aux";
        CHECK(controls.request_peer_start(std::move(start1)).accepted_for_watch);
        CHECK(RunControlsAccess::has_pending_peer_start(controls));
        CHECK(RunControlsAccess::has_pending_peer_op(controls));

        PeerStartRequest start2;
        start2.participant = "Aux";
        const PeerStartIntake overlap_start = controls.request_peer_start(std::move(start2));
        CHECK(!overlap_start.accepted_for_watch);
        CHECK(overlap_start.rejection == PeerStartRejection::Busy);

        PeerStopRequest stop1;
        stop1.participant = "Base";
        stop1.connection_id = 1;
        const PeerStopIntake overlap_stop = controls.request_peer_stop(std::move(stop1));
        CHECK(!overlap_stop.accepted_for_watch);
        CHECK(overlap_stop.rejection == PeerStopRejection::Busy);

        // Take Start, still busy until finish_peer_op().
        const auto taken = RunControlsAccess::take_pending_peer_start(controls);
        CHECK(taken.has_value());
        CHECK(!RunControlsAccess::has_pending_peer_start(controls));

        PeerStopRequest stop2;
        stop2.participant = "Base";
        stop2.connection_id = 1;
        CHECK(controls.request_peer_stop(std::move(stop2)).rejection == PeerStopRejection::Busy);

        RunControlsAccess::finish_peer_op(controls);

        // Now Stop is accepted -> overlapping Start gets Busy.
        PeerStopRequest stop3;
        stop3.participant = "Base";
        stop3.connection_id = 1;
        CHECK(controls.request_peer_stop(std::move(stop3)).accepted_for_watch);

        PeerStartRequest start3;
        start3.participant = "Aux";
        CHECK(controls.request_peer_start(std::move(start3)).rejection == PeerStartRejection::Busy);

        const auto dropped = RunControlsAccess::close_peer_op_intake(controls);
        CHECK(dropped.stop.has_value());
        CHECK(!dropped.start.has_value());
    }
    controls.time().detach();
}

TEST_CASE(run_late_join_prespawn_rejections_spawn_zero_processes)
{
    const TempDir dir("vsil_late_join_reject_");
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    add_helper_slot(check, {.name = "Base", .command = helper_wait_stdin_cmd("base-ready")});
    add_helper_slot(check, {.name = "OldBin",
                            .command = helper_wait_stdin_cmd("old-ready"),
                            .enabled = false,
                            .required = false,
                            .with_late_join = false});
    add_helper_slot(check, {.name = "NoProbe",
                            .command = helper_wait_stdin_cmd("noprobe-ready"),
                            .enabled = false,
                            .required = false,
                            .with_probe = false});
    add_helper_slot(check, {.name = "Standby",
                            .command = helper_wait_stdin_cmd("standby-ready"),
                            .enabled = false,
                            .required = false});
    // Synthetic CheckReport with fewer check.participants entries than config.participants.
    check.config->participants.push_back(make_helper_config({.name = "ShortCheck",
                                                             .command = helper_wait_stdin_cmd("short-ready"),
                                                             .enabled = false,
                                                             .required = false}));

    WatchHarness h(check, dir.path, /*start_paused=*/false);
    InProcessEcu base("Base", h.registry.uri, /*wait_for_controller=*/true);
    h.start_initial_children_and_controller({&base});

    // Initial batch peer has FirstStepOrigin::Zero (expect_late_join NOT called for initial start).
    {
        const auto latest = h.control.hub().latest_of({"Base"});
        CHECK_EQ(latest.size(), std::size_t{1});
        CHECK(latest[0].first_step_origin == control::FirstStepOrigin::Zero);
    }

    WatchThreadGuard watch_guard(h);
    const std::size_t started_before = h.started_event_count();

    h.run_rejected_start({.participant = "Ghost"}, PeerStartRejection::UnknownParticipant);
    h.run_rejected_start({.participant = "Base"}, PeerStartRejection::AlreadyActive);
    h.run_rejected_start({.participant = "OldBin"}, PeerStartRejection::UnsupportedTarget);
    h.run_rejected_start({.participant = "NoProbe"}, PeerStartRejection::UnsupportedTarget);
    h.run_rejected_start({.participant = "ShortCheck"}, PeerStartRejection::UnsupportedTarget);
    {
        PeerStartRequest req;
        req.participant = "Standby";
        req.before_spawn = [] {
            PeerStartRevalidation r;
            r.ok = false;
            r.detail = "executable identity changed";
            r.findings.push_back(Finding{Severity::Error, "executable-changed", "changed on disk", 0, "Standby", ""});
            return r;
        };
        const PeerStartOutcome out = h.run_rejected_start(std::move(req), PeerStartRejection::RevalidationFailed);
        CHECK_EQ(out.decision.findings.size(), std::size_t{1});
        CHECK(out.decision.findings[0].code == "executable-changed");
    }

    // 6. Active external/lingering SIL Kit peer on inactive slot -> clear_disconnected_peer_status
    //    returns false -> AlreadyActive (0 spawns, no slot/log state mutation).
    {
        auto stray = std::make_unique<InProcessEcu>("Standby", h.registry.uri, /*wait_for_controller=*/false);
        stray->start_async();
        stray->join_start();
        CHECK(eventually([&] {
            h.controller->runtime().refresh_peer_statuses();
            return h.controller->runtime().peer_status("Standby").state ==
                   SilKit::Services::Orchestration::ParticipantState::Running;
        }, 15s));
        h.run_rejected_start({.participant = "Standby"}, PeerStartRejection::AlreadyActive);
        CHECK(!h.participants.is_slot_active(3));
        CHECK(h.outcome.participants[3].log.empty());
        stray->stop();
        stray.reset();
    }

    CHECK_EQ(h.started_event_count(), started_before);

    h.stops.request(stop_source::kStopCommand);
    h.controls.publish();
    watch_guard.join();
    base.stop();
}

TEST_CASE(run_late_join_standby_confirm_running_paused_and_zero_ecu_paused_and_restart_stale_stop)
{
    const TempDir dir("vsil_late_join_happy_");
    const std::filesystem::path log_dir = dir.path / "logs";

    const CheckReport check = make_base_standby_check(false, helper_wait_stdin_cmd("standby-ready", /*echo_args=*/true));
    WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt, std::nullopt, std::nullopt, log_dir);
    auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
    h.start_initial_children_and_controller({base.get()});

    const control::ConnectionId base_conn1 = h.outcome.participants[0].startup_connection_id;
    const std::string base_inc1 = std::string(h.participants.active_incarnation(0));
    CHECK(base_conn1 != 0);
    CHECK(!base_inc1.empty());
    CHECK(h.outcome.participants[1].log.empty()); // standby has no log until mid-run start

    WatchThreadGuard watch_guard(h);

    // 1. Start Standby while Base is Running (never pausing Base): confirms without seq == 1,
    //    opens unique log lazily, registers expect_late_join (FirstStepOrigin::Unknown), and
    //    passes --autonomous-late-join to child process.
    {
        std::unique_ptr<InProcessEcu> standby;
        const PeerStartOutcome out = h.start_in_process_late_join("Standby", standby);
        CHECK(out.completion == PeerStartCompletion::Started);
        CHECK(out.connection_id != 0);
        CHECK(!out.incarnation.empty());
        CHECK(h.participants.active_incarnation(1) == out.incarnation);
        CHECK(h.outcome.participants[1].enabled);
        CHECK(h.outcome.participants[1].control == ControlLink::Connected);
        CHECK(!h.outcome.participants[1].log.empty());

        const auto latest = h.control.hub().latest_of({"Base", "Standby"});
        CHECK_EQ(latest.size(), std::size_t{2});
        CHECK(latest[0].first_step_origin == control::FirstStepOrigin::Zero);
        CHECK(latest[1].first_step_origin == control::FirstStepOrigin::Unknown);

        CHECK(eventually([&] {
            return read_file_text(h.outcome.participants[1].log).find("--autonomous-late-join") != std::string::npos;
        }, 10s));

        CHECK(h.stop_in_process_ecu(standby, "Standby", out.connection_id, out.incarnation).completion ==
              PeerStopCompletion::Stopped);
    }

    // 2. Stop Base individually -> 0-ECU Paused! Preserve cumulative warning + startup_connection_id.
    h.outcome.participants[0].forced_individual_stop = true;
    CHECK(read_file_text(h.outcome.participants[0].log).find("base-ready") != std::string::npos);
    CHECK(h.stop_in_process_ecu(base, "Base", base_conn1, base_inc1).completion == PeerStopCompletion::Stopped);

    const auto paused_at = h.controller->wait_until_paused(scaled_timeout(15s));
    CHECK(paused_at.has_value());

    // 3. Restart Base mid-run WHILE 0-ECU PAUSED:
    //    Must confirm WITHOUT waiting for seq == 1 sample and WITHOUT forcing Resume!
    std::unique_ptr<InProcessEcu> base2;
    control::ConnectionId base_conn2 = 0;
    std::string base_inc2;
    {
        const PeerStartOutcome out = h.start_in_process_late_join("Base", base2, /*emit_samples=*/false);
        CHECK(out.completion == PeerStartCompletion::Started);
        CHECK(out.connection_id != 0 && out.connection_id != base_conn1);
        CHECK(!out.incarnation.empty() && out.incarnation != base_inc1);
        base_conn2 = out.connection_id;
        base_inc2 = out.incarnation;

        const TimeState ts = h.controller->time_state();
        CHECK(ts.paused);
        CHECK(ts.now == *paused_at);
        CHECK(h.control.hub().latest("Base") == nullptr);
        CHECK_EQ(h.outcome.participants[0].startup_connection_id, base_conn1);
        CHECK(h.outcome.participants[0].forced_individual_stop);
        CHECK(h.participants.active_incarnation(0) == base_inc2);
        CHECK(eventually([&] {
            const std::string text = read_file_text(h.outcome.participants[0].log);
            const auto first = text.find("base-ready");
            return first != std::string::npos && text.find("base-ready", first + 1) != std::string::npos;
        }, 10s));
    }

    // 4. Stale Stop targeting old generation -> ConnectionMismatch; new generation Stop succeeds.
    {
        auto stale_p = std::make_shared<std::promise<PeerStopOutcome>>();
        auto stale_f = stale_p->get_future();
        PeerStopRequest stale;
        stale.participant = "Base";
        stale.connection_id = base_conn1;
        stale.incarnation = base_inc1;
        stale.on_complete = [stale_p](const PeerStopOutcome& o) { stale_p->set_value(o); };
        CHECK(h.controls.request_peer_stop(std::move(stale)).accepted_for_watch);
        CHECK(stale_f.wait_for(scaled_timeout(10s)) == std::future_status::ready);
        const PeerStopOutcome stale_out = stale_f.get();
        CHECK(stale_out.completion == PeerStopCompletion::Rejected);
        CHECK(stale_out.decision.rejection == PeerStopRejection::ConnectionMismatch);
        CHECK(h.participants.is_slot_active(0));

        h.controller->run_until(*paused_at + 20ms);
        CHECK(h.controller->wait_until_paused(scaled_timeout(15s)) == std::optional(*paused_at + 20ms));
        CHECK(eventually([&] { return base2->steps.load() >= 1; }, 10s));

        CHECK(h.stop_in_process_ecu(base2, "Base", base_conn2, base_inc2).completion == PeerStopCompletion::Stopped);
    }

    h.stops.request(stop_source::kStopCommand);
    h.controls.publish();
    watch_guard.join();
}

TEST_CASE(run_late_join_local_failure_reap_early_exit_version_mismatch_timeout_and_retry_succeeds)
{
    // Part A: Early exit + VersionMismatch + retry succeed under generous normal start_timeout_ms.
    {
        const TempDir dir("vsil_late_join_fail_reap_a_");
        const CheckReport check = make_base_standby_check(true, helper_wait_stdin_cmd("standby-ready"));
        WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt,
                       static_cast<int>(scaled_timeout(10s).count()),
                       static_cast<int>(scaled_timeout(10s).count()));
        auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base.get()});
        WatchThreadGuard watch_guard(h);

        // 1. Early child exit (exit code 3) -> Failed, locally reaped, Base healthy.
        {
            PeerStartRequest req;
            req.participant = "Standby";
            ParticipantConfig early_cfg = check.config->participants[1];
            early_cfg.command = helper_immediate_exit_cmd(3);
            req.effective_participant = std::move(early_cfg);
            const PeerStartOutcome out = h.submit_start(std::move(req)).wait_outcome();
            CHECK(out.completion == PeerStartCompletion::Failed);
            CHECK(!out.reap_unconfirmed);
            CHECK(out.exit.has_value());
            CHECK_EQ(out.exit->code, 3);
            CHECK(!h.participants.is_slot_active(1));
            CHECK(!h.outcome.participants[1].enabled);
            CHECK(!h.outcome.participants[1].exit.has_value());
            CHECK(h.outcome.end.failed_participant.empty());
            CHECK(h.controller->runtime().state() == SilKit::Services::Orchestration::ParticipantState::Running);
        }

        // 2. VersionMismatch (wire v1 hello) -> ReapingFailed -> stops/reaps only Standby child.
        {
            PeerStartRequest req;
            req.participant = "Standby";
            ParticipantConfig stop_cfg = check.config->participants[1];
            stop_cfg.command = helper_wait_stdin_cmd("v1-child");
            req.effective_participant = std::move(stop_cfg);
            auto pending = h.submit_start(std::move(req));
            CHECK(pending.wait_decision().accepted);

            {
                auto bad_part = SilKit::CreateParticipant(
                    SilKit::Config::ParticipantConfigurationFromString(
                        vehicle_sil::default_participant_configuration(h.registry.uri)),
                    "Standby", h.registry.uri);
                auto* pub = bad_part->CreateDataPublisher(
                    "vehicle_sil.control.hello",
                    SilKit::Services::PubSub::PubSubSpec("vehicle_sil.control.hello",
                                                         "application/vnd.vehicle-sil.control"),
                    1);
                control::wire::Hello hello;
                hello.participant = "Standby";
                hello.session = 9999;
                control::wire::Bytes bytes;
                std::string why;
                CHECK(control::wire::encode_hello(hello, bytes, why));
                bytes[4] = static_cast<std::uint8_t>(control::wire::kVersion - 1);
                bytes.push_back(0x55);
                pub->Publish(SilKit::Util::Span<const std::uint8_t>(bytes.data(), bytes.size()));
                CHECK(eventually([&] {
                    const auto l = h.transport->link("Standby");
                    return l && l->state == control_silkit::LinkState::VersionMismatch;
                }, 15s));
            }

            const PeerStartOutcome out = pending.wait_outcome();
            CHECK(out.completion == PeerStartCompletion::Failed);
            CHECK(!out.reap_unconfirmed);
            CHECK(out.detail.find("version mismatch") != std::string::npos);
            CHECK(!h.participants.is_slot_active(1));
            CHECK(h.outcome.end.failed_participant.empty());
            CHECK(h.controller->runtime().state() == SilKit::Services::Orchestration::ParticipantState::Running);
        }

        // 3. Retry on the same Standby slot succeeds cleanly (including after prior VersionMismatch!).
        std::unique_ptr<InProcessEcu> standby_ok;
        {
            const PeerStartOutcome out = h.start_in_process_late_join("Standby", standby_ok, true, "standby-ready");
            CHECK(out.completion == PeerStartCompletion::Started);
            CHECK(out.connection_id != 0);
            CHECK(!out.incarnation.empty());
        }

        finish_operator_stop_with_no_errors(h, watch_guard);
        standby_ok->stop();
        base->stop();
        check_no_error_findings(h.outcome);
    }

    // Part B: Confirmation timeout (scoped short start_timeout_ms) -> ReapingFailed -> Failed,
    // surviving Base healthy.
    {
        const TempDir dir("vsil_late_join_fail_reap_b_");
        const CheckReport check = make_base_standby_check(true, helper_wait_stdin_cmd("standby-ready"));
        const int short_start_ms = static_cast<int>(scaled_timeout(400ms).count());
        WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt, short_start_ms,
                       static_cast<int>(scaled_timeout(10s).count()));
        auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base.get()});
        WatchThreadGuard watch_guard(h);

        PeerStartRequest req;
        req.participant = "Standby";
        ParticipantConfig hang_cfg = check.config->participants[1];
        hang_cfg.command = helper_wait_stdin_cmd("timeout-child");
        req.effective_participant = std::move(hang_cfg);
        const PeerStartOutcome out = h.submit_start(std::move(req)).wait_outcome();
        CHECK(out.completion == PeerStartCompletion::Failed);
        CHECK(!out.reap_unconfirmed);
        CHECK(out.detail.find("within") != std::string::npos);
        CHECK(!h.participants.is_slot_active(1));
        CHECK(h.outcome.end.failed_participant.empty());
        CHECK(h.controller->runtime().state() == SilKit::Services::Orchestration::ParticipantState::Running);

        finish_operator_stop_with_no_errors(h, watch_guard);
        base->stop();
        check_no_error_findings(h.outcome);
    }
}

TEST_CASE(run_late_join_global_stop_handover_and_preceding_required_fault)
{
    // 1. Whole-run Stop while Start is in WaitingConfirm -> HandedOver, child cleanly reaped.
    {
        const TempDir dir("vsil_late_join_race_1_");
        WatchHarness h(make_base_standby_check(false, helper_wait_stdin_cmd("standby-wait")), dir.path,
                       /*start_paused=*/false);
        InProcessEcu base("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({&base});

        WatchThreadGuard watch_guard(h);

        auto pending = h.submit_start({.participant = "Standby"});
        CHECK(pending.wait_decision().accepted);

        h.stops.request(stop_source::kStopCommand);
        h.controls.publish();

        CHECK(pending.wait_outcome().completion == PeerStartCompletion::HandedOver);

        watch_guard.join();
        base.stop();
        CHECK(!h.outcome.participants[1].reap_unconfirmed);
        CHECK(!h.outcome.participants[1].enabled);
    }

    // 2. Preceding required-ECU fault while Start is in WaitingConfirm -> HandedOver and
    //    preserves failed_participant == "Base".
    {
        const TempDir dir("vsil_late_join_race_2_");
        WatchHarness h(make_base_standby_check(false, helper_wait_stdin_cmd("standby-wait")), dir.path,
                       /*start_paused=*/false);
        auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base.get()});

        WatchThreadGuard watch_guard(h);

        auto pending = h.submit_start({.participant = "Standby"});
        CHECK(pending.wait_decision().accepted);

        base->stop();
        base.reset();

        CHECK(pending.wait_outcome().completion == PeerStartCompletion::HandedOver);

        watch_guard.join();
        CHECK(watch_guard.watched.result.end == WatchEnd::Failed);
        CHECK(h.outcome.end.failed_participant == "Base");
    }

    // 3. Preceding required-ECU fault observed before Start acceptance -> PrecedingFault
    //    (zero spawns, preserving failed_participant == "Base").
    {
        const TempDir dir("vsil_late_join_race_3_");
        WatchHarness h(make_base_standby_check(false, helper_wait_stdin_cmd("standby-never")), dir.path,
                       /*start_paused=*/false);
        auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base.get()});

        base->stop();
        base.reset();
        CHECK(eventually([&] {
            h.controller->runtime().refresh_peer_statuses();
            return h.controller->failed_participant() == std::optional<std::string>("Base");
        }, 15s));

        auto pending = h.submit_start({.participant = "Standby"});

        const RunWatch::Watched watched = h.watch.watch(*h.controller, h.transport.get());
        CHECK(watched.result.end == WatchEnd::Failed);
        CHECK(h.outcome.end.failed_participant == "Base");
        const PeerStartOutcome out = pending.wait_outcome(10s);
        CHECK(out.completion == PeerStartCompletion::Rejected);
        CHECK(out.decision.rejection == PeerStartRejection::PrecedingFault);
        CHECK(!h.participants.is_slot_active(1));
        h.shutdown_children();
    }
}

TEST_CASE(run_late_join_individual_initial_run_retains_fixed_config_standby_and_rejects_undefined_alias)
{
    const TempDir dir("vsil_late_join_indiv_init_");

    const HelperParticipantSpec spec_a{
        .name = "A",
        .command = helper_wait_stdin_cmd("a-ready"),
        .enabled = true,
        .required = true,
    };
    const HelperParticipantSpec spec_b{
        .name = "B",
        .command = helper_wait_stdin_cmd("b-ready"),
        .enabled = true,
        .required = true,
    };

    SimulationConfig fixed_cfg;
    fixed_cfg.participants.push_back(make_helper_config(spec_a));
    fixed_cfg.participants.push_back(make_helper_config(spec_b));

    IndividualInitialStartInput init_input;
    init_input.file = "sim.yaml";
    init_input.fixed_config = fixed_cfg;
    init_input.participant_base = dir.path;
    init_input.effective_participant = fixed_cfg.participants[0];
    init_input.result = make_helper_result(spec_a);
    init_input.working_directory = process::utf8_from_path(dir.path);
    init_input.initial_timing.time_step_ms = 10;

    RunChoices choices;
    choices.start_timeout_ms = static_cast<int>(scaled_timeout(5s).count());
    choices.stop_timeout_ms = static_cast<int>(scaled_timeout(5s).count());
    RunLimits limits;
    limits.poll = 20ms;

    RunPlan plan = plan_individual_initial_run(std::move(init_input), choices, limits, /*control_server=*/true);
    CHECK(plan.individual_initial_start);
    CHECK(plan.autonomous_batch_start);
    CHECK_EQ(plan.run_fixed_config().participants.size(), std::size_t{2});
    CHECK_EQ(plan.config().participants.size(), std::size_t{2});
    CHECK(plan.config().participants[0].name == "A" && plan.config().participants[0].enabled);
    CHECK(plan.config().participants[1].name == "B" && !plan.config().participants[1].enabled);
    CHECK(plan.check.participants[1].status == ParticipantStatus::Disabled);
    CHECK(!plan.check.participants[1].ecu.has_value());

    WatchHarness h(std::move(plan), dir.path, /*start_paused=*/false);
    auto ecu_a = std::make_unique<InProcessEcu>("A", h.registry.uri, /*wait_for_controller=*/true);
    h.start_initial_children_and_controller({ecu_a.get()});
    CHECK(h.participants.is_slot_active(0));
    CHECK(!h.participants.is_slot_active(1));

    const control::ConnectionId a_conn1 = h.outcome.participants[0].startup_connection_id;
    const std::string a_inc1 = std::string(h.participants.active_incarnation(0));
    CHECK(a_conn1 != 0);
    CHECK(!a_inc1.empty());

    WatchThreadGuard watch_guard(h);
    const std::size_t started_before = h.started_event_count();

    // 1. Undefined alias C (not present in fixed_config) must reject with UnknownParticipant, 0 spawns.
    {
        PeerStartRequest req_c;
        req_c.participant = "C";
        const PeerStartOutcome out_c = h.run_rejected_start(std::move(req_c), PeerStartRejection::UnknownParticipant);
        CHECK(out_c.decision.detail.find("not a defined slot") != std::string::npos);
        CHECK_EQ(h.started_event_count(), started_before);
        CHECK(h.participants.is_slot_active(0));
        CHECK(!h.participants.is_slot_active(1));
    }

    // 2. Unprobed standby B without a prepared ParticipantResult rejects with UnsupportedTarget (0 spawns).
    {
        PeerStartRequest req_b_unprobed;
        req_b_unprobed.participant = "B";
        const PeerStartOutcome out_unprobed =
            h.run_rejected_start(std::move(req_b_unprobed), PeerStartRejection::UnsupportedTarget);
        CHECK_EQ(h.started_event_count(), started_before);
        CHECK(!h.participants.is_slot_active(1));
    }

    // 3. Defined standby B with prepared ParticipantResult starts mid-run while A keeps running,
    //    starts with FirstStepOrigin::Unknown (no 0-origin first_step before sample) and observes real first_step.
    std::unique_ptr<InProcessEcu> ecu_b;
    PeerStartOutcome out_b;
    {
        PeerStartRequest req_b;
        req_b.participant = "B";
        req_b.effective_participant = fixed_cfg.participants[1];
        req_b.result = make_helper_result(spec_b);
        auto pending_b = h.submit_start(std::move(req_b));
        CHECK(pending_b.wait_decision().accepted);
        ecu_b = std::make_unique<InProcessEcu>("B", h.registry.uri, /*wait_for_controller=*/false, 10ms,
                                               /*emit_samples=*/true);
        ecu_b->start_async();
        ecu_b->join_start();
        out_b = pending_b.wait_outcome();
        CHECK(out_b.completion == PeerStartCompletion::Started);
        CHECK(out_b.connection_id != 0 && !out_b.incarnation.empty());
        CHECK(h.participants.is_slot_active(1));
    }

    // Duplicate start of active B rejects with AlreadyActive (0 extra spawns).
    {
        const std::size_t started_with_b = h.started_event_count();
        PeerStartRequest dup_b;
        dup_b.participant = "B";
        dup_b.effective_participant = fixed_cfg.participants[1];
        dup_b.result = make_helper_result(spec_b);
        static_cast<void>(h.run_rejected_start(std::move(dup_b), PeerStartRejection::AlreadyActive));
        CHECK_EQ(h.started_event_count(), started_with_b);
    }

    // Running A keeps advancing normally alongside B.
    const int steps_a_before = ecu_a->steps.load();
    CHECK(eventually([&] { return ecu_a->steps.load() > steps_a_before && ecu_b->steps.load() >= 1; }, 10s));

    // Stop B individually -> A keeps stepping; then stop A -> 0-ECU pause -> same-name restart A.
    CHECK(h.stop_in_process_ecu(ecu_b, "B", out_b.connection_id, out_b.incarnation).completion ==
          PeerStopCompletion::Stopped);
    CHECK(!h.participants.is_slot_active(1));
    CHECK(h.stop_in_process_ecu(ecu_a, "A", a_conn1, a_inc1).completion == PeerStopCompletion::Stopped);
    const auto paused_at = h.controller->wait_until_paused(scaled_timeout(15s));
    CHECK(paused_at.has_value());

    std::unique_ptr<InProcessEcu> ecu_a2;
    const PeerStartOutcome out_a2 = h.start_in_process_late_join("A", ecu_a2, true, "a-ready");
    CHECK(out_a2.completion == PeerStartCompletion::Started);
    CHECK(out_a2.connection_id != 0 && out_a2.connection_id != a_conn1);
    CHECK(!out_a2.incarnation.empty() && out_a2.incarnation != a_inc1);

    h.controller->run_until(*paused_at + 20ms);
    CHECK(h.controller->wait_until_paused(scaled_timeout(15s)) == std::optional(*paused_at + 20ms));
    CHECK(eventually([&] { return ecu_a2->steps.load() >= 1; }, 10s));

    finish_operator_stop_with_no_errors(h, watch_guard);
    ecu_a2->stop();
    check_no_error_findings(h.outcome);
}

namespace {

void terminate_helper_process(long pid, [[maybe_unused]] unsigned code = 7)
{
    CHECK(pid > 0);
#ifdef _WIN32
    HANDLE h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, static_cast<DWORD>(pid));
    CHECK(h != nullptr);
    CHECK(TerminateProcess(h, code) != 0);
    CHECK(WaitForSingleObject(h, static_cast<DWORD>(scaled_timeout(30s).count())) == WAIT_OBJECT_0);
    CloseHandle(h);
#else
    CHECK(::kill(static_cast<pid_t>(pid), SIGTERM) == 0);
    CHECK(eventually(
        [pid] {
            std::ifstream stat("/proc/" + std::to_string(pid) + "/stat");
            if (!stat.is_open())
            {
                return ::kill(static_cast<pid_t>(pid), 0) != 0;
            }
            std::string content;
            std::getline(stat, content);
            const std::size_t rparen = content.rfind(')');
            return rparen != std::string::npos && rparen + 2 < content.size() && content[rparen + 2] == 'Z';
        },
        30s));
#endif
}

void wait_helper_exit_before_release(long pid)
{
    CHECK(pid > 0);
#ifdef _WIN32
    CHECK(eventually([pid] { return !vehicle_sil::test::process_alive(pid); }, 15s));
#else
    // On POSIX, kill(pid, 0) still succeeds while an exited child remains a zombie; waiting for
    // ESRCH confirms RunWatch's proc.poll() has already reaped the child and entered
    // ReapingFailed before HeldUnconfirmedPeer::stop() completes communication ready.
    CHECK(eventually(
        [pid] {
            errno = 0;
            return ::kill(static_cast<pid_t>(pid), 0) != 0 && errno == ESRCH;
        },
        15s));
#endif
}

struct HeldUnconfirmedPeer
{
    std::atomic<bool> comm_ready{false};
    std::unique_ptr<ParticipantRuntime> runtime;
    std::unique_ptr<control::Agent> agent;
    std::unique_ptr<control_silkit::AgentTransport> transport;
    std::thread starter;

    HeldUnconfirmedPeer(std::string name, const std::string& registry_uri)
    {
        ParticipantRuntimeOptions opts;
        opts.participant_name = std::move(name);
        opts.registry_uri = registry_uri;
        opts.lifecycle_mode = LifecycleMode::Autonomous;
        opts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        runtime = std::make_unique<ParticipantRuntime>(std::move(opts));
        agent = std::make_unique<control::Agent>();
        agent->output("v", [] { return std::int64_t{42}; });
        agent->complete_schema();
        runtime->set_step_handler([](SimTime, SimDuration) {});
        runtime->set_communication_ready_handler_async([this] { comm_ready.store(true, std::memory_order_release); });
        control_silkit::AgentTransportOptions tx_opts;
        tx_opts.step = 10ms;
        transport = std::make_unique<control_silkit::AgentTransport>(*agent, *runtime, tx_opts);
        starter = std::thread([this] {
            try
            {
                runtime->start(scaled_timeout(30s));
            }
            catch (...)
            {
            }
        });
    }

    void stop() noexcept
    {
        if (runtime)
        {
            try
            {
                static_cast<void>(runtime->complete_communication_ready());
            }
            catch (...)
            {
            }
        }
        if (starter.joinable())
        {
            starter.join();
        }
        if (runtime)
        {
            try
            {
                runtime->stop("test cleanup");
            }
            catch (...)
            {
            }
        }
        transport.reset();
        agent.reset();
        runtime.reset();
    }

    ~HeldUnconfirmedPeer() noexcept { stop(); }
};

std::vector<std::string> helper_pid_wait_stdin_cmd(const std::filesystem::path& pid_file, std::string tag,
                                                   int stop_code = 7)
{
    return {VEHICLE_SIL_PROCESS_HELPER,
            "--pid-file",
            process::utf8_from_path(pid_file),
            "--on-stop",
            std::to_string(stop_code),
            "--out",
            std::move(tag) + "\n",
            "--read-stdin",
            "--exit",
            std::to_string(stop_code)};
}

} // namespace

TEST_CASE(run_late_join_throw_safety_gate_abandon_callbacks_and_run_rollback)
{
    // 1. Throwing RunEvents::participant_started while the spawned child writes >64 lines
    //    must abandon the ChildOutputGate (preventing deadlock in end_children()), deliver
    //    on_decision (accepted) and on_complete (HandedOver), and release peer_op_busy_.
    {
        const TempDir dir("vsil_late_join_throw_started_");
        const std::filesystem::path burst_marker = dir.path / "burst_done.pid";
        std::string burst;
        for (int i = 0; i < 80; ++i)
        {
            burst += "line-" + std::to_string(i) + "\n";
        }
        const std::vector<std::string> burst_cmd = {
            VEHICLE_SIL_PROCESS_HELPER,
            "--on-stop",
            "0",
            "--out",
            burst,
            "--close-output",
            "--pid-file",
            process::utf8_from_path(burst_marker),
            "--read-stdin",
            "--exit",
            "0",
        };
        WatchHarness h(make_base_standby_check(/*standby_required=*/false, burst_cmd), dir.path,
                       /*start_paused=*/false);
        auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base.get()});

        {
            const std::lock_guard lock(h.events.mutex);
            h.events.on_participant_started_hook = [burst_marker](const std::string& name) {
                if (name == "Standby")
                {
                    // Synchronize until the child has written all 80 lines (> kMaxBufferedLines)
                    // and closed stdout before injecting the throw.
                    CHECK(vehicle_sil::test::read_pid(process::utf8_from_path(burst_marker), 20s) > 0);
                    throw std::runtime_error("injected participant_started failure");
                }
            };
        }

        auto pending = h.submit_start({.participant = "Standby"});

        std::string caught;
        try
        {
            static_cast<void>(h.watch.watch(*h.controller, h.transport.get()));
        }
        catch (const std::runtime_error& e)
        {
            caught = e.what();
        }
        CHECK(caught == "injected participant_started failure");

        const PeerStartDecision dec = pending.wait_decision(10s);
        CHECK(dec.accepted);
        const PeerStartOutcome outcome = pending.wait_outcome(10s);
        CHECK(outcome.completion == PeerStartCompletion::HandedOver);

        // end_children() must complete promptly without deadlocking on the buffered gate.
        h.shutdown_children();
        CHECK(!h.outcome.participants[1].reap_unconfirmed);
        base->stop();

        // peer_op_busy_ must be released (re-opening intake accepts a request rather than Busy).
        RunControlsAccess::open_peer_op_intake(h.controls);
        PeerStartRequest probe;
        probe.participant = "Standby";
        const PeerStartIntake intake = h.controls.request_peer_start(std::move(probe));
        CHECK(intake.accepted_for_watch);
        CHECK(intake.rejection == PeerStartRejection::None);
        std::exception_ptr close_err;
        h.watch.close_peer_ops(close_err);
        CHECK(!close_err);
    }

    // 2. Throwing before_spawn() (mode 0) and throwing out_.say() (mode 1) on a previously-stopped
    //    slot must propagate the exception, deliver rejection callbacks, release peer_op_busy_,
    //    preserve prior ParticipantRun state, and clean up any staged --initial-inputs file.
    for (int mode = 0; mode < 2; ++mode)
    {
        const TempDir dir(mode == 0 ? "vsil_late_join_throw_reval_" : "vsil_late_join_throw_say_");
        CheckReport check = make_base_standby_check(/*standby_required=*/false, helper_wait_stdin_cmd("standby-ready"));
        check.participants[0].ecu->description.features.emplace_back(ecu_executable::kFeatureInitialInputs);
        WatchHarness h(std::move(check), dir.path, /*start_paused=*/false);
        auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base.get()});

        const control::ConnectionId base_conn = h.outcome.participants[0].startup_connection_id;
        const std::string base_inc = std::string(h.participants.active_incarnation(0));

        std::exception_ptr watch_err;
        struct CatchingWatchGuard
        {
            WatchHarness& h;
            std::exception_ptr& err;
            std::thread thread;
            CatchingWatchGuard(WatchHarness& harness, std::exception_ptr& err_out) :
              h(harness),
              err(err_out),
              thread([this] {
                  try
                  {
                      static_cast<void>(h.watch.watch(*h.controller, h.transport.get()));
                  }
                  catch (...)
                  {
                      err = std::current_exception();
                  }
                  h.shutdown_children();
              })
            {
            }
            void join()
            {
                if (thread.joinable())
                {
                    thread.join();
                }
            }
            ~CatchingWatchGuard()
            {
                if (thread.joinable())
                {
                    h.stops.request(stop_source::kStopCommand);
                    h.controls.publish();
                    thread.join();
                }
            }
        } watch_guard(h, watch_err);

        CHECK(h.stop_in_process_ecu(base, "Base", base_conn, base_inc).completion == PeerStopCompletion::Stopped);
        CHECK(h.controller->wait_until_paused(scaled_timeout(15s)).has_value());
        CHECK(h.outcome.participants[0].ending == Ending::Stopped);
        CHECK(h.outcome.participants[0].stopped_cooperatively);
        CHECK(h.outcome.participants[0].exit.has_value());
        CHECK_EQ(h.outcome.participants[0].exit->code, 0);

        PeerStartRequest req;
        req.participant = "Base";
        if (mode == 0)
        {
            req.before_spawn = []() -> PeerStartRevalidation {
                throw std::runtime_error("injected before_spawn failure");
            };
        }
        else
        {
            control::Write w;
            w.name = "v";
            w.value = std::int64_t{7};
            req.initial_inputs.push_back(w);
            control::VariableInfo var;
            var.name = "v";
            var.type = control::ValueType::Integer;
            var.causality = control::Causality::Input;
            req.mapped_variables = control::MappedSchema::make({std::move(var)}, {});
            const std::lock_guard lock(h.events.mutex);
            h.events.on_log_hook = [](const std::string&, const std::string& text) {
                if (text.find("starting Base (mid-run)") != std::string::npos)
                {
                    throw std::runtime_error("injected say failure");
                }
            };
        }

        auto pending = h.submit_start(std::move(req));
        watch_guard.join();

        CHECK(watch_err != nullptr);
        std::string caught;
        try
        {
            std::rethrow_exception(watch_err);
        }
        catch (const std::runtime_error& e)
        {
            caught = e.what();
        }
        CHECK(caught == (mode == 0 ? "injected before_spawn failure" : "injected say failure"));

        const PeerStartDecision dec = pending.wait_decision(10s);
        CHECK(!dec.accepted);
        const PeerStartOutcome result = pending.wait_outcome(10s);
        CHECK(result.completion == PeerStartCompletion::Rejected);

        // Prior ParticipantRun state must remain intact (not wiped to NotStarted/false).
        CHECK(h.outcome.participants[0].ending == Ending::Stopped);
        CHECK(h.outcome.participants[0].stopped_cooperatively);
        CHECK(h.outcome.participants[0].exit.has_value());
        CHECK_EQ(h.outcome.participants[0].exit->code, 0);
        CHECK(!h.participants.is_slot_active(0));

        // Staged --initial-inputs file must have been cleaned up on unwind.
        h.participants.finalize_initial_input_cleanup();
        CHECK(!h.outcome.participants[0].initial_inputs_cleanup_unconfirmed);

        // peer_op_busy_ must have been released (re-opening intake accepts, not Busy).
        RunControlsAccess::open_peer_op_intake(h.controls);
        PeerStartRequest followup;
        followup.participant = "Standby";
        const PeerStartIntake intake = h.controls.request_peer_start(std::move(followup));
        CHECK(intake.accepted_for_watch);
        CHECK(intake.rejection == PeerStartRejection::None);
        std::exception_ptr close_err;
        h.watch.close_peer_ops(close_err);
        CHECK(!close_err);
    }
}

TEST_CASE(run_late_join_sole_optional_exit_during_unconfirmed_start)
{
    // Subcase A: sole optional ECU exits abnormally and is reaped while a mid-run start is
    // unconfirmed; when the mid-run start then fails and is locally reaped, watch() must close
    // promptly with for_optional_exit == true instead of spinning with 0 ECUs.
    {
        const TempDir dir("vsil_late_join_sole_opt_fail_");
        const std::filesystem::path opt_pid_file = dir.path / "opt.pid";
        const std::filesystem::path standby_pid_file = dir.path / "standby.pid";

        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        add_helper_slot(check, HelperParticipantSpec{
                                   .name = "Base",
                                   .command = helper_wait_stdin_cmd("base-ready"),
                                   .enabled = true,
                                   .required = true,
                               });
        add_helper_slot(check, HelperParticipantSpec{
                                   .name = "Opt",
                                   .command = helper_pid_wait_stdin_cmd(opt_pid_file, "opt-ready", 7),
                                   .enabled = true,
                                   .required = false,
                               });
        add_helper_slot(check, HelperParticipantSpec{
                                   .name = "Standby",
                                   .command = helper_pid_wait_stdin_cmd(standby_pid_file, "standby-ready", 5),
                                   .enabled = false,
                                   .required = false,
                               });

        WatchHarness h(check, dir.path, /*start_paused=*/true, std::nullopt,
                       static_cast<int>(scaled_timeout(15s).count()),
                       static_cast<int>(scaled_timeout(15s).count()));
        auto base_ecu = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        auto opt_ecu = std::make_unique<InProcessEcu>("Opt", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base_ecu.get(), opt_ecu.get()}, "sole_opt_fail");
        CHECK(h.controller->wait_until_paused(scaled_timeout(15s)) == std::optional<SimTime>(SimTime{}));
        h.controller->resume();
        const control::ConnectionId base_conn = h.outcome.participants[0].startup_connection_id;
        const std::string base_inc = std::string(h.participants.active_incarnation(0));
        const long opt_pid = vehicle_sil::test::read_pid(process::utf8_from_path(opt_pid_file), 20s);

        WatchThreadGuard watch_guard(h);

        // Stop required Base first so optional Opt becomes the sole surviving virtual ECU.
        CHECK(h.stop_in_process_ecu(base_ecu, "Base", base_conn, base_inc).completion == PeerStopCompletion::Stopped);

        // Start Standby mid-run and hold it unconfirmed (never connect a SIL Kit Standby peer).
        auto pending = h.submit_start({.participant = "Standby"});
        CHECK(pending.wait_decision(10s).accepted);
        const long standby_pid = vehicle_sil::test::read_pid(process::utf8_from_path(standby_pid_file), 20s);

        // Kill sole optional ECU while Standby is unconfirmed -> Opt reaps while Standby waits.
        const int findings_before = h.events.findings_published.load(std::memory_order_acquire);
        opt_ecu->stop();
        opt_ecu.reset();
        terminate_helper_process(opt_pid, 7);
        CHECK(eventually(
            [&] { return h.events.findings_published.load(std::memory_order_acquire) > findings_before; }, 15s));
        CHECK(pending.done_f.wait_for(0ms) == std::future_status::timeout);

        // Now fail Standby's unconfirmed child -> local reap completes -> 0-ECU run closes cleanly.
        terminate_helper_process(standby_pid, 5);
        const PeerStartOutcome start_out = pending.wait_outcome(15s);
        CHECK(start_out.completion == PeerStartCompletion::Failed);

        watch_guard.join();
        CHECK(watch_guard.watched.for_optional_exit);
        static_cast<void>(h.watch.settle(*h.controller, watch_guard.watched));
        CHECK(h.outcome.end.simulation == SimulationEnd::Ended);
        CHECK(h.outcome.end.ended_without_virtual_ecus);
    }

    // Subcase B: sole optional ECU exits abnormally and is reaped while a mid-run start is
    // unconfirmed; when the mid-run start COMMITS, close_on_sole_optional_exit_ must be cleared
    // so the simulation stays alive and a later intentional individual stop enters 0-ECU Pause.
    {
        const TempDir dir("vsil_late_join_sole_opt_commit_");
        const std::filesystem::path opt_pid_file = dir.path / "opt.pid";

        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        add_helper_slot(check, HelperParticipantSpec{
                                   .name = "Base",
                                   .command = helper_wait_stdin_cmd("base-ready"),
                                   .enabled = true,
                                   .required = true,
                               });
        add_helper_slot(check, HelperParticipantSpec{
                                   .name = "Opt",
                                   .command = helper_pid_wait_stdin_cmd(opt_pid_file, "opt-ready", 7),
                                   .enabled = true,
                                   .required = false,
                               });
        add_helper_slot(check, HelperParticipantSpec{
                                   .name = "Standby",
                                   .command = helper_wait_stdin_cmd("standby-ready"),
                                   .enabled = false,
                                   .required = false,
                               });

        WatchHarness h(check, dir.path, /*start_paused=*/true, std::nullopt,
                       static_cast<int>(scaled_timeout(15s).count()),
                       static_cast<int>(scaled_timeout(15s).count()));
        auto base_ecu = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        auto opt_ecu = std::make_unique<InProcessEcu>("Opt", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base_ecu.get(), opt_ecu.get()}, "sole_opt_commit");
        CHECK(h.controller->wait_until_paused(scaled_timeout(15s)) == std::optional<SimTime>(SimTime{}));
        h.controller->resume();
        const control::ConnectionId base_conn = h.outcome.participants[0].startup_connection_id;
        const std::string base_inc = std::string(h.participants.active_incarnation(0));
        const long opt_pid = vehicle_sil::test::read_pid(process::utf8_from_path(opt_pid_file), 20s);

        WatchThreadGuard watch_guard(h);

        CHECK(h.stop_in_process_ecu(base_ecu, "Base", base_conn, base_inc).completion == PeerStopCompletion::Stopped);

        auto pending = h.submit_start({.participant = "Standby"});
        CHECK(pending.wait_decision(10s).accepted);

        const int findings_before = h.events.findings_published.load(std::memory_order_acquire);
        opt_ecu->stop();
        opt_ecu.reset();
        terminate_helper_process(opt_pid, 7);
        CHECK(eventually(
            [&] { return h.events.findings_published.load(std::memory_order_acquire) > findings_before; }, 15s));
        CHECK(pending.done_f.wait_for(0ms) == std::future_status::timeout);

        // Now bring Standby online so the mid-run start commits.
        auto standby = std::make_unique<InProcessEcu>("Standby", h.registry.uri, /*wait_for_controller=*/false);
        standby->start_async();
        standby->join_start();
        const PeerStartOutcome start_out = pending.wait_outcome(15s);
        CHECK(start_out.completion == PeerStartCompletion::Started);
        CHECK(eventually([&] { return standby->steps.load() >= 2; }, 15s));

        // Stopping Standby intentionally must pause for 0 ECUs rather than closing the run,
        // proving close_on_sole_optional_exit_ was cleared on mid-run start commit.
        CHECK(h.stop_in_process_ecu(standby, "Standby", start_out.connection_id, start_out.incarnation).completion ==
              PeerStopCompletion::Stopped);
        CHECK(h.controller->wait_until_paused(scaled_timeout(15s)).has_value());

        h.stops.request(stop_source::kStopCommand);
        h.controls.publish();
        watch_guard.join();
        CHECK(!h.participants.should_close_for_optional_exit());
        CHECK(!watch_guard.watched.for_optional_exit);
    }
}

TEST_CASE(run_late_join_failed_start_note_late_maps_and_stopped_slot_rollback)
{
    const TempDir dir("vsil_late_join_note_late_maps_");
    const std::filesystem::path standby_pid_file = dir.path / "standby.pid";
    const std::filesystem::path restart_pid_file = dir.path / "restart.pid";

    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    add_helper_slot(check, HelperParticipantSpec{
                               .name = "Base",
                               .command = helper_wait_stdin_cmd("base-ready"),
                               .enabled = true,
                               .required = true,
                           });
    add_helper_slot(check, HelperParticipantSpec{
                               .name = "Standby",
                               .command = helper_pid_wait_stdin_cmd(standby_pid_file, "standby-bad-map", 3),
                               .enabled = false,
                               .required = false,
                           });
    check.config->participants[1].variables.push_back(control::VariableMapping{
        .name = "bad_standby_alias",
        .from = "nonexistent_var",
    });
    add_helper_slot(check, HelperParticipantSpec{
                               .name = "LateEnabled",
                               .command = helper_wait_stdin_cmd("late-enabled-ready"),
                               .enabled = true,
                               .required = false,
                           });
    check.config->participants[2].variables.push_back(control::VariableMapping{
        .name = "bad_enabled_alias",
        .from = "nonexistent_var",
    });

    WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt,
                   static_cast<int>(scaled_timeout(15s).count()),
                   static_cast<int>(scaled_timeout(15s).count()));
    auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
    h.start_initial_children_and_controller({base.get()});
    const control::ConnectionId base_conn = h.outcome.participants[0].startup_connection_id;
    const std::string base_inc = std::string(h.participants.active_incarnation(0));

    WatchThreadGuard watch_guard(h);

    // 1. Standby (enabled: false) mid-run start connects to Hub with variable_map_problems,
    //    never reaches Running, and fails early -> locally reaped.
    {
        auto pending = h.submit_start({.participant = "Standby"});
        CHECK(pending.wait_decision(10s).accepted);
        const long standby_pid = vehicle_sil::test::read_pid(process::utf8_from_path(standby_pid_file), 20s);

        {
            HeldUnconfirmedPeer held_standby("Standby", h.registry.uri);
            CHECK(eventually([&] { return held_standby.comm_ready.load(std::memory_order_acquire); }, 15s));
            CHECK(eventually([&] {
                for (const control::PeerInfo& p : h.control.hub().peers())
                {
                    if (p.participant == "Standby" && !p.map_problems.empty())
                    {
                        return true;
                    }
                }
                return false;
            }, 15s));
            terminate_helper_process(standby_pid, 3);
            wait_helper_exit_before_release(standby_pid);
            held_standby.stop();
        }
        const PeerStartOutcome start_out = pending.wait_outcome(15s);
        CHECK(start_out.completion == PeerStartCompletion::Failed);
        CHECK(!start_out.reap_unconfirmed);
    }

    // 2. Stop Base cooperatively (enabled: true, Ending::Stopped, stopped_cooperatively == true,
    //    exit == 0), then fail a mid-run restart of Base that connects to Hub with a broken
    //    variable map -> locally reaped. Verify both ParticipantRun rollback AND zero map leak.
    CHECK(h.stop_in_process_ecu(base, "Base", base_conn, base_inc).completion == PeerStopCompletion::Stopped);

    {
        PeerStartRequest restart_req;
        restart_req.participant = "Base";
        ParticipantConfig bad_base = check.config->participants[0];
        bad_base.command = helper_pid_wait_stdin_cmd(restart_pid_file, "base-bad-map", 4);
        bad_base.variables.push_back(control::VariableMapping{
            .name = "bad_restart_alias",
            .from = "nonexistent_var",
        });
        restart_req.effective_participant = std::move(bad_base);

        auto pending = h.submit_start(std::move(restart_req));
        CHECK(pending.wait_decision(10s).accepted);
        const long restart_pid = vehicle_sil::test::read_pid(process::utf8_from_path(restart_pid_file), 20s);

        {
            HeldUnconfirmedPeer held_base("Base", h.registry.uri);
            CHECK(eventually([&] { return held_base.comm_ready.load(std::memory_order_acquire); }, 15s));
            CHECK(eventually([&] {
                for (const control::PeerInfo& p : h.control.hub().peers())
                {
                    if (p.participant == "Base" && p.connection_id != base_conn && !p.map_problems.empty())
                    {
                        return true;
                    }
                }
                return false;
            }, 15s));
            terminate_helper_process(restart_pid, 4);
            wait_helper_exit_before_release(restart_pid);
            held_base.stop();
        }
        const PeerStartOutcome restart_out = pending.wait_outcome(15s);
        CHECK(restart_out.completion == PeerStartCompletion::Failed);
        CHECK(!restart_out.reap_unconfirmed);
    }

    finish_operator_stop_with_no_errors(h, watch_guard);

    // After watch_guard joins, inspect outcome on the main thread without data races.
    CHECK(!h.participants.is_slot_active(0));
    CHECK(!h.participants.is_slot_active(1));
    CHECK(!h.outcome.participants[1].enabled);
    CHECK(h.outcome.participants[1].variable_map_problems.empty());
    // Transient ParticipantRun state must be restored to prior Stopped state.
    CHECK(h.outcome.participants[0].enabled);
    CHECK(h.outcome.participants[0].ending == Ending::Stopped);
    CHECK(h.outcome.participants[0].stopped_cooperatively);
    CHECK(h.outcome.participants[0].exit.has_value());
    CHECK_EQ(h.outcome.participants[0].exit->code, 0);
    CHECK(h.outcome.participants[0].variable_map_problems.empty());

    // 1-arg note_late_maps still skips disabled Standby; production note_late_maps skips BOTH
    // disabled Standby and rolled-back enabled Base.
    h.note_late_maps();
    CHECK(h.outcome.participants[0].variable_map_problems.empty());
    CHECK(h.outcome.participants[1].variable_map_problems.empty());
    check_no_error_findings(h.outcome);

    // Verify normal late-connecting enabled slot still imports map_problems via note_late_maps().
    {
        auto late_enabled = std::make_unique<InProcessEcu>("LateEnabled", h.registry.uri, /*wait_for_controller=*/false);
        late_enabled->start_async();
        CHECK(eventually([&] {
            for (const control::PeerInfo& p : h.control.hub().peers())
            {
                if (p.participant == "LateEnabled" && !p.map_problems.empty())
                {
                    return true;
                }
            }
            return false;
        }, 15s));
        late_enabled->stop();
        h.note_late_maps();
        CHECK(!h.outcome.participants[2].variable_map_problems.empty());
    }
}

TEST_CASE(run_late_join_version_mismatch_retry_ignores_unrelated_undecodable_and_no_stale_initial_inputs)
{
    const TempDir dir("vsil_late_join_mismatch_retry_");
    const std::filesystem::path log_dir = dir.path / "logs";
    const CheckReport check =
        make_base_standby_check(/*standby_required=*/false, helper_wait_stdin_cmd("standby-ready", /*echo_args=*/true));
    WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt,
                   static_cast<int>(scaled_timeout(15s).count()),
                   static_cast<int>(scaled_timeout(15s).count()), log_dir);
    auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
    h.start_initial_children_and_controller({base.get()});
    WatchThreadGuard watch_guard(h);

    const auto publish_v1_hello = [&](const std::string& participant_name, std::uint64_t session_id) {
        auto bad_part = SilKit::CreateParticipant(
            SilKit::Config::ParticipantConfigurationFromString(
                vehicle_sil::default_participant_configuration(h.registry.uri)),
            participant_name + "_v1_" + std::to_string(session_id), h.registry.uri);
        auto* pub = bad_part->CreateDataPublisher(
            "vehicle_sil.control.hello",
            SilKit::Services::PubSub::PubSubSpec("vehicle_sil.control.hello",
                                                 "application/vnd.vehicle-sil.control"),
            1);
        control::wire::Hello hello;
        hello.participant = participant_name;
        hello.session = session_id;
        control::wire::Bytes bytes;
        std::string why;
        CHECK(control::wire::encode_hello(hello, bytes, why));
        bytes[4] = static_cast<std::uint8_t>(control::wire::kVersion - 1);
        bytes.push_back(0x55);
        // The hub can count this hello before Publish returns. A retry must advance the previous count.
        auto link = h.transport->link(participant_name);
        const std::uint64_t before = link ? link->version_mismatches : 0;
        pub->Publish(SilKit::Util::Span<const std::uint8_t>(bytes.data(), bytes.size()));
        if (!eventually([&] {
                link = h.transport->link(participant_name);
                return link && link->version_mismatches > before;
            }, 15s))
        {
            std::ostringstream os;
            os << "Timed out waiting for version mismatch: participant=" << participant_name
               << ", session=" << session_id << ", before=" << before
               << ", current=" << (link ? std::to_string(link->version_mismatches) : "no link");
            throw vehicle_sil::unit::Failure(os.str());
        }
    };

    // 1. First Standby attempt hits wire VersionMismatch and is locally reaped.
    {
        auto pending = h.submit_start({.participant = "Standby"});
        CHECK(pending.wait_decision(10s).accepted);
        publish_v1_hello("Standby", 9101);
        const PeerStartOutcome out = pending.wait_outcome(15s);
        CHECK(out.completion == PeerStartCompletion::Failed);
        CHECK(out.detail.find("version mismatch") != std::string::npos);
    }

    // 2. Retry on Standby: while Standby is in WaitingConfirm, an unrelated peer publishes a
    //    version-mismatched / undecodable frame (incrementing global transport.stats().undecodable).
    //    Standby's healthy retry must NOT falsely fail, and must not receive a stale --initial-inputs flag.
    std::unique_ptr<InProcessEcu> standby_ok;
    {
        auto pending = h.submit_start({.participant = "Standby"});
        CHECK(pending.wait_decision(10s).accepted);

        const std::uint64_t undecodable_before = h.transport->stats().undecodable;
        publish_v1_hello("UnrelatedPeer", 9102);
        CHECK(eventually([&] { return h.transport->stats().undecodable > undecodable_before; }, 10s));

        // Wait across multiple watch poll ticks after the unrelated undecodable frame arrives so
        // step_active_peer_start() has definitively polled Standby while still VersionMismatch.
        const int time_ticks_before = h.events.time_events.load(std::memory_order_acquire);
        CHECK(eventually([&] { return h.events.time_events.load(std::memory_order_acquire) >= time_ticks_before + 2; },
                         10s));

        // Standby must still be waiting (not falsely failed by unrelated undecodable traffic).
        CHECK(pending.done_f.wait_for(0ms) == std::future_status::timeout);

        standby_ok = std::make_unique<InProcessEcu>("Standby", h.registry.uri, /*wait_for_controller=*/false);
        standby_ok->start_async();
        standby_ok->join_start();
        const PeerStartOutcome out = pending.wait_outcome(15s);
        CHECK(out.completion == PeerStartCompletion::Started);
        CHECK(out.connection_id != 0);

        // Stop Standby cleanly, then verify a genuine second VersionMismatch on Standby still fails.
        CHECK(h.stop_in_process_ecu(standby_ok, "Standby", out.connection_id, out.incarnation).completion ==
              PeerStopCompletion::Stopped);
    }

    {
        auto pending = h.submit_start({.participant = "Standby"});
        CHECK(pending.wait_decision(10s).accepted);
        publish_v1_hello("Standby", 9103);
        const PeerStartOutcome out = pending.wait_outcome(15s);
        CHECK(out.completion == PeerStartCompletion::Failed);
        CHECK(out.detail.find("version mismatch") != std::string::npos);
    }

    finish_operator_stop_with_no_errors(h, watch_guard);
    CHECK(read_file_text(h.outcome.participants[1].log).find("--initial-inputs") == std::string::npos);
    base->stop();
    h.note_late_maps();
    check_no_error_findings(h.outcome);
}

TEST_CASE(run_late_join_reap_unconfirmed_flag_and_contrast_with_clean_reap)
{
    // 1. Unconfirmed reap (fault-scoped short stop_timeout_ms + MonitorConnectedProbe holding
    //    Standby connected after child exit): on_complete fires strictly once with
    //    completion == Failed AND reap_unconfirmed == true, RunWatch fails the run without
    //    duplicate callbacks on shutdown, and assess_run() reports an Error finding.
    {
        const TempDir dir("vsil_late_join_reap_unconfirmed_");
        const CheckReport check = make_base_standby_check(/*standby_required=*/false, helper_immediate_exit_cmd(3));
        const int short_stop_ms = static_cast<int>(scaled_timeout(200ms).count());
        WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt,
                       static_cast<int>(scaled_timeout(15s).count()), short_stop_ms);
        auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base.get()});

        auto hold_monitor_connected = std::make_shared<std::atomic<bool>>(false);
        const vehicle_sil::detail::MonitorConnectedProbe monitor_probe =
            [hold_monitor_connected](const std::string& who, bool real_connected) {
                if (who == "Standby" && hold_monitor_connected->load(std::memory_order_acquire))
                {
                    return true;
                }
                return real_connected;
            };
        vehicle_sil::detail::set_monitor_connected_probe(&monitor_probe);
        struct ResetMonitorProbe
        {
            ~ResetMonitorProbe() { vehicle_sil::detail::set_monitor_connected_probe(nullptr); }
        } const reset_probe;

        WatchThreadGuard watch_guard(h);

        auto decision_count = std::make_shared<std::atomic<int>>(0);
        auto complete_count = std::make_shared<std::atomic<int>>(0);
        auto dec_p = std::make_shared<std::promise<PeerStartDecision>>();
        auto done_p = std::make_shared<std::promise<PeerStartOutcome>>();
        auto dec_f = dec_p->get_future();
        auto done_f = done_p->get_future();

        PeerStartRequest req;
        req.participant = "Standby";
        req.on_decision = [hold_monitor_connected, decision_count, dec_p](const PeerStartDecision& d) {
            // Flip probe synchronously on the watch thread right after pre-spawn
            // clear_disconnected_peer_status("Standby") succeeded and the child was spawned.
            hold_monitor_connected->store(true, std::memory_order_release);
            if (decision_count->fetch_add(1, std::memory_order_acq_rel) == 0)
            {
                dec_p->set_value(d);
            }
        };
        auto detached_in_complete = std::make_shared<std::atomic<bool>>(false);
        auto busy_in_complete = std::make_shared<std::atomic<bool>>(true);
        auto start_rejected_in_complete = std::make_shared<std::atomic<bool>>(false);
        req.on_complete = [&h, complete_count, done_p, detached_in_complete, busy_in_complete,
                           start_rejected_in_complete](const PeerStartOutcome& o) {
            busy_in_complete->store(h.controls.peer_op_busy(), std::memory_order_release);
            detached_in_complete->store(h.controls.time().ended_refusal("start_peer").has_value(),
                                        std::memory_order_release);
            PeerStartRequest late_start;
            late_start.participant = "Standby";
            const PeerStartIntake late_intake = h.controls.request_peer_start(std::move(late_start));
            start_rejected_in_complete->store(
                !late_intake.accepted_for_watch && late_intake.rejection == PeerStartRejection::NotRunning,
                std::memory_order_release);
            if (complete_count->fetch_add(1, std::memory_order_acq_rel) == 0)
            {
                done_p->set_value(o);
            }
        };
        CHECK(h.controls.request_peer_start(std::move(req)).accepted_for_watch);

        CHECK(dec_f.wait_for(scaled_timeout(15s)) == std::future_status::ready);
        CHECK(dec_f.get().accepted);
        CHECK(done_f.wait_for(scaled_timeout(15s)) == std::future_status::ready);
        const PeerStartOutcome out = done_f.get();

        watch_guard.join();
        vehicle_sil::detail::set_monitor_connected_probe(nullptr);
        base->stop();

        CHECK_EQ(decision_count->load(std::memory_order_acquire), 1);
        CHECK_EQ(complete_count->load(std::memory_order_acquire), 1);
        CHECK(!busy_in_complete->load(std::memory_order_acquire));
        CHECK(detached_in_complete->load(std::memory_order_acquire));
        CHECK(start_rejected_in_complete->load(std::memory_order_acquire));
        CHECK(out.completion == PeerStartCompletion::Failed);
        CHECK(out.reap_unconfirmed);
        CHECK(h.outcome.participants[1].reap_unconfirmed);
        CHECK(watch_guard.watched.result.end == WatchEnd::Failed);
        CHECK(h.outcome.end.failed_participant == "Standby");
        CHECK(!h.participants.has_active_peer_start());

        static_cast<void>(h.watch.settle(*h.controller, watch_guard.watched));
        const std::vector<Finding> findings = assess_run(h.outcome);
        const bool has_error = std::any_of(findings.begin(), findings.end(),
                                           [](const Finding& f) { return f.severity == Severity::Error; });
        CHECK(has_error);
    }

    // 2. Contrast: clean local failure reap sets completion == Failed with reap_unconfirmed == false,
    //    keeps the run healthy, and allows an immediate retry to commit with Started.
    {
        const TempDir dir("vsil_late_join_reap_clean_contrast_");
        const CheckReport check = make_base_standby_check(/*standby_required=*/false, helper_wait_stdin_cmd("standby-ready"));
        WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt,
                       static_cast<int>(scaled_timeout(15s).count()),
                       static_cast<int>(scaled_timeout(15s).count()));
        auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base.get()});
        WatchThreadGuard watch_guard(h);

        auto complete_count = std::make_shared<std::atomic<int>>(0);
        auto done_p = std::make_shared<std::promise<PeerStartOutcome>>();
        auto done_f = done_p->get_future();

        PeerStartRequest fail_req;
        fail_req.participant = "Standby";
        ParticipantConfig early_cfg = check.config->participants[1];
        early_cfg.command = helper_immediate_exit_cmd(3);
        fail_req.effective_participant = std::move(early_cfg);
        auto detached_in_clean_complete = std::make_shared<std::atomic<bool>>(true);
        fail_req.on_complete = [&h, complete_count, done_p, detached_in_clean_complete](const PeerStartOutcome& o) {
            detached_in_clean_complete->store(h.controls.time().ended_refusal("start_peer").has_value(),
                                              std::memory_order_release);
            if (complete_count->fetch_add(1, std::memory_order_acq_rel) == 0)
            {
                done_p->set_value(o);
            }
        };
        CHECK(h.controls.request_peer_start(std::move(fail_req)).accepted_for_watch);
        CHECK(done_f.wait_for(scaled_timeout(15s)) == std::future_status::ready);
        const PeerStartOutcome fail_out = done_f.get();

        CHECK_EQ(complete_count->load(std::memory_order_acquire), 1);
        CHECK(!detached_in_clean_complete->load(std::memory_order_acquire));
        CHECK(fail_out.completion == PeerStartCompletion::Failed);
        CHECK(!fail_out.reap_unconfirmed);
        CHECK(fail_out.exit.has_value());
        CHECK_EQ(fail_out.exit->code, 3);
        CHECK(!h.outcome.participants[1].reap_unconfirmed);
        CHECK(h.outcome.end.failed_participant.empty());
        CHECK(h.controller->runtime().state() == SilKit::Services::Orchestration::ParticipantState::Running);

        std::unique_ptr<InProcessEcu> standby_ok;
        const PeerStartOutcome retry_out =
            h.start_in_process_late_join("Standby", standby_ok, /*emit_samples=*/true, "standby-ready");
        CHECK(retry_out.completion == PeerStartCompletion::Started);
        CHECK(!retry_out.reap_unconfirmed);
        CHECK(retry_out.connection_id != 0);
        CHECK(!retry_out.incarnation.empty());

        finish_operator_stop_with_no_errors(h, watch_guard);
        standby_ok->stop();
        base->stop();
        check_no_error_findings(h.outcome);
    }
}

TEST_CASE(run_late_join_bounded_uncommitted_identity_transitions_and_post_success_contrast)
{
    const auto latest_peer_conn = [](const control::Hub& hub, std::string_view name) -> control::ConnectionId {
        for (const control::PeerInfo& p : hub.peers())
        {
            if (p.participant == name)
            {
                return p.connection_id;
            }
        }
        return 0;
    };

    const auto fail_attempt_with_bad_map = [&](WatchHarness& h, const ParticipantConfig& base_cfg,
                                               const std::filesystem::path& pid_file, const std::string& alias,
                                               int exit_code) -> std::pair<control::ConnectionId, std::string> {
        const control::ConnectionId before_conn = latest_peer_conn(h.control.hub(), base_cfg.name);
        PeerStartRequest req;
        req.participant = base_cfg.name;
        ParticipantConfig cfg = base_cfg;
        cfg.command = helper_pid_wait_stdin_cmd(pid_file, alias, exit_code);
        cfg.variables.push_back(control::VariableMapping{.name = alias, .from = "nonexistent_var"});
        req.effective_participant = std::move(cfg);

        auto pending = h.submit_start(std::move(req));
        CHECK(pending.wait_decision(10s).accepted);
        const long pid = vehicle_sil::test::read_pid(process::utf8_from_path(pid_file), 20s);

        control::ConnectionId seen_conn = 0;
        std::string seen_inc;
        {
            HeldUnconfirmedPeer held(base_cfg.name, h.registry.uri);
            CHECK(eventually([&] { return held.comm_ready.load(std::memory_order_acquire); }, 15s));
            CHECK(eventually([&] {
                for (const control::PeerInfo& p : h.control.hub().peers())
                {
                    if (p.participant == base_cfg.name && p.connection_id != before_conn && !p.map_problems.empty())
                    {
                        seen_conn = p.connection_id;
                        seen_inc = p.incarnation;
                        return true;
                    }
                }
                return false;
            }, 15s));
            terminate_helper_process(pid, static_cast<unsigned>(exit_code));
            wait_helper_exit_before_release(pid);
            held.stop();
        }
        const PeerStartOutcome out = pending.wait_outcome(15s);
        CHECK(out.completion == PeerStartCompletion::Failed);
        CHECK(!out.reap_unconfirmed);
        return {seen_conn, std::move(seen_inc)};
    };

    // Subcase A: Consecutive failed starts with variable_map_problems (attempt 1 -> attempt 2),
    // followed by a no-Hello failure (attempt 3), followed by a no-Hello HandedOver (attempt 4):
    // prior uncommitted Hub identity is preserved across no-Hello attempts without unbounded history,
    // and note_late_maps() + assess_run() emit 0 error findings.
    {
        const TempDir dir("vsil_late_join_bounded_preserve_");
        const CheckReport check = make_base_standby_check(/*standby_required=*/false, helper_wait_stdin_cmd("standby"));
        WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt,
                       static_cast<int>(scaled_timeout(15s).count()),
                       static_cast<int>(scaled_timeout(15s).count()));
        auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base.get()});
        const control::ConnectionId base_conn = h.outcome.participants[0].startup_connection_id;
        const std::string base_inc = std::string(h.participants.active_incarnation(0));

        WatchThreadGuard watch_guard(h);
        CHECK(h.stop_in_process_ecu(base, "Base", base_conn, base_inc).completion == PeerStopCompletion::Stopped);

        // Attempt 1 & Attempt 2: both connect to Hub with bad maps and fail locally.
        const auto [conn1, inc1] = fail_attempt_with_bad_map(
            h, check.config->participants[0], dir.path / "attempt1.pid", "bad_map_1", 3);
        const auto [conn2, inc2] = fail_attempt_with_bad_map(
            h, check.config->participants[0], dir.path / "attempt2.pid", "bad_map_2", 4);
        CHECK(conn1 != 0 && conn2 != 0 && conn2 != conn1 && !inc1.empty() && !inc2.empty());

        // Attempt 3: fails immediately WITHOUT a new Hello -> must preserve conn2 exclusion.
        {
            PeerStartRequest req;
            req.participant = "Base";
            ParticipantConfig cfg = check.config->participants[0];
            cfg.command = helper_immediate_exit_cmd(5);
            req.effective_participant = std::move(cfg);
            const PeerStartOutcome out = h.submit_start(std::move(req)).wait_outcome(15s);
            CHECK(out.completion == PeerStartCompletion::Failed);
            CHECK(!out.reap_unconfirmed);
        }

        // Attempt 4: HandedOver WITHOUT a new Hello -> must still preserve conn2 exclusion.
        {
            PeerStartRequest req;
            req.participant = "Base";
            ParticipantConfig cfg = check.config->participants[0];
            cfg.command = helper_wait_stdin_cmd("attempt4-handover");
            req.effective_participant = std::move(cfg);
            auto pending = h.submit_start(std::move(req));
            CHECK(pending.wait_decision(10s).accepted);

            h.stops.request(stop_source::kStopCommand);
            h.controls.publish();
            const PeerStartOutcome out = pending.wait_outcome(15s);
            CHECK(out.completion == PeerStartCompletion::HandedOver);
            CHECK(!out.reap_unconfirmed);
        }

        watch_guard.join();
        h.outcome.end.simulation = SimulationEnd::Interrupted;
        h.outcome.end.interrupted_by = "stop command";
        h.outcome.end.interrupted_kind = StopKind::Operator;

        h.note_late_maps();
        CHECK(h.outcome.participants[0].variable_map_problems.empty());
        check_no_error_findings(h.outcome);
    }

    // Subcase B: Prior failed bad-map start followed by HandedOver WITH a new Hello (bad_map):
    // note_late_maps() + assess_run() emit 0 error findings.
    {
        const TempDir dir("vsil_late_join_bounded_handover_hello_");
        const CheckReport check = make_base_standby_check(/*standby_required=*/false, helper_wait_stdin_cmd("standby"));
        WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt,
                       static_cast<int>(scaled_timeout(15s).count()),
                       static_cast<int>(scaled_timeout(15s).count()));
        auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base.get()});
        const control::ConnectionId base_conn = h.outcome.participants[0].startup_connection_id;
        const std::string base_inc = std::string(h.participants.active_incarnation(0));

        WatchThreadGuard watch_guard(h);
        CHECK(h.stop_in_process_ecu(base, "Base", base_conn, base_inc).completion == PeerStopCompletion::Stopped);

        const auto [conn1, inc1] = fail_attempt_with_bad_map(
            h, check.config->participants[0], dir.path / "prior_fail.pid", "bad_prior_map", 3);
        CHECK(conn1 != 0 && !inc1.empty());

        PeerStartRequest req;
        req.participant = "Base";
        ParticipantConfig cfg = check.config->participants[0];
        cfg.command = helper_wait_stdin_cmd("handover-bad-map");
        cfg.variables.push_back(control::VariableMapping{.name = "bad_handover_alias", .from = "nonexistent_var"});
        req.effective_participant = std::move(cfg);
        auto pending = h.submit_start(std::move(req));
        CHECK(pending.wait_decision(10s).accepted);

        HeldUnconfirmedPeer held("Base", h.registry.uri);
        CHECK(eventually([&] { return held.comm_ready.load(std::memory_order_acquire); }, 15s));
        CHECK(eventually([&] {
            for (const control::PeerInfo& p : h.control.hub().peers())
            {
                if (p.participant == "Base" && p.connection_id != conn1 && !p.map_problems.empty())
                {
                    return true;
                }
            }
            return false;
        }, 15s));

        h.stops.request(stop_source::kStopCommand);
        h.controls.publish();
        const PeerStartOutcome out = pending.wait_outcome(15s);
        CHECK(out.completion == PeerStartCompletion::HandedOver);
        CHECK(!out.reap_unconfirmed);

        watch_guard.join();
        held.stop();
        h.outcome.end.simulation = SimulationEnd::Interrupted;
        h.outcome.end.interrupted_by = "stop command";
        h.outcome.end.interrupted_kind = StopKind::Operator;

        h.note_late_maps();
        CHECK(h.outcome.participants[0].variable_map_problems.empty());
        check_no_error_findings(h.outcome);
    }

    // Subcase C (Contrast): After failed bad-map attempts, a COMMITTED mid-run start with genuine
    // variable_map_problems clears uncommitted tracking and IS reported (never hidden).
    {
        const TempDir dir("vsil_late_join_bounded_committed_contrast_");
        const CheckReport check = make_base_standby_check(/*standby_required=*/false, helper_wait_stdin_cmd("standby"));
        WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt,
                       static_cast<int>(scaled_timeout(15s).count()),
                       static_cast<int>(scaled_timeout(15s).count()));
        auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base.get()});
        const control::ConnectionId base_conn = h.outcome.participants[0].startup_connection_id;
        const std::string base_inc = std::string(h.participants.active_incarnation(0));

        WatchThreadGuard watch_guard(h);
        CHECK(h.stop_in_process_ecu(base, "Base", base_conn, base_inc).completion == PeerStopCompletion::Stopped);

        static_cast<void>(fail_attempt_with_bad_map(
            h, check.config->participants[0], dir.path / "fail_before_commit_1.pid", "bad_failed_alias_1", 3));
        const auto [prior_failed_conn, prior_failed_inc] = fail_attempt_with_bad_map(
            h, check.config->participants[0], dir.path / "fail_before_commit_2.pid", "bad_failed_alias_2", 4);
        CHECK(prior_failed_conn != 0 && !prior_failed_inc.empty());

        // Now commit a genuine mid-run start that has a broken variable mapping.
        PeerStartRequest commit_req;
        commit_req.participant = "Base";
        ParticipantConfig commit_cfg = check.config->participants[0];
        commit_cfg.command = helper_wait_stdin_cmd("committed-bad-map");
        commit_cfg.variables.push_back(
            control::VariableMapping{.name = "bad_committed_alias", .from = "nonexistent_var"});
        commit_req.effective_participant = std::move(commit_cfg);

        auto pending = h.submit_start(std::move(commit_req));
        CHECK(pending.wait_decision(10s).accepted);

        auto base_committed =
            std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/false);
        base_committed->start_async();
        base_committed->join_start();
        const PeerStartOutcome committed_out = pending.wait_outcome(15s);
        CHECK(committed_out.completion == PeerStartCompletion::Started);
        CHECK(!committed_out.reap_unconfirmed);
        CHECK(committed_out.connection_id != 0);
        CHECK(!committed_out.incarnation.empty());

        finish_operator_stop_with_no_errors(h, watch_guard);
        base_committed->stop();

        // Uncommitted slot tracking must have been cleared on commit (both the prior failed
        // identity and the committed generation must no longer be marked uncommitted).
        CHECK(!h.participants.is_uncommitted_mid_run_peer(0, prior_failed_conn, prior_failed_inc));
        CHECK(!h.participants.is_uncommitted_mid_run_peer(0, committed_out.connection_id, committed_out.incarnation));
        CHECK(!h.outcome.participants[0].variable_map_problems.empty());

        // Also confirm note_late_maps() itself imports the committed generation's map_problems
        // (not suppressed by prior failed attempts).
        h.outcome.participants[0].variable_map_problems.clear();
        h.note_late_maps();
        CHECK(!h.outcome.participants[0].variable_map_problems.empty());
        const bool mentions_committed_alias = std::any_of(
            h.outcome.participants[0].variable_map_problems.begin(),
            h.outcome.participants[0].variable_map_problems.end(),
            [](const std::string& p) { return p.find("bad_committed_alias") != std::string::npos; });
        CHECK(mentions_committed_alias);

        const std::vector<Finding> findings = assess_run(h.outcome);
        const bool has_map_error = std::any_of(findings.begin(), findings.end(), [](const Finding& f) {
            return f.severity == Severity::Error && f.message.find("bad_committed_alias") != std::string::npos;
        });
        CHECK(has_map_error);
    }
}

TEST_CASE(run_late_join_reap_unconfirmed_excludes_post_failure_late_hello_maps)
{
    const TempDir dir("vsil_late_join_reap_unconfirmed_late_hello_");
    const CheckReport check = make_base_standby_check(/*standby_required=*/false, helper_wait_stdin_cmd("standby"));
    const int short_stop_ms = static_cast<int>(scaled_timeout(200ms).count());
    WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt,
                   static_cast<int>(scaled_timeout(15s).count()), short_stop_ms);
    auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
    h.start_initial_children_and_controller({base.get()}, "reap_unconfirmed_late_hello");
    const control::ConnectionId base_conn = h.outcome.participants[0].startup_connection_id;
    const std::string base_inc = std::string(h.participants.active_incarnation(0));

    auto hold_monitor_connected = std::make_shared<std::atomic<bool>>(false);
    const vehicle_sil::detail::MonitorConnectedProbe monitor_probe =
        [hold_monitor_connected](const std::string& who, bool real_connected) {
            if (who == "Base" && hold_monitor_connected->load(std::memory_order_acquire))
            {
                return true;
            }
            return real_connected;
        };
    vehicle_sil::detail::set_monitor_connected_probe(&monitor_probe);
    struct ResetMonitorProbe
    {
        ~ResetMonitorProbe() { vehicle_sil::detail::set_monitor_connected_probe(nullptr); }
    } const reset_probe;

    WatchThreadGuard watch_guard(h);
    CHECK(h.stop_in_process_ecu(base, "Base", base_conn, base_inc).completion == PeerStopCompletion::Stopped);

    // Restart previously-stopped enabled slot with invalid variable mapping; fail with
    // reap_unconfirmed == true BEFORE any new Hub Hello arrives.
    PeerStartRequest req;
    req.participant = "Base";
    ParticipantConfig bad_base = check.config->participants[0];
    bad_base.command = helper_immediate_exit_cmd(3);
    bad_base.variables.push_back(control::VariableMapping{
        .name = "bad_unconfirmed_reap_alias",
        .from = "nonexistent_var",
    });
    req.effective_participant = std::move(bad_base);

    auto decision_count = std::make_shared<std::atomic<int>>(0);
    auto complete_count = std::make_shared<std::atomic<int>>(0);
    auto dec_p = std::make_shared<std::promise<PeerStartDecision>>();
    auto done_p = std::make_shared<std::promise<PeerStartOutcome>>();
    auto dec_f = dec_p->get_future();
    auto done_f = done_p->get_future();
    req.on_decision = [hold_monitor_connected, decision_count, dec_p](const PeerStartDecision& d) {
        hold_monitor_connected->store(true, std::memory_order_release);
        if (decision_count->fetch_add(1, std::memory_order_acq_rel) == 0)
        {
            dec_p->set_value(d);
        }
    };
    req.on_complete = [complete_count, done_p](const PeerStartOutcome& o) {
        if (complete_count->fetch_add(1, std::memory_order_acq_rel) == 0)
        {
            done_p->set_value(o);
        }
    };
    CHECK(h.controls.request_peer_start(std::move(req)).accepted_for_watch);

    CHECK(dec_f.wait_for(scaled_timeout(15s)) == std::future_status::ready);
    CHECK(dec_f.get().accepted);
    CHECK(done_f.wait_for(scaled_timeout(15s)) == std::future_status::ready);
    const PeerStartOutcome out = done_f.get();

    watch_guard.join();
    vehicle_sil::detail::set_monitor_connected_probe(nullptr);

    CHECK_EQ(decision_count->load(std::memory_order_acquire), 1);
    CHECK_EQ(complete_count->load(std::memory_order_acquire), 1);
    CHECK(out.completion == PeerStartCompletion::Failed);
    CHECK(out.reap_unconfirmed);
    CHECK(watch_guard.watched.result.end == WatchEnd::Failed);
    CHECK(h.outcome.participants[0].reap_unconfirmed);

    // Simulate a late Hello from the unreaped child arriving before note_late_maps().
    {
        HeldUnconfirmedPeer late_base("Base", h.registry.uri);
        CHECK(eventually([&] { return late_base.comm_ready.load(std::memory_order_acquire); }, 15s));
        CHECK(eventually([&] {
            for (const control::PeerInfo& p : h.control.hub().peers())
            {
                if (p.participant == "Base" && p.connection_id != base_conn && !p.map_problems.empty())
                {
                    return true;
                }
            }
            return false;
        }, 15s));
        late_base.stop();
    }

    h.note_late_maps();
    CHECK(h.outcome.participants[0].variable_map_problems.empty());
    static_cast<void>(h.watch.settle(*h.controller, watch_guard.watched));
    const std::vector<Finding> findings = assess_run(h.outcome);
    const bool has_error = std::any_of(findings.begin(), findings.end(),
                                       [](const Finding& f) { return f.severity == Severity::Error; });
    const bool has_map_finding = std::any_of(findings.begin(), findings.end(), [](const Finding& f) {
        return f.code == "variable-map-not-applied";
    });
    CHECK(has_error);
    CHECK(!has_map_finding);
}

TEST_CASE(run_late_join_paused_recovers_dropped_initial_probe)
{
    const TempDir dir("vsil_late_join_paused_reprobe_");
    const CheckReport check = make_base_standby_check(/*standby_required=*/false, helper_wait_stdin_cmd("standby-ready"));
    WatchHarness h(check, dir.path, /*start_paused=*/true, std::nullopt,
                   static_cast<int>(scaled_timeout(15s).count()),
                   static_cast<int>(scaled_timeout(15s).count()));
    auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
    h.start_initial_children_and_controller({base.get()}, "paused_reprobe");
    CHECK(h.controller->wait_until_paused(scaled_timeout(15s)) == std::optional<SimTime>(SimTime{}));

    WatchThreadGuard watch_guard(h);
    auto pending = h.submit_start({.participant = "Standby"});
    CHECK(pending.wait_decision(10s).accepted);

    // Create Standby's ParticipantRuntime without AgentTransport so Hello is published BEFORE
    // subscribing to the command topic (guaranteeing HubTransport::on_hello()'s initial Probe is
    // dropped) while the simulation stays paused with zero steps.
    constexpr std::uint64_t kSession = 0x23456789abcdef01ULL;
    ParticipantRuntimeOptions standby_opts;
    standby_opts.participant_name = "Standby";
    standby_opts.registry_uri = h.registry.uri;
    standby_opts.lifecycle_mode = LifecycleMode::Autonomous;
    standby_opts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
    auto standby_rt = std::make_unique<ParticipantRuntime>(std::move(standby_opts));
    standby_rt->set_step_handler([](SimTime, SimDuration) {});

    auto& standby_part = standby_rt->participant();
    const auto make_spec = [](const char* topic) {
        return SilKit::Services::PubSub::PubSubSpec(topic, "application/vnd.vehicle-sil.control");
    };
    auto* hello_pub = standby_part.CreateDataPublisher("vehicle_sil.control.hello", make_spec("vehicle_sil.control.hello"), 1);
    auto* submitted_pub =
        standby_part.CreateDataPublisher("vehicle_sil.control.submitted", make_spec("vehicle_sil.control.submitted"), 0);

    control::wire::Hello hello;
    hello.participant = "Standby";
    hello.session = kSession;
    hello.virtual_time = true;
    hello.step = 10ms;
    control::wire::Bytes hello_bytes;
    std::string why;
    CHECK(control::wire::encode_hello(hello, hello_bytes, why));
    hello_pub->Publish(SilKit::Util::Span<const std::uint8_t>(hello_bytes.data(), hello_bytes.size()));

    CHECK(eventually([&] {
        const auto l = h.transport->link("Standby");
        return l && l->state == control_silkit::LinkState::Connected && !l->ready && l->connection_id != 0;
    }, 15s));

    // Subscribe to command topic AFTER on_hello() dropped its initial Probe, then bring Standby
    // to Running while the controller stays paused (zero Step messages).
    auto probes_seen = std::make_shared<std::atomic<int>>(0);
    standby_part.CreateDataSubscriber(
        "vehicle_sil.control.command", make_spec("vehicle_sil.control.command"),
        [probes_seen, submitted_pub, session = kSession](SilKit::Services::PubSub::IDataSubscriber*,
                                                         const SilKit::Services::PubSub::DataMessageEvent& event) {
            const std::span<const std::uint8_t> span(event.data.data(), event.data.size());
            const auto msg = control::wire::addressed(span);
            if (msg && msg->kind == control::wire::Kind::Probe && msg->session == session)
            {
                probes_seen->fetch_add(1, std::memory_order_release);
                control::wire::Bytes ready_bytes;
                control::wire::encode_session(control::wire::Kind::Ready, session, ready_bytes);
                submitted_pub->Publish(SilKit::Util::Span<const std::uint8_t>(ready_bytes.data(), ready_bytes.size()));
            }
        });

    standby_rt->start(scaled_timeout(30s));

    // RunWatch + step_active_peer_start() must re-probe the unready paused link and commit Started.
    const PeerStartOutcome out = pending.wait_outcome(15s);
    CHECK(out.completion == PeerStartCompletion::Started);
    CHECK(!out.reap_unconfirmed);
    CHECK(out.connection_id != 0);
    CHECK(!out.incarnation.empty());
    CHECK(probes_seen->load(std::memory_order_acquire) >= 1);
    CHECK(h.controller->time_state().paused);

    finish_operator_stop_with_no_errors(h, watch_guard);
    standby_rt->stop("done");
    standby_rt.reset();
    base->stop();
    check_no_error_findings(h.outcome);
}

TEST_CASE(run_plan_sample_every_step_all_and_peer_op_busy_accessor)
{
    // 1. RunPlan::sample_every_step_all reflects SamplesSelection::Mode::EveryStep in both
    //    plan_run() and plan_individual_initial_run().
    const CheckReport check = make_base_standby_check(false, helper_wait_stdin_cmd("standby"));
    {
        RunChoices default_choices;
        const RunPlan p_default = plan_run(check, nullptr, {}, default_choices, {}, /*control_server=*/true);
        CHECK(!p_default.sample_every_step_all);

        RunChoices every_choices;
        every_choices.samples.mode = SamplesSelection::Mode::EveryStep;
        const RunPlan p_every = plan_run(check, nullptr, {}, every_choices, {}, /*control_server=*/true);
        CHECK(p_every.sample_every_step_all);
    }
    {
        const auto make_initial_input = [&] {
            IndividualInitialStartInput in;
            in.file = "sim.yaml";
            in.fixed_config = *check.config;
            in.effective_participant = check.config->participants[0];
            in.result = check.participants[0];
            in.initial_timing.time_step_ms = 10;
            return in;
        };
        RunChoices default_choices;
        const RunPlan p_default =
            plan_individual_initial_run(make_initial_input(), default_choices, {}, /*control_server=*/true);
        CHECK(!p_default.sample_every_step_all);

        RunChoices every_choices;
        every_choices.samples.mode = SamplesSelection::Mode::EveryStep;
        const RunPlan p_every =
            plan_individual_initial_run(make_initial_input(), every_choices, {}, /*control_server=*/true);
        CHECK(p_every.sample_every_step_all);
    }

    // 2. RunControls::peer_op_busy() mirrors intake/active/finish/close transitions accurately.
    StopRequests stops;
    RunControls controls(stops);
    controls.set_time_lock({});
    CHECK(!controls.peer_op_busy());

    const InProcessRegistry reg;
    SimulationControllerOptions copts;
    copts.registry_uri = reg.uri;
    copts.required_participants = {"Base"};
    copts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    copts.autonomous_participants = true;
    SimulationController controller(copts);
    runner::detail::attach_controller(controls.time(), controller, 10, std::nullopt);
    controls.set_phase(Phase::Running);
    RunControlsAccess::open_peer_op_intake(controls);
    CHECK(!controls.peer_op_busy());

    PeerStartRequest start_req;
    start_req.participant = "Standby";
    CHECK(controls.request_peer_start(std::move(start_req)).accepted_for_watch);
    CHECK(controls.peer_op_busy());
    CHECK(RunControlsAccess::take_pending_peer_start(controls).has_value());
    CHECK(controls.peer_op_busy());
    RunControlsAccess::finish_peer_op(controls);
    CHECK(!controls.peer_op_busy());

    PeerStopRequest stop_req;
    stop_req.participant = "Base";
    stop_req.connection_id = 1;
    CHECK(controls.request_peer_stop(std::move(stop_req)).accepted_for_watch);
    CHECK(controls.peer_op_busy());
    static_cast<void>(RunControlsAccess::close_peer_op_intake(controls));
    CHECK(!controls.peer_op_busy());
    controls.time().detach();
}

TEST_CASE(run_watch_revalidates_admin_boundary_and_maintains_active_occupants_table)
{
    TempDir dir("vsil_admin_boundary_occupants");

    // Create a run with Base (required) and Standby (disabled standby with Disabled check result,
    // plus an explicit live ParticipantResult supplied at mid-run start to verify live ecu_result
    // storage in ActiveOccupantsTable).
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    add_helper_slot(check, HelperParticipantSpec{
                               .name = "Base",
                               .command = helper_wait_stdin_cmd("base-ready"),
                               .enabled = true,
                               .required = true,
                           });
    {
        ParticipantConfig standby = make_helper_config(HelperParticipantSpec{
            .name = "Standby",
            .command = helper_wait_stdin_cmd("standby-ready"),
            .enabled = false,
            .required = false,
        });
        check.config->participants.push_back(std::move(standby));
        ParticipantResult disabled_res;
        disabled_res.status = ParticipantStatus::Disabled;
        check.participants.push_back(std::move(disabled_res));
    }

    RunChoices choices;
    choices.start_timeout_ms = static_cast<int>(scaled_timeout(15s).count());
    choices.stop_timeout_ms = static_cast<int>(scaled_timeout(15s).count());
    RunLimits limits;
    limits.poll = 20ms;
    RunPlan plan = plan_run(check, nullptr, dir.path, choices, limits, /*control_server=*/true);
    // Simulate a time-locked run that still allows individual peer control (verifying RunWatch's
    // acceptance-time Admin boundary structurally independent of plan_run's current guard).
    plan.check.time_lock.locked = true;
    plan.autonomous_batch_start = true;

    WatchHarness h(std::move(plan), dir.path, /*start_paused=*/true);
    CHECK(h.participants.active_occupants() == nullptr);
    const std::shared_ptr<ActiveOccupantsTable> occupants = h.participants.enable_active_occupants();
    CHECK(occupants != nullptr);
    CHECK(h.participants.active_occupants() == occupants);
    CHECK(occupants->snapshot().empty());

    auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
    h.start_initial_children_and_controller({base.get()}, "admin_boundary");
    CHECK(h.controller->wait_until_paused(scaled_timeout(15s)) == std::optional<SimTime>(SimTime{}));

    // After initial start: only Base is in ActiveOccupantsTable with a live ecu result.
    {
        const auto snap = occupants->snapshot();
        CHECK_EQ(snap.size(), std::size_t{1});
        CHECK(snap[0].effective_participant.name == "Base");
        CHECK(snap[0].result.ecu.has_value());
    }
    const auto base_slot = h.participants.find_participant_index("Base");
    CHECK(base_slot.has_value());
    CHECK(!h.participants.has_other_live_virtual_ecu(*base_slot));

    const auto base_link = h.transport->link("Base");
    CHECK(base_link.has_value());

    WatchThreadGuard watch_guard(h);

    // 1. With only Base live under time_lock.locked == true: StopPeer with allow_run_end == false
    //    must be rejected with PeerStopRejection::PermissionDenied, releasing peer_op_busy() and
    //    stopping zero processes.
    {
        auto dec_p = std::make_shared<std::promise<PeerStopDecision>>();
        auto done_p = std::make_shared<std::promise<PeerStopOutcome>>();
        auto dec_f = dec_p->get_future();
        auto done_f = done_p->get_future();
        PeerStopRequest req;
        req.participant = "Base";
        req.connection_id = base_link->connection_id;
        req.incarnation = base_link->incarnation;
        req.allow_run_end = false;
        req.on_decision = [dec_p](const PeerStopDecision& d) { dec_p->set_value(d); };
        req.on_complete = [done_p](const PeerStopOutcome& o) { done_p->set_value(o); };
        CHECK(h.controls.request_peer_stop(std::move(req)).accepted_for_watch);
        CHECK(dec_f.wait_for(scaled_timeout(10s)) == std::future_status::ready);
        const PeerStopDecision dec = dec_f.get();
        CHECK(!dec.accepted);
        CHECK(dec.rejection == PeerStopRejection::PermissionDenied);
        CHECK(done_f.wait_for(scaled_timeout(10s)) == std::future_status::ready);
        const PeerStopOutcome out = done_f.get();
        CHECK(out.completion == PeerStopCompletion::Rejected);
        CHECK(out.decision.rejection == PeerStopRejection::PermissionDenied);
        CHECK(!h.controls.peer_op_busy());
        CHECK(h.participants.is_slot_active(*base_slot));
    }

    // 2. Start Standby mid-run with a live ParticipantResult (its check slot was Disabled with
    //    ecu == nullopt). ActiveOccupantsTable must record Standby with live ecu_result.
    std::unique_ptr<InProcessEcu> standby;
    PeerStartOutcome standby_started;
    {
        PeerStartRequest start_req;
        start_req.participant = "Standby";
        start_req.result = make_helper_result(HelperParticipantSpec{
            .name = "Standby",
            .command = helper_wait_stdin_cmd("standby-ready"),
            .enabled = true,
            .required = false,
        });
        auto pending = h.submit_start(std::move(start_req));
        CHECK(pending.wait_decision(10s).accepted);
        standby = std::make_unique<InProcessEcu>("Standby", h.registry.uri, /*wait_for_controller=*/false);
        standby->start_async();
        standby->join_start();
        standby_started = pending.wait_outcome(15s);
        CHECK(standby_started.completion == PeerStartCompletion::Started);
    }
    {
        const auto snap = occupants->snapshot();
        CHECK_EQ(snap.size(), std::size_t{2});
        const auto it = std::find_if(snap.begin(), snap.end(), [](const config::detail::ActiveOccupant& o) {
            return o.effective_participant.name == "Standby";
        });
        CHECK(it != snap.end());
        CHECK(it->result.ecu.has_value());
    }
    CHECK(h.participants.has_other_live_virtual_ecu(*base_slot));

    // 3. With 2 live ECUs, stopping Standby with allow_run_end == false IS allowed because Base
    //    remains live; after Standby is reaped, ActiveOccupantsTable clears Standby's slot.
    {
        auto dec_p = std::make_shared<std::promise<PeerStopDecision>>();
        auto done_p = std::make_shared<std::promise<PeerStopOutcome>>();
        auto dec_f = dec_p->get_future();
        auto done_f = done_p->get_future();
        PeerStopRequest req;
        req.participant = "Standby";
        req.connection_id = standby_started.connection_id;
        req.incarnation = standby_started.incarnation;
        req.allow_run_end = false;
        req.on_decision = [dec_p](const PeerStopDecision& d) { dec_p->set_value(d); };
        req.on_complete = [done_p](const PeerStopOutcome& o) { done_p->set_value(o); };
        CHECK(h.controls.request_peer_stop(std::move(req)).accepted_for_watch);
        CHECK(dec_f.wait_for(scaled_timeout(10s)) == std::future_status::ready);
        CHECK(dec_f.get().accepted);
        standby->stop();
        standby.reset();
        CHECK(done_f.wait_for(scaled_timeout(15s)) == std::future_status::ready);
        const PeerStopOutcome stopped = done_f.get();
        CHECK(stopped.completion == PeerStopCompletion::Stopped);
    }
    {
        const auto snap = occupants->snapshot();
        CHECK_EQ(snap.size(), std::size_t{1});
        CHECK(snap[0].effective_participant.name == "Base");
    }

    // 4. Now Base is the last live ECU again: allow_run_end == false is rejected again, then
    //    allow_run_end == true (Admin) succeeds cleanly.
    {
        auto done_p = std::make_shared<std::promise<PeerStopOutcome>>();
        auto done_f = done_p->get_future();
        PeerStopRequest req;
        req.participant = "Base";
        req.connection_id = base_link->connection_id;
        req.incarnation = base_link->incarnation;
        req.allow_run_end = false;
        req.on_complete = [done_p](const PeerStopOutcome& o) { done_p->set_value(o); };
        CHECK(h.controls.request_peer_stop(std::move(req)).accepted_for_watch);
        CHECK(done_f.wait_for(scaled_timeout(10s)) == std::future_status::ready);
        CHECK(done_f.get().decision.rejection == PeerStopRejection::PermissionDenied);
    }
    {
        auto dec_p = std::make_shared<std::promise<PeerStopDecision>>();
        auto done_p = std::make_shared<std::promise<PeerStopOutcome>>();
        auto dec_f = dec_p->get_future();
        auto done_f = done_p->get_future();
        PeerStopRequest req;
        req.participant = "Base";
        req.connection_id = base_link->connection_id;
        req.incarnation = base_link->incarnation;
        req.allow_run_end = true;
        req.on_decision = [dec_p](const PeerStopDecision& d) { dec_p->set_value(d); };
        req.on_complete = [done_p](const PeerStopOutcome& o) { done_p->set_value(o); };
        CHECK(h.controls.request_peer_stop(std::move(req)).accepted_for_watch);
        CHECK(dec_f.wait_for(scaled_timeout(10s)) == std::future_status::ready);
        CHECK(dec_f.get().accepted);
        base->stop();
        base.reset();
        CHECK(done_f.wait_for(scaled_timeout(15s)) == std::future_status::ready);
        CHECK(done_f.get().completion == PeerStopCompletion::Stopped);
        // Stopping the last live virtual ECU under a time-locked run detaches intake before
        // releasing busy and ends the run cleanly without requiring a separate global Stop.
        CHECK(h.controls.time().ended_refusal("start_peer").has_value());
        PeerStartRequest late_start;
        late_start.participant = "Standby";
        const PeerStartIntake late_intake = h.controls.request_peer_start(std::move(late_start));
        CHECK(!late_intake.accepted_for_watch);
        CHECK(late_intake.rejection == PeerStartRejection::NotRunning);
    }

    watch_guard.join();
    CHECK(watch_guard.watched.for_optional_exit);
    static_cast<void>(h.watch.settle(*h.controller, watch_guard.watched));
    CHECK(h.outcome.end.simulation == SimulationEnd::Ended);
    CHECK(h.outcome.end.ended_without_virtual_ecus);
    CHECK(occupants->snapshot().empty());
    check_no_error_findings(h.outcome);
}

TEST_CASE(run_active_occupants_non_rpc_vs_rpc_reap_unconfirmed_and_runner_gate)
{
    const auto has_occupant = [](const std::vector<config::detail::ActiveOccupant>& snap, std::string_view name) {
        return std::any_of(snap.begin(), snap.end(), [&](const config::detail::ActiveOccupant& o) {
            return o.effective_participant.name == name;
        });
    };

    // 1. Non-RPC contrast (RunParticipants): when enable_active_occupants() is never called,
    //    active_occupants() remains null across start_children, begin_individual_start,
    //    release_reaped_child, and end_children.
    {
        const TempDir dir("vsil_active_occupants_non_rpc_");
        const CheckReport check =
            make_base_standby_check(/*standby_required=*/false, helper_wait_stdin_cmd("standby-ready"));
        WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt,
                       static_cast<int>(scaled_timeout(15s).count()),
                       static_cast<int>(scaled_timeout(15s).count()));
        CHECK(h.participants.active_occupants() == nullptr);

        auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base.get()}, "non_rpc_occupants");
        CHECK(h.participants.active_occupants() == nullptr);

        WatchThreadGuard watch_guard(h);

        PeerStartRequest diagnostic;
        diagnostic.participant = "Diag";
        diagnostic.unregistered_origin.emplace();
        h.run_rejected_start(std::move(diagnostic), PeerStartRejection::UnsupportedRun);
        CHECK(h.participants.active_occupants() == nullptr);

        std::unique_ptr<InProcessEcu> standby;
        const PeerStartOutcome started =
            h.start_in_process_late_join("Standby", standby, /*emit_samples=*/true, "standby-ready");
        CHECK(started.completion == PeerStartCompletion::Started);
        CHECK(h.participants.active_occupants() == nullptr);

        const PeerStopOutcome stopped =
            h.stop_in_process_ecu(standby, "Standby", started.connection_id, started.incarnation);
        CHECK(stopped.completion == PeerStopCompletion::Stopped);
        CHECK(h.participants.active_occupants() == nullptr);

        finish_operator_stop_with_no_errors(h, watch_guard);
        base->stop();
        CHECK(h.participants.active_occupants() == nullptr);
        check_no_error_findings(h.outcome);
    }

    // 2. RPC contrast (reap_unconfirmed retention + end_children clear_all): once enabled,
    //    initial and mid-run starts are recorded; when mid-run reap fails with
    //    reap_unconfirmed == true, the slot is retained (not released) until end_children().
    {
        const TempDir dir("vsil_active_occupants_rpc_unconfirmed_");
        const CheckReport check = make_base_standby_check(/*standby_required=*/false, helper_immediate_exit_cmd(3));
        const int short_stop_ms = static_cast<int>(scaled_timeout(200ms).count());
        WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt,
                       static_cast<int>(scaled_timeout(15s).count()), short_stop_ms);
        CHECK(h.participants.active_occupants() == nullptr);
        const std::shared_ptr<ActiveOccupantsTable> occupants = h.participants.enable_active_occupants();
        CHECK(occupants != nullptr);
        CHECK(h.participants.active_occupants() == occupants);
        CHECK(occupants->snapshot().empty());

        auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base.get()}, "rpc_unconfirmed_occupants");
        {
            const auto snap = occupants->snapshot();
            CHECK_EQ(snap.size(), std::size_t{1});
            CHECK(has_occupant(snap, "Base"));
        }

        auto hold_monitor_connected = std::make_shared<std::atomic<bool>>(false);
        const vehicle_sil::detail::MonitorConnectedProbe monitor_probe =
            [hold_monitor_connected](const std::string& who, bool real_connected) {
                if (who == "Standby" && hold_monitor_connected->load(std::memory_order_acquire))
                {
                    return true;
                }
                return real_connected;
            };
        vehicle_sil::detail::set_monitor_connected_probe(&monitor_probe);
        struct ResetMonitorProbe
        {
            ~ResetMonitorProbe() { vehicle_sil::detail::set_monitor_connected_probe(nullptr); }
        } const reset_probe;

        std::mutex snap_mu;
        std::vector<config::detail::ActiveOccupant> snap_at_failure;
        bool captured_snap = false;

        WatchThreadGuard watch_guard(h);

        auto dec_p = std::make_shared<std::promise<PeerStartDecision>>();
        auto done_p = std::make_shared<std::promise<PeerStartOutcome>>();
        auto dec_f = dec_p->get_future();
        auto done_f = done_p->get_future();

        PeerStartRequest req;
        req.participant = "Standby";
        req.on_decision = [hold_monitor_connected, dec_p](const PeerStartDecision& d) {
            hold_monitor_connected->store(true, std::memory_order_release);
            dec_p->set_value(d);
        };
        req.on_complete = [occupants, &snap_mu, &snap_at_failure, &captured_snap, done_p](const PeerStartOutcome& o) {
            {
                const std::lock_guard lock(snap_mu);
                snap_at_failure = occupants->snapshot();
                captured_snap = true;
            }
            done_p->set_value(o);
        };
        CHECK(h.controls.request_peer_start(std::move(req)).accepted_for_watch);
        CHECK(dec_f.wait_for(scaled_timeout(15s)) == std::future_status::ready);
        CHECK(dec_f.get().accepted);
        CHECK(done_f.wait_for(scaled_timeout(15s)) == std::future_status::ready);
        const PeerStartOutcome out = done_f.get();

        watch_guard.join();
        vehicle_sil::detail::set_monitor_connected_probe(nullptr);
        base->stop();

        CHECK(out.completion == PeerStartCompletion::Failed);
        CHECK(out.reap_unconfirmed);
        {
            const std::lock_guard lock(snap_mu);
            CHECK(captured_snap);
            CHECK_EQ(snap_at_failure.size(), std::size_t{2});
            CHECK(has_occupant(snap_at_failure, "Base"));
            CHECK(has_occupant(snap_at_failure, "Standby"));
        }
        // After end_children() ran in watch_guard, all slots are cleared.
        CHECK(occupants->snapshot().empty());
    }

    // 3. RPC contrast (clean reap release + mid-run start/stop + end_children): clean local
    //    reap releases Standby's slot immediately; subsequent start records it; normal stop
    //    releases it; end_children() clears Base.
    {
        const TempDir dir("vsil_active_occupants_rpc_clean_");
        const CheckReport check =
            make_base_standby_check(/*standby_required=*/false, helper_wait_stdin_cmd("standby-ready"));
        WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt,
                       static_cast<int>(scaled_timeout(15s).count()),
                       static_cast<int>(scaled_timeout(15s).count()));
        const std::shared_ptr<ActiveOccupantsTable> occupants = h.participants.enable_active_occupants();
        CHECK(occupants != nullptr);

        auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
        h.start_initial_children_and_controller({base.get()}, "rpc_clean_occupants");
        CHECK_EQ(occupants->snapshot().size(), std::size_t{1});

        WatchThreadGuard watch_guard(h);

        auto done_p = std::make_shared<std::promise<PeerStartOutcome>>();
        auto done_f = done_p->get_future();
        PeerStartRequest fail_req;
        fail_req.participant = "Standby";
        ParticipantConfig early_cfg = check.config->participants[1];
        early_cfg.command = helper_immediate_exit_cmd(3);
        fail_req.effective_participant = std::move(early_cfg);
        fail_req.on_complete = [done_p](const PeerStartOutcome& o) { done_p->set_value(o); };
        CHECK(h.controls.request_peer_start(std::move(fail_req)).accepted_for_watch);
        CHECK(done_f.wait_for(scaled_timeout(15s)) == std::future_status::ready);
        const PeerStartOutcome fail_out = done_f.get();
        CHECK(fail_out.completion == PeerStartCompletion::Failed);
        CHECK(!fail_out.reap_unconfirmed);
        {
            const auto snap = occupants->snapshot();
            CHECK_EQ(snap.size(), std::size_t{1});
            CHECK(has_occupant(snap, "Base"));
            CHECK(!has_occupant(snap, "Standby"));
        }

        std::unique_ptr<InProcessEcu> standby_ok;
        const PeerStartOutcome retry_out =
            h.start_in_process_late_join("Standby", standby_ok, /*emit_samples=*/true, "standby-ready");
        CHECK(retry_out.completion == PeerStartCompletion::Started);
        {
            const auto snap = occupants->snapshot();
            CHECK_EQ(snap.size(), std::size_t{2});
            CHECK(has_occupant(snap, "Base"));
            CHECK(has_occupant(snap, "Standby"));
        }

        const PeerStopOutcome stopped =
            h.stop_in_process_ecu(standby_ok, "Standby", retry_out.connection_id, retry_out.incarnation);
        CHECK(stopped.completion == PeerStopCompletion::Stopped);
        {
            const auto snap = occupants->snapshot();
            CHECK_EQ(snap.size(), std::size_t{1});
            CHECK(has_occupant(snap, "Base"));
            CHECK(!has_occupant(snap, "Standby"));
        }

        finish_operator_stop_with_no_errors(h, watch_guard);
        base->stop();
        CHECK(occupants->snapshot().empty());
        check_no_error_findings(h.outcome);
    }

    // 4. Runner-level non-RPC vs RPC activation and post-run() rejection gate.
    {
        const TempDir dir("vsil_active_occupants_runner_gate_");
        const CheckReport check =
            make_base_standby_check(/*standby_required=*/false, helper_wait_stdin_cmd("standby-ready"));
        RunChoices choices;
        RunLimits limits;

        // 4a. Non-RPC Runner: active_occupants() stays null through prepare() and run(), and
        //     enable_active_occupants() returns null once run() has started.
        {
            StopRequests stops;
            RunControls controls(stops);
            RunPlan plan = plan_run(check, nullptr, dir.path, choices, limits, /*control_server=*/false);
            Runner runner(std::move(plan), RunObservers{}, nullptr, controls);
            CHECK(runner.active_occupants() == nullptr);
            CHECK(runner.prepare() != nullptr);
            CHECK(runner.active_occupants() == nullptr);

            ControlServerStart server;
            server.error = "simulated server start failure";
            static_cast<void>(runner.run(server));
            CHECK(runner.active_occupants() == nullptr);
            CHECK(runner.enable_active_occupants() == nullptr);
            CHECK(runner.active_occupants() == nullptr);
        }

        // 4b. RPC Runner: enable_active_occupants() succeeds idempotently before run(), and
        //     returns null once run() has started while active_occupants() retains the table.
        {
            StopRequests stops;
            RunControls controls(stops);
            RunPlan plan = plan_run(check, nullptr, dir.path, choices, limits, /*control_server=*/true);
            Runner runner(std::move(plan), RunObservers{}, nullptr, controls);
            CHECK(runner.active_occupants() == nullptr);
            CHECK(runner.prepare() != nullptr);
            const std::shared_ptr<ActiveOccupantsTable> occ = runner.enable_active_occupants();
            CHECK(occ != nullptr);
            CHECK(runner.active_occupants() == occ);
            CHECK(runner.enable_active_occupants() == occ);

            ControlServerStart server;
            server.error = "simulated server start failure";
            static_cast<void>(runner.run(server));
            CHECK(runner.enable_active_occupants() == nullptr);
            CHECK(runner.active_occupants() == occ);
        }
    }
}

TEST_CASE(run_late_join_dynamic_additions_preserve_prior_slot_metadata)
{
    const TempDir dir("vsil_late_join_dynamic_additions_");

    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    add_helper_slot(check, HelperParticipantSpec{
                               .name = "Base",
                               .command = helper_wait_stdin_cmd("base-ready"),
                               .enabled = true,
                               .required = true,
                           });

    WatchHarness h(check, dir.path, /*start_paused=*/true, std::nullopt,
                   static_cast<int>(scaled_timeout(15s).count()),
                   static_cast<int>(scaled_timeout(15s).count()));
    const std::shared_ptr<ActiveOccupantsTable> occupants = h.participants.enable_active_occupants();
    CHECK(occupants != nullptr);

    auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
    h.start_initial_children_and_controller({base.get()}, "dynamic_additions");
    CHECK(h.controller->wait_until_paused(scaled_timeout(15s)) == std::optional<SimTime>(SimTime{}));

    struct ExpectedSlot
    {
        std::string name;
        control::ConnectionId connection_id = 0;
        std::string incarnation;
        bool active = true;
    };

    const control::ConnectionId base_conn = h.outcome.participants[0].startup_connection_id;
    const std::string base_inc = std::string(h.participants.active_incarnation(0));
    CHECK(base_conn != 0);
    CHECK(!base_inc.empty());
    std::vector<ExpectedSlot> expected{ExpectedSlot{"Base", base_conn, base_inc, true}};

    const auto verify_all_slots = [&] {
        CHECK_EQ(h.outcome.participants.size(), expected.size());
        const auto snap_slots = occupants->snapshot_slots();
        CHECK_EQ(snap_slots.size(), expected.size());
        CHECK_EQ(occupants->origins().size(), expected.size() - 1);
        CHECK_EQ(h.outcome.participants[0].startup_connection_id, base_conn);

        for (std::size_t s = 0; s < expected.size(); ++s)
        {
            CHECK(h.participants.find_participant_index(expected[s].name) == std::optional<std::size_t>(s));
            CHECK(h.outcome.participants[s].name == expected[s].name);
            CHECK(h.outcome.participants[s].enabled);
            CHECK(h.participants.is_slot_active(s) == expected[s].active);
            if (expected[s].active)
            {
                CHECK(h.participants.active_incarnation(s) == expected[s].incarnation);
                CHECK(snap_slots[s].has_value());
                CHECK(snap_slots[s]->slot == std::optional<std::size_t>(s));
                CHECK(snap_slots[s]->effective_participant.name == expected[s].name);
                CHECK(snap_slots[s]->result.ecu.has_value());
            }
            else
            {
                CHECK(h.participants.active_incarnation(s).empty());
                CHECK(!snap_slots[s].has_value());
            }
        }
        for (std::size_t a = 0; a < expected.size(); ++a)
        {
            for (std::size_t b = a + 1; b < expected.size(); ++b)
            {
                CHECK(expected[a].connection_id != expected[b].connection_id);
                CHECK(expected[a].incarnation != expected[b].incarnation);
                if (expected[a].active && expected[b].active)
                {
                    CHECK(h.participants.active_incarnation(a) != h.participants.active_incarnation(b));
                }
            }
        }
    };

    verify_all_slots();

    // Declare dynamic ECUs before WatchThreadGuard so any failure unwinds watch_guard (reaping
    // helper processes) before stopping in-process ECUs while WatchHarness is still alive.
    std::vector<std::unique_ptr<InProcessEcu>> dyn_ecus;
    WatchThreadGuard watch_guard(h);

    for (int i = 1; i <= 4; ++i)
    {
        const std::string name = "Dyn" + std::to_string(i);
        const HelperParticipantSpec spec{
            .name = name,
            .command = helper_wait_stdin_cmd("dyn" + std::to_string(i) + "-ready"),
            .enabled = true,
            .required = true,
        };
        ParticipantConfig peer = make_helper_config(spec);
        peer.base_dir = dir.path;
        peer.peer_resolved_path = dir.path / (name + ".yaml");

        config::detail::UnregisteredPeerOrigin origin;
        origin.name = name;
        origin.resolved_path = process::utf8_from_path(peer.peer_resolved_path);
        origin.sha256 = "sha256-dyn-" + std::to_string(i);
        origin.definition = peer;

        PeerStartRequest req;
        req.participant = name;
        req.unregistered_origin = std::move(origin);
        req.effective_participant = std::move(peer);
        req.result = make_helper_result(spec);
        req.before_spawn = [] { return PeerStartRevalidation{.ok = true}; };

        auto pending = h.submit_start(std::move(req));
        CHECK(pending.wait_decision(10s).accepted);

        dyn_ecus.push_back(std::make_unique<InProcessEcu>(name, h.registry.uri, /*wait_for_controller=*/false));
        dyn_ecus.back()->start_async();
        dyn_ecus.back()->join_start();

        const PeerStartOutcome started = pending.wait_outcome(15s);
        CHECK(started.completion == PeerStartCompletion::Started);
        CHECK(!started.reap_unconfirmed);
        CHECK(started.connection_id != 0);
        CHECK(!started.incarnation.empty());

        expected.push_back(ExpectedSlot{name, started.connection_id, started.incarnation, true});
        verify_all_slots();
    }

    CHECK_EQ(expected.size(), std::size_t{5});

    // Cross-slot identity check: stopping Base with Dyn1's identity must be rejected.
    {
        auto done_p = std::make_shared<std::promise<PeerStopOutcome>>();
        auto done_f = done_p->get_future();
        PeerStopRequest wrong_id;
        wrong_id.participant = "Base";
        wrong_id.connection_id = expected[1].connection_id;
        wrong_id.incarnation = expected[1].incarnation;
        wrong_id.on_complete = [done_p](const PeerStopOutcome& o) { done_p->set_value(o); };
        CHECK(h.controls.request_peer_stop(std::move(wrong_id)).accepted_for_watch);
        CHECK(done_f.wait_for(scaled_timeout(10s)) == std::future_status::ready);
        const PeerStopOutcome rejected = done_f.get();
        CHECK(rejected.completion == PeerStopCompletion::Rejected);
        CHECK(rejected.decision.rejection == PeerStopRejection::ConnectionMismatch);
        verify_all_slots();
    }

    // Stop initial slot 0 (Base) using its preserved identity; slots 1..4 must remain intact.
    {
        const PeerStopOutcome stopped =
            h.stop_in_process_ecu(base, "Base", expected[0].connection_id, expected[0].incarnation);
        CHECK(stopped.completion == PeerStopCompletion::Stopped);
        expected[0].active = false;
        CHECK(h.outcome.participants[0].ending == Ending::Stopped);
        CHECK(h.outcome.participants[0].stopped_cooperatively);
        verify_all_slots();
    }

    // Stop middle dynamic slot 2 (Dyn2); surviving dynamic slots 1, 3, 4 must remain intact.
    {
        const PeerStopOutcome stopped =
            h.stop_in_process_ecu(dyn_ecus[1], "Dyn2", expected[2].connection_id, expected[2].incarnation);
        CHECK(stopped.completion == PeerStopCompletion::Stopped);
        expected[2].active = false;
        CHECK(h.outcome.participants[2].ending == Ending::Stopped);
        CHECK(h.outcome.participants[2].stopped_cooperatively);
        verify_all_slots();
    }

    finish_operator_stop_with_no_errors(h, watch_guard);
    for (auto& ecu : dyn_ecus)
    {
        if (ecu)
        {
            ecu->stop();
        }
    }
    CHECK(occupants->snapshot().empty());
    check_no_error_findings(h.outcome);
}

TEST_CASE(run_late_join_handover_before_hello_excludes_delayed_hello_maps)
{
    const TempDir dir("vsil_late_join_handover_delayed_hello_");
    const CheckReport check = make_base_standby_check(/*standby_required=*/false, helper_wait_stdin_cmd("standby"));
    WatchHarness h(check, dir.path, /*start_paused=*/false, std::nullopt,
                   static_cast<int>(scaled_timeout(15s).count()),
                   static_cast<int>(scaled_timeout(15s).count()));
    auto base = std::make_unique<InProcessEcu>("Base", h.registry.uri, /*wait_for_controller=*/true);
    h.start_initial_children_and_controller({base.get()}, "handover_delayed_hello");
    const control::ConnectionId base_conn = h.outcome.participants[0].startup_connection_id;
    const std::string base_inc = std::string(h.participants.active_incarnation(0));
    CHECK(base_conn != 0);
    CHECK(!base_inc.empty());
    CHECK(!h.participants.is_uncommitted_mid_run_peer(0, base_conn, base_inc));

    WatchThreadGuard watch_guard(h);
    CHECK(h.stop_in_process_ecu(base, "Base", base_conn, base_inc).completion == PeerStopCompletion::Stopped);

    // Restart previously-stopped enabled slot with a broken variable mapping, then hand over to
    // global stop BEFORE any new Hello arrives. No prior failed start occurred on slot 0, so
    // handed_over_start_prior is the sole exclusion state for any post-handover delayed Hello.
    PeerStartRequest req;
    req.participant = "Base";
    ParticipantConfig bad_base = check.config->participants[0];
    bad_base.command = helper_wait_stdin_cmd("handover-before-hello");
    bad_base.variables.push_back(control::VariableMapping{
        .name = "bad_handover_delayed_alias",
        .from = "nonexistent_var",
    });
    req.effective_participant = std::move(bad_base);

    auto pending = h.submit_start(std::move(req));
    CHECK(pending.wait_decision(10s).accepted);

    // Confirm no new Hello has arrived before triggering handover.
    {
        bool saw_prior_only = false;
        for (const control::PeerInfo& p : h.control.hub().peers())
        {
            if (p.participant == "Base")
            {
                CHECK_EQ(p.connection_id, base_conn);
                CHECK(p.incarnation == base_inc);
                CHECK(p.map_problems.empty());
                saw_prior_only = true;
            }
        }
        CHECK(saw_prior_only);
    }

    h.stops.request(stop_source::kStopCommand);
    h.controls.publish();
    const PeerStartOutcome out = pending.wait_outcome(15s);
    CHECK(out.completion == PeerStartCompletion::HandedOver);
    CHECK(!out.reap_unconfirmed);

    watch_guard.join();
    CHECK(!h.outcome.participants[0].reap_unconfirmed);
    CHECK(h.outcome.participants[0].enabled);
    CHECK(h.outcome.participants[0].variable_map_problems.empty());

    // Simulate a delayed unconfirmed Hello arriving AFTER handover and end_children().
    control::ConnectionId delayed_conn = 0;
    std::string delayed_inc;
    {
        HeldUnconfirmedPeer delayed_base("Base", h.registry.uri);
        CHECK(eventually([&] { return delayed_base.comm_ready.load(std::memory_order_acquire); }, 15s));
        CHECK(eventually([&] {
            for (const control::PeerInfo& p : h.control.hub().peers())
            {
                if (p.participant == "Base" && p.connection_id != base_conn && p.incarnation != base_inc &&
                    !p.map_problems.empty())
                {
                    delayed_conn = p.connection_id;
                    delayed_inc = p.incarnation;
                    return true;
                }
            }
            return false;
        }, 15s));
        delayed_base.stop();
    }
    CHECK(delayed_conn != 0 && delayed_conn != base_conn);
    CHECK(!delayed_inc.empty() && delayed_inc != base_inc);

    // Must distinguish the prior confirmed connection (NOT excluded) from the delayed unconfirmed
    // connection (excluded), so a vacuous exclude-everything bug cannot pass.
    CHECK(!h.participants.is_uncommitted_mid_run_peer(0, base_conn, base_inc));
    CHECK(h.participants.is_uncommitted_mid_run_peer(0, delayed_conn, delayed_inc));
    CHECK(h.participants.is_uncommitted_mid_run_peer(0, base_conn, delayed_inc));
    CHECK(h.participants.is_uncommitted_mid_run_peer(0, delayed_conn, base_inc));

    h.outcome.end.simulation = SimulationEnd::Interrupted;
    h.outcome.end.interrupted_by = "stop command";
    h.outcome.end.interrupted_kind = StopKind::Operator;

    h.note_late_maps();
    CHECK(h.outcome.participants[0].variable_map_problems.empty());
    check_no_error_findings(h.outcome);
}

TEST_CASE(run_participants_begin_optional_reap_preserves_first_deadline)
{
    const TempDir dir("vsil_optional_reap_deadline_");

    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    add_helper_slot(check, HelperParticipantSpec{
                               .name = "OptA",
                               .command = helper_wait_stdin_cmd("opt-a-ready"),
                               .enabled = true,
                               .required = false,
                           });
    add_helper_slot(check, HelperParticipantSpec{
                               .name = "OptB",
                               .command = helper_wait_stdin_cmd("opt-b-ready"),
                               .enabled = true,
                               .required = false,
                           });
    add_helper_slot(check, HelperParticipantSpec{
                               .name = "Standby",
                               .command = helper_wait_stdin_cmd("standby-never"),
                               .enabled = false,
                               .required = false,
                           });

    RunChoices choices;
    choices.start_timeout_ms = static_cast<int>(scaled_timeout(15s).count());
    choices.stop_timeout_ms = static_cast<int>(scaled_timeout(15s).count());
    RunLimits limits;
    limits.poll = 20ms;
    RunPlan plan = plan_run(check, nullptr, dir.path, choices, limits, /*control_server=*/true);
    plan.autonomous_batch_start = true;

    StopRequests stops;
    RunControls controls(stops);
    RunObservers observers;
    RecordingEvents events;
    RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput out(ctx);
    RunParticipants participants(ctx, out, outcome, dir.path);

    struct EndChildrenGuard
    {
        RunParticipants& participants_ref;
        StopRequests& stops_ref;
        bool done = false;
        ~EndChildrenGuard() noexcept
        {
            if (done)
            {
                return;
            }
            try
            {
                std::exception_ptr err;
                participants_ref.end_children(/*ran=*/false, stops_ref.count(), err);
            }
            catch (...)
            {
            }
        }
    } end_guard{participants, stops};

    CHECK(out.open_logs(outcome));
    CHECK(participants.start_children("silkit://127.0.0.1:8500", RunParticipants::Which::Others));
    CHECK(participants.is_slot_active(0));
    CHECK(participants.is_slot_active(1));
    CHECK(!participants.is_slot_active(2));
    CHECK(!participants.earliest_optional_reap_deadline().has_value());
    CHECK(participants.has_other_live_virtual_ecu(0));
    CHECK(participants.has_other_live_virtual_ecu(1));

    const std::chrono::steady_clock::time_point base_tp = std::chrono::steady_clock::time_point{} + 1000s;
    const std::chrono::steady_clock::time_point t_earlier = base_tp + 5s;
    const std::chrono::steady_clock::time_point t_first = base_tp + 10s;
    const std::chrono::steady_clock::time_point t_later = base_tp + 50s;

    // Only slot 0 (OptA, an existing child) gets a deadline first so nothing can hide it.
    participants.begin_optional_reap(0, t_first);
    CHECK(participants.earliest_optional_reap_deadline() == std::optional{t_first});
    CHECK(participants.has_other_live_virtual_ecu(0));  // OptB remains live
    CHECK(!participants.has_other_live_virtual_ecu(1)); // OptA is now pending optional reap

    // Calling begin_optional_reap a second time for the same child with a later or earlier
    // timestamp must preserve the first deadline.
    participants.begin_optional_reap(0, t_later);
    CHECK(participants.earliest_optional_reap_deadline() == std::optional{t_first});
    participants.begin_optional_reap(0, t_earlier);
    CHECK(participants.earliest_optional_reap_deadline() == std::optional{t_first});

    // A second existing child (OptB) can establish an earlier minimum across active children and
    // likewise preserves its own first deadline on repeated calls.
    participants.begin_optional_reap(1, t_earlier);
    CHECK(participants.earliest_optional_reap_deadline() == std::optional{t_earlier});
    CHECK(!participants.has_other_live_virtual_ecu(0));
    participants.begin_optional_reap(1, t_later);
    CHECK(participants.earliest_optional_reap_deadline() == std::optional{t_earlier});

    // A disabled slot with no child process and an out-of-range slot index must not surface in
    // earliest_optional_reap_deadline().
    participants.begin_optional_reap(2, base_tp);
    CHECK(participants.earliest_optional_reap_deadline() == std::optional{t_earlier});
    participants.begin_optional_reap(99, base_tp);
    CHECK(participants.earliest_optional_reap_deadline() == std::optional{t_earlier});

    std::exception_ptr err;
    participants.end_children(/*ran=*/false, stops.count(), err);
    end_guard.done = true;
    CHECK(!err);
}
