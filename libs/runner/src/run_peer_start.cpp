// SPDX-License-Identifier: MIT
//
// Mid-run individual peer start state machine (standby enabled: false ECUs and same-name restarts
// of reaped ECUs) without pausing surviving participants. Internal.
#include "run_participants.hpp"
#include "run_notes.hpp"
#include "run_recorder.hpp"

#include "vehicle_sil/config/detail/seen_ecu.hpp"
#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/runner/detail/run_words.hpp"
#include "vehicle_sil/runner/run_events.hpp"

#include <silkit/services/orchestration/string_utils.hpp>

#include <algorithm>
#include <chrono>
#include <exception>
#include <filesystem>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

namespace vehicle_sil::runner::detail {

namespace {

namespace orch = SilKit::Services::Orchestration;

} // namespace

void RunParticipants::restore_transient_run_state(ParticipantRun& run, const ParticipantRun& saved)
{
    ParticipantRun restored = saved;
    // Preserve cumulative run-scoped telemetry, warnings, and log provenance across rollback.
    if (!run.log.empty())
    {
        restored.log = std::move(run.log);
    }
    restored.startup_connection_id = run.startup_connection_id;
    restored.initial_sample = std::move(run.initial_sample);
    restored.observed_samples = run.observed_samples;
    restored.variable_map_problems = std::move(run.variable_map_problems);
    restored.sample_every_step_mismatch = run.sample_every_step_mismatch;
    restored.forced_individual_stop = saved.forced_individual_stop || run.forced_individual_stop;
    restored.left_processes = saved.left_processes || run.left_processes;
    restored.optional_exit_warning = run.optional_exit_warning;
    restored.control_late_messages = run.control_late_messages;
    restored.reap_unconfirmed = saved.reap_unconfirmed || run.reap_unconfirmed;
    restored.initial_inputs_cleanup_unconfirmed =
        saved.initial_inputs_cleanup_unconfirmed || run.initial_inputs_cleanup_unconfirmed;
    run = std::move(restored);
}

void RunParticipants::reset_transient_run_state_for_start(ParticipantRun& run)
{
    run.start_error.clear();
    run.ending = Ending::NotStarted;
    run.exit.reset();
    run.missing_at_start = false;
    run.stopped_after_end = false;
    run.stop_request_failed = false;
    run.end_cut_short = false;
    run.stopped_cooperatively = false;
}

std::optional<std::chrono::steady_clock::time_point> RunParticipants::active_peer_op_deadline() const noexcept
{
    if (has_active_peer_stop())
    {
        return active_peer_stop_deadline();
    }
    if (!has_active_peer_start())
    {
        return std::nullopt;
    }
    const ActivePeerStartOp& op = *active_start_op_;
    if (op.phase == PeerStartPhase::ReapingFailed)
    {
        if (!op.observed_exit && !op.force_requested && op.graceful_deadline != std::chrono::steady_clock::time_point{})
        {
            return std::min(op.graceful_deadline, op.reap_deadline);
        }
        return op.reap_deadline;
    }
    return op.deadline;
}

RunParticipants::BeginStartResult RunParticipants::begin_individual_start(
    PeerStartRequest& request, SimulationController& controller, control::Hub& hub,
    control_silkit::HubTransport& transport, RunNotes& notes, RunRecorder& recorder,
    std::chrono::steady_clock::time_point now,
    const std::function<bool()>& global_stop_pending)
{
    BeginStartResult out;
    out.participant = request.participant;

    const auto reject = [&](PeerStartRejection code, std::string detail,
                            std::vector<config::Finding> findings = {}) -> BeginStartResult {
        out.rejection = code;
        out.detail = std::move(detail);
        out.findings = std::move(findings);
        return std::move(out);
    };
    const auto controller_running = [&controller] {
        return !controller.runtime().stop_requested() &&
               controller.runtime().state() == orch::ParticipantState::Running;
    };
    const auto failed_bridge = [this]() -> std::optional<std::string> {
        for (std::size_t i = 0; i < outcome_.participants.size(); ++i)
        {
            const ParticipantRun& p = outcome_.participants[i];
            if (!stops_run(p))
            {
                continue;
            }
            if (p.exit.has_value() || (i < children_.size() && children_[i] && children_[i]->poll().has_value()))
            {
                return p.name;
            }
        }
        return std::nullopt;
    };

    if (request.participant.empty())
    {
        return reject(PeerStartRejection::InvalidRequest, "mid-run start requires a non-empty participant name");
    }
    if (request.effective_participant && request.effective_participant->name != request.participant)
    {
        return reject(PeerStartRejection::InvalidRequest,
                      "effective_participant name '" + request.effective_participant->name +
                          "' does not match requested participant '" + request.participant + "'");
    }
    if ((global_stop_pending && global_stop_pending()) || !controller_running())
    {
        return reject(PeerStartRejection::NotRunning,
                      "global stop or run end arrived before mid-run start acceptance");
    }
    if (const auto failed = controller.failed_participant())
    {
        out.failed_peer = *failed;
        return reject(PeerStartRejection::PrecedingFault,
                      "required participant '" + *failed + "' already left the simulation");
    }
    if (const auto bridge = failed_bridge())
    {
        out.failed_peer = *bridge;
        return reject(PeerStartRejection::PrecedingFault,
                      "bridge participant '" + *bridge + "' already left the simulation");
    }

    const auto slot_opt = find_participant_index(request.participant);
    const bool added = !slot_opt;
    const std::size_t slot = slot_opt.value_or(outcome_.participants.size());
    const bool dynamic = slot >= ctx_.config.participants.size();
    if (dynamic && !request.unregistered_origin)
    {
        return reject(PeerStartRejection::UnknownParticipant,
                      "participant '" + request.participant + "' is not a defined slot in this run");
    }
    if (dynamic && !active_occupants_)
    {
        // Tracking starts before the vehicle. Enabling it here would miss existing occupants.
        return reject(PeerStartRejection::UnsupportedRun,
                      "adding a peer requires active occupant tracking from run startup");
    }
    if (request.unregistered_origin)
    {
        const auto& origin = *request.unregistered_origin;
        const auto& peer = request.effective_participant;
        const bool initial = ctx_.plan.individual_initial_start && slot == 0 && peer &&
                             !ctx_.config.participants.empty() &&
                             ctx_.config.participants.front().peer_resolved_path == peer->peer_resolved_path &&
                             ctx_.config.participants.front().command == peer->command;
        if ((!dynamic && !initial) || !request.before_spawn || !request.result || !peer ||
            !peer->required || !origin.definition || origin.name != request.participant ||
            origin.resolved_path.empty() || origin.sha256.empty() || origin.definition->name != origin.name ||
            origin.definition->command != peer->command || origin.definition->base_dir != peer->base_dir ||
            origin.definition->peer_resolved_path != peer->peer_resolved_path)
        {
            return reject(PeerStartRejection::InvalidRequest, "missing or inconsistent approved peer definition");
        }
        if (dynamic)
        {
            for (const auto& fixed : active_occupants_->origins())
            {
                if ((fixed.name == origin.name || fixed.resolved_path == origin.resolved_path) &&
                    (fixed.name != origin.name || fixed.resolved_path != origin.resolved_path ||
                     fixed.sha256 != origin.sha256))
                {
                    return reject(PeerStartRejection::RevalidationFailed,
                                  "the Run already accepted a different peer definition");
                }
            }
        }
    }
    ParticipantRun candidate;
    if (added)
    {
        candidate.name = request.participant;
        candidate.enabled = false;
        candidate.required = false;
    }
    ParticipantRun& target = added ? candidate : outcome_.participants[slot];

    if (is_slot_active(slot))
    {
        return reject(PeerStartRejection::AlreadyActive,
                      "participant '" + request.participant + "' is already active or still reaping");
    }

    config::ParticipantConfig effective_p =
        request.effective_participant ? *request.effective_participant : ctx_.config.participants[slot];
    effective_p.enabled = true;

    if (stops_run(target) || target.manual || effective_p.manual || effective_p.role != config::ParticipantRole::Ecu ||
        !effective_p.describe)
    {
        return reject(PeerStartRejection::UnsupportedTarget,
                      "participant '" + request.participant +
                          "' is not a launcher-managed described ECU eligible for mid-run late join");
    }

    if (!request.result && slot >= ctx_.check.participants.size())
    {
        return reject(PeerStartRejection::UnsupportedTarget,
                      "participant '" + request.participant +
                          "' lacks executable probe metadata required for mid-run late join");
    }
    const config::ParticipantResult& ecu_result =
        request.result ? *request.result : ctx_.check.participants[slot];
    if (!ecu_result.ecu || ecu_result.executable.empty())
    {
        return reject(PeerStartRejection::UnsupportedTarget,
                      "participant '" + request.participant +
                          "' lacks executable probe metadata required for mid-run late join");
    }
    const config::SeenEcu seen(effective_p, *ecu_result.ecu);
    if (!seen.takes(ecu_executable::kFeatureAutonomousLateJoin))
    {
        return reject(PeerStartRejection::UnsupportedTarget,
                      "participant '" + request.participant + "' does not advertise the '" +
                          std::string(ecu_executable::kFeatureAutonomousLateJoin) + "' capability");
    }

    const std::string& uri = !registry_uri_.empty() ? registry_uri_ : outcome_.setup.registry_uri;
    if (uri.empty())
    {
        return reject(PeerStartRejection::UnsupportedRun,
                      "simulation registry URI is unavailable for mid-run peer start");
    }

    // Run optional pre-spawn revalidation hook before mutating any slot, log, or Hub state.
    if (request.before_spawn)
    {
        PeerStartRevalidation reval = request.before_spawn();
        if ((global_stop_pending && global_stop_pending()) || !controller_running())
        {
            return reject(PeerStartRejection::NotRunning,
                          "global stop or run end arrived during mid-run start revalidation");
        }
        if (const auto failed = controller.failed_participant())
        {
            out.failed_peer = *failed;
            return reject(PeerStartRejection::PrecedingFault,
                          "required participant '" + *failed + "' already left the simulation");
        }
        if (const auto bridge = failed_bridge())
        {
            out.failed_peer = *bridge;
            return reject(PeerStartRejection::PrecedingFault,
                          "bridge participant '" + *bridge + "' already left the simulation");
        }
        if (!reval.ok)
        {
            std::string detail = std::move(reval.detail);
            if (detail.empty() && !reval.findings.empty())
            {
                detail = reval.findings.front().message;
            }
            if (detail.empty())
            {
                detail = "pre-spawn revalidation rejected mid-run start of '" + request.participant + "'";
            }
            return reject(PeerStartRejection::RevalidationFailed, std::move(detail), std::move(reval.findings));
        }
    }

    // Stage single-use --initial-inputs before mutating slot or Hub state.
    if (added)
    {
        // Reserve before publishing any slot, so allocation cannot leave parallel vectors
        // with different lengths during teardown. No reference into the old outcome is held.
        const auto n = slot + 1;
        outcome_.participants.reserve(n);
        startup_incarnations_.reserve(n);
        uncommitted_mid_run_peer_.reserve(n);
        handed_over_start_prior_.reserve(n);
        optional_reap_deadlines_.reserve(n);
        gates_.reserve(n);
        children_.reserve(n);
        initial_input_files_.emplace_back();
    }
    bool staged_initial_inputs = false;
    struct StagedInitialInputsGuard
    {
        RunParticipants& owner;
        std::size_t slot = 0;
        bool& staged;
        bool provisional;
        bool disarmed = false;

        ~StagedInitialInputsGuard() noexcept
        {
            if (staged && !disarmed)
            {
                owner.cleanup_initial_input_file(slot);
            }
            if (provisional)
            {
                owner.initial_input_files_.pop_back();
            }
        }
    } staged_inputs_guard{*this, slot, staged_initial_inputs, added};

    if (!request.initial_inputs.empty())
    {
        const control::MappedSchema fallback_schema = seen.variables();
        const control::MappedSchema* schema =
            request.mapped_variables ? &*request.mapped_variables : &fallback_schema;
        std::string stage_err;
        if (!stage_initial_inputs(slot, request.initial_inputs, schema, stage_err))
        {
            cleanup_initial_input_file(slot);
            return reject(PeerStartRejection::InvalidRequest, std::move(stage_err));
        }
        staged_initial_inputs = true;
    }

    // Verify disconnected SIL Kit state and clear stale terminal status strictly before spawning.
    if (!controller.runtime().clear_disconnected_peer_status(request.participant))
    {
        if (!controller_running() || (global_stop_pending && global_stop_pending()))
        {
            return reject(PeerStartRejection::NotRunning,
                          "global stop or run end arrived before mid-run start spawn");
        }
        if (const auto failed = controller.failed_participant())
        {
            out.failed_peer = *failed;
            return reject(PeerStartRejection::PrecedingFault,
                          "required participant '" + *failed + "' already left the simulation");
        }
        return reject(PeerStartRejection::AlreadyActive,
                      "participant '" + request.participant +
                          "' still has active or unconfirmed SIL Kit peer state");
    }

    std::string log_err;
    if (!out_.ensure_log_open(slot, target, log_err))
    {
        return reject(PeerStartRejection::RevalidationFailed, std::move(log_err));
    }

    // Capture any prior transport link and Hub peer identities so WaitingConfirm only accepts the
    // new generation, per-participant VersionMismatch retries are isolated from unrelated frames,
    // and failed/handed-over attempts can be excluded from RunControl::note_late_maps().
    control::ConnectionId prior_connection_id = 0;
    std::string prior_incarnation;
    std::uint64_t prior_version_mismatches = 0;
    if (const auto prior_link = transport.link(request.participant))
    {
        prior_connection_id = prior_link->connection_id;
        prior_incarnation = prior_link->incarnation;
        prior_version_mismatches = prior_link->version_mismatches;
    }
    control::ConnectionId prior_hub_connection_id = 0;
    std::string prior_hub_incarnation;
    for (const control::PeerInfo& info : hub.peers())
    {
        if (info.participant == request.participant)
        {
            prior_hub_connection_id = info.connection_id;
            prior_hub_incarnation = info.incarnation;
            break;
        }
    }

    const bool sample_every_step =
        request.sample_every_step.value_or(slot < ctx_.plan.members.size() ? ctx_.plan.members[slot].sample_every_step
                                                                           : false);
    std::vector<std::string> arguments = participant_arguments(
        ctx_.config, effective_p, uri, /*stands_still_before_start=*/false, sample_every_step,
        ctx_.plan.start_timeout_ms, ctx_.plan.stop_timeout_ms, ctx_.plan.ecu_start_margin.count(),
        /*autonomous_batch_start=*/false, /*autonomous_late_join=*/true);
    if (staged_initial_inputs && slot < initial_input_files_.size() && !initial_input_files_[slot].empty())
    {
        arguments.emplace_back(ecu_executable::kInitialInputsArgument);
        arguments.push_back(process::utf8_from_path(initial_input_files_[slot]));
    }

    const std::filesystem::path executable = normalize_participant_executable(ecu_result.executable);
    std::filesystem::path work_dir;
    if (!request.working_directory.empty())
    {
        work_dir = without_dots(process::path_from_utf8(request.working_directory));
    }
    else if (!effective_p.base_dir.empty())
    {
        work_dir = without_dots(std::filesystem::absolute(effective_p.base_dir));
    }
    else
    {
        work_dir = without_dots(std::filesystem::absolute(base_));
    }

    const std::string listen_value(config::listen_variable_value(ctx_.config));
    const std::string socket_dir = ensure_socket_dir();

    // Emit the pre-spawn log line before mutating Hub, notes, or ParticipantRun so a throwing
    // observer leaves slot and Hub state untouched.
    out_.say("starting " + request.participant + " (mid-run): " + command_text(executable, arguments));

    // Authoritative Hub pre-spawn sequence (mid-run start only).
    // No rejection points remain. The watch thread is the sole slot writer. A spawn
    // failure is an accepted attempt and keeps the same clean definition for retry.
    if (added)
    {
        recorder.add_participant(request.participant);
        startup_incarnations_.emplace_back();
        uncommitted_mid_run_peer_.emplace_back();
        handed_over_start_prior_.emplace_back();
        optional_reap_deadlines_.emplace_back();
        gates_.emplace_back();
        children_.emplace_back();
        outcome_.participants.push_back(std::move(candidate));
        staged_inputs_guard.provisional = false;
        active_occupants_->remember(std::move(*request.unregistered_origin));
    }
    ParticipantRun& run = outcome_.participants[slot];
    hub.retain_incarnation_history(request.participant);
    hub.set_variable_map(request.participant, effective_p.variables);
    static_cast<void>(hub.expect_late_join(request.participant));

    notes.reset_joined(slot);

    std::unique_ptr<process::Process> child;
    auto gate = std::make_shared<ChildOutputGate>([this, slot](std::string_view line) { out_.on_line(slot, line); });
    struct AbandonGateOnUnwind
    {
        std::shared_ptr<ChildOutputGate> gate;
        ~AbandonGateOnUnwind() noexcept
        {
            if (gate)
            {
                gate->abandon();
            }
        }
    } gate_guard{gate};

    process::ProcessOptions proc_opts;
    proc_opts.working_directory = work_dir;
    proc_opts.input = true;
    proc_opts.on_line = [gate](process::Stream, std::string_view line) { gate->on_line(line); };
    proc_opts.environment.emplace_back(kListenOnNetworkVariable, listen_value);
    proc_opts.environment.emplace_back("VEHICLE_SIL_COOPERATIVE_STOP_STDIN", "1");
#ifndef _WIN32
    proc_opts.environment.emplace_back(kSocketDirectoryVariable, socket_dir);
#endif

    std::string spawn_error;
    try
    {
        child = std::make_unique<process::Process>(executable, arguments, std::move(proc_opts));
    }
    catch (const process::StartError& e)
    {
        spawn_error = one_line(e.what());
    }
    catch (const std::system_error& e)
    {
        spawn_error = one_line(e.what());
    }

    if (!child)
    {
        PeerStartOutcome failed;
        failed.completion = PeerStartCompletion::Failed;
        failed.decision.accepted = true;
        failed.decision.rejection = PeerStartRejection::None;
        failed.decision.participant = request.participant;
        failed.reap_unconfirmed = false;
        failed.detail = spawn_error;
        out.immediate_outcome = std::move(failed);
        return out;
    }

    // Prepare ActivePeerStartOp before mutating run or transferring callback ownership, then
    // commit slot ownership and active_start_op_ before invoking potentially throwing observers
    // (participant_started / held.on_line) so teardown always hands over and reaps cleanly.
    ActivePeerStartOp op;
    op.slot = slot;
    op.phase = PeerStartPhase::WaitingConfirm;
    op.deadline = now + std::chrono::milliseconds(ctx_.plan.start_timeout_ms);
    op.effective_participant = std::move(effective_p);
    op.working_directory = process::utf8_from_path(work_dir);
    op.step = seen.step();
    op.sample_every_step = sample_every_step;
    op.prior_connection_id = prior_connection_id;
    op.prior_incarnation = std::move(prior_incarnation);
    op.prior_version_mismatches = prior_version_mismatches;
    op.prior_hub_connection_id = prior_hub_connection_id;
    op.prior_hub_incarnation = std::move(prior_hub_incarnation);
    op.saved_run = run;
    op.decision.accepted = true;
    op.decision.rejection = PeerStartRejection::None;
    op.decision.participant = request.participant;

    const long pid = child->id();
    op.on_complete = std::move(request.on_complete);
    reset_transient_run_state_for_start(run);
    gates_[slot] = gate;
    children_[slot] = std::move(child);
    active_start_op_.emplace(std::move(op));
    if (active_occupants_)
    {
        active_occupants_->set(slot,
                               config::detail::ActiveOccupant{active_start_op_->effective_participant, ecu_result});
    }
    staged_inputs_guard.disarmed = true;

    {
        const auto held = out_.hold();
        out_.event([&](RunEvents& e) {
            std::vector<std::string> command{process::shown_path(executable)};
            command.insert(command.end(), arguments.begin(), arguments.end());
            e.participant_started(request.participant, pid, command, run.log);
        });
        const std::vector<std::string> early_lines = gate->release();
        gate_guard.gate.reset();
        for (const std::string& line : early_lines)
        {
            held.on_line(slot, line);
        }
    }

    out.started_waiting = true;
    out.accepted_decision = &active_start_op_->decision;
    return out;
}

RunParticipants::ActiveStartStep RunParticipants::step_active_peer_start(
    SimulationController& controller, control::Hub& hub, control_silkit::HubTransport& transport,
    std::chrono::steady_clock::time_point now, const std::function<bool()>& global_stop_pending)
{
    if (!active_start_op_ || active_start_op_->handed_over)
    {
        return {};
    }
    ActivePeerStartOp& op = *active_start_op_;
    const std::size_t slot = op.slot;
    ParticipantRun& run = outcome_.participants[slot];
    process::Process& proc = *children_[slot];

    const auto controller_running = [&controller] {
        return !controller.runtime().stop_requested() &&
               controller.runtime().state() == orch::ParticipantState::Running;
    };

    if ((global_stop_pending && global_stop_pending()) || !controller_running())
    {
        return {};
    }
    if (const auto failed = controller.failed_participant())
    {
        return ActiveStartStep{.failed_peer = *failed};
    }

    const auto enter_reaping_failed = [&](std::string detail) {
        op.phase = PeerStartPhase::ReapingFailed;
        op.failure_detail = std::move(detail);
        const auto stop_budget = std::chrono::milliseconds(ctx_.plan.stop_timeout_ms);
        op.reap_deadline = now + stop_budget;
        if (!op.observed_exit)
        {
            if (auto st = proc.poll())
            {
                op.observed_exit = *st;
            }
        }
        if (!op.observed_exit)
        {
            static_cast<void>(proc.close_input());
            const bool sent = proc.request_stop();
            if (!sent)
            {
                if (auto st = proc.poll())
                {
                    op.observed_exit = *st;
                }
                else
                {
                    const process::ForceStopResult forced = proc.request_force_stop();
                    if (forced.outcome == process::ForceStopOutcome::AlreadyExited)
                    {
                        op.observed_exit = forced.exit ? forced.exit : proc.poll();
                    }
                    else if (forced.outcome == process::ForceStopOutcome::Sent)
                    {
                        op.force_requested = true;
                    }
                    else if (forced.outcome == process::ForceStopOutcome::Failed)
                    {
                        op.force_stop_error = forced.os_error;
                    }
                }
            }
            else
            {
                const auto grace = std::min(stop_budget / 2, std::chrono::milliseconds(1000));
                op.graceful_deadline = now + grace;
            }
        }
    };

    const auto finish_failed = [&](std::string detail, bool reap_unconfirmed) -> ActiveStartStep {
        ActiveStartStep step;
        step.slot = slot;
        PeerStartOutcome& res = step.completed_outcome.emplace();
        res.completion = PeerStartCompletion::Failed;
        res.decision = std::move(op.decision);
        res.exit = op.observed_exit;
        res.reap_unconfirmed = reap_unconfirmed;
        res.detail = std::move(detail);
        step.on_complete = std::move(op.on_complete);
        for (const control::PeerInfo& info : hub.peers())
        {
            if (info.participant == run.name &&
                (info.connection_id != op.prior_hub_connection_id || info.incarnation != op.prior_hub_incarnation))
            {
                record_uncommitted_mid_run_peer(slot, info.connection_id, info.incarnation);
                break;
            }
        }
        cleanup_initial_input_file(slot);
        if (!reap_unconfirmed)
        {
            restore_transient_run_state(run, op.saved_run);
        }
        else
        {
            run.reap_unconfirmed = true;
            if (slot < handed_over_start_prior_.size())
            {
                handed_over_start_prior_[slot] =
                    UncommittedMidRunPeer{op.prior_hub_connection_id, op.prior_hub_incarnation};
            }
        }
        active_start_op_.reset();
        return step;
    };

    if (op.phase == PeerStartPhase::WaitingConfirm)
    {
        if (auto st = proc.poll())
        {
            op.observed_exit = *st;
            enter_reaping_failed("participant '" + run.name + "' exited before mid-run start completed (" +
                                 exit_text(*st) + ")");
        }
        else
        {
            const std::optional<control_silkit::LinkInfo> link = transport.link(run.name);
            const bool new_version_mismatch =
                link && link->state == control_silkit::LinkState::VersionMismatch &&
                link->version_mismatches > op.prior_version_mismatches;
            if (new_version_mismatch)
            {
                enter_reaping_failed("participant '" + run.name + "' control wire version mismatch (version " +
                                     std::to_string(link->version) + ")");
            }
            else
            {
                PeerStatus peer = controller.runtime().peer_status(run.name);
                if (!is_running(peer) && !has_finished(peer))
                {
                    controller.runtime().refresh_peer_statuses();
                    peer = controller.runtime().peer_status(run.name);
                }
                if (has_finished(peer))
                {
                    enter_reaping_failed("participant '" + run.name +
                                         "' left SIL Kit before mid-run start completed (state " +
                                         orch::to_string(*peer.state) + ")");
                }
                else
                {
                    const bool new_connected_link = link && link->state == control_silkit::LinkState::Connected &&
                                                    link->connection_id != 0 &&
                                                    link->connection_id != op.prior_connection_id &&
                                                    !link->incarnation.empty() &&
                                                    link->incarnation != op.prior_incarnation;
                    if (new_connected_link && !link->ready && now < op.deadline)
                    {
                        // Re-probe unready links on the watch poll cadence so a paused or
                        // zero-ECU-paused late join recovers if the initial on_hello() probe was
                        // dropped before SIL Kit finished matching the command topic.
                        static_cast<void>(transport.probe(run.name));
                    }
                    if (is_running(peer) && new_connected_link && link->ready)
                    {
                        bool child_exited = false;
                        control::ConnectionId committed_h = 0;
                        std::string committed_incarnation;
                        const control::ConnectionId candidate_h = link->connection_id;
                        const std::size_t link_variables = link->variables;
                        // Strictly preserves lock order:
                        // HubTransport::handler_mutex -> Hub::mutex_ -> ParticipantRuntime::(control_mutex_, peers_mutex_)
                        // with lifecycle_->State() == Running checked outside with_gate.
                        const std::optional<PeerStopAcceptResult> maybe_commit =
                            controller.commit_startup_peer_obligation_guarded(
                                run.name, op.effective_participant.required,
                                [&](const std::function<void()>& commit) {
                                    static_cast<void>(transport.with_ready_link(
                                        run.name, candidate_h,
                                        [&](control::ConnectionId live_h, std::string_view live_inc) {
                                            if (live_inc.empty() || live_inc == op.prior_incarnation)
                                            {
                                                return;
                                            }
                                            static_cast<void>(hub.with_connected_peer(
                                                run.name, live_h, live_inc,
                                                [&](control::ConnectionId hub_h, std::string_view hub_inc,
                                                    std::uint64_t) {
                                                    if (hub_inc.empty())
                                                    {
                                                        return;
                                                    }
                                                    if (auto exited_st = proc.poll())
                                                    {
                                                        op.observed_exit = *exited_st;
                                                        child_exited = true;
                                                        return;
                                                    }
                                                    committed_h = hub_h;
                                                    committed_incarnation.assign(hub_inc);
                                                    commit();
                                                }));
                                        }));
                                },
                                global_stop_pending);
                        if (maybe_commit)
                        {
                            if (maybe_commit->status == PeerStopAcceptStatus::Accepted &&
                                !committed_incarnation.empty())
                            {
                                startup_incarnations_[slot] = committed_incarnation;
                                if (slot < uncommitted_mid_run_peer_.size())
                                {
                                    uncommitted_mid_run_peer_[slot].reset();
                                }
                                if (slot < handed_over_start_prior_.size())
                                {
                                    handed_over_start_prior_[slot].reset();
                                }
                                run.enabled = true;
                                run.required = op.effective_participant.required;
                                run.control = ControlLink::Connected;
                                run.control_variables = link_variables;
                                run.effective_participant = op.effective_participant;
                                run.working_directory = op.working_directory;
                                if (op.step)
                                {
                                    run.step = *op.step;
                                }
                                // Preserve cumulative warnings/findings and never overwrite non-zero startup_connection_id.
                                const std::vector<control::PeerInfo> peers = hub.peers();
                                const auto peer_it = std::find_if(
                                    peers.begin(), peers.end(),
                                    [&run](const control::PeerInfo& info) { return info.participant == run.name; });
                                if (peer_it != peers.end())
                                {
                                    run.control_variables = peer_it->schema.size();
                                    for (const std::string& problem : peer_it->map_problems)
                                    {
                                        if (std::find(run.variable_map_problems.begin(),
                                                      run.variable_map_problems.end(),
                                                      problem) == run.variable_map_problems.end())
                                        {
                                            run.variable_map_problems.push_back(problem);
                                        }
                                    }
                                    if (op.sample_every_step && !run.sample_every_step_mismatch &&
                                        peer_it->sample_period > SimDuration::zero() &&
                                        (peer_it->step <= SimDuration::zero() ||
                                         peer_it->sample_period > peer_it->step))
                                    {
                                        run.sample_every_step_mismatch =
                                            SampleEveryStepMismatch{peer_it->sample_period, peer_it->step};
                                    }
                                }
                                close_on_sole_optional_exit_ = false;
                                cleanup_initial_input_file(slot);

                                ActiveStartStep step;
                                step.slot = slot;
                                PeerStartOutcome& res = step.completed_outcome.emplace();
                                res.completion = PeerStartCompletion::Started;
                                res.decision = std::move(op.decision);
                                res.connection_id = committed_h;
                                res.incarnation = std::move(committed_incarnation);
                                step.on_complete = std::move(op.on_complete);
                                active_start_op_.reset();
                                return step;
                            }
                            if (maybe_commit->status == PeerStopAcceptStatus::OtherRequiredFailed ||
                                maybe_commit->status == PeerStopAcceptStatus::TargetAlreadyLeft)
                            {
                                return ActiveStartStep{.failed_peer = maybe_commit->failed_peer};
                            }
                            if (maybe_commit->status == PeerStopAcceptStatus::ControllerNotRunning)
                            {
                                return {};
                            }
                            if (now >= op.deadline || has_finished(controller.runtime().peer_status(run.name)))
                            {
                                enter_reaping_failed("participant '" + run.name +
                                                     "' left Running before mid-run start commit completed");
                            }
                        }
                        else if (child_exited)
                        {
                            enter_reaping_failed("participant '" + run.name +
                                                 "' exited before mid-run start commit completed (" +
                                                 exit_text(*op.observed_exit) + ")");
                        }
                        else if (now >= op.deadline)
                        {
                            enter_reaping_failed("participant '" + run.name +
                                                 "' control link disconnected before mid-run start commit completed");
                        }
                    }
                    else if (now >= op.deadline)
                    {
                        enter_reaping_failed("participant '" + run.name +
                                             "' did not reach Running and ready control link within " +
                                             std::to_string(ctx_.plan.start_timeout_ms) + " ms");
                    }
                }
            }
        }
    }

    if (op.phase != PeerStartPhase::ReapingFailed)
    {
        return {};
    }

    // ReapingFailed: non-blockingly stop/kill ONLY children_[slot], reap descendants + output +
    // Hub & Monitor disconnect, and restore transient slot state so surviving ECUs stay healthy.
    if (op.force_stop_error)
    {
        return finish_failed("failed mid-run start could not force-stop '" + run.name + "' (os error " +
                                 std::to_string(*op.force_stop_error) + ")",
                             /*reap_unconfirmed=*/true);
    }
    if (!op.observed_exit)
    {
        if (auto st = proc.poll())
        {
            op.observed_exit = *st;
        }
        else if (!op.force_requested && now >= op.graceful_deadline)
        {
            const process::ForceStopResult forced = proc.request_force_stop();
            if (forced.outcome == process::ForceStopOutcome::AlreadyExited)
            {
                op.observed_exit = forced.exit ? forced.exit : proc.poll();
            }
            else if (forced.outcome == process::ForceStopOutcome::Failed)
            {
                return finish_failed("failed mid-run start could not force-stop '" + run.name + "' (os error " +
                                         std::to_string(forced.os_error) + ")",
                                     /*reap_unconfirmed=*/true);
            }
            else
            {
                op.force_requested = true;
            }
        }
    }

    bool tree_ok = false;
    if (op.force_requested)
    {
        const process::TreeReapResult reaped = proc.wait_tree_reaped(std::chrono::milliseconds(0));
        if (reaped.exit && !op.observed_exit)
        {
            op.observed_exit = *reaped.exit;
        }
        if (reaped.status == process::TreeReapStatus::Error)
        {
            return finish_failed("failed mid-run start could not confirm process tree reaping (os error " +
                                     std::to_string(reaped.os_error) + ")",
                                 /*reap_unconfirmed=*/true);
        }
        if (reaped.status == process::TreeReapStatus::DescendantsRemaining && now < op.reap_deadline)
        {
            static_cast<void>(proc.request_force_stop_descendants());
        }
        tree_ok = reaped.status == process::TreeReapStatus::Confirmed;
    }
    else
    {
        const process::DescendantsCheck desc = proc.check_descendants();
        if (desc.state == process::DescendantsState::Error)
        {
            return finish_failed("failed mid-run start could not confirm process tree reaping (os error " +
                                     std::to_string(desc.os_error) + ")",
                                 /*reap_unconfirmed=*/true);
        }
        if (op.observed_exit && desc.state == process::DescendantsState::Running && now < op.reap_deadline)
        {
            run.left_processes = true;
            static_cast<void>(proc.request_force_stop_descendants());
        }
        tree_ok = desc.state == process::DescendantsState::None;
    }

    if (proc.output_failed())
    {
        return finish_failed("output stream reading failed while reaping failed mid-run start of '" + run.name + "'",
                             /*reap_unconfirmed=*/true);
    }

    const auto hub_connection_gone = [&] {
        const std::vector<control::LatestValues> latest = hub.latest_of({run.name});
        return latest.empty() || !latest.front().connected;
    };
    const auto monitor_disconnected = [&] {
        return controller.runtime().is_peer_disconnected_confirmed(run.name);
    };
    if (!hub_connection_gone() || !monitor_disconnected())
    {
        controller.runtime().refresh_peer_statuses();
    }

    const bool exit_ok = op.observed_exit.has_value();
    const bool output_ok = proc.output_closed();
    const bool hub_ok = hub_connection_gone();
    const bool monitor_ok = monitor_disconnected();
    if (exit_ok && tree_ok && output_ok && hub_ok && monitor_ok)
    {
        release_reaped_child(slot);
        return finish_failed(std::move(op.failure_detail), /*reap_unconfirmed=*/false);
    }

    if (now < op.reap_deadline)
    {
        return {};
    }

    static_cast<void>(proc.wait_tree_reaped(std::chrono::milliseconds(1)));
    return finish_failed("failed mid-run start of '" + run.name + "' could not confirm " +
                             std::string(missing_reap_reason(exit_ok, tree_ok, output_ok, hub_ok)) +
                             " within stop_timeout_ms",
                         /*reap_unconfirmed=*/true);
}

std::optional<std::pair<PeerStartOutcome, std::function<void(const PeerStartOutcome&)>>>
RunParticipants::hand_over_active_peer_start(const control::Hub* hub)
{
    if (!active_start_op_ || active_start_op_->handed_over)
    {
        return std::nullopt;
    }
    ActivePeerStartOp& op = *active_start_op_;
    op.handed_over = true;
    if (hub != nullptr && op.slot < outcome_.participants.size())
    {
        const std::string& name = outcome_.participants[op.slot].name;
        for (const control::PeerInfo& info : hub->peers())
        {
            if (info.participant == name &&
                (info.connection_id != op.prior_hub_connection_id || info.incarnation != op.prior_hub_incarnation))
            {
                record_uncommitted_mid_run_peer(op.slot, info.connection_id, info.incarnation);
                break;
            }
        }
    }
    if (op.slot < handed_over_start_prior_.size())
    {
        handed_over_start_prior_[op.slot] =
            UncommittedMidRunPeer{op.prior_hub_connection_id, op.prior_hub_incarnation};
    }
    if (!op.observed_exit && op.slot < children_.size() && children_[op.slot])
    {
        if (auto st = children_[op.slot]->poll())
        {
            op.observed_exit = *st;
        }
    }
    PeerStartOutcome out;
    out.completion = PeerStartCompletion::HandedOver;
    out.decision = std::move(op.decision);
    out.exit = op.observed_exit;
    out.reap_unconfirmed = false;
    out.detail = "handed over to global run end";
    auto cb = std::move(op.on_complete);
    op.on_complete = nullptr;
    return std::pair{std::move(out), std::move(cb)};
}

void RunParticipants::record_uncommitted_mid_run_peer(std::size_t slot, control::ConnectionId connection_id,
                                                      std::string incarnation)
{
    if (slot >= uncommitted_mid_run_peer_.size())
    {
        return;
    }
    uncommitted_mid_run_peer_[slot] = UncommittedMidRunPeer{connection_id, std::move(incarnation)};
}

bool RunParticipants::is_uncommitted_mid_run_peer(std::size_t i, control::ConnectionId connection_id,
                                                  std::string_view incarnation) const noexcept
{
    if (i < uncommitted_mid_run_peer_.size() && uncommitted_mid_run_peer_[i].has_value())
    {
        const UncommittedMidRunPeer& recorded = *uncommitted_mid_run_peer_[i];
        if ((recorded.connection_id != 0 && recorded.connection_id == connection_id) ||
            (!recorded.incarnation.empty() && recorded.incarnation == incarnation))
        {
            return true;
        }
    }
    if (i < handed_over_start_prior_.size() && handed_over_start_prior_[i].has_value())
    {
        const UncommittedMidRunPeer& prior = *handed_over_start_prior_[i];
        if (connection_id != prior.connection_id || incarnation != prior.incarnation)
        {
            return true;
        }
    }
    return false;
}

RunParticipants::HandedOverPeerOp RunParticipants::hand_over_active_peer_op(const control::Hub* hub)
{
    HandedOverPeerOp out;
    out.stop = hand_over_active_peer_stop();
    out.start = hand_over_active_peer_start(hub);
    return out;
}

} // namespace vehicle_sil::runner::detail
