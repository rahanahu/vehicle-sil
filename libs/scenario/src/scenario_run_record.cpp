// SPDX-License-Identifier: MIT
//
// Post-failure tail recording and timeline record closure of ScenarioEngine (scenario_run.hpp).
#include "scenario_run_internal.hpp"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <memory>
#include <optional>
#include <utility>
#include <vector>

namespace vehicle_sil::scenario {

using detail::kNanosPerMilli;

void ScenarioEngine::begin_failing_tail(SimTime at)
{
    constexpr std::int64_t kMaxNs = std::numeric_limits<std::int64_t>::max();
    const std::int64_t tail_ns = record_after_fail_->count() * kNanosPerMilli;
    const std::int64_t at_ns = to_ns(at);
    const SimTime tail_end =
        (at_ns > kMaxNs - tail_ns) ? SimTime{SimDuration{kMaxNs}} : (at + *record_after_fail_);

    phase_ = Phase::FailingTail;
    tail_entered_ = true;
    run_.status = ScenarioStatus::Failed;
    if (!run_.over_at)
    {
        run_.over_at = now_;
    }
    tail_fail_at_ = at;
    tail_end_ = tail_end;
    tail_last_seen_ = at;

    detail::finalize_open_steps(run_);
    detail::finalize_parallel_groups(run_, scenario_, std::max(now_, origin_), lines_->deferred_skipped_steps);
    // Suppress all further scenario writes, motions, dithers, and condition evaluations.
    to_send_.clear();
    pending_conditions_.clear();
    pending_false_sets_.clear();
    motions_.clear();
    lines_->placed.clear();
    lines_->active_motions.clear();
    lines_->deferred_skipped_steps.clear();
    lines_->pending_due_steps.clear();
    lines_->pending_due_cursor = 0;
    sent_.clear();
    watches_.clear();
    can_watches_.clear();
    can_observations_.clear();
    stopping_ = {};
    base_.reset();
    active_group_.reset();
}

void ScenarioEngine::finish_failing_tail(SimTime to)
{
    phase_ = Phase::Over;
    samples_.clear();
    samples_.resize(scenario_.participants.size());
    availabilities_.clear();
    availabilities_.resize(scenario_.participants.size());
    disconnects_.clear();
    disconnects_.resize(scenario_.participants.size());
    extra_samples_.clear();
    extra_samples_.resize(extra_participants_.size());
    can_observations_.clear();
    can_watches_.clear();
    left_.clear();
    extra_left_.clear();
    avail_left_.clear();
    disconnect_left_.clear();
    if (record_ != nullptr && !record_closed_)
    {
        record_closed_ = true;
        record_->close(to);
    }
}

void ScenarioEngine::close_record()
{
    if (record_ == nullptr || record_closed_ || phase_ != Phase::Over)
    {
        return;
    }
    record_closed_ = true;
    // Recorded to: the time that decided the scenario.
    SimTime to = last_seen_.value_or(SimTime{});
    if (run_.status == ScenarioStatus::Incomplete)
    {
        // A write can be observed by an ECU even when no condition watches any samples. Keep
        // writes reached by the controller, but not future writes submitted ahead of its step.
        // Also preserve confirmed passed steps, observation-incomplete steps, and confirmed series
        // gaps up to `now_` so `TimelineRecord::close(to)` never erases confirmed `ecu_stopped`
        // gaps, explicit stop availability clears, or completed peer lifecycle steps.
        for (const ScenarioStepRun& step : run_.steps)
        {
            if (step.at && *step.at <= now_ &&
                (step.status == StepStatus::Passed ||
                 (step.status == StepStatus::Unfinished && !step.code.empty())))
            {
                to = std::max(to, *step.at);
            }
        }
        for (const auto& series : record_->series())
        {
            for (const auto& point : series.written)
            {
                if (point.at <= now_)
                {
                    to = std::max(to, point.at);
                }
            }
            for (const auto& gap : series.gaps)
            {
                if (gap.after <= now_)
                {
                    to = std::max(to, gap.after);
                }
            }
        }
    }
    if (run_.status != ScenarioStatus::Incomplete)
    {
        to = SimTime{};
        bool has_step_failure = false;
        for (const ScenarioStepRun& step : run_.steps)
        {
            if (step.at && step.status == StepStatus::Failed)
            {
                to = *step.at;
                has_step_failure = true;
                break;
            }
            if (step.at && step.status == StepStatus::Passed)
            {
                to = std::max(to, *step.at);
            }
        }
        if (!has_step_failure && run_.status == ScenarioStatus::Failed && run_.failed_at)
        {
            to = std::max(to, *run_.failed_at);
        }
        if (run_.status == ScenarioStatus::Passed && end_ms_)
        {
            to = std::max(to, std::min(*end_ms_, now_));
        }
        // The samples up to it that were not looked at. Those of steps before the controller's
        // step being handled (or at `now_` for participants settled at `now_`) have all arrived; a
        // later one is there in one run and not in another.
        const auto past_now_for = [this](std::size_t participant, SimTime t) noexcept {
            const bool settled = settled_at_now_ && participant < settled_participants_at_p_.size() &&
                                 settled_participants_at_p_[participant];
            return settled ? (t > now_) : (t >= now_);
        };
        std::stable_sort(left_.begin(), left_.end(), [](const auto& a, const auto& b) {
            return a.second->time != b.second->time ? a.second->time < b.second->time : a.first < b.first;
        });
        for (const auto& [participant, sample] : left_)
        {
            if (sample->time > to || past_now_for(participant, sample->time))
            {
                continue;
            }
            detail::record_scenario_participant_sample(scenario_, variables_, extra_variables_, *record_,
                                                       participant, sample->time, *sample);
        }
        std::stable_sort(extra_left_.begin(), extra_left_.end(), [](const auto& a, const auto& b) {
            return a.second->time != b.second->time ? a.second->time < b.second->time : a.first < b.first;
        });
        for (const auto& [ep, sample] : extra_left_)
        {
            // Extra-only participants are never settled at `now_`; keep strictly `< now_`.
            if (sample->time > to || sample->time >= now_)
            {
                continue;
            }
            detail::record_extra_participant_sample(extra_variables_, *record_, ep, sample->time, *sample);
        }
        if (uses_availability_ && (!avail_left_.empty() || !disconnect_left_.empty()))
        {
            struct LeftAvailEvent
            {
                SimTime time{};
                bool is_disconnect = false;
                std::size_t participant = 0;
                std::shared_ptr<const control::AvailabilitySnapshot> snapshot{};
            };
            std::vector<LeftAvailEvent> events;
            events.reserve(avail_left_.size() + disconnect_left_.size());
            for (const auto& [participant, snap] : avail_left_)
            {
                if (snap && snap->time <= to && !past_now_for(participant, snap->time))
                {
                    events.push_back(LeftAvailEvent{snap->time, false, participant, snap});
                }
            }
            for (const auto& [participant, t_disc] : disconnect_left_)
            {
                if (t_disc <= to && !past_now_for(participant, t_disc))
                {
                    events.push_back(LeftAvailEvent{t_disc, true, participant, {}});
                }
            }
            std::stable_sort(events.begin(), events.end(), [](const LeftAvailEvent& a, const LeftAvailEvent& b) {
                if (a.time != b.time)
                {
                    return a.time < b.time;
                }
                if (a.is_disconnect != b.is_disconnect)
                {
                    return !a.is_disconnect && b.is_disconnect;
                }
                return a.participant < b.participant;
            });
            for (const LeftAvailEvent& ev : events)
            {
                if (ev.is_disconnect)
                {
                    for (std::size_t v = 0; v < variables_.size(); ++v)
                    {
                        Variable& variable = variables_[v];
                        if (scenario_.variables[v].participant != ev.participant)
                        {
                            continue;
                        }
                        const bool clearValue = !variable.value_time || *variable.value_time <= ev.time;
                        const bool clearAvail = !variable.availability_time || *variable.availability_time <= ev.time;
                        if (clearValue && clearAvail)
                        {
                            variable.value.reset();
                            variable.value_time.reset();
                            if (variable.observed_availability.has_value())
                            {
                                variable.observed_availability.reset();
                                record_->availability(v, ev.time, std::nullopt);
                            }
                            variable.availability_time.reset();
                            variable.availability_since_time.reset();
                            if (!variable.disconnected_at || ev.time > *variable.disconnected_at)
                            {
                                variable.disconnected_at = ev.time;
                            }
                        }
                    }
                }
                else
                {
                    for (std::size_t v = 0; v < variables_.size(); ++v)
                    {
                        Variable& variable = variables_[v];
                        if (scenario_.variables[v].participant == ev.participant &&
                            variable.availability_supported && variable.index &&
                            *variable.index < ev.snapshot->states.size())
                        {
                            if (!variable.disconnected_at || ev.time > *variable.disconnected_at)
                            {
                                variable.disconnected_at.reset();
                                const control::Availability st = ev.snapshot->states[*variable.index];
                                variable.observed_availability = st;
                                variable.availability_time = ev.time;
                                record_->availability(v, ev.time, st);
                            }
                        }
                    }
                }
            }
        }
    }
    left_.clear();
    extra_left_.clear();
    avail_left_.clear();
    disconnect_left_.clear();
    record_->close(to);
}

void ScenarioEngine::record_tail_sample(std::size_t participant, bool extra_only, const control::Snapshot& sample,
                                        SimTime max_inclusive)
{
    if (record_ == nullptr || sample.time > max_inclusive)
    {
        return;
    }
    const SimTime t = sample.time;
    tail_last_seen_ = tail_last_seen_ ? std::max(*tail_last_seen_, t) : t;
    last_seen_ = last_seen_ ? std::max(*last_seen_, t) : t;
    if (!extra_only)
    {
        detail::record_scenario_participant_sample(scenario_, variables_, extra_variables_, *record_,
                                                   participant, t, sample);
    }
    else
    {
        detail::record_extra_participant_sample(extra_variables_, *record_, participant, t, sample);
    }
}

void ScenarioEngine::observe_tail(std::optional<SimTime> before_exclusive, SimTime max_inclusive)
{
    enum class TailKind : std::uint8_t
    {
        Sample = 0,
        ExtraSample = 1,
        Availability = 2,
        Disconnect = 3,
    };
    struct Taken
    {
        SimTime time;
        TailKind kind;
        std::size_t participant;
        std::shared_ptr<const control::Snapshot> sample{};
        std::shared_ptr<const control::AvailabilitySnapshot> availability{};
    };
    const auto eligible = [before_exclusive](SimTime t) { return !before_exclusive || t < *before_exclusive; };
    std::vector<Taken> batch;
    for (std::size_t i = 0; i < samples_.size(); ++i)
    {
        while (!samples_[i].empty() && eligible(samples_[i].front()->time))
        {
            batch.push_back(Taken{samples_[i].front()->time, TailKind::Sample, i, std::move(samples_[i].front()), {}});
            samples_[i].pop_front();
        }
    }
    for (std::size_t i = 0; i < extra_samples_.size(); ++i)
    {
        while (!extra_samples_[i].empty() && eligible(extra_samples_[i].front()->time))
        {
            batch.push_back(Taken{extra_samples_[i].front()->time, TailKind::ExtraSample, i,
                                  std::move(extra_samples_[i].front()), {}});
            extra_samples_[i].pop_front();
        }
    }
    if (uses_availability_)
    {
        for (std::size_t i = 0; i < availabilities_.size(); ++i)
        {
            while (!availabilities_[i].empty() && eligible(availabilities_[i].front()->time))
            {
                batch.push_back(Taken{availabilities_[i].front()->time, TailKind::Availability, i, {},
                                      std::move(availabilities_[i].front())});
                availabilities_[i].pop_front();
            }
        }
        for (std::size_t i = 0; i < disconnects_.size(); ++i)
        {
            while (!disconnects_[i].empty() && eligible(disconnects_[i].front()))
            {
                batch.push_back(Taken{disconnects_[i].front(), TailKind::Disconnect, i, {}, {}});
                disconnects_[i].pop_front();
            }
        }
    }
    if (record_ == nullptr || batch.empty())
    {
        return;
    }
    std::stable_sort(batch.begin(), batch.end(), [](const Taken& a, const Taken& b) {
        if (a.time != b.time)
        {
            return a.time < b.time;
        }
        if (a.kind != b.kind)
        {
            return static_cast<std::uint8_t>(a.kind) < static_cast<std::uint8_t>(b.kind);
        }
        return a.participant < b.participant;
    });
    for (const Taken& taken : batch)
    {
        if (taken.kind == TailKind::Sample)
        {
            record_tail_sample(taken.participant, false, *taken.sample, max_inclusive);
        }
        else if (taken.kind == TailKind::ExtraSample)
        {
            record_tail_sample(taken.participant, true, *taken.sample, max_inclusive);
        }
        else if (taken.kind == TailKind::Availability)
        {
            if (taken.time > max_inclusive)
            {
                continue;
            }
            const control::AvailabilitySnapshot& snap = *taken.availability;
            bool recordedAny = false;
            for (std::size_t v = 0; v < variables_.size(); ++v)
            {
                Variable& variable = variables_[v];
                if (scenario_.variables[v].participant == taken.participant && variable.availability_supported &&
                    variable.index && *variable.index < snap.states.size())
                {
                    if (!variable.disconnected_at || taken.time > *variable.disconnected_at)
                    {
                        variable.disconnected_at.reset();
                        const control::Availability st = snap.states[*variable.index];
                        variable.observed_availability = st;
                        variable.availability_time = taken.time;
                        record_->availability(v, taken.time, st);
                        recordedAny = true;
                    }
                }
            }
            if (recordedAny)
            {
                tail_last_seen_ = tail_last_seen_ ? std::max(*tail_last_seen_, taken.time) : taken.time;
                last_seen_ = last_seen_ ? std::max(*last_seen_, taken.time) : taken.time;
            }
        }
        else if (taken.kind == TailKind::Disconnect)
        {
            if (taken.time > max_inclusive)
            {
                continue;
            }
            bool recordedAny = false;
            for (std::size_t v = 0; v < variables_.size(); ++v)
            {
                Variable& variable = variables_[v];
                if (scenario_.variables[v].participant != taken.participant)
                {
                    continue;
                }
                const bool clearValue = !variable.value_time || *variable.value_time <= taken.time;
                const bool clearAvail = !variable.availability_time || *variable.availability_time <= taken.time;
                if (clearValue && clearAvail)
                {
                    variable.value.reset();
                    variable.value_time.reset();
                    if (variable.observed_availability.has_value())
                    {
                        variable.observed_availability.reset();
                        record_->availability(v, taken.time, std::nullopt);
                        recordedAny = true;
                    }
                    variable.availability_time.reset();
                    variable.availability_since_time.reset();
                    if (!variable.disconnected_at || taken.time > *variable.disconnected_at)
                    {
                        variable.disconnected_at = taken.time;
                    }
                }
            }
            if (recordedAny)
            {
                tail_last_seen_ = tail_last_seen_ ? std::max(*tail_last_seen_, taken.time) : taken.time;
                last_seen_ = last_seen_ ? std::max(*last_seen_, taken.time) : taken.time;
            }
        }
    }
}

} // namespace vehicle_sil::scenario
