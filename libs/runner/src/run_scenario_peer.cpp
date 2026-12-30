// SPDX-License-Identifier: MIT
//
// Static scenario private peer lifecycle actions (start/stop): private intake handoff to RunWatch,
// Hub identity/period/schema verification on restart/late-start, and in-memory generation binding.
// Internal.
#include "run_scenario.hpp"

#include "run_scenario_port.hpp"
#include "vehicle_sil/config/detail/seen_ecu.hpp"
#include "vehicle_sil/scenario/scenario_check.hpp"

#include <algorithm>
#include <cstddef>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::runner::detail {

namespace {

[[nodiscard]] bool enum_items_match(const std::vector<control::EnumItem>& a,
                                    const std::vector<control::EnumItem>& b) noexcept
{
    return a == b;
}

} // namespace

bool RunScenario::has_pending_action() const
{
    const std::lock_guard lock(completion_mutex_);
    return action_.start.has_value() || action_.stop.has_value();
}

DroppedPeerOp RunScenario::take_action()
{
    const std::lock_guard lock(completion_mutex_);
    if (action_intake_closed_)
    {
        return {};
    }
    return std::exchange(action_, {});
}

DroppedPeerOp RunScenario::close_action_intake()
{
    const std::lock_guard lock(completion_mutex_);
    action_intake_closed_ = true;
    return std::exchange(action_, {});
}

void RunScenario::completed_action(ActionStatus status, std::string detail, control::PeerTarget started)
{
    const std::lock_guard lock(completion_mutex_);
    action_result_ = ActionResult{status, std::move(detail), std::move(started)};
}

std::string RunScenario::validate_restarted_peer(std::size_t slot, const std::string& name,
                                                 const control::PeerInfo& peer,
                                                 const control::PeerTarget& expected) const
{
    if (slot >= ctx_.config.participants.size() || slot >= ctx_.check.participants.size())
    {
        return "missing checked slot metadata for " + name;
    }
    if (!peer.connected || peer.connection_id == 0 || peer.incarnation.empty() || peer.generation == 0 ||
        peer.connection_id != expected.connection_id || peer.incarnation != expected.incarnation)
    {
        return "start binding changed for " + name;
    }

    const config::ParticipantConfig& pcfg = ctx_.config.participants[slot];
    const auto& ecu = ctx_.check.participants[slot].ecu;
    if (!ecu)
    {
        return "missing expected virtual step period for " + name;
    }
    const std::optional<SimDuration> expected_period = config::SeenEcu(pcfg, *ecu).step();
    if (!expected_period || *expected_period <= SimDuration::zero())
    {
        return "missing expected virtual step period for " + name;
    }
    const SimDuration period = *expected_period;
    if (!peer.virtual_time || peer.step <= SimDuration::zero())
    {
        return "invalid live virtual step period for " + name;
    }
    if (peer.step != period)
    {
        return "unexpected step period for " + name;
    }
    if (peer.sample_period < SimDuration::zero())
    {
        return "invalid live sample period for " + name;
    }

    const scenario::Scenario& sc = *ctx_.scenario;
    const bool has_scenario_place = slot < places_.size() && places_[slot].has_value();
    const std::size_t scenario_place = has_scenario_place ? *places_[slot] : 0;
    if (sc.samples == scenario::ScenarioSamples::EveryStep)
    {
        const bool watched = has_scenario_place && scenario::participants_read(sc)[scenario_place];
        const bool recorded = record_ && std::ranges::any_of(ctx_.plan.recorded_variables, [&](const auto& v) {
                                  return v.participant == name;
                              });
        const bool planned_every_step = slot < ctx_.plan.members.size() && ctx_.plan.members[slot].sample_every_step;
        if ((watched || recorded || planned_every_step) && peer.sample_period > period)
        {
            return "scenario-not-observed: " + name + " sends less often than every step";
        }
    }

    if (!peer.map_problems.empty())
    {
        return "variable mapping mismatch for " + name + ": " + peer.map_problems.front();
    }

    // Fail closed on duplicate variable names in live schema so live indices are unambiguous.
    std::set<std::string_view> live_names;
    for (const control::VariableInfo& info : peer.schema)
    {
        if (info.name.empty() || !live_names.insert(info.name).second)
        {
            return "invalid or duplicate live variable schema for " + name;
        }
    }

    const auto& starts = ctx_.observers.scenario_starts;
    const auto request = std::ranges::find(starts, name, &PeerStartRequest::participant);
    if (request == starts.end() || !request->mapped_variables)
    {
        return "missing expected schema metadata for " + name;
    }
    for (const control::VariableInfo& expected_var : request->mapped_variables->schema())
    {
        const auto actual = std::ranges::find(peer.schema, expected_var.name, &control::VariableInfo::name);
        const bool expected_avail = expected_var.reports_availability || expected_var.availability.has_value();
        const bool actual_avail = actual != peer.schema.end() && actual->availability.has_value();
        if (actual == peer.schema.end() || actual->type != expected_var.type ||
            actual->causality != expected_var.causality || !enum_items_match(actual->items, expected_var.items) ||
            expected_avail != actual_avail)
        {
            return "unexpected live variable schema for " + name + "." + expected_var.name;
        }
    }

    // Verify all scenario-referenced variables of this participant resolve to valid live indices.
    if (has_scenario_place)
    {
        for (const scenario::ScenarioVariable& sv : sc.variables)
        {
            if (sv.participant != scenario_place)
            {
                continue;
            }
            const auto actual = std::ranges::find(peer.schema, sv.name, &control::VariableInfo::name);
            if (actual == peer.schema.end() || actual->type != sv.type ||
                (sv.type == control::ValueType::Enum && !enum_items_match(actual->items, sv.items)))
            {
                return "unexpected live variable binding for " + name + "." + sv.name;
            }
        }
    }

    // Verify all --record variables of this participant resolve to valid live indices.
    for (const scenario::RecordedVariable& rv : ctx_.plan.recorded_variables)
    {
        if (rv.participant != name)
        {
            continue;
        }
        const auto actual = std::ranges::find(peer.schema, rv.name, &control::VariableInfo::name);
        if (actual == peer.schema.end())
        {
            return "missing recorded variable on restarted peer: " + name + "." + rv.name;
        }
    }

    return {};
}

scenario::PeerActionResult RunScenario::peer_action(const scenario::ScenarioStep& step, bool submit)
{
    if (!ctx_.plan.autonomous_batch_start)
    {
        return scenario::PeerActionResult::failure("this run cannot use autonomous peer actions");
    }
    if (!port_ || !port_->targets)
    {
        return scenario::PeerActionResult::failure("peer action target bindings are not initialized");
    }
    if (!submit)
    {
        std::optional<ActionResult> result;
        {
            const std::lock_guard lock(completion_mutex_);
            if (action_result_)
            {
                result = std::exchange(action_result_, std::nullopt);
            }
        }
        if (!result)
        {
            return scenario::PeerActionResult::pending();
        }
        const std::string name = action_peer_.empty() ? step.ecu : std::exchange(action_peer_, {});
        const scenario::StepKind kind =
            action_kind_ == scenario::StepKind::Start || action_kind_ == scenario::StepKind::Stop
                ? std::exchange(action_kind_, scenario::StepKind::Set)
                : step.kind;

        if (port_->finalizing)
        {
            if (kind == scenario::StepKind::Start)
            {
                samples_.disarm_start(name);
            }
            if (result->status == ActionStatus::Failed)
            {
                return scenario::PeerActionResult::failure(
                    result->detail.empty() ? std::string("peer action did not complete normally")
                                           : std::move(result->detail));
            }
            // During shutdown / stop_at_ms finalization, never approve or commit an unconsumed
            // Succeeded action.
            return scenario::PeerActionResult::cancelled(std::move(result->detail));
        }

        if (result->status == ActionStatus::Cancelled)
        {
            if (kind == scenario::StepKind::Start)
            {
                samples_.disarm_start(name);
            }
            return scenario::PeerActionResult::cancelled(std::move(result->detail));
        }
        if (result->status == ActionStatus::Failed)
        {
            if (kind == scenario::StepKind::Start)
            {
                samples_.disarm_start(name);
            }
            return scenario::PeerActionResult::failure(
                result->detail.empty() ? std::string("peer action did not complete normally")
                                       : std::move(result->detail));
        }

        // ActionStatus::Succeeded at the non-finalizing ScenarioEngine::issue() boundary:
        // validate and commit only right as the engine is about to pass the step.
        const auto fail = [&](std::string message) {
            if (kind == scenario::StepKind::Start)
            {
                samples_.disarm_start(name);
            }
            return scenario::PeerActionResult::failure(std::move(message));
        };

        const auto& participants = ctx_.config.participants;
        const auto slot_it = std::ranges::find(participants, name, &config::ParticipantConfig::name);
        if (slot_it == participants.end())
        {
            return fail("unknown participant slot for " + name);
        }
        const auto slot = static_cast<std::size_t>(slot_it - participants.begin());
        std::erase_if(pending_disconnects_,
                      [slot](const RunSamples::DisconnectEvent& d) { return d.participant == slot; });

        if (kind == scenario::StepKind::Stop)
        {
            samples_.commit_stop(name);
            port_->targets->erase(name);
            return scenario::PeerActionResult::success();
        }

        const std::vector<control::PeerInfo> peers = control_.hub().peers();
        const auto peer = std::ranges::find(peers, name, &control::PeerInfo::participant);
        if (peer == peers.end())
        {
            return fail("start binding changed for " + name);
        }
        if (std::string err = validate_restarted_peer(slot, name, *peer, result->started); !err.empty())
        {
            return fail(std::move(err));
        }

        const bool subscribe_samples =
            (slot < places_.size() && places_[slot].has_value()) ||
            (slot < extra_places_.size() && extra_places_[slot].has_value());
        if (!samples_.commit_start(*peer, subscribe_samples))
        {
            return fail("unobserved start generation for " + name);
        }

        (*port_->targets)[name] = result->started;
        // Unknown late origins never default to zero: pass Hub-observed `peer->first_step` verbatim.
        engine_->peer_started(name, scenario::EnginePeer{true, peer->schema, peer->first_step});
        if (record_)
        {
            record_->peer_generation(scenario::PeerGeneration{name, peer->generation, peer->first_step, "unknown", 0});
        }
        // Immediately drain the newly committed early samples, availability, disconnects, and
        // first-step metadata so terminal start steps preserve observed first_step before
        // ScenarioEngine::close_record() and successor steps see early samples on the next tick.
        RunSamples::ScenarioEvents committed = samples_.take_scenario_events();
        deliver_samples(committed);
        drain_disconnects(std::move(committed.disconnects), current_tick_);
        return scenario::PeerActionResult::success();
    }

    DroppedPeerOp request;
    if (step.kind == scenario::StepKind::Start)
    {
        const auto& starts = ctx_.observers.scenario_starts;
        const auto it = std::ranges::find(starts, step.ecu, &PeerStartRequest::participant);
        if (it == starts.end())
        {
            return scenario::PeerActionResult::failure("no prepared start for " + step.ecu);
        }
        if (port_->targets->contains(step.ecu))
        {
            return scenario::PeerActionResult::failure("participant '" + step.ecu + "' is already running");
        }
        // Arm lifecycle capture BEFORE submitting start so early seq==1 and samples cannot be missed.
        samples_.arm_start(step.ecu);
        request.start = *it;
        request.start->on_complete = [this](const PeerStartOutcome& r) {
            const bool cancelled =
                r.completion == PeerStartCompletion::HandedOver ||
                (r.completion == PeerStartCompletion::Rejected &&
                 (r.decision.rejection == PeerStartRejection::NotRunning ||
                  r.decision.rejection == PeerStartRejection::PrecedingFault));
            std::string detail = !r.detail.empty() ? r.detail : r.decision.detail;
            completed_action(cancelled                                      ? ActionStatus::Cancelled
                             : r.completion == PeerStartCompletion::Started ? ActionStatus::Succeeded
                                                                            : ActionStatus::Failed,
                             std::move(detail), control::PeerTarget{r.connection_id, r.incarnation});
        };
    }
    else
    {
        // Check tracked targets first so a crashed live peer forwards to RunWatch (where it is
        // classified authoritatively as PrecedingFault -> Cancelled yielding to participant-failed)
        // while untracked/already-stopped peers fail immediately.
        const auto target = port_->targets->find(step.ecu);
        if (target == port_->targets->end() || target->second.connection_id == 0 ||
            target->second.incarnation.empty())
        {
            return scenario::PeerActionResult::failure("participant '" + step.ecu + "' is not running");
        }
        PeerStopRequest& stop = request.stop.emplace();
        stop.participant = step.ecu;
        stop.connection_id = target->second.connection_id;
        stop.incarnation = target->second.incarnation;
        stop.on_complete = [this](const PeerStopOutcome& r) {
            const bool cancelled =
                r.completion == PeerStopCompletion::HandedOver ||
                (r.completion == PeerStopCompletion::Rejected &&
                 (r.decision.rejection == PeerStopRejection::NotRunning ||
                  r.decision.rejection == PeerStopRejection::PrecedingFault));
            std::string detail = !r.detail.empty() ? r.detail : r.decision.detail;
            if (detail.empty() && r.completion == PeerStopCompletion::ForcedStop)
            {
                detail = "participant did not stop cleanly (forced stop)";
            }
            completed_action(cancelled                                     ? ActionStatus::Cancelled
                             : r.completion == PeerStopCompletion::Stopped ? ActionStatus::Succeeded
                                                                           : ActionStatus::Failed,
                             std::move(detail));
        };
    }

    bool intake_closed = false;
    {
        const std::lock_guard lock(completion_mutex_);
        if (action_intake_closed_)
        {
            intake_closed = true;
        }
        else
        {
            action_result_.reset();
            action_ = std::move(request);
            ++completion_generation_;
        }
    }
    if (intake_closed)
    {
        if (step.kind == scenario::StepKind::Start)
        {
            samples_.disarm_start(step.ecu);
        }
        return scenario::PeerActionResult::cancelled("the simulation is stopping or has ended");
    }
    action_peer_ = step.ecu;
    action_kind_ = step.kind;
    completion_changed_.notify_all();
    return scenario::PeerActionResult::pending();
}

} // namespace vehicle_sil::runner::detail
