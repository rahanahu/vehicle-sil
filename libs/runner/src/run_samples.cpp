// SPDX-License-Identifier: MIT
#include "vehicle_sil/runner/detail/run_samples.hpp"

#include <algorithm>
#include <chrono>
#include <utility>

namespace vehicle_sil::runner::detail {

RunSamples::RunSamples(std::vector<std::string> names, TrafficPlan plan, bool keep_history) :
  names_(std::move(names)), plan_(std::move(plan)), keep_history_(keep_history), kept_(names_.size())
{
}

RunSamples::~RunSamples()
{
    untap();
}

void RunSamples::switch_incarnation_locked(Kept& kept, const std::string& incarnation)
{
    if (kept.incarnation != incarnation)
    {
        // Another process: its counters and histories begin again.
        kept.incarnation = incarnation;
        ++kept.incarnations;
        kept.latest.clear();
        kept.prev.reset();
        kept.curr.reset();
        kept.avail_history.clear();
        kept.last_step_time = SimTime{};
        kept.current_first_sample.reset();
    }
    if (kept.generation_incarnation != incarnation)
    {
        kept.generation_incarnation = incarnation;
        kept.generation_first_sample.reset();
    }
}

void RunSamples::tap(control::Hub& hub, SimDuration step, Now now, bool tap_events)
{
    hub_ = &hub;
    step_ = step;
    now_ = std::move(now);
    tapped_ = true;
    hub.set_values_tap([this](const std::string& participant, const std::string& incarnation,
                              const std::shared_ptr<const control::Snapshot>& sample) {
        const auto name = std::find(names_.begin(), names_.end(), participant);
        if (name == names_.end())
        {
            return;
        }
        const auto i = static_cast<std::size_t>(name - names_.begin());
        // Read before the lock; the hub's lock, which this runs under, orders the samples.
        const SimTime controller = now_();
        const std::lock_guard lock(mutex_);
        Kept& kept = kept_[i];
        switch_incarnation_locked(kept, incarnation);
        if (sample)
        {
            kept.last_step_time = std::max(kept.last_step_time, sample->time);
            ++kept.total_samples;
            if (!kept.current_first_sample)
            {
                kept.current_first_sample = sample;
            }
            if (!kept.generation_first_sample && sample->sequence == 1)
            {
                kept.generation_first_sample = sample;
            }
            if (!kept.first_observed_sample)
            {
                kept.first_observed_sample = sample;
            }
        }
        kept.latest.put(sample, controller, step_);
        if (keep_history_ && sample)
        {
            if (kept.curr && sample->time == kept.curr->time)
            {
                kept.curr = sample;
            }
            else if (!kept.curr || sample->time > kept.curr->time)
            {
                kept.prev = std::move(kept.curr);
                kept.curr = sample;
            }
        }
        if (!scenario_.empty() && !scenario_[i].empty() && scenario_[i] == incarnation)
        {
            scenario_queue_.emplace_back(i, sample);
        }
        if (!recorder_.empty() && !recorder_[i].empty() && recorder_[i] == incarnation)
        {
            recorder_queue_.emplace_back(i, sample);
        }
    });
    hub.set_availability_tap([this](const std::string& participant, const std::string& incarnation,
                                    const std::shared_ptr<const control::AvailabilitySnapshot>& snapshot) {
        const auto name = std::find(names_.begin(), names_.end(), participant);
        if (name == names_.end() || !snapshot)
        {
            return;
        }
        const auto i = static_cast<std::size_t>(name - names_.begin());
        const SimTime controller = now_();
        const std::lock_guard lock(mutex_);
        Kept& kept = kept_[i];
        switch_incarnation_locked(kept, incarnation);
        kept.last_step_time = std::max(kept.last_step_time, snapshot->time);
        if (keep_history_)
        {
            if (!kept.avail_history.empty() && kept.avail_history.back()->time == snapshot->time)
            {
                kept.avail_history.back() = snapshot;
            }
            else if (kept.avail_history.empty() || snapshot->time > kept.avail_history.back()->time)
            {
                kept.avail_history.push_back(snapshot);
            }
            const SimTime prune_cutoff = controller - step_;
            while (kept.avail_history.size() >= 2 && kept.avail_history[1]->time < prune_cutoff)
            {
                kept.avail_history.pop_front();
            }
            // Bound ahead elements (time >= controller) to TrafficLatest::kMaxAhead while protecting
            // the latest < controller seed so paused asynchronous peers cannot grow memory unboundedly.
            std::size_t first_ahead = 0;
            while (first_ahead < kept.avail_history.size() && kept.avail_history[first_ahead]->time < controller)
            {
                ++first_ahead;
            }
            while (kept.avail_history.size() - first_ahead > TrafficLatest::kMaxAhead)
            {
                kept.avail_history.erase(kept.avail_history.begin() + static_cast<std::ptrdiff_t>(first_ahead));
            }
        }
        if (scenario_availability_ && !scenario_.empty() && !scenario_[i].empty() && scenario_[i] == incarnation)
        {
            availability_queue_.emplace_back(i, snapshot);
        }
    });
    hub.set_disconnect_tap([this](const std::string& participant, const std::string& incarnation) {
        const auto name = std::find(names_.begin(), names_.end(), participant);
        if (name == names_.end())
        {
            return;
        }
        const auto i = static_cast<std::size_t>(name - names_.begin());
        // Stamp with controller virtual time (lock-free atomic read) before acquiring mutex_;
        // preserves Hub::mutex_ -> RunSamples::mutex_ lock ordering without calling back into Hub.
        const SimTime controller_now = now_();
        const std::lock_guard lock(mutex_);
        SimTime at = controller_now;
        if (kept_[i].incarnation == incarnation)
        {
            at = std::max(controller_now, kept_[i].last_step_time);
            kept_[i].current_first_sample.reset();
            if (keep_history_)
            {
                kept_[i].prev.reset();
                kept_[i].curr.reset();
                kept_[i].avail_history.clear();
            }
        }
        if (!scenario_.empty() && !scenario_[i].empty() && scenario_[i] == incarnation)
        {
            disconnect_queue_.push_back(DisconnectEvent{i, at});
        }
    });
    hub.set_reconnect_tap([this](const std::string& participant, const std::string& incarnation) {
        const auto name = std::find(names_.begin(), names_.end(), participant);
        if (name == names_.end())
        {
            return;
        }
        const auto i = static_cast<std::size_t>(name - names_.begin());
        const std::lock_guard lock(mutex_);
        if (kept_[i].incarnation == incarnation)
        {
            kept_[i].current_first_sample.reset();
            if (keep_history_)
            {
                kept_[i].prev.reset();
                kept_[i].curr.reset();
                kept_[i].avail_history.clear();
            }
        }
    });
    hub.set_generation_tap([this](const std::string& participant, const std::string& incarnation) {
        const auto name = std::find(names_.begin(), names_.end(), participant);
        if (name == names_.end())
        {
            return;
        }
        const auto i = static_cast<std::size_t>(name - names_.begin());
        const std::lock_guard lock(mutex_);
        kept_[i].generation_incarnation = incarnation;
        kept_[i].generation_first_sample.reset();
    });
    if (tap_events)
    {
        events_tapped_ = true;
        hub.set_events_tap([this](const std::string& participant, const std::string& /*incarnation*/,
                                  std::span<const control::Event> events, std::uint64_t agent_dropped) {
            const std::lock_guard lock(mutex_);
            if (!events_recording_)
            {
                return;
            }
            EventBatch batch;
            batch.participant = participant;
            batch.events.assign(events.begin(), events.end());
            batch.agent_dropped = agent_dropped;
            event_queue_.push_back(std::move(batch));
        });
    }
}

void RunSamples::untap()
{
    if (tapped_)
    {
        tapped_ = false;
        hub_->set_values_tap({});
        hub_->set_availability_tap({});
        hub_->set_disconnect_tap({});
        hub_->set_reconnect_tap({});
        hub_->set_generation_tap({});
    }
    if (events_tapped_)
    {
        events_tapped_ = false;
        hub_->set_events_tap({});
    }
}

void RunSamples::scenario_begins(std::vector<std::string> incarnations, bool capture_availability)
{
    incarnations.resize(names_.size());
    const std::lock_guard lock(mutex_);
    scenario_ = std::move(incarnations);
    scenario_availability_ = capture_availability;
    scenario_queue_.clear();
    availability_queue_.clear();
    disconnect_queue_.clear();
}

std::vector<std::shared_ptr<const control::Snapshot>> RunSamples::dynamic_scenario_begins(
    std::vector<std::string> incarnations, SimTime p,
    std::vector<std::shared_ptr<const control::AvailabilitySnapshot>>* availability_seeds)
{
    incarnations.resize(names_.size());
    std::vector<std::shared_ptr<const control::Snapshot>> seeds(names_.size());
    if (availability_seeds != nullptr)
    {
        availability_seeds->assign(names_.size(), {});
    }
    const std::lock_guard lock(mutex_);
    scenario_ = std::move(incarnations);
    scenario_availability_ = availability_seeds != nullptr;
    scenario_queue_.clear();
    availability_queue_.clear();
    disconnect_queue_.clear();
    for (std::size_t i = 0; i < names_.size(); ++i)
    {
        if (scenario_[i].empty())
        {
            continue;
        }
        const Kept& kept = kept_[i];
        if (kept.incarnation != scenario_[i])
        {
            continue;
        }
        if (kept.curr)
        {
            if (kept.curr->time < p)
            {
                seeds[i] = kept.curr;
            }
            else
            {
                scenario_queue_.emplace_back(i, kept.curr);
                if (kept.prev && kept.prev->time < p)
                {
                    seeds[i] = kept.prev;
                }
            }
        }
        if (availability_seeds != nullptr)
        {
            for (const auto& snap : kept.avail_history)
            {
                if (!snap)
                {
                    continue;
                }
                if (snap->time < p)
                {
                    (*availability_seeds)[i] = snap;
                }
                else
                {
                    availability_queue_.emplace_back(i, snap);
                }
            }
        }
    }
    return seeds;
}

void RunSamples::scenario_ends()
{
    const std::lock_guard lock(mutex_);
    scenario_.clear();
    scenario_availability_ = false;
    scenario_queue_.clear();
    availability_queue_.clear();
    disconnect_queue_.clear();
}

void RunSamples::recording_begins(std::vector<std::string> incarnations)
{
    incarnations.resize(names_.size());
    const std::lock_guard lock(mutex_);
    recorder_ = std::move(incarnations);
    recorder_queue_.clear();
}

void RunSamples::recording_ends()
{
    const std::lock_guard lock(mutex_);
    recorder_.clear();
    recorder_queue_.clear();
}

void RunSamples::events_begins()
{
    const std::lock_guard lock(mutex_);
    events_recording_ = true;
    event_queue_.clear();
}

void RunSamples::events_ends()
{
    const std::lock_guard lock(mutex_);
    events_recording_ = false;
    event_queue_.clear();
}

std::vector<std::pair<std::size_t, std::shared_ptr<const control::Snapshot>>> RunSamples::take()
{
    std::vector<std::pair<std::size_t, std::shared_ptr<const control::Snapshot>>> taken;
    const std::lock_guard lock(mutex_);
    taken.swap(scenario_queue_);
    return taken;
}

std::vector<std::pair<std::size_t, std::shared_ptr<const control::AvailabilitySnapshot>>> RunSamples::take_availability()
{
    std::vector<std::pair<std::size_t, std::shared_ptr<const control::AvailabilitySnapshot>>> taken;
    const std::lock_guard lock(mutex_);
    taken.swap(availability_queue_);
    return taken;
}

std::vector<RunSamples::DisconnectEvent> RunSamples::take_disconnects()
{
    std::vector<DisconnectEvent> taken;
    const std::lock_guard lock(mutex_);
    taken.swap(disconnect_queue_);
    return taken;
}

RunSamples::ScenarioEvents RunSamples::take_scenario_events()
{
    ScenarioEvents taken;
    const std::lock_guard lock(mutex_);
    taken.samples.swap(scenario_queue_);
    taken.availability.swap(availability_queue_);
    taken.disconnects.swap(disconnect_queue_);
    return taken;
}

std::vector<std::pair<std::size_t, std::shared_ptr<const control::Snapshot>>> RunSamples::take_recorded()
{
    std::vector<std::pair<std::size_t, std::shared_ptr<const control::Snapshot>>> taken;
    const std::lock_guard lock(mutex_);
    taken.swap(recorder_queue_);
    return taken;
}

std::vector<std::pair<std::size_t, std::shared_ptr<const control::Snapshot>>> RunSamples::take_recorded_and_end()
{
    std::vector<std::pair<std::size_t, std::shared_ptr<const control::Snapshot>>> taken;
    const std::lock_guard lock(mutex_);
    taken.swap(recorder_queue_);
    recorder_.clear();
    return taken;
}

std::vector<RunSamples::EventBatch> RunSamples::take_events()
{
    std::vector<EventBatch> taken;
    const std::lock_guard lock(mutex_);
    taken.swap(event_queue_);
    return taken;
}

std::vector<RunSamples::EventBatch> RunSamples::take_events_and_end()
{
    std::vector<EventBatch> taken;
    const std::lock_guard lock(mutex_);
    taken.swap(event_queue_);
    events_recording_ = false;
    return taken;
}

std::shared_ptr<const control::Snapshot> RunSamples::current_connection_first_sample(
    std::size_t index, std::string_view incarnation) const
{
    const std::lock_guard lock(mutex_);
    if (index >= kept_.size() || incarnation.empty() || kept_[index].incarnation != incarnation)
    {
        return nullptr;
    }
    return kept_[index].current_first_sample;
}

std::shared_ptr<const control::Snapshot> RunSamples::generation_first_sample(
    std::size_t index, std::string_view incarnation) const
{
    const std::lock_guard lock(mutex_);
    if (index >= kept_.size() || incarnation.empty() || kept_[index].generation_incarnation != incarnation)
    {
        return nullptr;
    }
    return kept_[index].generation_first_sample;
}

RunSamples::ObservedSampleSummary RunSamples::observed_samples(std::size_t index) const
{
    const std::lock_guard lock(mutex_);
    if (index >= kept_.size())
    {
        return {};
    }
    return ObservedSampleSummary{kept_[index].total_samples, kept_[index].first_observed_sample};
}

RunTraffic RunSamples::finish(std::int64_t end_ms)
{
    const SimTime end = SimTime{std::chrono::milliseconds(end_ms)};
    std::vector<TrafficSeen> seen(names_.size());
    std::vector<std::string> incarnations(names_.size());
    {
        const std::lock_guard lock(mutex_);
        for (std::size_t i = 0; i < names_.size(); ++i)
        {
            const Kept& kept = kept_[i];
            seen[i].restarted = kept.incarnations > 1;
            seen[i].off_time = kept.latest.off_time();
            seen[i].last = kept.latest.last_before(end, step_);
            incarnations[i] = kept.incarnation;
        }
    }
    if (hub_ != nullptr)
    {
        // What each control agent's hello says. The hub cannot be asked inside the tap.
        for (const control::PeerInfo& peer : hub_->peers())
        {
            const auto name = std::find(names_.begin(), names_.end(), peer.participant);
            if (name == names_.end())
            {
                continue;
            }
            const auto i = static_cast<std::size_t>(name - names_.begin());
            if (incarnations[i].empty() || incarnations[i] == peer.incarnation)
            {
                seen[i].hello = true;
                seen[i].schema = traffic_schema(peer);
            }
            else
            {
                // The hello is a later process's than the samples: they are not of its schema.
                seen[i].restarted = true;
            }
        }
    }
    RunTraffic traffic = count_traffic(plan_, seen, end_ms);
    untap();
    return traffic;
}

} // namespace vehicle_sil::runner::detail
