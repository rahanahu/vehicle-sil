// SPDX-License-Identifier: MIT
#include "vehicle_sil/runner/detail/run_traffic.hpp"

#include "vehicle_sil/config/detail/seen_ecu.hpp"

#include "vehicle_sil/ecu/monitor_names.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <string_view>
#include <utility>
#include <variant>

namespace vehicle_sil::runner {

const char* traffic_not_counted_name(TrafficNotCounted why)
{
    switch (why)
    {
    case TrafficNotCounted::None: return "";
    case TrafficNotCounted::NoControlLink: return "no_control_link";
    case TrafficNotCounted::Restarted: return "restarted";
    case TrafficNotCounted::RealTime: return "real_time";
    case TrafficNotCounted::NoCounters: return "no_counters";
    case TrafficNotCounted::Mapped: return "mapped";
    case TrafficNotCounted::NoSample: return "no_sample";
    }
    return "";
}

const char* traffic_unplaced_reason_name(TrafficUnplacedReason why)
{
    switch (why)
    {
    case TrafficUnplacedReason::NoControlLink: return "no_control_link";
    case TrafficUnplacedReason::NoCounters: return "no_counters";
    }
    return "";
}

std::size_t TrafficNetwork::counted() const
{
    return static_cast<std::size_t>(
        std::count_if(participants.begin(), participants.end(), [](const TrafficParticipant& p) { return p.counted(); }));
}

std::size_t TrafficNetwork::senders() const
{
    return static_cast<std::size_t>(std::count_if(participants.begin(), participants.end(), [](const TrafficParticipant& p) {
        return p.counted() && p.frames_sent.value_or(0) > 0;
    }));
}

std::size_t TrafficNetwork::receivers() const
{
    return static_cast<std::size_t>(std::count_if(participants.begin(), participants.end(), [](const TrafficParticipant& p) {
        return p.counted() && p.frames_received.value_or(0) > 0;
    }));
}

std::optional<bool> TrafficNetwork::delivered() const
{
    const TrafficParticipant* sender = nullptr;
    const TrafficParticipant* receiver = nullptr;
    const std::size_t sent = senders();
    const std::size_t got = receivers();
    for (const TrafficParticipant& p : participants)
    {
        sender = p.counted() && p.frames_sent.value_or(0) > 0 ? &p : sender;
        receiver = p.counted() && p.frames_received.value_or(0) > 0 ? &p : receiver;
    }
    if (sent == 0)
    {
        return std::nullopt; // nobody counted, or nobody sent
    }
    // A participant's own frames are not in its frames_received: a receiver that is not the one
    // sender got a frame of someone else.
    if (got > 1 || (got == 1 && (sent > 1 || sender != receiver)))
    {
        return true;
    }
    if (got == 1)
    {
        return std::nullopt; // the one sender heard someone the launcher does not count
    }
    // No counted participant received. One that is not counted, or one of the run that may be on
    // the network without the launcher knowing, may have.
    return counted() < participants.size() || !unplaced.empty() ? std::nullopt : std::optional<bool>(false);
}

namespace detail {

namespace {

std::optional<std::int64_t> counter(const control::Snapshot& sample, const std::optional<std::size_t>& index)
{
    if (!index || *index >= sample.values.size())
    {
        return std::nullopt;
    }
    const std::int64_t* value = std::get_if<std::int64_t>(&sample.values[*index]);
    return value != nullptr ? std::optional<std::int64_t>(*value) : std::nullopt;
}

} // namespace

TrafficSchema traffic_schema(const control::PeerInfo& peer)
{
    struct Entry
    {
        std::string_view prefix;
        TrafficColumns columns;
    };
    TrafficSchema out;
    out.virtual_time = peer.virtual_time;
    std::vector<Entry> entries;
    for (std::size_t i = 0; i < peer.schema.size(); ++i)
    {
        const control::VariableInfo& variable = peer.schema[i];
        if (variable.type != control::ValueType::Integer)
        {
            continue;
        }
        // With a variable map, the name the agent announced is beside the one the clients see.
        const bool mapped = i < peer.sources.size() && !peer.sources[i].empty();
        const std::string_view announced = mapped ? std::string_view(peer.sources[i]) : std::string_view(variable.name);
        std::string_view matched_prefix;
        std::string_view network;
        bool is_sent = false;
        for (const std::string_view prefix : monitor_names::kTrafficPrefixes)
        {
            if (const std::string_view sent = monitor_names::bus_network(prefix, announced, monitor_names::kFramesSent);
                !sent.empty())
            {
                matched_prefix = prefix;
                network = sent;
                is_sent = true;
                break;
            }
            if (const std::string_view received =
                    monitor_names::bus_network(prefix, announced, monitor_names::kFramesReceived);
                !received.empty())
            {
                matched_prefix = prefix;
                network = received;
                is_sent = false;
                break;
            }
        }
        if (network.empty())
        {
            continue;
        }
        auto entry = std::find_if(entries.begin(), entries.end(), [matched_prefix, network](const Entry& e) {
            return e.prefix == matched_prefix && e.columns.network == network;
        });
        if (entry == entries.end())
        {
            entries.push_back(Entry{matched_prefix, TrafficColumns{std::string(network), {}, {}, false}});
            entry = entries.end() - 1;
        }
        (is_sent ? entry->columns.sent : entry->columns.received) = i;
        entry->columns.mapped = entry->columns.mapped || mapped;
    }
    out.counters.reserve(entries.size());
    for (auto& entry : entries)
    {
        out.counters.push_back(std::move(entry.columns));
    }
    return out;
}

TrafficPlan traffic_plan(const config::SimulationConfig& config, const config::CheckReport& check, const std::vector<RunMember>& members)
{
    TrafficPlan plan;
    for (const config::NetworkConfig& network : config.networks)
    {
        if (network.valid)
        {
            plan.buses.push_back({network.name, to_string(network.kind)});
        }
    }
    for (std::size_t i = 0; i < config.participants.size(); ++i)
    {
        const config::ParticipantConfig& p = config.participants[i];
        TrafficPlan::Participant who;
        who.name = p.name;
        who.in_run = p.enabled;
        if (members[i].outside)
        {
            // A bridge of --connect: it carries the frames of the others and has no counters of
            // its own; known, so that it is not taken for one that may be on any network.
            who.described = true;
        }
        else if (p.describe && i < check.participants.size() && check.participants[i].ecu)
        {
            who.described = true;
            for (const config::SeenNetwork& seen : config::SeenEcu(p, *check.participants[i].ecu).seen_networks())
            {
                who.on.push_back(seen.network.name);
            }
        }
        plan.participants.push_back(std::move(who));
    }
    return plan;
}

namespace {

std::int64_t step_of(SimTime time, SimDuration step)
{
    return to_ns(time) / step.count();
}

bool later(const std::shared_ptr<const control::Snapshot>& a, const std::shared_ptr<const control::Snapshot>& than)
{
    return !than || a->time > than->time || (a->time == than->time && a->sequence >= than->sequence);
}

} // namespace

void TrafficLatest::put(std::shared_ptr<const control::Snapshot> sample, SimTime now, SimDuration step)
{
    if (off_time_)
    {
        return;
    }
    const std::int64_t running = step_of(now, step);
    // The controller's steps before the one that runs are complete: of their samples the last stays.
    std::size_t done = 0;
    while (done < ahead_.size() && ahead_[done].first < running)
    {
        if (later(ahead_[done].second, settled_))
        {
            settled_ = std::move(ahead_[done].second);
        }
        ++done;
    }
    ahead_.erase(ahead_.begin(), ahead_.begin() + static_cast<std::ptrdiff_t>(done));
    const std::int64_t at = step_of(sample->time, step);
    if (at < running)
    {
        if (later(sample, settled_))
        {
            settled_ = std::move(sample);
        }
        return;
    }
    const auto place = std::find_if(ahead_.begin(), ahead_.end(), [at](const auto& kept) { return kept.first >= at; });
    if (place != ahead_.end() && place->first == at)
    {
        if (later(sample, place->second))
        {
            place->second = std::move(sample);
        }
        return;
    }
    ahead_.insert(place, {at, std::move(sample)});
    if (ahead_.size() > kMaxAhead)
    {
        off_time_ = true;
        ahead_.clear();
        settled_.reset();
    }
}

void TrafficLatest::clear()
{
    settled_.reset();
    ahead_.clear();
    off_time_ = false;
}

std::shared_ptr<const control::Snapshot> TrafficLatest::last_before(SimTime end, SimDuration step) const
{
    std::shared_ptr<const control::Snapshot> last = settled_ && settled_->time < end ? settled_ : nullptr;
    // Whole steps of the controller only: of a step that `end` is inside (it never is), an
    // earlier sample than the one kept may have been the answer.
    const std::int64_t ending = step_of(end, step);
    for (const auto& [at, sample] : ahead_)
    {
        if (at < ending && sample->time < end && later(sample, last))
        {
            last = sample;
        }
    }
    return last;
}

namespace {

TrafficParticipant row(const std::string& name, const TrafficSeen& c, const std::string& network)
{
    TrafficParticipant out;
    out.name = name;
    if (c.hello)
    {
        out.virtual_time = c.schema.virtual_time;
    }
    bool found = false;
    bool all_complete = true;
    bool any_mapped = false;
    std::optional<std::int64_t> sent_total;
    std::optional<std::int64_t> received_total;
    if (c.last)
    {
        sent_total = 0;
        received_total = 0;
    }
    for (const TrafficColumns& col : c.schema.counters)
    {
        if (col.network != network)
        {
            continue;
        }
        found = true;
        any_mapped = any_mapped || col.mapped;
        if (!col.complete())
        {
            all_complete = false;
            continue;
        }
        if (c.last && sent_total && received_total)
        {
            const std::optional<std::int64_t> s = counter(*c.last, col.sent);
            const std::optional<std::int64_t> r = counter(*c.last, col.received);
            if (!s || !r)
            {
                sent_total.reset();
                received_total.reset();
            }
            else
            {
                *sent_total += *s;
                *received_total += *r;
            }
        }
    }
    const bool has = found && all_complete;
    const std::optional<std::int64_t> sent = has && c.last ? sent_total : std::nullopt;
    const std::optional<std::int64_t> received = has && c.last ? received_total : std::nullopt;
    out.not_counted = c.restarted                              ? TrafficNotCounted::Restarted
                      : !c.hello                               ? TrafficNotCounted::NoControlLink
                      : !c.schema.virtual_time || c.off_time   ? TrafficNotCounted::RealTime
                      : !has                                   ? TrafficNotCounted::NoCounters
                      : any_mapped                             ? TrafficNotCounted::Mapped
                      : !c.last || !sent || !received          ? TrafficNotCounted::NoSample
                                                               : TrafficNotCounted::None;
    if (out.counted())
    {
        out.at = c.last->time;
        out.frames_sent = sent;
        out.frames_received = received;
    }
    return out;
}

} // namespace

RunTraffic count_traffic(const TrafficPlan& plan, const std::vector<TrafficSeen>& seen, std::int64_t end_ms)
{
    RunTraffic out;
    out.before_ms = end_ms;
    // --describe says where a participant is. Without it, the J1939 counters of its control agent
    // say where it is, and nothing says where it is not: it may use any other network in a way
    // that has no counters.
    const auto has_counters = [](const TrafficSeen& c, const std::string& network) {
        return c.hello && std::any_of(c.schema.counters.begin(), c.schema.counters.end(),
                                      [&network](const TrafficColumns& n) { return n.network == network; });
    };
    for (std::size_t i = 0; i < plan.participants.size(); ++i)
    {
        const TrafficPlan::Participant& p = plan.participants[i];
        const TrafficSeen& c = seen[i];
        const bool placed = std::any_of(plan.buses.begin(), plan.buses.end(),
                                        [&](const TrafficPlan::Network& n) { return has_counters(c, n.name); });
        if (p.in_run && !p.described && !placed)
        {
            out.unplaced.push_back({p.name, c.hello ? TrafficUnplacedReason::NoCounters : TrafficUnplacedReason::NoControlLink});
        }
    }
    for (const TrafficPlan::Network& network : plan.buses)
    {
        TrafficNetwork counted{network.name, network.kind, {}, {}};
        for (std::size_t i = 0; i < plan.participants.size(); ++i)
        {
            const TrafficPlan::Participant& p = plan.participants[i];
            const TrafficSeen& c = seen[i];
            if (!p.in_run)
            {
                continue;
            }
            if (p.described ? std::find(p.on.begin(), p.on.end(), network.name) != p.on.end() : has_counters(c, network.name))
            {
                counted.participants.push_back(row(p.name, c, network.name));
            }
            else if (!p.described)
            {
                counted.unplaced.push_back(
                    {p.name, c.hello ? TrafficUnplacedReason::NoCounters : TrafficUnplacedReason::NoControlLink});
            }
        }
        // Also one that nobody is known to be on: it is in the file, and frames may go over it.
        out.per_network.push_back(std::move(counted));
    }
    return out;
}

} // namespace detail

} // namespace vehicle_sil::runner
