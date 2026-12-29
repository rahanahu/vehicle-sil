// SPDX-License-Identifier: MIT
#include "run_recorder.hpp"

#include "vehicle_sil/scenario/can_log.hpp"

#include <silkit/services/orchestration/string_utils.hpp>

#include <algorithm>
#include <chrono>
#include <string>

namespace vehicle_sil::runner::detail {

namespace {

namespace orch = SilKit::Services::Orchestration;

bool enum_items_match(const std::vector<control::EnumItem>& a, const std::vector<control::EnumItem>& b)
{
    if (a.size() != b.size())
    {
        return false;
    }
    for (std::size_t i = 0; i < a.size(); ++i)
    {
        if (a[i].name != b[i].name || a[i].value != b[i].value)
        {
            return false;
        }
    }
    return true;
}

const char* first_step_origin_name(control::FirstStepOrigin origin) noexcept
{
    switch (origin)
    {
    case control::FirstStepOrigin::Zero: return "zero";
    case control::FirstStepOrigin::Unknown: return "unknown";
    }
    return "zero";
}

} // namespace

std::optional<std::size_t> RunRecorder::find_participant_index(std::string_view name) const noexcept
{
    const auto& participants = ctx_.config.participants;
    for (std::size_t p = 0; p < participants.size(); ++p)
    {
        if (participants[p].name == name)
        {
            return p;
        }
    }
    for (std::size_t p = participants.size(); p < participant_states_.size(); ++p)
    {
        if (participant_states_[p].added_name == name)
        {
            return p;
        }
    }
    return std::nullopt;
}

void RunRecorder::add_participant(const std::string& name)
{
    if (record_)
    {
        // Extra variables are selected from the vehicle at run setup. A newly added ECU
        // still contributes its generations and events, with no preselected series.
        participant_vars_.emplace_back();
        participant_states_.emplace_back().added_name = name;
    }
    samples_.add_participant(name);
}

void RunRecorder::mark_disconnected_pending(std::size_t participant, std::uint64_t generation)
{
    if (participant >= participant_vars_.size())
    {
        return;
    }
    for (const std::size_t idx : participant_vars_[participant])
    {
        VarState& vs = var_states_[idx];
        if (vs.last_sample_time.has_value() && vs.last_sample_generation == generation && !vs.pending_gap.has_value())
        {
            vs.pending_gap = PendingGap{"disconnected", generation, std::nullopt};
        }
    }
}

void RunRecorder::begin(control_silkit::HubTransport& /*transport*/)
{
    if (!active())
    {
        return;
    }
    record_ = std::make_shared<scenario::TimelineRecord>(ctx_.plan.recorded_variables);
    if (ctx_.plan.record_events)
    {
        record_->enable_events();
    }
    if (ctx_.plan.record_can)
    {
        record_->enable_can();
    }
    const std::size_t participant_count = ctx_.config.participants.size();
    participant_vars_.assign(participant_count, {});
    participant_states_.assign(participant_count, {});
    const auto& recorded = record_->extra_variables();
    var_states_.assign(recorded.size(), {});

    for (std::size_t i = 0; i < recorded.size(); ++i)
    {
        if (const auto place = find_participant_index(recorded[i].participant))
        {
            participant_vars_[*place].push_back(i);
        }
    }

    samples_.recording_generations_begins();
    if (ctx_.plan.record_events)
    {
        samples_.events_begins();
    }
}

void RunRecorder::consume_events(std::vector<RunSamples::EventBatch> batches)
{
    if (!record_ || !record_->events_enabled())
    {
        return;
    }
    for (auto& batch : batches)
    {
        if (batch.agent_dropped > 0)
        {
            record_->note_agent_events_dropped(batch.participant, batch.agent_dropped);
        }
        for (auto& ev : batch.events)
        {
            const SimTime t = ev.time;
            record_->event(batch.participant, t, ev.level, std::move(ev.text));
            last_seen_ = last_seen_ ? std::max(*last_seen_, t) : t;
        }
    }
}

void RunRecorder::consume_items(std::vector<RunSamples::RecorderItem> items)
{
    if (!record_)
    {
        return;
    }
    const auto& recorded = record_->extra_variables();
    const auto& participants = ctx_.config.participants;
    for (const RunSamples::RecorderItem& item : items)
    {
        if (item.participant >= participant_states_.size() || item.generation == 0 ||
            (item.participant < participants.size() && !control_.retains_incarnation_history(item.participant)))
        {
            continue;
        }
        ParticipantState& state = participant_states_[item.participant];
        const std::string& participant_name =
            item.participant < participants.size() ? participants[item.participant].name : state.added_name;
        switch (item.kind)
        {
        case RunSamples::RecorderItemKind::Connected:
        {
            if (item.generation < state.current_generation)
            {
                break;
            }
            const bool is_new_generation = item.generation > state.current_generation;
            state.current_generation = item.generation;
            state.connected = true;
            record_->peer_generation(scenario::PeerGeneration{
                participant_name,
                item.generation,
                item.first_step,
                first_step_origin_name(item.first_step_origin),
                0,
            });
            if (!is_new_generation && !state.bindings.empty())
            {
                break;
            }
            state.bindings.clear();
            const std::vector<control::VariableInfo>* schema = item.schema.get();
            for (const std::size_t idx : participant_vars_[item.participant])
            {
                const scenario::RecordedVariable& rv = recorded[idx];
                bool bound = false;
                if (schema != nullptr)
                {
                    const auto var = std::find_if(schema->begin(), schema->end(),
                                                  [&rv](const control::VariableInfo& info) { return info.name == rv.name; });
                    if (var != schema->end() && var->type == rv.type &&
                        (rv.type != control::ValueType::Enum || enum_items_match(var->items, rv.items)))
                    {
                        state.bindings.push_back(Binding{idx, static_cast<std::size_t>(var - schema->begin())});
                        bound = true;
                    }
                }
                VarState& vs = var_states_[idx];
                if (vs.last_sample_time.has_value() && vs.last_sample_generation < item.generation)
                {
                    vs.pending_gap = PendingGap{
                        bound ? "generation_changed" : "schema_incompatible",
                        vs.last_sample_generation,
                        item.generation,
                    };
                }
            }
            break;
        }
        case RunSamples::RecorderItemKind::FirstStep:
            if (item.first_step.has_value())
            {
                record_->update_peer_generation_first_step(participant_name, item.generation, *item.first_step);
            }
            break;
        case RunSamples::RecorderItemKind::Reconnected:
            if (item.generation == state.current_generation)
            {
                state.connected = true;
                record_->increment_peer_generation_reconnects(participant_name, item.generation);
                mark_disconnected_pending(item.participant, item.generation);
            }
            break;
        case RunSamples::RecorderItemKind::Disconnected:
            if (item.generation == state.current_generation)
            {
                state.connected = false;
                mark_disconnected_pending(item.participant, item.generation);
            }
            break;
        case RunSamples::RecorderItemKind::Sample:
        {
            if (!item.sample || item.generation != state.current_generation || state.bindings.empty())
            {
                break;
            }
            bool recorded_any = false;
            for (const Binding& b : state.bindings)
            {
                if (b.value_index >= item.sample->values.size())
                {
                    continue;
                }
                VarState& vs = var_states_[b.timeline_index];
                if (vs.last_sample_time.has_value() && item.sample->time < *vs.last_sample_time)
                {
                    continue;
                }
                bool break_hold = false;
                if (vs.pending_gap.has_value() && vs.last_sample_time.has_value())
                {
                    record_->series_gap(b.timeline_index, scenario::SeriesGap{
                        *vs.last_sample_time,
                        item.sample->time,
                        vs.pending_gap->kind,
                        vs.pending_gap->from_generation,
                        item.generation,
                    });
                    vs.pending_gap.reset();
                    break_hold = true;
                }
                record_->sampled(b.timeline_index, item.sample->time, item.sample->values[b.value_index], break_hold);
                vs.last_sample_time = item.sample->time;
                vs.last_sample_generation = item.generation;
                recorded_any = true;
            }
            if (recorded_any)
            {
                last_seen_ = last_seen_ ? std::max(*last_seen_, item.sample->time) : item.sample->time;
            }
            break;
        }
        }
    }
}

void RunRecorder::drain()
{
    if (!record_)
    {
        return;
    }
    consume_items(samples_.take_recorded_items());
    if (record_->events_enabled())
    {
        consume_events(samples_.take_events());
    }
}

void RunRecorder::finish(SimulationController& controller, const WatchResult& watched, RunOutcome& outcome)
{
    if (!active())
    {
        return;
    }
    auto remaining = samples_.take_recorded_items_and_end();
    auto remaining_events =
        ctx_.plan.record_events ? samples_.take_events_and_end() : std::vector<RunSamples::EventBatch>{};
    if (!record_)
    {
        return;
    }
    consume_items(std::move(remaining));
    consume_events(std::move(remaining_events));
    // Reconcile post-mark_run_ending() faults (agent_ended(..., clean=false)) that occurred after
    // disconnect_tap_ was suppressed for clean teardown.
    for (const control::LatestValues& lv : control_.hub().latest_of({}, /*include_ended=*/true))
    {
        if (!lv.run_ending || lv.connected_at_run_end)
        {
            continue;
        }
        const auto p = find_participant_index(lv.participant);
        if (!p || *p >= participant_states_.size())
        {
            continue;
        }
        ParticipantState& state = participant_states_[*p];
        if (state.connected && state.current_generation > 0)
        {
            state.connected = false;
            mark_disconnected_pending(*p, state.current_generation);
        }
    }
    // Flush all open trailing pending gaps before closing the TimelineRecord.
    for (std::size_t idx = 0; idx < var_states_.size(); ++idx)
    {
        VarState& vs = var_states_[idx];
        if (vs.pending_gap.has_value() && vs.last_sample_time.has_value())
        {
            record_->series_gap(idx, scenario::SeriesGap{
                *vs.last_sample_time,
                std::nullopt,
                vs.pending_gap->kind,
                vs.pending_gap->from_generation,
                vs.pending_gap->to_generation,
            });
            vs.pending_gap.reset();
        }
    }
    const std::shared_ptr<can_log::CanRingLog> ring = can_recorder_.ring_log();
    if (ring && record_->can_enabled())
    {
        const can_log::CanSummaryResult sum = ring->summary();
        if (sum.retention.latest_at_ns)
        {
            const SimTime latest = SimTime{SimDuration{*sum.retention.latest_at_ns}};
            last_seen_ = last_seen_ ? std::max(*last_seen_, latest) : latest;
        }
    }
    std::optional<SimTime> to = last_seen_;
    if (watched.end == WatchEnd::Ended && watched.state == orch::ParticipantState::Shutdown &&
        ctx_.plan.stop_at_ms && controller.wall_time_to_stop_at().has_value())
    {
        to = SimTime{} + std::chrono::milliseconds(*ctx_.plan.stop_at_ms);
    }
    if (ring && record_->can_enabled())
    {
        std::optional<can_log::CanCutoff> cutoff;
        if (to)
        {
            cutoff = can_log::CanCutoff{.max_at_ns = to_ns(*to)};
        }
        scenario::populate_timeline_preview(*ring, *record_, cutoff);
    }
    record_->close(to);
    outcome.scenario.timeline_record = record_;
}

void RunRecorder::end()
{
    if (active())
    {
        samples_.recording_ends();
        samples_.events_ends();
    }
}

} // namespace vehicle_sil::runner::detail
