// SPDX-License-Identifier: MIT
#include "run_start.hpp"

#include "run_watch.hpp"
#include "time_commands_internal.hpp"
#include "vehicle_sil/runner/detail/run_words.hpp"

#include <silkit/services/orchestration/string_utils.hpp>

#include <algorithm>
#include <thread>
#include <utility>
#include <vector>

namespace vehicle_sil::runner::detail {

namespace {

namespace orch = SilKit::Services::Orchestration;

/// The first enabled required participant, or bridge of --connect, that has left the simulation
/// before it started (a process that ended is seen as Error: "Connection Lost"), as "participant
/// '<name>' left ... (state <state>)"; "" if none. Thread safe: it reads the run's context (fixed)
/// and the controller's runtime's peer statuses only.
[[nodiscard]] std::string gone_before_start(const RunContext& ctx, SimulationController& controller)
{
    std::vector<std::string> names = controller.required_participants();
    for (std::size_t i = 0; i < ctx.config.participants.size(); ++i)
    {
        const config::ParticipantConfig& p = ctx.config.participants[i];
        if (p.enabled && ctx.plan.members[i].outside)
        {
            names.push_back(p.name);
        }
    }
    for (const std::string& name : names)
    {
        const PeerStatus status = controller.runtime().peer_status(name);
        if (has_finished(status))
        {
            const bool manual = std::any_of(ctx.config.participants.begin(), ctx.config.participants.end(),
                                            [&name](const config::ParticipantConfig& p) { return p.manual && p.name == name; });
            return "participant '" + name + "' left the simulation before it started (state " +
                   std::string(orch::to_string(*status.state)) + ")" +
                   (manual ? "; you started it yourself (manual), and it cannot join this run again: to start it "
                             "again, start vehicle_sil_launch again as well"
                           : "");
        }
    }
    return {};
}

} // namespace

void RunStartWindow::run(control_silkit::HubTransport& transport, SimulationController& controller, const StartWindow& window)
{
    const auto cancelled = [this, &window] { return window.cancelled() || ctx_.stop_requested(); };
    // Not beyond the start's limit, and with room for the start to go on after it.
    const auto deadline = std::min(std::chrono::steady_clock::now() + ctx_.plan.control_hello_timeout,
                                   shared_.limit.at() - std::chrono::milliseconds(500));
    control_silkit::HelloReport report = transport.wait_for_hellos(control_.expected_agents(), deadline, cancelled);
    control::StartCatalog catalog = std::move(report.catalog);
    std::vector<control_silkit::LinkInfo> links = std::move(report.links);
    {
        // The links frozen atomically with the hello report before any step: never re-queried
        // from transport.links() after the freeze so a later reconnect or disconnect cannot
        // substitute for what was confirmed at the start.
        const std::lock_guard lock(shared_.found_mutex);
        shared_.control_start = ControlStart{std::move(report), std::move(links)};
    }
    bool has_before_start_error = false;
    if (ctx_.observers.before_start && !cancelled())
    {
        // The simulation starts whatever happens here: a failure is kept, and the run ends
        // the simulation for it once it has started (wait_for_start()).
        std::string error;
        try
        {
            ctx_.observers.before_start(control_.shared_hub());
        }
        catch (const std::exception& e)
        {
            error = *e.what() != '\0' ? e.what() : "exception without message";
        }
        catch (...)
        {
            error = "unknown exception";
        }
        {
            const std::lock_guard lock(shared_.found_mutex);
            shared_.before_start_error = std::move(error);
            has_before_start_error = !shared_.before_start_error.empty();
        }
        if (ctx_.holds() && has_before_start_error)
        {
            shared_.hold_released.store(true, std::memory_order_release);
        }
    }
    if (!has_before_start_error)
    {
        const std::lock_guard lock(shared_.found_mutex);
        has_before_start_error = !shared_.before_start_error.empty();
    }
    if (ctx_.plan.record_can && !cancelled() && !has_before_start_error && !ctx_.plan.can_networks.empty())
    {
        can_recorder_.ring_begins(/*gated=*/ctx_.scenario != nullptr);
    }
    if (ctx_.plan.allow_scenarios && !cancelled() && !has_before_start_error && !ctx_.plan.can_networks.empty())
    {
        can_recorder_.tp_history_begins();
    }
    if (ctx_.scenario != nullptr && !cancelled())
    {
        scenario_.begin(transport, cancelled);
        if (ctx_.holds() && scenario_.refused())
        {
            shared_.hold_released.store(true, std::memory_order_release);
        }
    }
    else if (recorder_.active() && !cancelled())
    {
        recorder_.begin(transport);
    }
    if (ctx_.plan.live_can && !cancelled() && !has_before_start_error)
    {
        if (ctx_.plan.can_networks.empty())
        {
            out_.event([](RunEvents& e) { e.can_status("no_can_networks", {}); });
        }
        else
        {
            can_recorder_.live_begins();
            out_.event([this](RunEvents& e) {
                e.can_status_with_budget("recording", can_recorder_.can_networks(), ctx_.plan.can_max_bytes);
            });
        }
    }
    // Publish the frozen StartCatalog once to the Run-owned Hub before notifying initial holding
    // (or releasing step 0 on normal non-paused start). Startup aborts, cancellations, before_start
    // failures, and scenario rejections must not publish a successful catalog.
    if (!cancelled() && !has_before_start_error && !scenario_.refused() && gone_before_start(ctx_, controller).empty())
    {
        control_.hub().publish_start_catalog(std::move(catalog));
    }
    // Not for a scenario that was refused, a failing before_start observer, or a participant that
    // already exited: nothing would run after the hold (and StartCatalog was not published).
    if (ctx_.holds() && !cancelled() && !scenario_.refused() && !has_before_start_error &&
        gone_before_start(ctx_, controller).empty())
    {
        // Every participant waits before its step at 0, with its subscriptions connected:
        // what a control client writes now (and is queued) takes effect in the steps at 0.
        std::chrono::steady_clock::time_point began{};
        const auto on_hold = [&] {
            // The start has no limit while it holds; --timeout-ms counts from here.
            began = std::chrono::steady_clock::now();
            shared_.hold_began_ns.store(began.time_since_epoch().count());
            shared_.limit.begin_hold();
            out_.say("standing still before the first step until a resume, step or run_until command (--start-paused "
                "with a control server)");
        };
        const auto give_up = [&] {
            if (!gone_before_start(ctx_, controller).empty() || cancelled())
            {
                return true;
            }
            // With a participant started by hand, --timeout-ms counts from the wait for the participants.
            const auto from = shared_.manual_wait_began().value_or(began);
            if (ctx_.plan.timeout && std::chrono::steady_clock::now() >= from + *ctx_.plan.timeout)
            {
                shared_.hold_timed_out.store(true);
                if (!config::waits_for_manual(ctx_.config))
                {
                    shared_.hold_released.store(true, std::memory_order_release);
                }
                return true;
            }
            return false;
        };
        const TimeCommands::Hold hold = ctx_.commands.hold_before_start(give_up, std::chrono::milliseconds(20), on_hold);
        if (hold != TimeCommands::Hold::GaveUp ||
            (shared_.hold_timed_out.load() && !config::waits_for_manual(ctx_.config) && !cancelled() &&
             gone_before_start(ctx_, controller).empty()))
        {
            shared_.hold_released.store(true, std::memory_order_release);
        }
        if (hold != TimeCommands::Hold::None)
        {
            shared_.hold_ms.store(std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - began).count());
            // From here on, the participants have start_timeout_ms to get to their first step
            // (with a participant started by hand: from when those are ready, as before the hold).
            shared_.limit.end_hold(std::chrono::steady_clock::now(), std::chrono::milliseconds(ctx_.plan.start_timeout_ms),
                                   config::waits_for_manual(ctx_.config));
        }
    }
    else if (ctx_.holds() && (scenario_.refused() || has_before_start_error))
    {
        // Bypassing the hold proceeds directly to releasing the start window so wait_for_start()
        // can abort the started run; disarm pre-release hold-stop cancellation before release.
        shared_.hold_released.store(true, std::memory_order_release);
    }
}

namespace {

/// A pause that takes effect at the time the simulation is at (--start-paused, a pause command
/// before the start): the gate stops in the controller's step at 0, and that step may begin a
/// moment after start() has returned. Waits for it, so that the first time event says "paused"
/// when the simulation stands still and the time the result counts as standing still has begun.
/// Not for long, and not once the pause has been taken back or the simulation has ended: the
/// event then says what it said without the wait.
void wait_for_pause_at_start(SimulationController& controller)
{
    const auto give_up = std::chrono::steady_clock::now() + std::chrono::seconds(2);
    while (std::chrono::steady_clock::now() < give_up)
    {
        const TimeState s = controller.time_state();
        const bool pause_at_zero = s.pause_next || (s.pause_target && *s.pause_target <= s.now);
        if (s.paused || !pause_at_zero || controller.runtime().stop_requested() ||
            has_finished(PeerStatus{controller.runtime().state()}) ||
            controller.wait_until_paused(std::chrono::milliseconds(20)))
        {
            return;
        }
    }
}

} // namespace

RunStart::RunStart(const RunContext& ctx, RunOutput& out, RunControl& control, RunNotes& notes, RunScenario& scenario,
                   RunRecorder& recorder, RunCanRecorder& can_recorder, RunSamples& samples,
                   RunParticipants& participants, RunFaultSimulator& fault_sim, RunOutcome& outcome) :
  ctx_(ctx), out_(out), control_(control), notes_(notes), scenario_(scenario), samples_(&samples),
  participants_(participants), fault_sim_(fault_sim), outcome_(outcome),
  window_(ctx, out, control, scenario, recorder, can_recorder, shared_)
{
}

RunStart::RunStart(const RunContext& ctx, RunOutput& out, RunControl& control, RunNotes& notes, RunScenario& scenario,
                   RunRecorder& recorder, RunCanRecorder& can_recorder, RunParticipants& participants,
                   RunFaultSimulator& fault_sim, RunOutcome& outcome) :
  ctx_(ctx), out_(out), control_(control), notes_(notes), scenario_(scenario), samples_(nullptr),
  participants_(participants), fault_sim_(fault_sim), outcome_(outcome),
  window_(ctx, out, control, scenario, recorder, can_recorder, shared_)
{
}

std::string RunStart::start_given_up(SimulationController& controller)
{
    // Check peer departure before stop requests so a confirmed pre-start fault is never masked
    // by a concurrent or subsequent Stop.
    if (std::string gone = gone_before_start(ctx_, controller); !gone.empty())
    {
        return gone;
    }
    // With a participant started by hand, or while still holding before release in autonomous
    // batch-start mode, a stop request ends the start without running step 0. Once release has
    // occurred (or the controller already reached Running), let post-commit stop proceed through
    // the normal running/shutdown path while keeping start_timeout_ms and peer departure active.
    // Check stop_requested() before loading hold_released so any Stop requested causally at or
    // after hold release / hold timeout (e.g. from ~EndHold() -> on_state) observes hold_released.
    if (ctx_.stop_requested())
    {
        const bool holding_stop_active =
            ctx_.holds() && ctx_.plan.autonomous_batch_start &&
            !shared_.hold_released.load(std::memory_order_acquire) &&
            controller.runtime().state() != orch::ParticipantState::Running;
        if (config::waits_for_manual(ctx_.config) || holding_stop_active)
        {
            return ctx_.stop_text();
        }
    }
    if (const auto from = shared_.manual_wait_began(); from && ctx_.plan.timeout && std::chrono::steady_clock::now() >= *from + *ctx_.plan.timeout)
    {
        manual_timed_out_ = "not at their first step: " + not_ready(controller);
        return "--timeout-ms";
    }
    // With a participant started by hand, the limit begins once every such participant is
    // ready for its first step (not while the run stands still before it).
    const bool manualReady = config::waits_for_manual(ctx_.config) && manual_ready(controller);
    const StartLimit::Now limit = shared_.limit.take(std::chrono::steady_clock::now(), manualReady);
    if (std::chrono::steady_clock::now() < limit.at)
    {
        return {};
    }
    return "the participants did not all get to their first step within " + std::to_string(limit.length.count()) +
           " ms" + (limit.after_hold ? " after the run stopped standing still before it" : "") +
           (config::waits_for_manual(ctx_.config) ? " after the participants you start yourself (manual) were ready" : "") +
           " (start_timeout_ms; a participant may hang while it starts): not ready: " + not_ready(controller);
}

std::string RunStart::not_ready(SimulationController& controller) const
{
    std::string waiting;
    std::string all;
    for (const std::string& name : controller.required_participants())
    {
        const PeerStatus status = controller.runtime().peer_status(name);
        const auto state = status.state.value_or(orch::ParticipantState::Invalid);
        if (state == orch::ParticipantState::Running)
        {
            continue;
        }
        const std::string item = name + " (" + std::string(orch::to_string(state)) + ")";
        all += (all.empty() ? "" : ", ") + item;
        if (state != orch::ParticipantState::ReadyToRun)
        {
            waiting += (waiting.empty() ? "" : ", ") + item;
        }
    }
    return waiting.empty() ? (all.empty() ? std::string("the launcher's controller") : all) : waiting;
}

bool RunStart::manual_ready(SimulationController& controller) const
{
    return std::all_of(ctx_.config.participants.begin(), ctx_.config.participants.end(), [&controller](const config::ParticipantConfig& p) {
        if (!p.enabled || !p.required || !p.manual)
        {
            return true;
        }
        const auto state = controller.runtime().peer_status(p.name).state;
        return state && (*state == orch::ParticipantState::ReadyToRun || *state == orch::ParticipantState::Running ||
                         *state == orch::ParticipantState::Paused);
    });
}

void RunStart::note_control(control_silkit::HubTransport& transport)
{
    std::optional<ControlStart> start;
    {
        const std::lock_guard lock(shared_.found_mutex);
        start = shared_.control_start;
    }
    const std::vector<control_silkit::LinkInfo> now_links = transport.links();
    control_.note_links(outcome_, start, now_links, [this](std::size_t i) { return participants_.in_run(i); });
    const auto find_link_incarnation = [](const std::vector<control_silkit::LinkInfo>& links,
                                          const ParticipantRun& run) -> std::string_view {
        const auto it = std::find_if(links.begin(), links.end(), [&run](const control_silkit::LinkInfo& l) {
            return l.participant == run.name && l.connection_id == run.startup_connection_id && !l.incarnation.empty();
        });
        return it != links.end() ? std::string_view(it->incarnation) : std::string_view{};
    };
    const std::vector<control::PeerInfo> peers = control_.hub().peers();
    for (std::size_t i = 0; i < outcome_.participants.size(); ++i)
    {
        const ParticipantRun& run = outcome_.participants[i];
        if (!participants_.in_run(i) || run.startup_connection_id == 0)
        {
            continue;
        }
        std::string_view incarnation;
        if (start)
        {
            incarnation = find_link_incarnation(start->links, run);
        }
        if (incarnation.empty())
        {
            incarnation = find_link_incarnation(now_links, run);
        }
        if (incarnation.empty())
        {
            const auto peer = std::find_if(peers.begin(), peers.end(), [&run](const control::PeerInfo& p) {
                return p.participant == run.name && p.connection_id == run.startup_connection_id;
            });
            if (peer != peers.end() && !peer->incarnation.empty())
            {
                incarnation = peer->incarnation;
            }
        }
        if (!incarnation.empty())
        {
            participants_.record_startup_incarnation(i, std::string(incarnation));
        }
    }
}

bool RunStart::confirm_initial_peer_startup(SimulationController& controller, control_silkit::HubTransport& transport,
                                            std::chrono::steady_clock::time_point deadline)
{
    const config::ParticipantConfig& p = ctx_.config.participants[0];
    ParticipantRun& run = outcome_.participants[0];
    const auto global_stop_claimed = [this] { return ctx_.stop_requested(); };
    const auto interrupt_startup = [&](std::exception_ptr& err) -> bool {
        ctx_.note_interrupt(outcome_.end);
        try_notify(err, [&] { out_.say(outcome_.end.stop_text() + " before the simulation started"); });
        try_notify(err, [&] { ctx_.commands.detach(start_failure_clause(outcome_)); });
        controller.abort();
        if (err)
        {
            std::rethrow_exception(err);
        }
        return false;
    };
    const auto fail_startup = [&](std::exception_ptr& err, std::string_view event_reason,
                                  std::string failure_reason = {}) -> bool {
        outcome_.end.failed_participant = run.name;
        if (run.exit)
        {
            run.ending = Ending::ExitedBeforeStart;
        }
        else if (!failure_reason.empty())
        {
            outcome_.end.failure_reason = std::move(failure_reason);
        }
        try_notify(err, [&] { notes_.note_failed(outcome_, run.name, event_reason); });
        try_notify(err, [&] {
            out_.say(run.name + " did not start" +
                     (run.exit ? ": its process " + exit_text(*run.exit)
                               : (!outcome_.end.failure_reason.empty() ? ": " + outcome_.end.failure_reason
                                                                       : std::string{})));
        });
        try_notify(err, [&] { ctx_.commands.detach(start_failure_clause(outcome_)); });
        controller.abort();
        if (err)
        {
            std::rethrow_exception(err);
        }
        return false;
    };

    const auto commit_deadline =
        hold_ms() >= 0
            ? std::chrono::steady_clock::now() + std::chrono::milliseconds(ctx_.plan.start_timeout_ms)
            : std::max(deadline,
                       std::chrono::steady_clock::now() + ctx_.plan.control_hello_timeout + std::chrono::milliseconds(1000));
    if (!control_.offers_control(0))
    {
        std::exception_ptr err;
        if (participants_.poll_child_exit_now(0))
        {
            participants_.emit_child_exit(run, err);
            return fail_startup(err, "ended_before_start");
        }
        const std::optional<control_silkit::LinkInfo> link = transport.link(run.name);
        if (link && link->state == control_silkit::LinkState::VersionMismatch)
        {
            return fail_startup(err, "left_simulation",
                                "control wire version mismatch (" + std::to_string(link->version) + ")");
        }
        return fail_startup(err, "left_simulation",
                            "does not offer a compatible silkit standard control agent required for individual start");
    }

    const auto check_startup_peer = [&](PeerStatus& status) {
        if (participants_.poll_child_exit_now(0))
        {
            std::exception_ptr err;
            participants_.emit_child_exit(run, err);
            return fail_startup(err, "ended_before_start");
        }
        if (run.exit)
        {
            std::exception_ptr err;
            return fail_startup(err, "ended_before_start");
        }
        status = controller.runtime().peer_status(run.name);
        if (has_finished(status))
        {
            std::exception_ptr err;
            static_cast<void>(participants_.gone_process(true, err));
            return fail_startup(
                err, run.exit ? "ended_before_start" : "left_simulation",
                "left the simulation before startup completed (state " + std::string(orch::to_string(*status.state)) + ")");
        }
        return true;
    };

    control::ConnectionId confirmed_h = 0;
    std::string confirmed_incarnation;

    while (true)
    {
        const std::uint64_t peerGen = controller.runtime().peer_generation();
        PeerStatus status;
        if (!check_startup_peer(status))
        {
            return false;
        }
        if (is_running(status))
        {
            const std::optional<control_silkit::LinkInfo> link = transport.link(run.name);
            if (link && link->state == control_silkit::LinkState::VersionMismatch)
            {
                std::exception_ptr err;
                return fail_startup(err, "left_simulation",
                                    "control wire version mismatch (" + std::to_string(link->version) + ")");
            }
            if (link && link->state == control_silkit::LinkState::Connected &&
                link->version == static_cast<int>(control::wire::kVersion) && link->ready &&
                link->connection_id != 0)
            {
                const std::vector<control::LatestValues> latest = control_.hub().latest_of({run.name});
                const auto first =
                    (!latest.empty() && latest.front().connected &&
                     latest.front().connection_id == link->connection_id && !latest.front().incarnation.empty() &&
                     samples_ != nullptr)
                        ? samples_->current_connection_first_sample(0, latest.front().incarnation)
                        : nullptr;
                if (first)
                {
                    if (first->time != SimTime{} || first->sequence != 1)
                    {
                        std::exception_ptr err;
                        return fail_startup(err, "left_simulation",
                                            "initial live sample did not match expected step 0 sequence 1");
                    }
                    confirmed_h = latest.front().connection_id;
                    confirmed_incarnation = latest.front().incarnation;
                    break;
                }
            }
        }
        if (global_stop_claimed())
        {
            // The child may have exited or the peer failed while we checked the link and sample.
            // Preserve that failure before aborting the simulation ourselves.
            if (!check_startup_peer(status))
            {
                return false;
            }
            std::exception_ptr err;
            return interrupt_startup(err);
        }
        const auto now = std::chrono::steady_clock::now();
        if (now >= commit_deadline)
        {
            outcome_.start.timed_out = true;
            if (!status.state.has_value())
            {
                run.missing_at_start = true;
            }
            else
            {
                outcome_.start.error = "participant '" + run.name +
                                       "' did not complete initial control readiness and step 0 sample within " +
                                       std::to_string(ctx_.plan.start_timeout_ms) + " ms";
            }
            std::exception_ptr err;
            try_notify(err, [&] {
                out_.say("the simulation did not start: " +
                         (outcome_.start.error.empty()
                              ? ("not joined within " + std::to_string(ctx_.plan.start_timeout_ms) +
                                 " ms: " + run.name)
                              : outcome_.start.error));
            });
            try_notify(err, [&] { ctx_.commands.detach(start_failure_clause(outcome_)); });
            controller.abort();
            if (err)
            {
                std::rethrow_exception(err);
            }
            return false;
        }
        controller.runtime().wait_for_peer_change(peerGen, std::min(commit_deadline, now + std::chrono::milliseconds(5)));
    }

    if (ctx_.observers.before_startup_commit)
    {
        ctx_.observers.before_startup_commit();
    }

    if (participants_.poll_child_exit_now(0))
    {
        std::exception_ptr err;
        participants_.emit_child_exit(run, err);
        return fail_startup(err, "ended_before_start");
    }

    enum class StartupCommitState
    {
        ConnectionInvalidated,
        GlobalStop,
        ChildExited,
        ObligationRejected,
        Committed,
    };
    StartupCommitState commit_state = StartupCommitState::ConnectionInvalidated;
    bool gate_entered = false;
    bool stopped_in_core = false;
    control::ConnectionId committed_h = 0;
    std::string committed_incarnation;
    std::shared_ptr<const control::Snapshot> committed_first;
    // Totally order transport/hub termination against startup obligation commit under
    // HubTransport::handler_mutex -> State::mutex (released) -> Hub::mutex_ ->
    // (RunSamples::mutex_ released, non-blocking poll_child_exit_now,
    // ParticipantRuntime::(control_mutex_, peers_mutex_)), checking lifecycle_->State() outside
    // all locks and performing zero SIL Kit calls, blocking waits, file I/O, or user callbacks
    // inside locks.
    const std::optional<PeerStopAcceptResult> maybe_commit = controller.commit_startup_peer_obligation_guarded(
        run.name, p.required,
        [&](const std::function<void()>& commit) {
            gate_entered = true;
            static_cast<void>(transport.with_ready_link(
                run.name, confirmed_h, [&](control::ConnectionId live_h, std::string_view live_incarnation) {
                    if (live_incarnation != confirmed_incarnation)
                    {
                        commit_state = StartupCommitState::ConnectionInvalidated;
                        return;
                    }
                    static_cast<void>(control_.hub().with_live_connection(run.name, live_h, live_incarnation, [&] {
                        const auto first2 = samples_ != nullptr
                                                ? samples_->current_connection_first_sample(0, live_incarnation)
                                                : nullptr;
                        if (first2 == nullptr || first2->time != SimTime{} || first2->sequence != 1)
                        {
                            commit_state = StartupCommitState::ConnectionInvalidated;
                            return;
                        }
                        if (participants_.poll_child_exit_now(0))
                        {
                            commit_state = StartupCommitState::ChildExited;
                            return;
                        }
                        committed_h = live_h;
                        committed_incarnation.assign(live_incarnation);
                        committed_first = first2;
                        commit();
                    }));
                }));
        },
        [&] {
            stopped_in_core = global_stop_claimed();
            return stopped_in_core;
        });
    if (maybe_commit)
    {
        if (maybe_commit->status == PeerStopAcceptStatus::Accepted)
        {
            run.startup_connection_id = committed_h;
            run.initial_sample = *committed_first;
            participants_.record_startup_incarnation(0, std::move(committed_incarnation));
            commit_state = StartupCommitState::Committed;
        }
        else if (!gate_entered)
        {
            // Controller lifecycle left Running before entering with_gate: preserve startup
            // failure instead of consulting global_stop_claimed().
            commit_state = StartupCommitState::ObligationRejected;
        }
        else
        {
            // commit() ran inside with_gate: classify as GlobalStop only when global_stop_pending
            // rejected commit() under (control_mutex_, peers_mutex_). A Core failure, direct
            // runtime stop, or peer departure remains ObligationRejected even if a global stop
            // arrives immediately afterward.
            commit_state = stopped_in_core ? StartupCommitState::GlobalStop : StartupCommitState::ObligationRejected;
        }
    }

    switch (commit_state)
    {
    case StartupCommitState::Committed:
        return true;
    case StartupCommitState::GlobalStop:
    {
        std::exception_ptr err;
        return interrupt_startup(err);
    }
    case StartupCommitState::ChildExited:
    {
        std::exception_ptr err;
        participants_.emit_child_exit(run, err);
        return fail_startup(err, "ended_before_start");
    }
    case StartupCommitState::ConnectionInvalidated:
    {
        controller.runtime().refresh_peer_statuses();
        std::exception_ptr err;
        if (participants_.poll_child_exit_now(0))
        {
            participants_.emit_child_exit(run, err);
            return fail_startup(err, "ended_before_start");
        }
        static_cast<void>(
            participants_.gone_process(has_finished(controller.runtime().peer_status(run.name)), err));
        return fail_startup(err, run.exit ? "ended_before_start" : "left_simulation",
                            "disconnected before startup confirmation completed");
    }
    case StartupCommitState::ObligationRejected:
    {
        std::exception_ptr err;
        static_cast<void>(participants_.gone_process(true, err));
        return fail_startup(err, run.exit ? "ended_before_start" : "left_simulation",
                            "left the simulation before startup confirmation completed");
    }
    }
    return false;
}

bool StrangerWait::look(const std::string& name, State state, std::chrono::steady_clock::time_point now)
{
    if (state != State::ServicesCreated)
    {
        since_.erase(name);
        return state == State::Error;
    }
    return since_.emplace(name, now).first->second + kHold <= now;
}

void RunStart::tell_strangers(SimulationController& controller)
{
    const bool has_can_sim =
        fault_sim_.active() || (ctx_.plan.detailed_can && ctx_.plan.faults.empty() && !ctx_.plan.can_networks.empty());
    std::vector<std::string> ours{std::string(config::kControllerName)};
    if (has_can_sim)
    {
        ours.emplace_back(kFaultSimulatorName);
    }
    std::vector<std::string> waited;
    for (const auto& p : ctx_.config.participants)
    {
        if (p.enabled)
        {
            ours.push_back(p.name);
        }
    }
    for (const auto& name : controller.missing_participants())
    {
        waited.push_back(name);
    }
    for (const auto& name : controller.runtime().peer_names())
    {
        if (std::find(ours.begin(), ours.end(), name) != ours.end() ||
            std::find(strangers_told_.begin(), strangers_told_.end(), name) != strangers_told_.end())
        {
            continue;
        }
        // Only one that waits for the start (coordinated): it stays in ServicesCreated while the
        // run waits (the controller tells the participants which are required only once they all
        // have joined), and SIL Kit puts it in Error after that. One outside the file that runs on
        // its own (autonomous: a peer in real time, a bridge) goes on to Running at once: it is
        // part of the simulation and is not named.
        const auto state = controller.runtime().peer_status(name).state;
        const auto seen = state == orch::ParticipantState::ServicesCreated ? StrangerWait::State::ServicesCreated
                          : state == orch::ParticipantState::Error         ? StrangerWait::State::Error
                                                                            : StrangerWait::State::Other;
        if (!stranger_wait_.look(name, seen, std::chrono::steady_clock::now()))
        {
            continue;
        }
        strangers_told_.push_back(name);
        const std::string guess = config::detail::closest(name, waited);
        out_.say("participant '" + name + "' joined the simulation, but this run has no participant of that name" +
                 (guess.empty() ? std::string{} : " (did you mean '" + guess + "'?)") +
                 (state == orch::ParticipantState::Error
                      ? ": SIL Kit put it in the Error state, as it waits for the simulation's start, which only the "
                        "participants of the file get"
                      : ": it waits for the simulation's start, which only the participants of the file get") +
                 "; start it with the name the file gives it (--name)");
    }
}

bool RunStart::stopped_for_shared_device(const std::vector<std::size_t>& bridges, bool strict)
{
    // The first link line comes before the bridge's lifecycle starts, so it is read by now, but the
    // thread that reads the bridge's output may be a moment behind.
    const Waited waited = out_.wait_for_link_lines(bridges, kOutsideFirstLineWait, [this] { return ctx_.stop_requested(); });
    if (waited == Waited::Interrupted)
    {
        interrupted_before_start();
        return true;
    }
    // A bridge that did not write its line (another version) says nothing of sharing: not shared.
    // Without --strict this only says it (state and finding start at the first line, not when the
    // participants have joined); the run goes on.
    const auto stop = out_.outside_shared(std::chrono::steady_clock::now(), participants_.own_bridges(),
                                          strict ? std::optional<std::chrono::milliseconds>(std::chrono::milliseconds(0)) : std::nullopt);
    if (!stop)
    {
        return false;
    }
    out_.say("not starting the participants of the file: " + outcome_.participants[*stop].name +
             " uses a device that another vehicle-sil bridge uses too, and --strict does not run on a shared device "
             "(the finding outside-device-shared says what to do)");
    return true;
}

bool RunStart::wait_for_bridges(SimulationController& controller)
{
    std::vector<std::size_t> bridges;
    for (std::size_t i = 0; i < outcome_.participants.size(); ++i)
    {
        if (stops_run(outcome_.participants[i]) && participants_.in_run(i))
        {
            bridges.push_back(i);
        }
    }
    if (bridges.empty())
    {
        return true;
    }
    const std::chrono::milliseconds limit(ctx_.plan.start_timeout_ms);
    // What went wrong, with the bridge it is about.
    std::string why;
    std::size_t failed = 0;
    const auto state_of = [&controller](const ParticipantRun& run) {
        return controller.runtime().peer_status(run.name).state;
    };
    const auto check_done = [&] {
        // "joined" as each comes, so that a bridge's comes before any ECU's "started".
        notes_.note_joined(controller, outcome_);
        // A bridge that ended before it connected to SIL Kit has no state: its process says so.
        if (const int ended = participants_.look_at_children(true); ended >= 0)
        {
            failed = static_cast<std::size_t>(ended);
            const ParticipantRun& run = outcome_.participants[failed];
            why = run.exit ? exit_text(*run.exit) : std::string("ended");
            return true;
        }
        for (const std::size_t i : bridges)
        {
            const auto state = state_of(outcome_.participants[i]);
            if (state && (*state == orch::ParticipantState::Error || *state == orch::ParticipantState::Shutdown))
            {
                failed = i;
                why = "left the simulation (state " + std::string(orch::to_string(*state)) + ")";
                return true;
            }
        }
        return std::all_of(bridges.begin(), bridges.end(), [&](std::size_t i) {
            return state_of(outcome_.participants[i]) == orch::ParticipantState::Running;
        });
    };
    const auto deadline = std::chrono::steady_clock::now() + limit;
    Waited waited = Waited::Done;
    while (true)
    {
        const std::uint64_t peerGen = controller.runtime().peer_generation();
        if (check_done())
        {
            waited = Waited::Done;
            break;
        }
        if (ctx_.stop_requested())
        {
            waited = check_done() ? Waited::Done : Waited::Interrupted;
            break;
        }
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline)
        {
            waited = Waited::TimedOut;
            break;
        }
        // Wakes immediately on any peer status transition; short slice checks child exit / interrupts.
        controller.runtime().wait_for_peer_change(peerGen, std::min(deadline, now + std::chrono::milliseconds(20)));
    }
    if (waited == Waited::Interrupted)
    {
        interrupted_before_start();
        return false;
    }
    if (waited == Waited::TimedOut)
    {
        std::string names;
        for (const std::size_t i : bridges)
        {
            ParticipantRun& run = outcome_.participants[i];
            if (state_of(run) != orch::ParticipantState::Running)
            {
                run.missing_at_start = true;
                names += (names.empty() ? "" : ", ") + run.name;
            }
        }
        out_.say(names + " did not start: not running in SIL Kit within " + std::to_string(limit.count()) +
                 " ms (start_timeout_ms); nothing else is started");
        return false;
    }
    if (why.empty())
    {
        // The "joined" of a bridge whose state came between the two looks of the last round.
        notes_.note_joined(controller, outcome_);
        return !stopped_for_shared_device(bridges, ctx_.plan.strict);
    }
    const ParticipantRun& run = outcome_.participants[failed];
    outcome_.end.failed_participant = run.name;
    if (!run.exit)
    {
        outcome_.end.failure_reason = why;
    }
    notes_.note_failed(outcome_, run.name, run.exit ? "ended_before_start" : "left_simulation");
    out_.say(run.name + " did not start: " + (run.exit ? "its process " : "it ") + why + "; nothing else is started");
    return false;
}

bool RunStart::wait_for_start(SimulationController& controller, control_silkit::HubTransport& transport)
{
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(ctx_.plan.start_timeout_ms);
    // The participants someone starts by hand have no time limit: they may take any time.
    const auto manual = [this](const std::string& name) {
        return std::any_of(ctx_.config.participants.begin(), ctx_.config.participants.end(),
                           [&name](const config::ParticipantConfig& p) { return p.manual && p.name == name; });
    };
    bool saidWaiting = false;
    // A run that waits for a participant started by hand: --timeout-ms counts from here (an
    // automatic run with manual: true in its file must end too).
    if (config::waits_for_manual(ctx_.config) && ctx_.plan.timeout)
    {
        shared_.manual_wait_began_ns.store(std::chrono::steady_clock::now().time_since_epoch().count());
        outcome_.start.timeout_from_wait = true;
    }
    while (true)
    {
        const auto peerGeneration = controller.runtime().peer_generation();
        // Who has not joined is read before the ends of the processes: at the deadline, who
        // did not come is named even if a process ends in the same round. Check child/fault-sim
        // exits before stop requests so an already-confirmed startup fault is never masked.
        const std::vector<std::string> missing = controller.missing_participants();
        const bool onlyManual = std::all_of(missing.begin(), missing.end(), manual);
        const bool late = !onlyManual && std::chrono::steady_clock::now() >= deadline;
        std::exception_ptr child_error;
        const int ended = participants_.look_at_children(true, false, child_error);
        if (ended >= 0 && !late)
        {
            outcome_.end.failed_participant = outcome_.participants[static_cast<std::size_t>(ended)].name;
            try_notify(child_error, [&] {
                notes_.note_failed(outcome_, outcome_.end.failed_participant, "ended_before_start");
            });
            if (child_error)
            {
                std::rethrow_exception(child_error);
            }
            return false;
        }
        if (child_error)
        {
            std::rethrow_exception(child_error);
        }
        if (fault_sim_.active())
        {
            if (const auto fault_exit = fault_sim_.poll_exited(); fault_exit && !late)
            {
                outcome_.end.failed_participant = std::string(kFaultSimulatorName);
                outcome_.end.failure_reason = "its process " + exit_text(*fault_exit);
                notes_.note_failed(outcome_, outcome_.end.failed_participant, "ended_before_start");
                return false;
            }
        }
        if (ctx_.stop_requested())
        {
            interrupted_before_start();
            return false;
        }
        if (const auto from = shared_.manual_wait_began(); from && std::chrono::steady_clock::now() >= *from + *ctx_.plan.timeout)
        {
            std::string names;
            const std::vector<std::string> left = controller.missing_participants();
            for (const auto& name : left)
            {
                names += (names.empty() ? "" : ", ") + name + (manual(name) ? " (manual)" : "");
            }
            return start_timed_out(names + (left.size() == 1 ? " has not joined" : " have not joined"));
        }
        notes_.note_joined(controller, outcome_);
        tell_strangers(controller);
        if (missing.empty())
        {
            break;
        }
        if (onlyManual && !saidWaiting)
        {
            saidWaiting = true;
            std::string names;
            bool allHaveCommand = true;
            for (const auto& name : missing)
            {
                names += (names.empty() ? "" : ", ") + name;
                const auto it = std::find_if(ctx_.config.participants.begin(), ctx_.config.participants.end(),
                                             [&name](const config::ParticipantConfig& p) { return p.name == name; });
                if (it != ctx_.config.participants.end() && it->command.empty())
                {
                    allHaveCommand = false;
                }
            }
            out_.say("waiting for " + names + " to join (manual): start " + (missing.size() == 1 ? "it" : "them") +
                (allHaveCommand ? " with the command above" : "") + "; Ctrl+C stops the run");
        }
        if (late)
        {
            outcome_.start.timed_out = true;
            std::string names;
            for (auto& run : outcome_.participants)
            {
                if (std::find(missing.begin(), missing.end(), run.name) != missing.end() && !run.manual)
                {
                    run.missing_at_start = true;
                    names += (names.empty() ? "" : ", ") + run.name;
                }
            }
            if ((fault_sim_.active() ||
                 (ctx_.plan.detailed_can && ctx_.plan.faults.empty() && !ctx_.plan.can_networks.empty())) &&
                std::find(missing.begin(), missing.end(), std::string(kFaultSimulatorName)) != missing.end())
            {
                outcome_.fault_simulator_missing = true;
                names += (names.empty() ? "" : ", ") + std::string(kFaultSimulatorName);
            }
            out_.say("the simulation did not start: not joined within " + std::to_string(ctx_.plan.start_timeout_ms) +
                " ms: " + names);
            return false;
        }
        auto wake = std::chrono::steady_clock::now() + ctx_.plan.poll;
        if (!onlyManual)
        {
            wake = std::min(wake, deadline);
        }
        if (const auto from = shared_.manual_wait_began())
        {
            wake = std::min(wake, *from + *ctx_.plan.timeout);
        }
        controller.runtime().wait_for_peer_change(peerGeneration, wake);
    }
    try
    {
        // The start's limits are the run's own (StartLimit): until the hold, what is left of
        // start_timeout_ms (with room for the wait for the agents' hellos); in the hold, none
        // (it ends with a command, a stop, --timeout-ms or a participant that leaves); after
        // it, start_timeout_ms anew. A required participant that leaves ends the start at
        // once: the others would wait for it until the limit.
        // With a participant started by hand, none until every such participant is ready for its
        // first step (it may stand in a debugger before), then start_timeout_ms (start_given_up()).
        if (config::waits_for_manual(ctx_.config))
        {
            shared_.limit.set_once_manual_ready(std::chrono::milliseconds(ctx_.plan.start_timeout_ms));
        }
        else
        {
            const auto left =
                std::chrono::duration_cast<std::chrono::milliseconds>(deadline - std::chrono::steady_clock::now());
            const auto limit = std::max(left, ctx_.plan.control_hello_timeout + std::chrono::milliseconds(1000));
            shared_.limit.set(std::chrono::steady_clock::now() + limit, limit);
        }
        controller.start(kNoStartLimit, [this, &controller] { return start_given_up(controller); });
    }
    catch (const std::exception& e)
    {
        if (!manual_timed_out_.empty())
        {
            return start_timed_out(manual_timed_out_);
        }
        // Check child exits, fault-simulator exit, and peer departure BEFORE stop requests so a
        // confirmed pre-start failure is never overwritten by a concurrent or subsequent Stop.
        const std::string peer_left = gone_before_start(ctx_, controller);
        std::exception_ptr gone_error;
        const int gone = participants_.gone_process(!peer_left.empty(), gone_error);
        if (gone >= 0)
        {
            // A participant's process ended before the simulation started: as in the wait above.
            outcome_.end.failed_participant = outcome_.participants[static_cast<std::size_t>(gone)].name;
            try_notify(gone_error, [&] {
                notes_.note_failed(outcome_, outcome_.end.failed_participant, "ended_before_start");
            });
            if (gone_error)
            {
                std::rethrow_exception(gone_error);
            }
            return false;
        }
        if (gone_error)
        {
            std::rethrow_exception(gone_error);
        }
        if (fault_sim_.active())
        {
            if (const auto fault_exit = fault_sim_.poll_exited())
            {
                outcome_.end.failed_participant = std::string(kFaultSimulatorName);
                outcome_.end.failure_reason = "its process " + exit_text(*fault_exit);
                notes_.note_failed(outcome_, outcome_.end.failed_participant, "ended_before_start");
                return false;
            }
        }
        const std::string what = one_line(e.what());
        const auto gave_up_for_stop = [&] {
            if (!ctx_.stop_requested())
            {
                return false;
            }
            const std::string stop = one_line(ctx_.stop_text());
            return (!stop.empty() && what.ends_with(": " + stop)) ||
                   what.ends_with(": stopped by a stop request");
        };
        if (!peer_left.empty())
        {
            outcome_.start.error = gave_up_for_stop() ? peer_left : what;
            out_.say("the simulation did not start: " + outcome_.start.error);
            return false;
        }
        {
            const std::lock_guard lock(shared_.found_mutex);
            outcome_.start.before_start_error = shared_.before_start_error;
        }
        if (!outcome_.start.before_start_error.empty())
        {
            std::exception_ptr bs_err;
            try_notify(bs_err, [&] { note_control(transport); });
            try_notify(bs_err, [&] {
                out_.say("the simulation did not start: what was to be done before it failed (" +
                         outcome_.start.before_start_error + ")");
            });
            if (bs_err)
            {
                std::rethrow_exception(bs_err);
            }
            return false;
        }
        if (scenario_.refused())
        {
            std::exception_ptr sc_err;
            try_notify(sc_err, [&] { note_control(transport); });
            try_notify(sc_err, [&] { scenario_.finish(controller, WatchResult{}, false, outcome_); });
            if (sc_err)
            {
                std::rethrow_exception(sc_err);
            }
            return false;
        }
        // A stop request ends the start of a run waiting for manual participants or holding before
        // the first step in autonomous batch-start mode without executing step 0. Do not gate on
        // !shared_.hold_released here: a Stop racing with ~EndHold() -> on_state(holding=false)
        // can atomically win abort before hold_before_start() returns and stores hold_released.
        // Instead check that the controller never reached Running/finished and that the thrown
        // give_up reason came from ctx_.stop_text() (including the pre-first() "stopped by a stop
        // request" fallback before TimeCommands::apply("stop") invokes accepted()), so pre-hold
        // and post-release start_timeout_ms failures remain Failed(1).
        const PeerStatus ctrl_status{controller.runtime().state()};
        const bool pre_commit_hold_stop =
            ctx_.holds() && ctx_.plan.autonomous_batch_start &&
            !is_running(ctrl_status) && !has_finished(ctrl_status) &&
            gave_up_for_stop();
        if ((config::waits_for_manual(ctx_.config) && ctx_.stop_requested()) || pre_commit_hold_stop)
        {
            interrupted_before_start();
            return false;
        }
        outcome_.start.error = what;
        out_.say("the simulation did not start: " + outcome_.start.error);
        return false;
    }
    {
        const std::lock_guard lock(shared_.found_mutex);
        outcome_.start.before_start_error = shared_.before_start_error;
    }
    if (!outcome_.start.before_start_error.empty())
    {
        std::exception_ptr bs_err;
        try_notify(bs_err, [&] { note_control(transport); });
        // It runs (every participant got to its first step), but not as it was to: ended here.
        try_notify(bs_err, [&] {
            out_.say("the simulation started, but what was to be done before it failed (" +
                     outcome_.start.before_start_error + "): aborting it");
        });
        // The time commands end before the abort wakes anyone who waits for the time: from then on
        // they are refused with how the simulation ended (the run's later detach() changes nothing).
        try_notify(bs_err, [&] { ctx_.commands.detach(before_start_clause(outcome_.start.before_start_error)); });
        controller.abort();
        outcome_.end.simulation = SimulationEnd::Aborted;
        before_start_failed_ = true;
        if (bs_err)
        {
            std::rethrow_exception(bs_err);
        }
        return false;
    }
    if (ctx_.plan.individual_initial_start && !confirm_initial_peer_startup(controller, transport, deadline))
    {
        return false;
    }
    note_control(transport);
    if (samples_ && ctx_.plan.record_events && !ctx_.plan.timeline.empty())
    {
        // Individual startup has already committed under the controller guard. For a batch,
        // a configured slot or a control hello alone does not establish participation.
        std::vector<std::string> started;
        std::vector<std::string> pending;
        for (std::size_t i = 0; i < outcome_.participants.size(); ++i)
        {
            const auto& run = outcome_.participants[i];
            if (!participants_.in_run(i) || run.ending == Ending::ExitedBeforeStart ||
                ctx_.config.participants[i].role != config::ParticipantRole::Ecu)
            {
                continue;
            }
            const auto first = controller.runtime().peer_first_running(run.name);
            if ((ctx_.plan.individual_initial_start && i == 0) || (first && (run.required || *first == SimTime{})))
            {
                started.push_back(run.name);
            }
            else if (first)
            {
                samples_->record_ecu_event(run.name, {*first, control::EventLevel::Info, "Runner: ECU start confirmed"});
            }
            else if (!run.required && !run.manual)
            {
                pending.push_back(run.name);
            }
        }
        if (!pending.empty())
        {
            samples_->watch_optional_starts(std::move(pending), [&runtime = controller.runtime()](const std::string& name) {
                return runtime.peer_first_running(name);
            });
        }
        if (ctx_.scenario)
        {
            scenario_.record_initial_starts(started);
        }
        else
        {
            samples_->record_initial_starts(started);
        }
    }
    if (ctx_.plan.autonomous_batch_start)
    {
        RunControlsAccess::open_peer_op_intake(ctx_.controls);
    }
    if (ctx_.plan.allow_scenarios)
    {
        scenario_.start_dynamic(controller, transport);
    }
    else
    {
        ctx_.controls.set_phase(Phase::Running);
        if (ctx_.plan.individual_initial_start)
        {
            controller.release_startup_guard();
        }
    }
    out_.say("simulation running");
    // Every participant starts at virtual time 0.
    wait_for_pause_at_start(controller);
    notes_.note_time(controller, TimeNote::Start);
    return true;
}

void RunStart::interrupted_before_start()
{
    ctx_.note_interrupt(outcome_.end);
    out_.say(outcome_.end.stop_text() + " before the simulation started");
}

bool RunStart::start_timed_out(const std::string& waiting_for)
{
    outcome_.end.timed_out = true;
    outcome_.start.timed_out_before_start = true;
    outcome_.start.timed_out_waiting_for = waiting_for;
    out_.say("the simulation did not start within --timeout-ms (" + std::to_string(ctx_.plan.timeout->count()) +
        " ms): " + waiting_for);
    return false;
}

} // namespace vehicle_sil::runner::detail
