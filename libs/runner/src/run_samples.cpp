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

void RunSamples::add_participant(std::string name)
{
    const std::lock_guard lock(mutex_);
    // Keep all tap indices valid before publishing the name.
    names_.reserve(names_.size() + 1);
    if (!scenario_.empty())
    {
        scenario_.resize(names_.size() + 1);
    }
    if (!scenario_generations_.empty())
    {
        scenario_generations_.resize(names_.size() + 1, 0);
    }
    if (!recorder_.empty())
    {
        recorder_.resize(names_.size() + 1);
    }
    kept_.emplace_back();
    names_.push_back(std::move(name));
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
}

void RunSamples::stop_generation_recording_locked()
{
    generation_phase_ = GenerationRecordingPhase::Inactive;
    recorder_items_.clear();
    for (Kept& kept : kept_)
    {
        kept.rec_connected = false;
        kept.rec_closed_at_end = false;
        kept.rec_generation = 0;
        kept.rec_incarnation.clear();
        kept.rec_first_step.reset();
        kept.rec_first_step_origin = control::FirstStepOrigin::Zero;
        kept.rec_schema.reset();
        kept.rec_disconnected_before_seed.clear();
        kept.rec_reconnects_before_seed = 0;
        kept.rec_pre_begin_items.clear();
        kept.rec_pre_begin_overflow_reconnects = 0;
        kept.rec_pre_begin_overflow_disconnected = false;
    }
}

void RunSamples::tap(control::Hub& hub, SimDuration step, Now now, bool tap_events, bool tap_generations,
                     bool scenario_lifecycle)
{
    hub_ = &hub;
    step_ = step;
    now_ = std::move(now);
    tapped_ = true;
    {
        const std::lock_guard lock(mutex_);
        stop_generation_recording_locked();
        scenario_lifecycle_ = scenario_lifecycle;
        scenario_begun_ = false;
        armed_.reset();
        first_step_queue_.clear();
        scenario_generations_.clear();
        if (tap_generations)
        {
            generation_phase_ = GenerationRecordingPhase::PendingBegin;
        }
    }
    hub.set_values_tap([this](const std::string& participant, const std::string& incarnation,
                              const std::shared_ptr<const control::Snapshot>& sample) {
        // Read before the lock; the hub's lock, which this runs under, orders the samples.
        const SimTime controller = now_();
        const std::lock_guard lock(mutex_);
        const auto name = std::find(names_.begin(), names_.end(), participant);
        if (name == names_.end())
        {
            return;
        }
        const auto i = static_cast<std::size_t>(name - names_.begin());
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
        else if (armed_ && armed_->participant == participant && armed_->generation != 0 &&
                 !armed_->incarnation.empty() && armed_->incarnation == incarnation)
        {
            armed_->events.samples.emplace_back(i, sample);
        }
        if (!recorder_.empty() && !recorder_[i].empty() && recorder_[i] == incarnation)
        {
            recorder_queue_.emplace_back(i, sample);
        }
        if (generation_phase_ != GenerationRecordingPhase::Inactive &&
            sample && !kept.rec_closed_at_end && kept.rec_generation > 0 && kept.rec_incarnation == incarnation)
        {
            RecorderItem item{
                RecorderItemKind::Sample,
                i,
                kept.rec_generation,
                std::nullopt,
                control::FirstStepOrigin::Zero,
                nullptr,
                sample,
            };
            if (generation_phase_ == GenerationRecordingPhase::Active)
            {
                recorder_items_.push_back(std::move(item));
            }
            else if (kept.rec_pre_begin_items.size() < kMaxPreBeginItems)
            {
                kept.rec_pre_begin_items.push_back(std::move(item));
            }
        }
    });
    hub.set_availability_tap([this](const std::string& participant, const std::string& incarnation,
                                    const std::shared_ptr<const control::AvailabilitySnapshot>& snapshot) {
        const SimTime controller = now_();
        const std::lock_guard lock(mutex_);
        const auto name = std::find(names_.begin(), names_.end(), participant);
        if (name == names_.end() || !snapshot)
        {
            return;
        }
        const auto i = static_cast<std::size_t>(name - names_.begin());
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
        else if (scenario_availability_ && armed_ && armed_->participant == participant && armed_->generation != 0 &&
                 !armed_->incarnation.empty() && armed_->incarnation == incarnation)
        {
            armed_->events.availability.emplace_back(i, snapshot);
        }
    });
    hub.set_disconnect_tap([this](const std::string& participant, const std::string& incarnation) {
        // Stamp with controller virtual time (lock-free atomic read) before acquiring mutex_;
        // preserves Hub::mutex_ -> RunSamples::mutex_ lock ordering without calling back into Hub.
        const SimTime controller_now = now_();
        const std::lock_guard lock(mutex_);
        const auto name = std::find(names_.begin(), names_.end(), participant);
        if (name == names_.end())
        {
            return;
        }
        const auto i = static_cast<std::size_t>(name - names_.begin());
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
        else if (armed_ && armed_->participant == participant && armed_->generation != 0 &&
                 !armed_->incarnation.empty() && armed_->incarnation == incarnation)
        {
            armed_->events.disconnects.push_back(DisconnectEvent{i, at});
        }
        if (generation_phase_ != GenerationRecordingPhase::Inactive)
        {
            const bool ending = hub_->is_run_ending();
            Kept& kept = kept_[i];
            if (ending)
            {
                if (kept.rec_generation > 0 && kept.rec_incarnation == incarnation)
                {
                    kept.rec_closed_at_end = true;
                }
            }
            else if (kept.rec_generation > 0 && kept.rec_incarnation == incarnation)
            {
                kept.rec_connected = false;
                RecorderItem item{
                    RecorderItemKind::Disconnected,
                    i,
                    kept.rec_generation,
                };
                if (generation_phase_ == GenerationRecordingPhase::Active)
                {
                    recorder_items_.push_back(std::move(item));
                }
                else if (kept.rec_pre_begin_items.size() < kMaxPreBeginItems)
                {
                    kept.rec_pre_begin_items.push_back(std::move(item));
                }
                else
                {
                    kept.rec_pre_begin_overflow_disconnected = true;
                }
            }
            else if (kept.rec_generation == 0 && generation_phase_ == GenerationRecordingPhase::PendingBegin)
            {
                kept.rec_disconnected_before_seed = incarnation;
            }
        }
    });
    hub.set_reconnect_tap([this](const std::string& participant, const std::string& incarnation) {
        const std::lock_guard lock(mutex_);
        const auto name = std::find(names_.begin(), names_.end(), participant);
        if (name == names_.end())
        {
            return;
        }
        const auto i = static_cast<std::size_t>(name - names_.begin());
        Kept& kept = kept_[i];
        if (kept.incarnation == incarnation)
        {
            kept.current_first_sample.reset();
            if (keep_history_)
            {
                kept.prev.reset();
                kept.curr.reset();
                kept.avail_history.clear();
            }
        }
        if (generation_phase_ != GenerationRecordingPhase::Inactive)
        {
            const bool ending = hub_->is_run_ending();
            if (ending)
            {
                kept.rec_closed_at_end = true;
            }
            else if (kept.rec_generation > 0 && kept.rec_incarnation == incarnation)
            {
                kept.rec_connected = true;
                RecorderItem item{
                    RecorderItemKind::Reconnected,
                    i,
                    kept.rec_generation,
                };
                if (generation_phase_ == GenerationRecordingPhase::Active)
                {
                    recorder_items_.push_back(std::move(item));
                }
                else if (kept.rec_pre_begin_items.size() < kMaxPreBeginItems)
                {
                    kept.rec_pre_begin_items.push_back(std::move(item));
                }
                else
                {
                    ++kept.rec_pre_begin_overflow_reconnects;
                }
            }
            else if (kept.rec_generation == 0 && generation_phase_ == GenerationRecordingPhase::PendingBegin)
            {
                if (kept.rec_disconnected_before_seed == incarnation)
                {
                    kept.rec_disconnected_before_seed.clear();
                }
                ++kept.rec_reconnects_before_seed;
            }
        }
    });
    if (tap_generations || scenario_lifecycle)
    {
        lifecycle_tapped_ = true;
        std::vector<control::PeerLifecycleEvent> initial_peers =
            hub.set_lifecycle_tap([this, scenario_lifecycle](const control::PeerLifecycleEvent& ev) {
                const bool ending = hub_->is_run_ending();
                const std::lock_guard lock(mutex_);
                const auto name = std::find(names_.begin(), names_.end(), ev.participant);
                if (name == names_.end())
                {
                    return;
                }
                const auto i = static_cast<std::size_t>(name - names_.begin());
                if (scenario_lifecycle && !ending && ev.kind == control::PeerLifecycleKind::Connected &&
                    armed_ && ev.participant == armed_->participant && ev.generation != 0 &&
                    !ev.incarnation.empty())
                {
                    if (armed_->generation != ev.generation)
                    {
                        // Discard any stale or superseded pre-confirmation observations before
                        // adopting the newly connected generation.
                        armed_->events = {};
                        armed_->generation = ev.generation;
                        armed_->incarnation = ev.incarnation;
                    }
                }
                // First steps belong to generations, independent of variable subscriptions.
                // Keep a pending start's observation private until commit_start() admits that
                // exact generation, and discard stale or unapproved generations.
                if (scenario_lifecycle && ev.kind == control::PeerLifecycleKind::FirstStep && ev.first_step)
                {
                    if (armed_ && armed_->participant == ev.participant)
                    {
                        if (armed_->generation != 0 && armed_->generation == ev.generation)
                        {
                            armed_->events.first_steps.push_back(FirstStepEvent{i, ev.generation, *ev.first_step});
                        }
                    }
                    else if (!scenario_begun_)
                    {
                        first_step_queue_.push_back(FirstStepEvent{i, ev.generation, *ev.first_step});
                    }
                    else if (i < scenario_generations_.size() && scenario_generations_[i] != 0 &&
                             scenario_generations_[i] == ev.generation)
                    {
                        first_step_queue_.push_back(FirstStepEvent{i, ev.generation, *ev.first_step});
                    }
                }
                if (generation_phase_ == GenerationRecordingPhase::Inactive)
                {
                    return;
                }
                Kept& kept = kept_[i];
                if (ev.kind == control::PeerLifecycleKind::Connected)
                {
                    if (ending)
                    {
                        kept.rec_closed_at_end = true;
                        return;
                    }
                    kept.rec_connected = true;
                    kept.rec_closed_at_end = false;
                    kept.rec_generation = ev.generation;
                    kept.rec_incarnation = ev.incarnation;
                    kept.rec_first_step = ev.first_step;
                    kept.rec_first_step_origin = ev.first_step_origin;
                    kept.rec_disconnected_before_seed.clear();
                    kept.rec_reconnects_before_seed = 0;
                    kept.rec_pre_begin_items.clear();
                    kept.rec_pre_begin_overflow_reconnects = 0;
                    kept.rec_pre_begin_overflow_disconnected = false;
                    if (generation_phase_ == GenerationRecordingPhase::Active)
                    {
                        kept.rec_schema.reset();
                        recorder_items_.push_back(RecorderItem{
                            RecorderItemKind::Connected,
                            i,
                            ev.generation,
                            ev.first_step,
                            ev.first_step_origin,
                            ev.schema,
                            nullptr,
                        });
                    }
                    else
                    {
                        kept.rec_schema = ev.schema;
                    }
                    return;
                }
                // FirstStep: still delivered while run is ending for in-flight samples on the live generation.
                if (kept.rec_closed_at_end)
                {
                    return;
                }
                if (kept.rec_generation == 0 && !ending)
                {
                    kept.rec_connected = true;
                    kept.rec_generation = ev.generation;
                    kept.rec_incarnation = ev.incarnation;
                    kept.rec_first_step = ev.first_step;
                    kept.rec_first_step_origin = ev.first_step_origin;
                    if (generation_phase_ == GenerationRecordingPhase::PendingBegin)
                    {
                        kept.rec_schema = ev.schema;
                    }
                }
                else if (kept.rec_generation == ev.generation)
                {
                    if (!kept.rec_first_step.has_value())
                    {
                        kept.rec_first_step = ev.first_step;
                    }
                }
                else
                {
                    return;
                }
                if (generation_phase_ == GenerationRecordingPhase::Active)
                {
                    recorder_items_.push_back(RecorderItem{
                        RecorderItemKind::FirstStep,
                        i,
                        ev.generation,
                        ev.first_step,
                        ev.first_step_origin,
                        nullptr,
                        nullptr,
                    });
                }
            });
        if (!initial_peers.empty())
        {
            const std::lock_guard lock(mutex_);
            if (generation_phase_ == GenerationRecordingPhase::PendingBegin)
            {
                for (const control::PeerLifecycleEvent& ev : initial_peers)
                {
                    const auto name = std::find(names_.begin(), names_.end(), ev.participant);
                    if (name == names_.end())
                    {
                        continue;
                    }
                    const auto i = static_cast<std::size_t>(name - names_.begin());
                    Kept& kept = kept_[i];
                    if (kept.rec_generation == 0)
                    {
                        const bool disconnected_before = (kept.rec_disconnected_before_seed == ev.incarnation);
                        kept.rec_connected = !disconnected_before;
                        kept.rec_generation = ev.generation;
                        kept.rec_incarnation = ev.incarnation;
                        kept.rec_first_step = ev.first_step;
                        kept.rec_first_step_origin = ev.first_step_origin;
                        kept.rec_schema = ev.schema;
                        kept.rec_disconnected_before_seed.clear();
                        const std::uint64_t pre_reconnects = std::exchange(kept.rec_reconnects_before_seed, 0);
                        for (std::uint64_t r = 0; r < pre_reconnects; ++r)
                        {
                            if (kept.rec_pre_begin_items.size() < kMaxPreBeginItems)
                            {
                                kept.rec_pre_begin_items.push_back(RecorderItem{
                                    RecorderItemKind::Reconnected,
                                    i,
                                    ev.generation,
                                });
                            }
                            else
                            {
                                ++kept.rec_pre_begin_overflow_reconnects;
                            }
                        }
                        if (disconnected_before)
                        {
                            if (kept.rec_pre_begin_items.size() < kMaxPreBeginItems)
                            {
                                kept.rec_pre_begin_items.push_back(RecorderItem{
                                    RecorderItemKind::Disconnected,
                                    i,
                                    ev.generation,
                                });
                            }
                            else
                            {
                                kept.rec_pre_begin_overflow_disconnected = true;
                            }
                        }
                    }
                    else if (kept.rec_generation == ev.generation)
                    {
                        if (!kept.rec_first_step && ev.first_step)
                        {
                            kept.rec_first_step = ev.first_step;
                        }
                        if (!kept.rec_schema && ev.schema)
                        {
                            kept.rec_schema = ev.schema;
                        }
                    }
                }
            }
        }
    }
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
    if (lifecycle_tapped_)
    {
        lifecycle_tapped_ = false;
        hub_->set_lifecycle_tap({});
    }
    if (tapped_)
    {
        tapped_ = false;
        hub_->set_values_tap({});
        hub_->set_availability_tap({});
        hub_->set_disconnect_tap({});
        hub_->set_reconnect_tap({});
    }
    if (events_tapped_)
    {
        events_tapped_ = false;
        hub_->set_events_tap({});
    }
    const std::lock_guard lock(mutex_);
    stop_generation_recording_locked();
    armed_.reset();
    first_step_queue_.clear();
    scenario_generations_.clear();
    scenario_begun_ = false;
    scenario_lifecycle_ = false;
}

void RunSamples::scenario_begins(std::vector<std::string> incarnations, bool capture_availability,
                                 std::vector<std::uint64_t> approved_generations)
{
    const std::lock_guard lock(mutex_);
    incarnations.resize(names_.size());
    scenario_ = std::move(incarnations);
    approved_generations.resize(names_.size(), 0);
    scenario_generations_ = std::move(approved_generations);
    scenario_begun_ = true;
    // Retain only pre-begin first-step observations belonging to initially approved generations.
    std::erase_if(first_step_queue_, [this](const FirstStepEvent& ev) {
        return ev.participant >= scenario_generations_.size() || scenario_generations_[ev.participant] == 0 ||
               scenario_generations_[ev.participant] != ev.generation;
    });
    scenario_availability_ = capture_availability;
    scenario_queue_.clear();
    availability_queue_.clear();
    disconnect_queue_.clear();
}

std::vector<std::shared_ptr<const control::Snapshot>> RunSamples::dynamic_scenario_begins(
    std::vector<std::string> incarnations, SimTime p,
    std::vector<std::shared_ptr<const control::AvailabilitySnapshot>>* availability_seeds)
{
    const std::lock_guard lock(mutex_);
    incarnations.resize(names_.size());
    std::vector<std::shared_ptr<const control::Snapshot>> seeds(names_.size());
    if (availability_seeds != nullptr)
    {
        availability_seeds->assign(names_.size(), {});
    }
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

void RunSamples::arm_start(const std::string& participant)
{
    const std::lock_guard lock(mutex_);
    armed_ = ArmedStart{participant};
}

void RunSamples::disarm_start(const std::string& participant)
{
    const std::lock_guard lock(mutex_);
    if (armed_ && armed_->participant == participant)
    {
        armed_.reset();
    }
}

bool RunSamples::commit_start(const control::PeerInfo& peer, bool subscribe_samples)
{
    const std::lock_guard lock(mutex_);
    const auto it = std::find(names_.begin(), names_.end(), peer.participant);
    if (!armed_ || it == names_.end() || armed_->participant != peer.participant || armed_->generation == 0 ||
        peer.generation == 0 || peer.incarnation.empty() || armed_->generation != peer.generation ||
        armed_->incarnation != peer.incarnation)
    {
        if (armed_ && armed_->participant == peer.participant)
        {
            armed_.reset();
        }
        return false;
    }
    const auto i = static_cast<std::size_t>(it - names_.begin());
    if (scenario_.size() < names_.size())
    {
        scenario_.resize(names_.size());
    }
    if (scenario_generations_.size() < names_.size())
    {
        scenario_generations_.resize(names_.size(), 0);
    }
    scenario_generations_[i] = peer.generation;
    const auto append = [](auto& to, auto& from) {
        to.insert(to.end(), std::make_move_iterator(from.begin()), std::make_move_iterator(from.end()));
    };
    if (subscribe_samples)
    {
        scenario_[i] = peer.incarnation;
        append(scenario_queue_, armed_->events.samples);
        append(availability_queue_, armed_->events.availability);
        append(disconnect_queue_, armed_->events.disconnects);
    }
    else
    {
        scenario_[i].clear();
    }
    append(first_step_queue_, armed_->events.first_steps);
    armed_.reset();
    return true;
}

void RunSamples::commit_stop(const std::string& participant)
{
    const std::lock_guard lock(mutex_);
    const auto it = std::find(names_.begin(), names_.end(), participant);
    if (it != names_.end())
    {
        const auto i = static_cast<std::size_t>(it - names_.begin());
        if (i < scenario_.size())
        {
            scenario_[i].clear();
        }
        if (i < scenario_generations_.size())
        {
            scenario_generations_[i] = 0;
        }
    }
    if (armed_ && armed_->participant == participant)
    {
        armed_.reset();
    }
}

void RunSamples::scenario_ends()
{
    const std::lock_guard lock(mutex_);
    armed_.reset();
    scenario_.clear();
    scenario_generations_.clear();
    scenario_begun_ = false;
    first_step_queue_.clear();
    scenario_availability_ = false;
    scenario_queue_.clear();
    availability_queue_.clear();
    disconnect_queue_.clear();
}

void RunSamples::recording_begins(std::vector<std::string> incarnations)
{
    const std::lock_guard lock(mutex_);
    incarnations.resize(names_.size());
    recorder_ = std::move(incarnations);
    recorder_queue_.clear();
}

void RunSamples::recording_generations_begins()
{
    const std::lock_guard lock(mutex_);
    if (generation_phase_ != GenerationRecordingPhase::PendingBegin)
    {
        return;
    }
    generation_phase_ = GenerationRecordingPhase::Active;
    recorder_items_.clear();
    for (std::size_t i = 0; i < kept_.size(); ++i)
    {
        Kept& kept = kept_[i];
        if (kept.rec_generation == 0)
        {
            continue;
        }
        recorder_items_.push_back(RecorderItem{
            RecorderItemKind::Connected,
            i,
            kept.rec_generation,
            kept.rec_first_step,
            kept.rec_first_step_origin,
            std::move(kept.rec_schema),
            nullptr,
        });
        kept.rec_schema.reset();
        bool ended_disconnected = false;
        for (RecorderItem& item : kept.rec_pre_begin_items)
        {
            ended_disconnected = (item.kind == RecorderItemKind::Disconnected);
            recorder_items_.push_back(std::move(item));
        }
        kept.rec_pre_begin_items.clear();
        if (kept.rec_pre_begin_overflow_disconnected && !ended_disconnected)
        {
            recorder_items_.push_back(RecorderItem{
                RecorderItemKind::Disconnected,
                i,
                kept.rec_generation,
            });
            ended_disconnected = true;
        }
        for (std::uint64_t r = 0; r < kept.rec_pre_begin_overflow_reconnects; ++r)
        {
            recorder_items_.push_back(RecorderItem{
                RecorderItemKind::Reconnected,
                i,
                kept.rec_generation,
            });
            ended_disconnected = false;
        }
        kept.rec_pre_begin_overflow_disconnected = false;
        kept.rec_pre_begin_overflow_reconnects = 0;
        if (!kept.rec_connected && !ended_disconnected)
        {
            recorder_items_.push_back(RecorderItem{
                RecorderItemKind::Disconnected,
                i,
                kept.rec_generation,
            });
        }
    }
}

void RunSamples::recording_ends()
{
    const std::lock_guard lock(mutex_);
    recorder_.clear();
    recorder_queue_.clear();
    stop_generation_recording_locked();
}

void RunSamples::events_begins()
{
    const std::lock_guard lock(mutex_);
    events_recording_ = true;
    event_queue_.clear();
}

void RunSamples::record_initial_starts(const std::vector<std::string>& participants)
{
    const std::lock_guard lock(mutex_);
    if (!events_recording_)
    {
        return;
    }
    // The start window can already have received logs from step zero. Keep their order
    // independent of whether the Agent or the startup confirmation reached us first.
    const auto queued = event_queue_.size();
    for (const auto& name : participants)
    {
        event_queue_.push_back({name, {{SimTime{}, control::EventLevel::Info, "Runner: ECU start confirmed"}}});
    }
    std::rotate(event_queue_.begin(), event_queue_.begin() + static_cast<std::ptrdiff_t>(queued), event_queue_.end());
}

void RunSamples::watch_optional_starts(std::vector<std::string> names, FirstRunning first_running)
{
    pending_starts_ = std::move(names);
    first_running_ = std::move(first_running);
}

void RunSamples::record_ecu_event(const std::string& participant, control::Event event)
{
    const std::lock_guard lock(mutex_);
    if (events_recording_)
    {
        EventBatch& batch = event_queue_.emplace_back();
        batch.participant = participant;
        batch.events.push_back(std::move(event));
    }
}

void RunSamples::events_ends()
{
    const std::lock_guard lock(mutex_);
    events_recording_ = false;
    event_queue_.clear();
    pending_starts_.clear();
    first_running_ = {};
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

std::vector<RunSamples::FirstStepEvent> RunSamples::take_first_steps()
{
    const std::lock_guard lock(mutex_);
    return std::exchange(first_step_queue_, {});
}

RunSamples::ScenarioEvents RunSamples::take_scenario_events()
{
    ScenarioEvents taken;
    const std::lock_guard lock(mutex_);
    taken.samples.swap(scenario_queue_);
    taken.availability.swap(availability_queue_);
    taken.disconnects.swap(disconnect_queue_);
    taken.first_steps.swap(first_step_queue_);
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

std::vector<RunSamples::RecorderItem> RunSamples::take_recorded_items()
{
    std::vector<RecorderItem> taken;
    const std::lock_guard lock(mutex_);
    taken.swap(recorder_items_);
    return taken;
}

std::vector<RunSamples::RecorderItem> RunSamples::take_recorded_items_and_end()
{
    std::vector<RecorderItem> taken;
    const std::lock_guard lock(mutex_);
    taken.swap(recorder_items_);
    stop_generation_recording_locked();
    return taken;
}

std::vector<RunSamples::EventBatch> RunSamples::take_events()
{
    return take_events(false);
}

std::vector<RunSamples::EventBatch> RunSamples::take_events_and_end()
{
    return take_events(true);
}

std::vector<RunSamples::EventBatch> RunSamples::take_events(bool end)
{
    // Query before closing the event window. Never take the runtime's peer lock
    // while holding the tap mutex.
    std::vector<EventBatch> starts;
    if (!pending_starts_.empty())
    {
        std::erase_if(pending_starts_, [&](const std::string& name) {
            const auto at = first_running_(name);
            if (!at)
            {
                return false;
            }
            starts.push_back({name, {{*at, control::EventLevel::Info, "Runner: ECU start confirmed"}}});
            return true;
        });
        if (end || pending_starts_.empty())
        {
            pending_starts_.clear();
            first_running_ = {};
        }
    }
    std::vector<EventBatch> taken;
    {
        const std::lock_guard lock(mutex_);
        taken.swap(event_queue_);
        if (end)
        {
            events_recording_ = false;
        }
    }
    for (auto& start : starts)
    {
        // A log or departure of this ECU may already be queued at the same time.
        const auto pos = std::find_if(taken.begin(), taken.end(), [&](const EventBatch& batch) {
            return batch.participant == start.participant;
        });
        taken.insert(pos, std::move(start));
    }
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
    std::vector<std::string> names;
    std::vector<TrafficSeen> seen;
    std::vector<std::string> incarnations;
    {
        const std::lock_guard lock(mutex_);
        names = names_;
        seen.resize(names.size());
        incarnations.resize(names.size());
        for (std::size_t i = 0; i < names.size(); ++i)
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
            const auto name = std::find(names.begin(), names.end(), peer.participant);
            if (name == names.end())
            {
                continue;
            }
            const auto i = static_cast<std::size_t>(name - names.begin());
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
