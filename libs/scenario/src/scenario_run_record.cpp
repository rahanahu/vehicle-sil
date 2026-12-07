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
    // Suppress all further scenario writes, motions, dithers, and condition evaluations.
    to_send_.clear();
    motions_.clear();
    sent_.clear();
    watches_.clear();
    can_watches_.clear();
    can_observations_.clear();
    base_.reset();
}

void ScenarioEngine::finish_failing_tail(SimTime to)
{
    phase_ = Phase::Over;
    samples_.clear();
    samples_.resize(scenario_.participants.size());
    disconnects_.clear();
    disconnects_.resize(scenario_.participants.size());
    extra_samples_.clear();
    extra_samples_.resize(extra_participants_.size());
    can_observations_.clear();
    can_watches_.clear();
    left_.clear();
    extra_left_.clear();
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
        for (const auto& series : record_->series())
        {
            for (const auto& point : series.written)
            {
                if (point.at <= now_)
                {
                    to = std::max(to, point.at);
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
        // step being handled have all arrived; a later one is there in one run and not in another.
        std::stable_sort(left_.begin(), left_.end(), [](const auto& a, const auto& b) {
            return a.second->time != b.second->time ? a.second->time < b.second->time : a.first < b.first;
        });
        for (const auto& [participant, sample] : left_)
        {
            if (sample->time > to || sample->time >= now_)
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
            if (sample->time > to || sample->time >= now_)
            {
                continue;
            }
            detail::record_extra_participant_sample(extra_variables_, *record_, ep, sample->time, *sample);
        }
    }
    left_.clear();
    extra_left_.clear();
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
    struct Taken
    {
        SimTime time;
        bool extra_only;
        std::size_t participant;
        std::shared_ptr<const control::Snapshot> sample;
    };
    const auto eligible = [before_exclusive](SimTime t) { return !before_exclusive || t < *before_exclusive; };
    std::vector<Taken> batch;
    for (std::size_t i = 0; i < samples_.size(); ++i)
    {
        while (!samples_[i].empty() && eligible(samples_[i].front()->time))
        {
            batch.push_back(Taken{samples_[i].front()->time, false, i, std::move(samples_[i].front())});
            samples_[i].pop_front();
        }
    }
    for (std::size_t i = 0; i < extra_samples_.size(); ++i)
    {
        while (!extra_samples_[i].empty() && eligible(extra_samples_[i].front()->time))
        {
            batch.push_back(Taken{extra_samples_[i].front()->time, true, i, std::move(extra_samples_[i].front())});
            extra_samples_[i].pop_front();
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
        if (a.extra_only != b.extra_only)
        {
            return !a.extra_only && b.extra_only;
        }
        return a.participant < b.participant;
    });
    for (const Taken& taken : batch)
    {
        record_tail_sample(taken.participant, taken.extra_only, *taken.sample, max_inclusive);
    }
}

} // namespace vehicle_sil::scenario
