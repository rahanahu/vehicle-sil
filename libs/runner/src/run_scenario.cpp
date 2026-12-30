// SPDX-License-Identifier: MIT
#include "run_scenario.hpp"

#include "derived_plugin_host.hpp"
#include "run_scenario_can.hpp"
#include "run_scenario_port.hpp"
#include "time_commands_internal.hpp"
#include "vehicle_sil/runner/run_events.hpp"
#include "vehicle_sil/trace/trace.hpp"

#include <silkit/services/orchestration/string_utils.hpp>

#include <algorithm>
#include <cstdint>
#include <limits>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::runner::detail {

namespace {

namespace orch = SilKit::Services::Orchestration;

/// One step in words, as a line of the run's output says it when the step is decided:
/// "line 4: set ...: ok at 100 ms", with the step's message for one that failed or was skipped.
std::string scenario_step_text(const scenario::ScenarioStepRun& step)
{
    // The time as the result's table of the steps says it (check_words.hpp: millis_text(), as
    // scenario_text() writes it).
    const std::size_t line =
        step.status == scenario::StepStatus::Failed && step.failed_line > 0 ? step.failed_line : step.line;
    std::string where = step.file.empty() ? "line " + std::to_string(line) : step.file + ":" + std::to_string(line);
    if (step.status == scenario::StepStatus::Failed && !step.call_stack.empty())
    {
        where += " (" + scenario::format_call_site_inline(step.call_stack) + ")";
    }
    const std::string what = step.name.empty() ? step.text : "'" + step.name + "' (" + step.text + ")";
    return where + ": " + what + ": " + scenario::step_result_text(step.status) +
           (step.at ? " at " + config::detail::millis_text(to_ns(*step.at)) + " ms" : std::string{}) +
           (step.status == scenario::StepStatus::Failed || step.status == scenario::StepStatus::Skipped ? " (" + step.message + ")" : std::string{});
}

/// Derives the scenario's deterministic terminal timestamp (matching `ScenarioEngine::close_record()`
/// and `finish_failing_tail()`) when `TimelineRecord` is not enabled (`--record-can` without `--timeline`),
/// so live `CanRingLog` applies the same `(terminal_to, p)` cutoff and never leaks post-scenario frames.
std::optional<SimTime> scenario_terminal_time(const scenario::Scenario& sc, const scenario::ScenarioRun& run, SimTime p,
                                              bool had_failing_tail,
                                              std::optional<std::chrono::milliseconds> record_after_fail) noexcept
{
    if (run.status == scenario::ScenarioStatus::Incomplete)
    {
        return std::nullopt;
    }
    SimTime to{};
    bool has_step_failure = false;
    for (const scenario::ScenarioStepRun& step : run.steps)
    {
        if (step.at && step.status == scenario::StepStatus::Failed)
        {
            to = *step.at;
            has_step_failure = true;
            break;
        }
        if (step.at && step.status == scenario::StepStatus::Passed)
        {
            to = std::max(to, *step.at);
        }
    }
    if (!has_step_failure && run.status == scenario::ScenarioStatus::Failed && run.failed_at)
    {
        to = std::max(to, *run.failed_at);
    }
    if (had_failing_tail && record_after_fail)
    {
        constexpr std::int64_t kMaxNs = std::numeric_limits<std::int64_t>::max();
        const std::int64_t tail_ns = record_after_fail->count() * 1'000'000LL;
        const std::int64_t at_ns = to_ns(to);
        return (at_ns > kMaxNs - tail_ns) ? SimTime{SimDuration{kMaxNs}} : (to + *record_after_fail);
    }
    if (run.status == scenario::ScenarioStatus::Passed && sc.end_ms)
    {
        const SimTime end_time = SimTime{} + std::chrono::milliseconds(*sc.end_ms);
        to = std::max(to, std::min(end_time, p));
    }
    return to;
}

/// Maps Hub's authoritative peer first-step state into ScenarioEngine's EnginePeer::first_step:
/// observed `first_step` always wins; unobserved `FirstStepOrigin::Unknown` stays `std::nullopt`
/// (never substituted with 0); unobserved `FirstStepOrigin::Zero` resolves to 0.
std::optional<SimTime> peer_engine_first_step(const control::PeerInfo& peer) noexcept
{
    if (peer.first_step.has_value())
    {
        return *peer.first_step;
    }
    if (peer.first_step_origin == control::FirstStepOrigin::Unknown)
    {
        return std::nullopt;
    }
    return SimTime{};
}

/// Formats a virtual time in milliseconds without scientific notation on large whole-ms timestamps.
std::string exact_ms_text(SimTime t)
{
    const std::int64_t ns = to_ns(t);
    if (ns % 1'000'000LL == 0)
    {
        return std::to_string(ns / 1'000'000LL);
    }
    return config::detail::millis_text(ns);
}

} // namespace

std::uint64_t ScenarioHubPort::write(std::vector<control::PeerWrite> writes, SimTime at)
{
    // The profiling trace (docs/internals/trace.md): the write handed to the hub and sent.
    trace::Span traceWrite("scenario.write", to_ns(at));
    control::OperationRequest request;
    request.writes = std::move(writes);
    request.at = at;
    request.late = control::LatePolicy::Reject;
    // A fixed name: a Watch leaves it out by operation_clients_excluded (docs/control-api.md). Changing it
    // makes the GUI server's exclusion stop working without an error; control_server.launcher and shared-constants tests guard it.
    request.client = std::string(kScenarioClient);
    check_stop();
    const std::uint64_t seq =
        targets ? hub_.write_bound_targets(std::move(request), *targets) : hub_.write(std::move(request));
    traceWrite.set_arg(seq);
    open_.push_back(seq);
    return seq;
}

void ScenarioHubPort::settle()
{
    trace::Span traceSettle("scenario.settle", -1, open_.size());
    const std::vector<std::uint64_t> open = std::exchange(open_, {});
    // No limit in real time: an agent that is gone is settled by the hub, and a run that
    // ends gives up (then the rest is not waited for either).
    for (const std::uint64_t seq : open)
    {
        check_stop();
        while (!hub_.wait_queued(seq, std::chrono::milliseconds(20)) && hub_.operation(seq))
        {
            check_stop();
            if (give_up && give_up())
            {
                check_stop();
                return;
            }
        }
    }
    check_stop();
    // What the engine relies on: every write is queued or refused before the step is
    // released. A target still on its way is an error of this wait, not of the scenario.
    for (const std::uint64_t seq : open)
    {
        if (const auto op = hub_.operation(seq))
        {
            for (const control::TargetResult& target : op->targets)
            {
                if (target.status == control::TargetStatus::Sent)
                {
                    throw std::logic_error("the scenario's write " + std::to_string(seq) + " was still on its way to participant '" +
                                           target.peer +
                                           "' after the wait for the agents: this is an error of vehicle_sil_launch");
                }
            }
        }
    }
}

std::optional<control::OperationResult> ScenarioHubPort::result(std::uint64_t ticket)
{
    auto op = hub_.operation(ticket);
    if (!finalizing)
    {
        check_stop();
    }
    return op;
}

std::optional<control::OperationResult> ScenarioHubPort::wait_done(std::uint64_t ticket)
{
    trace::Span traceWait("scenario.wait_done", -1, static_cast<std::int64_t>(ticket));
    while (true)
    {
        check_stop();
        if (auto res = hub_.wait_done(ticket, std::chrono::milliseconds(20)))
        {
            check_stop();
            return res;
        }
        if (!result(ticket))
        {
            return std::nullopt;
        }
        if (give_up && give_up())
        {
            return result(ticket);
        }
    }
}

RunScenario::RunScenario(const RunContext& ctx, RunOutput& out, RunControl& control, RunSamples& samples,
                         RunCanRecorder& can_recorder) :
  ctx_(ctx), out_(out), control_(control), samples_(samples), can_recorder_(can_recorder)
{
    if (ctx_.scenario != nullptr)
    {
        for (const config::ParticipantConfig& p : ctx_.config.participants)
        {
            const auto used = std::find_if(ctx_.scenario->participants.begin(), ctx_.scenario->participants.end(),
                                           [&p](const scenario::ScenarioParticipant& s) { return s.name == p.name; });
            places_.push_back(used != ctx_.scenario->participants.end()
                                  ? std::optional<std::size_t>(static_cast<std::size_t>(used - ctx_.scenario->participants.begin()))
                                  : std::nullopt);
        }
    }
}

RunScenario::~RunScenario() = default;

bool RunScenario::prepare_derived(RunOutcome& outcome)
{
    if (!ctx_.plan.derived_manifest.has_value() || ctx_.plan.derived_manifest->empty())
    {
        return true;
    }
    auto host = std::make_unique<DerivedPluginHost>();
    DerivedPluginLoadError err;
    if (!host->load(*ctx_.plan.derived_manifest, ctx_.plan.allowed_derived_plugins, err))
    {
        outcome.setup.error = std::move(err.message);
        outcome.setup.error_code = std::move(err.code);
        return false;
    }
    derived_host_ = std::move(host);
    return true;
}

void RunScenario::note_step(const scenario::ScenarioStepRun& step)
{
    if (step.status != scenario::StepStatus::Running)
    {
        out_.say("scenario: " + scenario_step_text(step));
    }
    out_.event([&step](RunEvents& e) { e.scenario_step(step); });
}

void RunScenario::note_dynamic_step(std::uint64_t scenario_id, const scenario::ScenarioStepRun& step)
{
    if (step.status != scenario::StepStatus::Running)
    {
        out_.say("scenario #" + std::to_string(scenario_id) + ": " + scenario_step_text(step));
    }
    out_.event([scenario_id, &step](RunEvents& e) { e.dynamic_scenario_step(scenario_id, step); });
}

void RunScenario::drain_events(std::optional<SimTime> before)
{
    if (!record_ || !record_->events_enabled())
    {
        return;
    }
    for (auto& batch : samples_.take_events())
    {
        if (batch.agent_dropped > 0)
        {
            record_->note_agent_events_dropped(batch.participant, batch.agent_dropped);
        }
        for (auto& ev : batch.events)
        {
            pending_events_.push_back(BufferedEvent{batch.participant, std::move(ev)});
        }
    }
    if (!before)
    {
        for (auto& item : pending_events_)
        {
            record_->event(item.participant, item.event.time, item.event.level, std::move(item.event.text));
        }
        pending_events_.clear();
        return;
    }
    std::vector<BufferedEvent> remaining;
    for (auto& item : pending_events_)
    {
        if (item.event.time < *before)
        {
            record_->event(item.participant, item.event.time, item.event.level, std::move(item.event.text));
        }
        else
        {
            remaining.push_back(std::move(item));
        }
    }
    pending_events_ = std::move(remaining);
}

void RunScenario::populate_can_preview(std::optional<scenario::CanCutoff> cutoff)
{
    if (can_preview_populated_ || !record_ || !record_->can_enabled())
    {
        return;
    }
    if (const std::shared_ptr<can_log::CanRingLog> ring = can_recorder_.ring_log())
    {
        can_preview_populated_ = true;
        record_->populate_can_after_close([&ring, &cutoff](scenario::TimelineRecord& rec) {
            scenario::populate_timeline_preview(*ring, rec, cutoff);
        });
    }
}

void RunScenario::drain_disconnects(std::vector<RunSamples::DisconnectEvent> taken, std::optional<SimTime> before)
{
    pending_disconnects_.insert(pending_disconnects_.end(), taken.begin(), taken.end());
    const auto deliver = [this](const RunSamples::DisconnectEvent& ev) {
        if (ev.participant < places_.size() && places_[ev.participant])
        {
            engine_->peer_disconnected(*places_[ev.participant], ev.at);
        }
    };
    if (!before)
    {
        for (const RunSamples::DisconnectEvent& ev : pending_disconnects_)
        {
            deliver(ev);
        }
        pending_disconnects_.clear();
        return;
    }
    std::vector<RunSamples::DisconnectEvent> remaining;
    for (const RunSamples::DisconnectEvent& ev : pending_disconnects_)
    {
        if (ev.at < *before)
        {
            deliver(ev);
        }
        else
        {
            remaining.push_back(ev);
        }
    }
    pending_disconnects_ = std::move(remaining);
}

void RunScenario::deliver_samples(RunSamples::ScenarioEvents& events)
{
    if (record_ && port_->targets)
    {
        for (const RunSamples::FirstStepEvent& ev : events.first_steps)
        {
            if (ev.participant < ctx_.config.participants.size())
            {
                record_->update_peer_generation_first_step(ctx_.config.participants[ev.participant].name,
                                                           ev.generation, ev.at);
            }
        }
    }
    for (auto& [participant, sample] : events.samples)
    {
        // RunSamples gives only the samples of the control agents begin() or commit_start() named.
        if (places_[participant])
        {
            engine_->sample(*places_[participant], std::move(sample));
        }
        else if (participant < extra_places_.size() && extra_places_[participant])
        {
            engine_->extra_sample(*extra_places_[participant], std::move(sample));
        }
    }
    if (uses_availability_)
    {
        for (auto& [participant, snapshot] : events.availability)
        {
            if (participant < places_.size() && places_[participant])
            {
                engine_->availability(*places_[participant], std::move(snapshot));
            }
        }
    }
}

void RunScenario::drain(std::optional<SimTime> before)
{
    trace::Span traceDrain("scenario.drain");
    RunSamples::ScenarioEvents events = samples_.take_scenario_events();
    traceDrain.set_arg(events.samples.size());
    deliver_samples(events);
    drain_disconnects(std::move(events.disconnects), before);
    drain_events(before);
    if (can_bridge_ && before && !engine_->in_failing_tail())
    {
        if (dynamic_origin_ && (!dynamic_tp_seeded_to_ || *dynamic_tp_seeded_to_ < *dynamic_origin_))
        {
            const SimTime seed_end = std::min(*before, *dynamic_origin_);
            if (!dynamic_tp_seeded_to_ || *dynamic_tp_seeded_to_ < seed_end)
            {
                const std::vector<TpBusSnapshot> tp_seed = can_recorder_.snapshot_tp_before(seed_end);
                can_bridge_->seed_tp_state(tp_seed, seed_end);
                dynamic_tp_seeded_to_ = seed_end;
            }
        }
        const std::vector<CapturedCanFrame> can_frames = can_recorder_.take_scenario_before(*before);
        can_bridge_->feed(can_frames, *engine_);
        can_bridge_->advance(*before, *engine_);
    }
    // CanRingLog flushing is deferred via flush_ring_before(...) after engine_->tick(p) /
    // stopped_at(now) / cut_short() so (recorded_to, p) frames cannot evict valid chunks when
    // time_step_ms > ecu_step_ms.
}

void RunScenario::drain_settled(SimTime p, const std::vector<std::size_t>& settled_participants)
{
    trace::Span traceDrain("scenario.drain_settled");
    RunSamples::ScenarioEvents events = samples_.take_scenario_events();
    traceDrain.set_arg(events.samples.size());
    deliver_samples(events);
    pending_disconnects_.insert(pending_disconnects_.end(), events.disconnects.begin(), events.disconnects.end());
    std::vector<RunSamples::DisconnectEvent> remaining;
    for (const RunSamples::DisconnectEvent& ev : pending_disconnects_)
    {
        const bool participant_settled =
            ev.participant < places_.size() && places_[ev.participant].has_value() &&
            std::find(settled_participants.begin(), settled_participants.end(), *places_[ev.participant]) !=
                settled_participants.end();
        if (ev.at < p || (ev.at == p && participant_settled))
        {
            if (ev.participant < places_.size() && places_[ev.participant])
            {
                engine_->peer_disconnected(*places_[ev.participant], ev.at);
            }
        }
        else
        {
            remaining.push_back(ev);
        }
    }
    pending_disconnects_ = std::move(remaining);
    // Keep structured ECU events and CAN strictly `< p`: unsettled peers and non-control CAN
    // senders may still be executing step `p` while `SimulationController` holds guard step `p`.
    drain_events(p);
}

void RunScenario::begin(control_silkit::HubTransport& transport, const std::function<bool()>& cancelled)
{
    const std::vector<control::PeerInfo> peers = control_.hub().peers();
    const std::vector<control_silkit::LinkInfo> links = transport.links();
    std::vector<scenario::EnginePeer> found(ctx_.scenario->participants.size());
    // Per participant of the configuration: the control agent whose samples the scenario gets.
    std::vector<std::string> incarnations(places_.size());
    // The connected, ready link of each participant (null: none), found once.
    std::vector<const control_silkit::LinkInfo*> ready_links(found.size(), nullptr);
    {
        for (std::size_t i = 0; i < found.size(); ++i)
        {
            const std::string& name = ctx_.scenario->participants[i].name;
            const auto peer = std::find_if(peers.begin(), peers.end(), [&name](const control::PeerInfo& info) {
                return info.participant == name && info.connected;
            });
            const auto link = std::find_if(links.begin(), links.end(), [&name](const control_silkit::LinkInfo& info) {
                return info.participant == name && info.state == control_silkit::LinkState::Connected && info.ready;
            });
            if (peer != peers.end() && link != links.end())
            {
                ready_links[i] = &*link;
                found[i].connected = true;
                found[i].schema = peer->schema;
                found[i].first_step = peer_engine_first_step(*peer);
                for (std::size_t place = 0; place < places_.size(); ++place)
                {
                    if (places_[place] == std::optional<std::size_t>(i))
                    {
                        incarnations[place] = peer->incarnation;
                    }
                }
            }
            else
            {
                bool matched_derived = false;
                if (ctx_.plan.derived_manifest.has_value())
                {
                    for (const scenario::DerivedParticipantDecl& dp : ctx_.plan.derived_manifest->participants)
                    {
                        if (dp.name == name)
                        {
                            matched_derived = true;
                            found[i].connected = true;
                            found[i].first_step = SimTime{SimDuration{0}};
                            for (const std::string& ov : dp.outputs)
                            {
                                control::VariableInfo vi;
                                vi.name = ov;
                                vi.type = control::ValueType::Real;
                                vi.causality = control::Causality::Output;
                                found[i].schema.push_back(std::move(vi));
                            }
                            break;
                        }
                    }
                }
                if (!matched_derived)
                {
                    found[i].first_step = std::nullopt;
                }
            }
        }
    }
    if (ctx_.scenario->samples == scenario::ScenarioSamples::EveryStep)
    {
        // Before anything is written: with samples further apart than the ECU's steps, a condition
        // would pass over what the variable does in between. The step is the description's (the
        // hello's is 0 unless the transport's owner gave it).
        const std::vector<bool> read = scenario::participants_read(*ctx_.scenario);
        for (std::size_t i = 0; i < found.size(); ++i)
        {
            const scenario::ScenarioParticipant& participant = ctx_.scenario->participants[i];
            const control_silkit::LinkInfo* link = ready_links[i];
            if (read[i] && link != nullptr && link->sample_period > participant.step)
            {
                bool asked = false;
                for (std::size_t place = 0; place < places_.size(); ++place)
                {
                    asked = asked || (places_[place] == std::optional<std::size_t>(i) && ctx_.plan.members[place].sample_every_step);
                }
                not_observed_.push_back(ScenarioNotObserved{participant.name, link->sample_period, participant.step, asked});
            }
        }
        if (!not_observed_.empty())
        {
            std::string names;
            for (const ScenarioNotObserved& coarse : not_observed_)
            {
                names += (names.empty() ? "" : ", ") + coarse.participant;
            }
            out_.say("scenario: not begun: the scenario reads values of " + names +
                     ", which sends them less often than every step of its own (scenario-not-observed)");
            return;
        }
    }
    if (operator_stop_requested(ctx_.controls))
    {
        return; // finish() reports an unstarted scenario as incomplete
    }
    port_ = std::make_unique<ScenarioHubPort>(control_.hub(), ctx_.controls);
    port_->give_up = cancelled;
    port_->action = [this](const scenario::ScenarioStep& step, bool submit) { return peer_action(step, submit); };
    if (!ctx_.plan.timeline.empty())
    {
        record_ = std::make_shared<scenario::TimelineRecord>(*ctx_.scenario, scenario::TimelineLimits{},
                                                             ctx_.plan.recorded_variables);
        if (ctx_.plan.record_events)
        {
            record_->enable_events();
        }
        if (ctx_.plan.record_can)
        {
            record_->enable_can();
        }
    }
    engine_ = std::make_unique<scenario::ScenarioEngine>(*ctx_.scenario, step_,
                                                        *port_,
                                                        [this](const scenario::ScenarioStepRun& step) { note_step(step); }, record_.get(),
                                                        ctx_.plan.stop_at_ms ? std::optional<SimTime>(SimTime{} +
                                                            std::chrono::milliseconds(*ctx_.plan.stop_at_ms)) : std::nullopt,
                                                        ctx_.plan.record_after_fail);
    if (derived_host_ != nullptr)
    {
        engine_->set_derived_evaluator(derived_host_.get());
    }
    const auto& extra_names = engine_->extra_participants();
    if (!extra_names.empty())
    {
        extra_places_.assign(ctx_.config.participants.size(), std::nullopt);
        std::vector<scenario::EnginePeer> extra_found(extra_names.size());
        for (std::size_t ep = 0; ep < extra_names.size(); ++ep)
        {
            const std::string& name = extra_names[ep];
            const auto peer = std::find_if(peers.begin(), peers.end(), [&name](const control::PeerInfo& info) {
                return info.participant == name && info.connected;
            });
            const auto link = std::find_if(links.begin(), links.end(), [&name](const control_silkit::LinkInfo& info) {
                return info.participant == name && info.state == control_silkit::LinkState::Connected && info.ready;
            });
            for (std::size_t place = 0; place < ctx_.config.participants.size(); ++place)
            {
                if (ctx_.config.participants[place].name == name)
                {
                    extra_places_[place] = ep;
                    if (peer != peers.end() && link != links.end())
                    {
                        extra_found[ep].connected = true;
                        extra_found[ep].schema = peer->schema;
                        extra_found[ep].first_step = peer_engine_first_step(*peer);
                        incarnations[place] = peer->incarnation;
                    }
                    else
                    {
                        extra_found[ep].first_step = std::nullopt;
                    }
                    break;
                }
            }
        }
        engine_->begin_extra(extra_found);
    }
    // From here on the scenario gets the samples and disconnects of these agents, and none that came before.
    pending_disconnects_.clear();
    uses_availability_ = ctx_.scenario->uses_availability();
    std::vector<std::uint64_t> approved_generations;
    if (ctx_.scenario->has_peer_actions)
    {
        port_->targets.emplace();
        approved_generations.assign(ctx_.config.participants.size(), 0);
        for (const control::PeerInfo& peer : peers)
        {
            if (!peer.connected || peer.connection_id == 0 || peer.incarnation.empty() || peer.generation == 0)
            {
                continue;
            }
            const auto slot = std::find_if(ctx_.config.participants.begin(), ctx_.config.participants.end(),
                                           [&peer](const config::ParticipantConfig& p) {
                                               return p.name == peer.participant;
                                           });
            if (slot == ctx_.config.participants.end())
            {
                continue;
            }
            const auto idx = static_cast<std::size_t>(slot - ctx_.config.participants.begin());
            port_->targets->emplace(peer.participant, control::PeerTarget{peer.connection_id, peer.incarnation});
            approved_generations[idx] = peer.generation;
            if (record_)
            {
                const char* origin = peer.first_step_origin == control::FirstStepOrigin::Unknown ? "unknown" : "zero";
                record_->peer_generation(
                    scenario::PeerGeneration{peer.participant, peer.generation, peer.first_step, origin, 0});
            }
        }
    }
    samples_.scenario_begins(incarnations, uses_availability_, std::move(approved_generations));
    if (ctx_.scenario->uses_can_assertions())
    {
        can_recorder_.scenario_begins(/*gated=*/true);
        can_bridge_ = std::make_unique<RunScenarioCanBridge>(*ctx_.scenario, can_recorder_.can_networks(),
                                                             can_recorder_.has_ring_log());
    }
    // Close the window between the initial peers snapshot and scenario_begins(): if a peer
    // disconnected in between, bind it as disconnected from the start.
    {
        const std::vector<control::PeerInfo> current_peers = control_.hub().peers();
        if (record_ && port_->targets)
        {
            for (const control::PeerInfo& peer : current_peers)
            {
                if (peer.connected && peer.generation != 0 && peer.first_step)
                {
                    record_->update_peer_generation_first_step(peer.participant, peer.generation, *peer.first_step);
                }
            }
        }
        for (std::size_t place = 0; place < places_.size(); ++place)
        {
            if (!places_[place] || incarnations[place].empty())
            {
                continue;
            }
            const std::size_t idx = *places_[place];
            const std::string& name = ctx_.scenario->participants[idx].name;
            const auto still_connected =
                std::find_if(current_peers.begin(), current_peers.end(), [&](const control::PeerInfo& info) {
                    return info.participant == name && info.connected && info.incarnation == incarnations[place];
                });
            if (still_connected == current_peers.end())
            {
                found[idx].connected = false;
                found[idx].first_step = std::nullopt;
                if (port_->targets)
                {
                    port_->targets->erase(name);
                }
            }
            else
            {
                found[idx].first_step = peer_engine_first_step(*still_connected);
            }
        }
    }
    if (record_ && record_->events_enabled())
    {
        samples_.events_begins();
    }
    try
    {
        engine_->begin(found);
    }
    catch (const ScenarioHubPort::OperatorStop&)
    {
        // The start window ends here. Leave the unfinished engine for finish().
    }
    port_->give_up = [this] { return quit_.load(); };
}

void RunScenario::record_initial_starts(const std::vector<std::string>& names)
{
    // Initial confirmations are already known before tick(0). The normal ECU log drain
    // intentionally accepts only timestamps strictly before the guarded step.
    if (record_)
    {
        record_->record_initial_starts(names);
    }
}

void RunScenario::start(SimulationController& controller, RunOutcome& outcome)
{
    if (ctx_.scenario == nullptr)
    {
        return;
    }
    if (!engine_)
    {
        // The window ended before the scenario began (the start was being given up): nothing
        // moves the guard, so the simulation is stopped where it stands.
        // (Or begin() refused to begin it: not_observed_, which finish() reports.)
        if (not_observed_.empty() && !operator_stop_requested(ctx_.controls))
        {
            outcome.scenario.error = "the scenario could not begin before the simulation started";
        }
        mark_over();
        return;
    }
    thread_ = std::thread([this, &controller] { loop(controller); });
}

void RunScenario::start_dynamic(SimulationController& controller, control_silkit::HubTransport& transport)
{
    if (!ctx_.plan.allow_scenarios)
    {
        return;
    }
    transport_ = &transport;
    thread_ = std::thread([this, &controller] { dynamic_loop(controller); });

    RunControls::DynamicScenarioHandler handler;
    handler.prepare = ctx_.observers.prepare_dynamic_scenario;
    handler.on_start = [this, &controller](std::uint64_t scenario_id, std::optional<std::int64_t> command_id,
                                           const scenario::ScenarioCheck& check,
                                           const std::vector<config::Finding>& findings) {
        // Hold the time-gate guard before publishing scenario_start so an external step/resume
        // sent right after scenario_start cannot slip past the current paused step P.
        controller.guard_from(SimTime{});
        DynamicScenarioStart start;
        start.command_id = command_id;
        start.scenario_id = scenario_id;
        start.file = check.file;
        start.name = check.name;
        start.case_name = check.case_name;
        start.steps = check.steps;
        start.params = check.params;
        start.end_ms = check.end_ms;
        start.findings = findings;
        out_.event([&start](RunEvents& e) { e.dynamic_scenario_start(start); });
    };
    handler.enqueue = [this](std::uint64_t scenario_id, scenario::ScenarioCheck check) {
        {
            const std::lock_guard lock(queue_mutex_);
            queued_job_ = DynamicJob{scenario_id, std::move(check)};
        }
        queue_cv_.notify_one();
    };
    ctx_.controls.enter_running_with_dynamic_scenario(std::move(handler),
                                                      [&controller] { controller.release_startup_guard(); });
}

void RunScenario::dynamic_loop(SimulationController& controller)
{
    trace::set_thread_name("scenario");
    while (true)
    {
        DynamicJob job;
        {
            std::unique_lock lock(queue_mutex_);
            queue_cv_.wait(lock, [this] { return quit_.load() || queued_job_.has_value(); });
            if (quit_.load())
            {
                return;
            }
            job = std::move(*queued_job_);
            queued_job_.reset();
        }
        active_job_ = std::move(job);
        run_dynamic_job(controller);
        if (quit_.load())
        {
            return;
        }
    }
}

void RunScenario::run_dynamic_job(SimulationController& controller)
{
    const std::uint64_t scenario_id = active_job_->id;
    const std::string file = active_job_->check.file;
    const scenario::Scenario& sc = *active_job_->check.scenario;
    try
    {
        controller.guard_from(SimTime{});
        SimTime p{};
        while (true)
        {
            if (quit_.load())
            {
                return; // active_job_ stays set for finish_dynamic() to finalize as Incomplete
            }
            const SimulationController::GuardWaitResult waited =
                controller.wait_guarded_result(std::chrono::milliseconds(50));
            if (waited.status == SimulationController::GuardWaitResult::Status::Ended)
            {
                return; // active_job_ stays set for finish_dynamic() to finalize as Incomplete
            }
            if (waited.status == SimulationController::GuardWaitResult::Status::Guarded)
            {
                p = *waited.time;
                break;
            }
        }

        places_.clear();
        places_.reserve(ctx_.config.participants.size());
        for (const config::ParticipantConfig& part : ctx_.config.participants)
        {
            const auto used = std::find_if(sc.participants.begin(), sc.participants.end(),
                                           [&part](const scenario::ScenarioParticipant& s) { return s.name == part.name; });
            places_.push_back(used != sc.participants.end()
                                  ? std::optional<std::size_t>(static_cast<std::size_t>(used - sc.participants.begin()))
                                  : std::nullopt);
        }

        std::vector<bool> active_participants(sc.participants.size(), false);
        std::vector<bool> written_participants(sc.participants.size(), false);
        std::vector<bool> active_vars(sc.variables.size(), false);
        std::vector<bool> written_vars(sc.variables.size(), false);
        const auto mark_active_var = [&](std::size_t var_idx) {
            if (var_idx < sc.variables.size())
            {
                active_vars[var_idx] = true;
                const std::size_t p_idx = sc.variables[var_idx].participant;
                if (p_idx < active_participants.size())
                {
                    active_participants[p_idx] = true;
                }
            }
        };
        const auto mark_written_var = [&](std::size_t var_idx) {
            if (var_idx < written_vars.size())
            {
                written_vars[var_idx] = true;
                const std::size_t p_idx = sc.variables[var_idx].participant;
                if (p_idx < written_participants.size())
                {
                    written_participants[p_idx] = true;
                }
            }
            mark_active_var(var_idx);
        };
        for (const scenario::ScenarioOverlay& overlay : sc.inputs)
        {
            mark_written_var(overlay.variable);
        }
        for (const scenario::ScenarioStep& step : sc.steps)
        {
            if (!step.skipped.empty())
            {
                continue;
            }
            for (const scenario::ScenarioWrite& w : step.writes)
            {
                mark_written_var(w.variable);
            }
            for (const scenario::ScenarioMotion& m : step.motions)
            {
                mark_written_var(m.variable);
            }
            for (const scenario::ScenarioOverlay& o : step.overlays)
            {
                mark_written_var(o.variable);
            }
            for (const scenario::ScenarioCondition& c : step.conditions)
            {
                mark_active_var(c.variable);
                for (const scenario::ScenarioComparison& cmp : c.all)
                {
                    if (cmp.rhs_variable)
                    {
                        mark_active_var(*cmp.rhs_variable);
                    }
                }
            }
            for (const scenario::ScenarioCondition& c : step.if_conditions)
            {
                mark_active_var(c.variable);
                for (const scenario::ScenarioComparison& cmp : c.all)
                {
                    if (cmp.rhs_variable)
                    {
                        mark_active_var(*cmp.rhs_variable);
                    }
                }
            }
        }

        struct PeerGeneration
        {
            control::ConnectionId connection_id = 0;
            std::string incarnation;
        };
        std::vector<scenario::EnginePeer> found;
        std::vector<std::string> incarnations;
        std::vector<const control::PeerInfo*> connected_peers;
        std::vector<control::PeerInfo> peers;
        std::vector<control_silkit::LinkInfo> links;
        std::vector<PeerGeneration> expected_generations;
        bool has_expected_generations = false;
        const std::vector<bool> read_participants =
            sc.samples == scenario::ScenarioSamples::EveryStep ? scenario::participants_read(sc) : std::vector<bool>{};
        // Shared pre-start validation used both before alignment waiting and immediately after
        // alignment waiting (before ScenarioEngine::begin_at), so peer disconnect, period drift,
        // coarser sample_period, schema/causality mismatch, or active-peer connection generation
        // change fails cleanly with 0 writes and start_at = nullopt.
        const auto query_and_validate_peers = [&]() -> bool {
            // Read HubTransport::links() before Hub::peers() (HubTransport::on_hello updates Hub
            // before publishing the LinkInfo), and retry once if any active peer hits a torn
            // snapshot (peer->connection_id != link->connection_id) so stale link readiness or
            // metadata is never paired with a newer Hub connection.
            for (int attempt = 0; attempt < 2; ++attempt)
            {
                links = transport_->links();
                peers = control_.hub().peers();
                bool saw_torn = false;
                for (std::size_t i = 0; i < sc.participants.size(); ++i)
                {
                    if (!active_participants[i])
                    {
                        continue;
                    }
                    const std::string& name = sc.participants[i].name;
                    const auto peer =
                        std::find_if(peers.begin(), peers.end(), [&name](const control::PeerInfo& info) {
                            return info.participant == name && info.connected;
                        });
                    const auto link =
                        std::find_if(links.begin(), links.end(), [&name](const control_silkit::LinkInfo& info) {
                            return info.participant == name && info.state == control_silkit::LinkState::Connected &&
                                   info.ready;
                        });
                    if (peer != peers.end() && link != links.end() && peer->connection_id != 0 &&
                        link->connection_id != 0 && peer->connection_id != link->connection_id)
                    {
                        saw_torn = true;
                        break;
                    }
                }
                if (!saw_torn)
                {
                    break;
                }
            }
            if (operator_stop_requested(ctx_.controls))
            {
                return false; // shutdown may already have disconnected a peer
            }
            found.assign(sc.participants.size(), scenario::EnginePeer{});
            incarnations.assign(places_.size(), std::string{});
            connected_peers.assign(found.size(), nullptr);
            std::vector<PeerGeneration> current_generations(found.size());
            for (std::size_t i = 0; i < found.size(); ++i)
            {
                const std::string& name = sc.participants[i].name;
                const auto peer = std::find_if(peers.begin(), peers.end(), [&name](const control::PeerInfo& info) {
                    return info.participant == name && info.connected;
                });
                const auto link =
                    std::find_if(links.begin(), links.end(), [&name](const control_silkit::LinkInfo& info) {
                        return info.participant == name && info.state == control_silkit::LinkState::Connected && info.ready;
                    });
                if (peer != peers.end())
                {
                    connected_peers[i] = &*peer;
                    current_generations[i] = PeerGeneration{peer->connection_id, peer->incarnation};
                    found[i].first_step = peer_engine_first_step(*peer);
                }
                else
                {
                    found[i].first_step = std::nullopt;
                }
                const bool link_matches_peer =
                    peer != peers.end() && link != links.end() &&
                    (peer->connection_id == 0 || link->connection_id == 0 || link->connection_id == peer->connection_id);
                if (link_matches_peer)
                {
                    found[i].connected = true;
                    found[i].schema = peer->schema;
                    for (std::size_t place = 0; place < places_.size(); ++place)
                    {
                        if (places_[place] == std::optional<std::size_t>(i))
                        {
                            incarnations[place] = peer->incarnation;
                        }
                    }
                }
            }

            const auto generation_changed_for = [&](std::size_t i) -> bool {
                if (!has_expected_generations || connected_peers[i] == nullptr)
                {
                    return false;
                }
                const PeerGeneration& expected = expected_generations[i];
                const PeerGeneration& current = current_generations[i];
                return (expected.connection_id != 0 && current.connection_id != expected.connection_id) ||
                       (!expected.incarnation.empty() && current.incarnation != expected.incarnation);
            };

            for (std::size_t i = 0; i < found.size(); ++i)
            {
                if (!active_participants[i])
                {
                    continue;
                }
                // On initial validation, require a connected peer with a matching ready transport
                // link. On re-validation, if the peer is still connected under a *new* generation,
                // let step/sample_period/schema checks run against the authoritative PeerInfo
                // before rejecting with scenario-peer-reconnected so specific diagnostics are not
                // degraded.
                const bool disconnected =
                    !has_expected_generations ? !found[i].connected
                                              : (connected_peers[i] == nullptr ||
                                                 (!found[i].connected && !generation_changed_for(i)));
                if (disconnected)
                {
                    scenario::ScenarioRun run = scenario::scenario_not_run(sc);
                    run.file = file;
                    run.status = scenario::ScenarioStatus::Failed;
                    run.start_at = std::nullopt;
                    run.over_at = std::nullopt;
                    run.code = "scenario-peer-disconnected";
                    run.message = "participant '" + sc.participants[i].name +
                                  "' has no connected control link before the scenario began";
                    finish_dynamic_job(controller, DynamicScenarioResult{scenario_id, std::move(run), {}, {}});
                    return false;
                }
            }

            // Check live ECU step drift before EveryStep sample_period so step drift (e.g. 10ms -> 20ms
            // with sample_period = 20ms) reports scenario-peer-step rather than scenario-not-observed.
            for (std::size_t i = 0; i < found.size(); ++i)
            {
                if (!active_participants[i] || connected_peers[i] == nullptr)
                {
                    continue;
                }
                const scenario::ScenarioParticipant& participant = sc.participants[i];
                const SimDuration live_step = connected_peers[i]->step;
                if (live_step > SimDuration::zero() && participant.step > SimDuration::zero() &&
                    live_step != participant.step)
                {
                    scenario::ScenarioRun run = scenario::scenario_not_run(sc);
                    run.file = file;
                    run.status = scenario::ScenarioStatus::Failed;
                    run.start_at = std::nullopt;
                    run.over_at = std::nullopt;
                    run.code = "scenario-peer-step";
                    run.message = "participant '" + participant.name + "' reported step " +
                                  config::detail::millis_text(live_step.count()) + " ms, which differs from the checked step " +
                                  config::detail::millis_text(participant.step.count()) + " ms";
                    finish_dynamic_job(controller, DynamicScenarioResult{scenario_id, std::move(run), {}, {}});
                    return false;
                }
            }

            if (sc.samples == scenario::ScenarioSamples::EveryStep)
            {
                std::vector<ScenarioNotObserved> not_observed;
                for (std::size_t i = 0; i < found.size(); ++i)
                {
                    if (!active_participants[i] || connected_peers[i] == nullptr)
                    {
                        continue;
                    }
                    const scenario::ScenarioParticipant& participant = sc.participants[i];
                    const SimDuration live_sample_period = connected_peers[i]->sample_period;
                    if (i < read_participants.size() && read_participants[i] &&
                        live_sample_period > participant.step)
                    {
                        bool asked = false;
                        for (std::size_t place = 0; place < places_.size(); ++place)
                        {
                            asked = asked || (places_[place] == std::optional<std::size_t>(i) &&
                                              ctx_.plan.members[place].sample_every_step);
                        }
                        not_observed.push_back(
                            ScenarioNotObserved{participant.name, live_sample_period, participant.step, asked});
                    }
                }
                if (!not_observed.empty())
                {
                    std::string names;
                    for (const ScenarioNotObserved& coarse : not_observed)
                    {
                        names += (names.empty() ? "" : ", ") + coarse.participant;
                    }
                    out_.say("scenario #" + std::to_string(scenario_id) + ": not begun: the scenario reads values of " +
                             names + ", which sends them less often than every step of its own (scenario-not-observed)");
                    scenario::ScenarioRun run = scenario::scenario_not_run(sc);
                    run.file = file;
                    run.status = scenario::ScenarioStatus::Failed;
                    run.start_at = std::nullopt;
                    run.over_at = std::nullopt;
                    finish_dynamic_job(controller,
                                       DynamicScenarioResult{scenario_id, std::move(run), std::move(not_observed), {}});
                    return false;
                }
            }

            for (std::size_t vi = 0; vi < sc.variables.size(); ++vi)
            {
                if (!active_vars[vi])
                {
                    continue;
                }
                const scenario::ScenarioVariable& v = sc.variables[vi];
                if (v.participant >= connected_peers.size() || connected_peers[v.participant] == nullptr)
                {
                    continue;
                }
                const auto& schema = connected_peers[v.participant]->schema;
                const auto it = std::find_if(schema.begin(), schema.end(),
                                             [&v](const control::VariableInfo& info) { return info.name == v.name; });
                const bool causality_mismatch =
                    written_vars[vi] && it != schema.end() && it->causality != control::Causality::Input;
                if (it == schema.end() || it->type != v.type ||
                    (v.type == control::ValueType::Enum && !scenario::enum_items_match(it->items, v.items)) ||
                    causality_mismatch)
                {
                    scenario::ScenarioRun run = scenario::scenario_not_run(sc);
                    run.file = file;
                    run.status = scenario::ScenarioStatus::Failed;
                    run.start_at = std::nullopt;
                    run.over_at = std::nullopt;
                    run.code = "scenario-peer-schema";
                    run.message = causality_mismatch
                                      ? "participant '" + sc.participants[v.participant].name +
                                            "' offers variable '" + v.name +
                                            "' as non-input (cannot be written by a dynamic scenario; is the executable the one that was checked?)"
                                      : "participant '" + sc.participants[v.participant].name +
                                            "' does not offer the variable '" + v.name +
                                            "' as --describe said it would (is the executable the one that was checked?)";
                    finish_dynamic_job(controller, DynamicScenarioResult{scenario_id, std::move(run), {}, {}});
                    return false;
                }
            }

            if (has_expected_generations)
            {
                for (std::size_t i = 0; i < found.size(); ++i)
                {
                    if (!active_participants[i])
                    {
                        continue;
                    }
                    if (generation_changed_for(i))
                    {
                        scenario::ScenarioRun run = scenario::scenario_not_run(sc);
                        run.file = file;
                        run.status = scenario::ScenarioStatus::Failed;
                        run.start_at = std::nullopt;
                        run.over_at = std::nullopt;
                        run.code = "scenario-peer-reconnected";
                        run.message = "participant '" + sc.participants[i].name +
                                      "' reconnected while waiting to align the scenario start";
                        finish_dynamic_job(controller, DynamicScenarioResult{scenario_id, std::move(run), {}, {}});
                        return false;
                    }
                }
            }
            else
            {
                expected_generations = std::move(current_generations);
                has_expected_generations = true;
            }

            const auto fail_unobserved_first_step = [&](std::size_t idx) {
                scenario::ScenarioRun run = scenario::scenario_not_run(sc);
                run.file = file;
                run.status = scenario::ScenarioStatus::Failed;
                run.start_at = std::nullopt;
                run.over_at = std::nullopt;
                run.code = "scenario-write";
                run.message = found[idx].first_step.has_value()
                                  ? "participant '" + sc.participants[idx].name +
                                        "' has an invalid negative first step time (" +
                                        exact_ms_text(*found[idx].first_step) + " ms)"
                                  : "participant '" + sc.participants[idx].name +
                                        "' has no observed first step time yet";
                finish_dynamic_job(controller, DynamicScenarioResult{scenario_id, std::move(run), {}, {}});
            };
            // Reject any written participant whose actual first step is unobserved or negative
            // before alignment/overflow checks and before begin_at() so parallel peers receive 0
            // writes and unobserved peers are never misclassified as scenario-time-overflow.
            for (std::size_t i = 0; i < found.size(); ++i)
            {
                if (!written_participants[i])
                {
                    continue;
                }
                if (!found[i].first_step.has_value() || *found[i].first_step < SimTime{})
                {
                    fail_unobserved_first_step(i);
                    return false;
                }
            }
            return true;
        };

        if (!query_and_validate_peers())
        {
            return;
        }

        constexpr std::int64_t kMaxNanos = config::kMaxMillis * 1'000'000LL;
        const std::int64_t max_nominal_ms = scenario::scenario_max_nominal_ms(sc);
        const auto fail_time_overflow = [&](SimTime shown) {
            scenario::ScenarioRun run = scenario::scenario_not_run(sc);
            run.file = file;
            run.status = scenario::ScenarioStatus::Failed;
            run.start_at = std::nullopt;
            run.over_at = std::nullopt;
            run.code = "scenario-time-overflow";
            run.message = "the scenario anchored at " + exact_ms_text(shown) +
                          " ms would exceed the maximum virtual time (" + std::to_string(config::kMaxMillis) + " ms)";
            finish_dynamic_job(controller, DynamicScenarioResult{scenario_id, std::move(run), {}, {}});
        };
        const auto origin_fits = [&](SimTime candidate) noexcept -> bool {
            const std::int64_t candidate_ns = to_ns(candidate);
            if (candidate_ns < 0 || candidate_ns > kMaxNanos || max_nominal_ms > config::kMaxMillis)
            {
                return false;
            }
            const std::int64_t max_nominal_ns = max_nominal_ms * 1'000'000LL;
            return candidate_ns <= kMaxNanos - max_nominal_ns &&
                   scenario::scenario_fits_within_max_time(sc, candidate, found);
        };

        const std::int64_t p_ns = to_ns(p);
        const std::int64_t step_ns = step_.count();
        if (step_ns <= 0 || p_ns < 0 || p_ns > kMaxNanos - step_ns)
        {
            fail_time_overflow(p);
            return;
        }
        const SimTime min_origin = p + step_;
        const std::optional<SimTime> target_origin =
            scenario::scenario_aligned_origin(sc, step_, min_origin, found);
        if (!target_origin || !origin_fits(*target_origin))
        {
            const SimTime shown =
                (target_origin && to_ns(*target_origin) <= kMaxNanos) ? *target_origin : min_origin;
            fail_time_overflow(shown);
            return;
        }

        bool advanced = false;
        while (p + step_ < *target_origin)
        {
            advanced = true;
            controller.guard_from(p + SimDuration(1));
            while (true)
            {
                if (quit_.load())
                {
                    return; // active_job_ stays set for finish_dynamic() to finalize as Incomplete
                }
                const SimulationController::GuardWaitResult waited =
                    controller.wait_guarded_result(std::chrono::milliseconds(50));
                if (waited.status == SimulationController::GuardWaitResult::Status::Ended)
                {
                    return; // active_job_ stays set for finish_dynamic() to finalize as Incomplete
                }
                if (waited.status == SimulationController::GuardWaitResult::Status::Guarded)
                {
                    p = *waited.time;
                    break;
                }
            }
        }

        if (advanced && !query_and_validate_peers())
        {
            return;
        }
        if (to_ns(p) < 0 || to_ns(p) > kMaxNanos - step_ns)
        {
            fail_time_overflow(p);
            return;
        }
        const SimTime origin = p + step_;
        if (!origin_fits(origin))
        {
            fail_time_overflow(origin);
            return;
        }

        pending_disconnects_.clear();
        uses_availability_ = sc.uses_availability();
        std::vector<std::shared_ptr<const control::AvailabilitySnapshot>> raw_avail_seeds;
        std::vector<std::shared_ptr<const control::Snapshot>> raw_seeds =
            samples_.dynamic_scenario_begins(incarnations, p, uses_availability_ ? &raw_avail_seeds : nullptr);
        std::vector<std::shared_ptr<const control::Snapshot>> seed_samples(sc.participants.size());
        std::vector<std::shared_ptr<const control::AvailabilitySnapshot>> seed_availability(sc.participants.size());
        for (std::size_t place = 0; place < places_.size(); ++place)
        {
            if (places_[place] && place < raw_seeds.size())
            {
                seed_samples[*places_[place]] = std::move(raw_seeds[place]);
            }
            if (uses_availability_ && places_[place] && place < raw_avail_seeds.size())
            {
                seed_availability[*places_[place]] = std::move(raw_avail_seeds[place]);
            }
        }
        // Close the window between query_and_validate_peers() and dynamic_scenario_begins(): if an
        // active peer disconnected or changed connection generation in between, reject before
        // begin_at() with 0 writes so parallel peers do not receive partial writes.
        {
            const std::vector<control_silkit::LinkInfo> current_links = transport_->links();
            const std::vector<control::PeerInfo> current_peers = control_.hub().peers();
            if (operator_stop_requested(ctx_.controls))
            {
                return;
            }
            bool first_step_changed = false;
            for (std::size_t idx = 0; idx < sc.participants.size(); ++idx)
            {
                if (!found[idx].connected)
                {
                    continue;
                }
                const std::string& name = sc.participants[idx].name;
                const auto current =
                    std::find_if(current_peers.begin(), current_peers.end(), [&](const control::PeerInfo& info) {
                        return info.participant == name && info.connected;
                    });
                const auto current_link = std::find_if(
                    current_links.begin(), current_links.end(), [&](const control_silkit::LinkInfo& info) {
                        return info.participant == name && info.state == control_silkit::LinkState::Connected &&
                               info.ready;
                    });
                const PeerGeneration& expected = expected_generations[idx];
                const bool generation_changed =
                    current != current_peers.end() &&
                    ((expected.connection_id != 0 && current->connection_id != expected.connection_id) ||
                     (!expected.incarnation.empty() && current->incarnation != expected.incarnation));
                const bool link_changed =
                    current_link != current_links.end() && expected.connection_id != 0 &&
                    current_link->connection_id != 0 && current_link->connection_id != expected.connection_id;
                const bool link_lost = (current_link == current_links.end());
                if (current == current_peers.end() || generation_changed || link_changed || link_lost)
                {
                    found[idx].connected = false;
                    found[idx].first_step = std::nullopt;
                    seed_samples[idx].reset();
                    seed_availability[idx].reset();
                    if (active_participants[idx])
                    {
                        const bool reconnected = generation_changed || link_changed;
                        scenario::ScenarioRun run = scenario::scenario_not_run(sc);
                        run.file = file;
                        run.status = scenario::ScenarioStatus::Failed;
                        run.start_at = std::nullopt;
                        run.over_at = std::nullopt;
                        run.code = reconnected ? "scenario-peer-reconnected" : "scenario-peer-disconnected";
                        run.message = reconnected
                                          ? "participant '" + name + "' reconnected before the scenario began"
                                          : "participant '" + name + "' disconnected before the scenario began";
                        finish_dynamic_job(controller, DynamicScenarioResult{scenario_id, std::move(run), {}, {}});
                        return;
                    }
                }
                else
                {
                    const std::optional<SimTime> latest_first = peer_engine_first_step(*current);
                    if (found[idx].first_step != latest_first)
                    {
                        found[idx].first_step = latest_first;
                        first_step_changed = true;
                    }
                }
            }
            if (first_step_changed)
            {
                for (std::size_t idx = 0; idx < found.size(); ++idx)
                {
                    if (written_participants[idx] &&
                        (!found[idx].first_step.has_value() || *found[idx].first_step < SimTime{}))
                    {
                        scenario::ScenarioRun run = scenario::scenario_not_run(sc);
                        run.file = file;
                        run.status = scenario::ScenarioStatus::Failed;
                        run.start_at = std::nullopt;
                        run.over_at = std::nullopt;
                        run.code = "scenario-write";
                        run.message = found[idx].first_step.has_value()
                                          ? "participant '" + sc.participants[idx].name +
                                                "' has an invalid negative first step time (" +
                                                exact_ms_text(*found[idx].first_step) + " ms)"
                                          : "participant '" + sc.participants[idx].name +
                                                "' has no observed first step time yet";
                        finish_dynamic_job(controller, DynamicScenarioResult{scenario_id, std::move(run), {}, {}});
                        return;
                    }
                }
                if (!origin_fits(origin))
                {
                    fail_time_overflow(origin);
                    return;
                }
            }
        }
        if (sc.uses_can_assertions())
        {
            if (can_recorder_.ring_recording())
            {
                can_recorder_.enable_ring_gating();
            }
            can_recorder_.scenario_begins(/*gated=*/true, /*from=*/origin);
            can_bridge_ = std::make_unique<RunScenarioCanBridge>(sc, can_recorder_.can_networks(),
                                                                 can_recorder_.has_ring_log());
            dynamic_origin_ = origin;
            dynamic_tp_seeded_to_.reset();
        }

        port_ = std::make_unique<ScenarioHubPort>(control_.hub(), ctx_.controls);
        port_->give_up = [this] { return quit_.load(); };
        port_->check_stop();
        engine_ = std::make_unique<scenario::ScenarioEngine>(
            sc, step_, *port_,
            [this, scenario_id](const scenario::ScenarioStepRun& step) { note_dynamic_step(scenario_id, step); },
            /*record=*/nullptr,
            ctx_.plan.stop_at_ms
                ? std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(*ctx_.plan.stop_at_ms))
                : std::nullopt,
            /*record_after_fail=*/std::chrono::milliseconds(0),
            /*origin=*/origin);
        engine_->begin_at(p, found, seed_samples, seed_availability);
        if (engine_->over())
        {
            scenario::ScenarioRun run = engine_->run();
            run.file = file;
            finish_dynamic_job(controller, DynamicScenarioResult{scenario_id, std::move(run), {}, {}});
            return;
        }
        controller.guard_from(p + SimDuration(1));

        while (!quit_.load())
        {
            const SimulationController::GuardWaitResult waited =
                controller.wait_guarded_result(std::chrono::milliseconds(50));
            if (waited.status == SimulationController::GuardWaitResult::Status::Ended)
            {
                return; // active_job_ and engine_ stay intact for finish_dynamic()
            }
            if (waited.status != SimulationController::GuardWaitResult::Status::Guarded)
            {
                continue;
            }
            const SimTime cur_p = *waited.time;
            trace::instant("scenario.woken", to_ns(cur_p));
            const trace::Span traceTick("scenario.tick", to_ns(cur_p));
            const TickOutcome tick_outcome = run_engine_tick(controller, sc, cur_p);
            if (tick_outcome == TickOutcome::Aborted)
            {
                return; // active_job_ and engine_ stay intact for finish_dynamic()
            }
            if (tick_outcome == TickOutcome::Over)
            {
                if (can_recorder_.ring_log() != nullptr)
                {
                    can_recorder_.flush_ring_before(cur_p);
                }
                scenario::ScenarioRun run = engine_->run();
                run.file = file;
                finish_dynamic_job(controller, DynamicScenarioResult{scenario_id, std::move(run), {}, {}});
                return;
            }
            if (can_recorder_.ring_log() != nullptr)
            {
                can_recorder_.flush_ring_before(cur_p);
            }
            controller.guard_from(cur_p + SimDuration(1));
        }
    }
    catch (const ScenarioHubPort::OperatorStop&)
    {
        // Keep the active job for finish_dynamic() and its single result notification.
        return;
    }
    catch (const std::exception& e)
    {
        std::string err = *e.what() != '\0' ? e.what() : "exception without message";
        scenario::ScenarioRun run = engine_ ? engine_->run() : scenario::scenario_not_run(sc);
        run.file = file;
        if (run.status == scenario::ScenarioStatus::NotRun || run.status == scenario::ScenarioStatus::Passed)
        {
            run.status = scenario::ScenarioStatus::Incomplete;
        }
        finish_dynamic_job(controller, DynamicScenarioResult{scenario_id, std::move(run), {}, std::move(err)});
    }
}

void RunScenario::finish_dynamic_job(SimulationController& controller, DynamicScenarioResult res)
{
    samples_.scenario_ends();
    uses_availability_ = false;
    can_recorder_.scenario_ends();
    can_recorder_.release_ring_gating(/*flush_staged=*/true);
    can_bridge_.reset();
    dynamic_origin_.reset();
    dynamic_tp_seeded_to_.reset();
    pending_disconnects_.clear();
    controller.guard_from(std::nullopt);
    engine_.reset();
    port_.reset();
    places_.clear();
    active_job_.reset();

    const std::uint64_t scenario_id = res.scenario_id;
    dynamic_results_.push_back(std::move(res));
    const scenario::ScenarioRun& finalized = dynamic_results_.back().result;
    ctx_.controls.complete_dynamic_scenario([this, scenario_id, &finalized] {
        out_.event([scenario_id, &finalized](RunEvents& e) { e.dynamic_scenario_result(scenario_id, finalized); });
    });
    controller.runtime().wake_waiters();
}

void RunScenario::finish_dynamic(SimulationController& controller, const WatchResult& watched, RunOutcome& outcome)
{
    ctx_.controls.clear_dynamic_scenario_handler();
    {
        const std::lock_guard lock(queue_mutex_);
        quit_.store(true);
    }
    queue_cv_.notify_all();
    static_cast<void>(close_action_intake());
    if (thread_.joinable())
    {
        thread_.join();
    }
    if (engine_ != nullptr)
    {
        engine_->set_derived_evaluator(nullptr);
    }
    derived_host_.reset();
    if (active_job_)
    {
        const std::uint64_t scenario_id = active_job_->id;
        const std::string file = active_job_->check.file;
        scenario::ScenarioRun run;
        if (engine_)
        {
            if (!engine_->over())
            {
                const bool stoppedAt = watched.end == WatchEnd::Ended &&
                                       watched.state == orch::ParticipantState::Shutdown && ctx_.plan.stop_at_ms &&
                                       controller.wall_time_to_stop_at().has_value();
                if (stoppedAt)
                {
                    const SimTime now = controller.time_state().now;
                    drain(now);
                    port_->finalizing = true;
                    engine_->stopped_at(now);
                }
                else
                {
                    engine_->cut_short();
                }
            }
            if (watched.end == WatchEnd::Failed && !engine_->had_failing_tail())
            {
                engine_->superseded();
            }
            run = engine_->run();
            run.file = file;
        }
        else
        {
            run = scenario::scenario_not_run(*active_job_->check.scenario);
            run.file = file;
            run.status = scenario::ScenarioStatus::Incomplete;
        }
        finish_dynamic_job(controller, DynamicScenarioResult{scenario_id, std::move(run), {}, {}});
    }
    if (queued_job_)
    {
        const std::uint64_t scenario_id = queued_job_->id;
        scenario::ScenarioRun run = scenario::scenario_not_run(*queued_job_->check.scenario);
        run.file = queued_job_->check.file;
        run.status = scenario::ScenarioStatus::Incomplete;
        queued_job_.reset();
        finish_dynamic_job(controller, DynamicScenarioResult{scenario_id, std::move(run), {}, {}});
    }
    outcome.scenario.dynamic_results = std::move(dynamic_results_);
}

bool RunScenario::settle_for_tick(SimulationController& controller, const scenario::Scenario& sc, SimTime p,
                                  const scenario::ScenarioEngine::SettleRequest& req,
                                  std::vector<std::size_t>& settled_participants_out)
{
    settled_participants_out.clear();
    const auto aborted = [&]() noexcept {
        return quit_.load() || operator_stop_requested(ctx_.controls) || controller.runtime().stop_requested() ||
               controller.failed_participant().has_value();
    };
    if (aborted())
    {
        return false;
    }
    control::Hub& hub = control_.hub();

    // A participant has a genuine step-p completion barrier via Hub::wait_settled only when:
    // - it is already disconnected (cannot emit at p), OR
    // - it is a virtual-time peer with a known first step (for FirstStepOrigin::Unknown, already
    //   strictly earlier than p so p == first_step is timing-invariant regardless of whether seq=1
    //   arrived before latest_of) that either has no SIL Kit step at p or schedules a ValueSample
    //   at p (which also orders AvailabilitySnapshot(p) before ValueSample(p)), OR
    // - its first_step is unknown (or >= p under FirstStepOrigin::Unknown) under EveryStep (where
    //   waiting is impossible and the engine must deterministically report
    //   scenario-first-step-unobserved).
    // Under AsSent, a connected peer that runs step p without scheduling a ValueSample
    // (sample_period > step) or has FirstStepOrigin::Unknown with first_step unobserved / >= p has
    // NO timing-invariant Hub step-p barrier and must remain strictly < p until the next tick.
    const auto has_step_barrier = [p, samples = sc.samples](const control::LatestValues& peer) noexcept -> bool {
        if (!peer.connected)
        {
            return true;
        }
        if (!peer.virtual_time || peer.step <= SimDuration::zero())
        {
            return false;
        }
        if (peer.first_step_origin == control::FirstStepOrigin::Unknown &&
            (!peer.first_step || *peer.first_step >= p))
        {
            return samples == scenario::ScenarioSamples::EveryStep;
        }
        std::optional<SimTime> eff_first = peer.first_step;
        if (!eff_first && peer.first_step_origin == control::FirstStepOrigin::Zero)
        {
            eff_first = SimTime{};
        }
        if (!eff_first)
        {
            return samples == scenario::ScenarioSamples::EveryStep;
        }
        if (p < *eff_first || (to_ns(p) - to_ns(*eff_first)) % peer.step.count() != 0)
        {
            return true;
        }
        return control::schedules_sample_at(p, peer.step, peer.sample_period, *eff_first);
    };

    if (!req.participants.empty())
    {
        std::vector<std::size_t> req_indices;
        std::vector<std::string> req_names;
        req_indices.reserve(req.participants.size());
        req_names.reserve(req.participants.size());
        for (const std::size_t idx : req.participants)
        {
            if (idx < sc.participants.size())
            {
                req_indices.push_back(idx);
                req_names.push_back(sc.participants[idx].name);
            }
        }
        if (!req_names.empty())
        {
            const std::vector<control::LatestValues> initial = hub.latest_of(req_names);
            std::vector<std::size_t> wait_indices;
            std::vector<std::string> wait_names;
            wait_indices.reserve(req_names.size());
            wait_names.reserve(req_names.size());
            for (std::size_t i = 0; i < req_names.size() && i < initial.size(); ++i)
            {
                if (has_step_barrier(initial[i]))
                {
                    wait_indices.push_back(req_indices[i]);
                    wait_names.push_back(req_names[i]);
                }
            }
            if (!wait_names.empty())
            {
                trace::Span traceSettlePeers("scenario.settle_peers", to_ns(p), wait_names.size());
                while (!hub.wait_settled(wait_names, p, std::chrono::milliseconds(20)))
                {
                    if (aborted())
                    {
                        return false;
                    }
                    if (!control::any_waiting_at(hub.latest_of(wait_names), p))
                    {
                        break;
                    }
                }
                const std::vector<control::LatestValues> settled_state = hub.latest_of(wait_names);
                for (std::size_t i = 0; i < wait_indices.size() && i < settled_state.size(); ++i)
                {
                    const bool barrier = has_step_barrier(settled_state[i]);
                    const bool settled = control::peer_settled_at(settled_state[i], p) ||
                                         (sc.samples == scenario::ScenarioSamples::EveryStep &&
                                          control::peer_settle_state(settled_state[i], p) ==
                                              control::SettleState::Undetermined);
                    if (barrier && settled)
                    {
                        settled_participants_out.push_back(wait_indices[i]);
                    }
                }
            }
        }
    }

    for (const std::uint64_t ticket : req.write_tickets)
    {
        trace::Span traceSettleWrite("scenario.settle_write", to_ns(p), static_cast<std::int64_t>(ticket));
        while (!hub.wait_done(ticket, std::chrono::milliseconds(20)))
        {
            if (aborted())
            {
                return false;
            }
            if (!hub.operation(ticket))
            {
                break;
            }
        }
    }

    return !aborted();
}

RunScenario::TickOutcome RunScenario::run_engine_tick(SimulationController& controller, const scenario::Scenario& sc,
                                                      SimTime p)
try
{
    struct TickScope
    {
        std::optional<SimTime>& slot;
        explicit TickScope(std::optional<SimTime>& s, SimTime t) noexcept : slot(s) { slot = t; }
        ~TickScope() noexcept { slot.reset(); }
    } tick_scope{current_tick_, p};

    port_->check_stop();
    drain(p);
    port_->check_stop();
    // Live SIL Kit has no cross-service CAN step-completion barrier at `t == p` while
    // `SimulationController` holds guard step `p`; settle only control-agent peers and write
    // tickets at `p` while keeping CAN observation, watch closure, and CanRingLog strictly `< p`.
    std::optional<scenario::ScenarioEngine::SettleRequest> req = engine_->tick_begin(p, /*allow_can_settle=*/false);
    if (!req)
    {
        return engine_->over() ? TickOutcome::Over : TickOutcome::Continue;
    }

    std::vector<std::size_t> settled_in_tick;
    const std::size_t max_rounds = sc.participants.size() + 2;
    for (std::size_t round = 0; round < max_rounds; ++round)
    {
        std::vector<std::size_t> round_settled;
        if (!settle_for_tick(controller, sc, p, *req, round_settled))
        {
            return TickOutcome::Aborted;
        }
        for (const std::size_t idx : round_settled)
        {
            if (std::find(settled_in_tick.begin(), settled_in_tick.end(), idx) == settled_in_tick.end())
            {
                settled_in_tick.push_back(idx);
            }
        }
        drain_settled(p, settled_in_tick);
        port_->check_stop();
        scenario::ScenarioEngine::SettleRequest next_req;
        scenario::ScenarioEngine::SettleRequest* next_ptr = (round + 1 < max_rounds) ? &next_req : nullptr;
        if (engine_->tick_after_settle(p, next_ptr, &round_settled))
        {
            return TickOutcome::Over;
        }
        if (next_ptr == nullptr || !next_req.needed())
        {
            return TickOutcome::Continue;
        }
        req = std::move(next_req);
    }
    return engine_->over() ? TickOutcome::Over : TickOutcome::Continue;
}
catch (const ScenarioHubPort::OperatorStop&)
{
    return TickOutcome::Aborted;
}

void RunScenario::loop(SimulationController& controller)
{
    trace::set_thread_name("scenario");
    try
    {
        while (!quit_.load())
        {
            const SimulationController::GuardWaitResult waited = controller.wait_guarded_result(std::chrono::milliseconds(50));
            if (waited.status == SimulationController::GuardWaitResult::Status::Ended)
            {
                return;
            }
            if (waited.status != SimulationController::GuardWaitResult::Status::Guarded)
            {
                continue;
            }
            const SimTime p = *waited.time;
            trace::instant("scenario.woken", to_ns(p));
            const trace::Span traceTick("scenario.tick", to_ns(p));
            const TickOutcome tick_outcome = run_engine_tick(controller, *ctx_.scenario, p);
            if (tick_outcome == TickOutcome::Aborted)
            {
                return;
            }
            if (tick_outcome == TickOutcome::Over)
            {
                SimTime effective_before = p;
                pending_disconnects_.clear();
                std::optional<SimTime> terminal_to;
                if (record_ != nullptr)
                {
                    terminal_to = record_->recorded_to();
                    samples_.events_ends();
                    pending_events_.clear();
                }
                else if (ctx_.scenario != nullptr)
                {
                    terminal_to = scenario_terminal_time(*ctx_.scenario, engine_->run(), p, engine_->had_failing_tail(),
                                                         ctx_.plan.record_after_fail);
                }
                if (record_ != nullptr || can_recorder_.ring_log() != nullptr)
                {
                    scenario::CanCutoff cutoff;
                    if (terminal_to)
                    {
                        cutoff.max_at_ns = to_ns(*terminal_to);
                        if (to_ns(*terminal_to) < std::numeric_limits<std::int64_t>::max())
                        {
                            const SimTime rec_before = *terminal_to + SimDuration(1);
                            if (rec_before < effective_before)
                            {
                                effective_before = rec_before;
                            }
                        }
                    }
                    cutoff.strict_before_ns = to_ns(p);
                    can_cutoff_ = cutoff;
                }
                if (can_recorder_.ring_log() != nullptr)
                {
                    can_recorder_.flush_ring_before(effective_before);
                }
                if (ctx_.plan.after_scenario == config::AfterScenario::Pause &&
                    engine_->run().status == scenario::ScenarioStatus::Passed)
                {
                    // Snapshot timeline.json while still guarded at `p` so fast post-handover
                    // clients cannot race with the cutoff preview.
                    populate_can_preview(can_cutoff_);
                    if (TimeCommandsAccess::handover_from_scenario(
                            ctx_.commands, controller, ctx_.controls.stops(), p, quit_, samples_, [this] {
                                can_recorder_.scenario_ends();
                                can_bridge_.reset();
                                can_recorder_.release_ring_gating(/*flush_staged=*/true);
                            }))
                    {
                        can_handover_ = true;
                        return;
                    }
                    // Handover was declined (e.g. stop requested): stop recording into CanRingLog
                    // and resync preview before marking the scenario over.
                    can_recorder_.scenario_ends();
                    can_bridge_.reset();
                    can_recorder_.ring_ends();
                    can_preview_populated_ = false;
                    populate_can_preview(can_cutoff_);
                    mark_over();
                    return;
                }
                // Not handing over: stop recording into CanRingLog before snapshotting timeline.json
                // and signaling mark_over(), so post-scenario shutdown frames at t >= effective_before
                // cannot enter CanRingLog or evict in-scenario chunks before can_log_->close(can_cutoff_).
                can_recorder_.scenario_ends();
                can_bridge_.reset();
                can_recorder_.ring_ends();
                populate_can_preview(can_cutoff_);
                // Over: the guard stays, so that the simulation stands at this step until the
                // main thread has stopped it.
                mark_over();
                return;
            }
            if (can_recorder_.ring_log() != nullptr)
            {
                can_recorder_.flush_ring_before(p);
            }
            controller.guard_from(p + SimDuration(1));
        }
    }
    catch (const std::exception& e)
    {
        can_recorder_.scenario_ends();
        can_bridge_.reset();
        can_recorder_.ring_ends();
        const std::lock_guard lock(error_mutex_);
        thread_error_ = *e.what() != '\0' ? e.what() : "exception without message";
        mark_over();
    }
}

void RunScenario::mark_over()
{
    {
        const std::lock_guard lock(completion_mutex_);
        over_.store(true);
        ++completion_generation_;
    }
    completion_changed_.notify_all();
}

bool RunScenario::wait_for_completion(std::uint64_t& generation, std::chrono::milliseconds timeout,
                                      const std::function<void()>& before_wait) const
{
    std::unique_lock lock(completion_mutex_);
    // The optional test probe runs under the mutex before wait atomically releases it.
    if (before_wait)
    {
        before_wait();
    }
    const bool changed = completion_changed_.wait_for(lock, timeout, [this, generation] { return completion_generation_ != generation; });
    generation = completion_generation_;
    return changed;
}

void RunScenario::wake_waiters()
{
    {
        const std::lock_guard lock(completion_mutex_);
        ++completion_generation_;
    }
    completion_changed_.notify_all();
}

void RunScenario::finish(SimulationController& controller, const WatchResult& watched, bool for_scenario, RunOutcome& outcome)
{
    if (ctx_.plan.allow_scenarios)
    {
        finish_dynamic(controller, watched, outcome);
        return;
    }
    if (ctx_.scenario == nullptr)
    {
        return;
    }
    quit_.store(true);
    if (thread_.joinable())
    {
        thread_.join();
    }
    if (engine_ != nullptr)
    {
        engine_->set_derived_evaluator(nullptr);
    }
    derived_host_.reset();
    {
        const std::lock_guard lock(error_mutex_);
        if (!thread_error_.empty())
        {
            outcome.scenario.error = thread_error_;
        }
    }
    if (!engine_)
    {
        // Refused at the start: a failure with a reason of its own, and no step was run.
        outcome.scenario.result->status = not_observed_.empty() ? scenario::ScenarioStatus::Incomplete : scenario::ScenarioStatus::Failed;
        outcome.scenario.not_observed = not_observed_;
        return;
    }
    // Whatever is taken from here on is not the scenario's (below: once more, for a stop_at_ms).
    const struct Ends
    {
        RunSamples& samples;
        RunCanRecorder& can_recorder;
        std::unique_ptr<RunScenarioCanBridge>& can_bridge;
        bool has_record;
        ~Ends()
        {
            samples.scenario_ends();
            can_recorder.scenario_ends();
            can_bridge.reset();
            if (has_record)
            {
                samples.events_ends();
            }
        }
    } ends{samples_, can_recorder_, can_bridge_, record_ != nullptr};
    const bool was_in_failing_tail = engine_->in_failing_tail();
    const bool had_failing_tail = engine_->had_failing_tail();
    if (!engine_->over())
    {
        const bool stoppedAt = !for_scenario && watched.end == WatchEnd::Ended &&
                               watched.state == orch::ParticipantState::Shutdown && ctx_.plan.stop_at_ms &&
                               controller.wall_time_to_stop_at().has_value();
        if (stoppedAt)
        {
            // The controller's last step: the samples, events and CAN frames of the steps before it are all there.
            const SimTime now = controller.time_state().now;
            drain(now);
            port_->finalizing = true;
            engine_->stopped_at(now);
            scenario::CanCutoff cutoff{.max_at_ns = to_ns(now), .strict_before_ns = to_ns(now)};
            SimTime effective_before = now;
            std::optional<SimTime> terminal_to;
            if (record_ != nullptr)
            {
                terminal_to = record_->recorded_to();
            }
            else if (ctx_.scenario != nullptr)
            {
                terminal_to = scenario_terminal_time(*ctx_.scenario, engine_->run(), now, engine_->had_failing_tail(),
                                                     ctx_.plan.record_after_fail);
            }
            if (terminal_to)
            {
                cutoff.max_at_ns = std::min(to_ns(now), to_ns(*terminal_to));
                if (to_ns(*terminal_to) < std::numeric_limits<std::int64_t>::max())
                {
                    const SimTime rec_before = *terminal_to + SimDuration(1);
                    if (rec_before < effective_before)
                    {
                        effective_before = rec_before;
                    }
                }
            }
            can_cutoff_ = cutoff;
            if (can_recorder_.ring_log() != nullptr)
            {
                can_recorder_.flush_ring_before(effective_before);
            }
            can_recorder_.scenario_ends();
            can_bridge_.reset();
            can_recorder_.ring_ends();
            populate_can_preview(can_cutoff_);
        }
        else
        {
            if (was_in_failing_tail)
            {
                drain(std::nullopt);
            }
            else
            {
                drain_events(std::nullopt);
                if (record_ && port_->targets)
                {
                    // Preserve Hub first-step observations for already approved generations
                    // without advancing the scenario, approving pending starts, or draining samples.
                    // TimelineRecord::close() trims first steps beyond the inclusive cutoff chosen
                    // by cut_short().
                    for (const RunSamples::FirstStepEvent& ev : samples_.take_first_steps())
                    {
                        if (ev.participant < ctx_.config.participants.size())
                        {
                            record_->update_peer_generation_first_step(ctx_.config.participants[ev.participant].name,
                                                                       ev.generation, ev.at);
                        }
                    }
                }
            }
            port_->finalizing = true;
            engine_->cut_short();
            if (record_ != nullptr)
            {
                if (record_->recorded_to())
                {
                    can_cutoff_ = scenario::CanCutoff{.max_at_ns = to_ns(*record_->recorded_to())};
                    if (can_recorder_.ring_log() != nullptr)
                    {
                        can_recorder_.flush_ring_before(*record_->recorded_to() + SimDuration(1));
                    }
                }
                else
                {
                    // Closed with recorded_to == nullopt (no recorded horizon): discard staged frames
                    // and set an empty cutoff so timeline.json and .canlog agree on 0 frames.
                    can_cutoff_ = scenario::CanCutoff{.max_at_ns = std::numeric_limits<std::int64_t>::min(),
                                                      .strict_before_ns = std::numeric_limits<std::int64_t>::min()};
                }
            }
            else if (can_recorder_.ring_log() != nullptr)
            {
                can_recorder_.flush_ring_before(std::nullopt);
            }
            can_recorder_.scenario_ends();
            can_bridge_.reset();
            can_recorder_.ring_ends();
            populate_can_preview(can_cutoff_);
        }
    }
    if (watched.end == WatchEnd::Failed && !had_failing_tail)
    {
        // A participant failed: whatever the scenario made of it (a write to it that failed),
        // the run's result is the participant's failure and a scenario that did not finish.
        // If the scenario had already entered FailingTail after a normal assertion/timeout failure,
        // preserve the established failure alongside participant-failed.
        engine_->superseded();
    }
    const std::string file = outcome.scenario.result->file;
    outcome.scenario.result = engine_->run();
    outcome.scenario.result->file = file;
    outcome.scenario.timeline_record = record_;
}

void RunScenario::end()
{
    if (ctx_.plan.allow_scenarios)
    {
        ctx_.controls.clear_dynamic_scenario_handler();
    }
    {
        const std::lock_guard lock(queue_mutex_);
        quit_.store(true);
    }
    queue_cv_.notify_all();
    static_cast<void>(close_action_intake());
    if (thread_.joinable())
    {
        thread_.join();
    }
    if (engine_ != nullptr)
    {
        engine_->set_derived_evaluator(nullptr);
    }
    derived_host_.reset();
    samples_.scenario_ends();
    uses_availability_ = false;
    can_recorder_.scenario_ends();
    can_bridge_.reset();
    if (record_ != nullptr)
    {
        samples_.events_ends();
    }
    if (ctx_.plan.allow_scenarios)
    {
        ctx_.controls.complete_dynamic_scenario({});
    }
}

} // namespace vehicle_sil::runner::detail
