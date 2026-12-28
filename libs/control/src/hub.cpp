// SPDX-License-Identifier: MIT
#include "vehicle_sil/control/hub.hpp"

#include "diagnostics.hpp"
#include "vehicle_sil/trace/trace.hpp"

#include <algorithm>
#include <stdexcept>
#include <string_view>
#include <unordered_map>
#include <utility>

namespace vehicle_sil::control {

bool is_final(TargetStatus status) noexcept
{
    return status != TargetStatus::Sent && status != TargetStatus::Queued && status != TargetStatus::Disconnected;
}

bool OperationResult::done() const noexcept
{
    return std::all_of(targets.begin(), targets.end(), [](const TargetResult& t) { return is_final(t.status); });
}

// ---- Subscription --------------------------------------------------------------------------

bool Subscription::wants(const std::string& peer) const
{
    return options_.peers.empty() || std::find(options_.peers.begin(), options_.peers.end(), peer) != options_.peers.end();
}

bool Subscription::wants(const OperationResult& op) const
{
    const auto& excluded = options_.operation_clients_excluded;
    return options_.operations && std::find(excluded.begin(), excluded.end(), op.request.client) == excluded.end()
           && std::any_of(op.targets.begin(), op.targets.end(), [&](const TargetResult& t) { return wants(t.peer); });
}

void Subscription::put_peer(const PeerInfo& info, bool removed)
{
    {
        const std::lock_guard lock(mutex_);
        if (closed_)
        {
            return;
        }
        peers_[info.participant] = PeerUpdate{info, removed};
        if (removed)
        {
            values_.erase(info.participant);
            availability_.erase(info.participant);
        }
    }
    cv_.notify_all();
}

void Subscription::put_operation(const OperationResult& op)
{
    {
        const std::lock_guard lock(mutex_);
        if (closed_)
        {
            return;
        }
        auto& entry = operations_[op.seq];
        if (entry.first != 0)
        {
            change_index_.erase(entry.first);
        }
        entry = {++change_order_, op};
        change_index_.emplace(entry.first, op.seq);
        if (operations_.size() > options_.capacity)
        {
            // Drop the operation that changed longest ago (not the one that just changed).
            const auto oldest = change_index_.begin();
            operations_.erase(oldest->second);
            change_index_.erase(oldest);
            ++dropped_;
        }
    }
    cv_.notify_all();
}

void Subscription::put_event(EventUpdate update)
{
    {
        const std::lock_guard lock(mutex_);
        if (closed_)
        {
            return;
        }
        if (events_.size() >= options_.capacity)
        {
            events_.pop_front();
            ++dropped_;
        }
        events_.push_back(std::move(update));
    }
    cv_.notify_all();
}

void Subscription::put_values(const std::string& peer, const std::string& incarnation, std::shared_ptr<const Snapshot> snapshot)
{
    {
        const std::lock_guard lock(mutex_);
        if (closed_)
        {
            return;
        }
        values_[peer] = ValuesUpdate{peer, incarnation, std::move(snapshot)};
    }
    cv_.notify_all();
}

void Subscription::drop_values(const std::string& peer)
{
    const std::lock_guard lock(mutex_);
    values_.erase(peer);
}

void Subscription::put_availability(const std::string& peer, std::optional<AvailabilityUpdate> update)
{
    {
        const std::lock_guard lock(mutex_);
        if (closed_)
        {
            return;
        }
        if (!update)
        {
            availability_.erase(peer);
            return;
        }
        availability_.insert_or_assign(peer, std::move(*update));
    }
    cv_.notify_all();
}

void Subscription::put_start_catalog(std::shared_ptr<const StartCatalog> catalog)
{
    {
        const std::lock_guard lock(mutex_);
        if (closed_ || !catalog)
        {
            return;
        }
        pending_start_catalog_ = std::move(catalog);
    }
    cv_.notify_all();
}

std::vector<Update> Subscription::poll(std::size_t max, std::chrono::milliseconds timeout)
{
    std::unique_lock lock(mutex_);
    cv_.wait_for(lock, timeout, [&] {
        return closed_ || !peers_.empty() || pending_start_catalog_ != nullptr || !availability_.empty()
               || !operations_.empty() || !events_.empty() || !values_.empty();
    });
    const auto room = [&](const std::vector<Update>& out) { return max == 0 || out.size() < max; };
    std::vector<Update> out;
    // Order preceding PeerInfo updates before StartCatalogUpdate when they fit, while reserving
    // one slot for pending_start_catalog_ when max > 0 so continuous churn of unrelated peers can
    // never starve StartCatalog delivery.
    const std::size_t peer_limit = pending_start_catalog_ != nullptr && max > 0 ? max - 1 : max;
    while (!peers_.empty() && (max == 0 || out.size() < peer_limit))
    {
        auto node = peers_.extract(peers_.begin());
        out.emplace_back(std::move(node.mapped()));
    }
    if (pending_start_catalog_ != nullptr && room(out))
    {
        out.emplace_back(StartCatalogUpdate{std::move(pending_start_catalog_)});
    }
    // Behind the peers: the PeerUpdate of a new incarnation is read before its states.
    while (!availability_.empty() && room(out))
    {
        auto node = availability_.extract(availability_.begin());
        out.emplace_back(std::move(node.mapped()));
    }
    while (!operations_.empty() && room(out))
    {
        auto node = operations_.extract(operations_.begin());
        change_index_.erase(node.mapped().first);
        out.emplace_back(OperationUpdate{std::move(node.mapped().second)});
    }
    while (!events_.empty() && room(out))
    {
        out.emplace_back(std::move(events_.front()));
        events_.pop_front();
    }
    while (!values_.empty() && room(out))
    {
        auto node = values_.extract(values_.begin());
        out.emplace_back(std::move(node.mapped()));
    }
    return out;
}

std::uint64_t Subscription::dropped() const
{
    const std::lock_guard lock(mutex_);
    return dropped_;
}

void Subscription::close()
{
    {
        const std::lock_guard lock(mutex_);
        closed_ = true;
        peers_.clear();
        pending_start_catalog_.reset();
        operations_.clear();
        change_index_.clear();
        events_.clear();
        values_.clear();
        availability_.clear();
    }
    cv_.notify_all();
}

bool Subscription::closed() const
{
    const std::lock_guard lock(mutex_);
    return closed_;
}

// ---- Hub -----------------------------------------------------------------------------------

namespace {

std::uint64_t default_first_seq()
{
    const auto us = std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::system_clock::now().time_since_epoch());
    return static_cast<std::uint64_t>(std::max<std::int64_t>(1, us.count()));
}

std::string join_peer_names(const std::vector<std::string>& names)
{
    constexpr std::size_t kMaxShown = 16;
    const std::size_t shown = std::min(names.size(), kMaxShown);
    std::string out;
    for (std::size_t i = 0; i < shown; ++i)
    {
        if (i > 0)
        {
            out += ", ";
        }
        out += names[i];
    }
    if (names.size() > kMaxShown)
    {
        out += ", ... (" + std::to_string(names.size() - kMaxShown) + " more)";
    }
    return out;
}

bool check_expected_connection(const std::string& peer, ConnectionId current,
                               const std::map<std::string, ConnectionId>& expected, std::string& why)
{
    const auto it = expected.find(peer);
    if (it == expected.end())
    {
        why = "peer '" + peer + "' has no expected connection";
        return false;
    }
    if (it->second == 0)
    {
        why = "peer '" + peer + "' has invalid expected connection 0";
        return false;
    }
    if (it->second != current)
    {
        why = "peer '" + peer + "' connection changed (expected " + std::to_string(it->second)
              + ", current " + std::to_string(current) + ")";
        return false;
    }
    return true;
}

bool check_expected_target(const std::string& peer, const std::string& current_incarnation, ConnectionId current,
                           const std::map<std::string, PeerTarget>& expected, std::string& why)
{
    const auto it = expected.find(peer);
    if (it == expected.end())
    {
        why = "peer '" + peer + "' has no expected target";
        return false;
    }
    if (it->second.connection_id == 0)
    {
        why = "peer '" + peer + "' has invalid expected connection 0";
        return false;
    }
    if (it->second.incarnation.empty())
    {
        why = "peer '" + peer + "' has empty expected incarnation";
        return false;
    }
    if (it->second.incarnation != current_incarnation)
    {
        why = "peer '" + peer + "' incarnation changed (expected '" + it->second.incarnation
              + "', current '" + current_incarnation + "')";
        return false;
    }
    if (it->second.connection_id != current)
    {
        why = "peer '" + peer + "' connection changed (expected " + std::to_string(it->second.connection_id)
              + ", current " + std::to_string(current) + ")";
        return false;
    }
    return true;
}

SettleState classify_settle_state(bool connected, bool virtual_time, SimDuration step, SimDuration sample_period,
                                  const Snapshot* live_snapshot, const std::optional<SimTime>& first_step,
                                  FirstStepOrigin first_step_origin, SimTime now) noexcept
{
    if (!connected || !virtual_time || step <= SimDuration::zero() || to_ns(now) < 0)
    {
        return SettleState::Settled;
    }
    if (live_snapshot != nullptr && live_snapshot->time >= now)
    {
        return SettleState::Settled;
    }
    if (first_step.has_value())
    {
        return schedules_sample_at(now, step, sample_period, *first_step) ? SettleState::Waiting : SettleState::Settled;
    }
    if (first_step_origin == FirstStepOrigin::Unknown)
    {
        return SettleState::Undetermined;
    }
    return schedules_sample_at(now, step, sample_period) ? SettleState::Waiting : SettleState::Settled;
}

} // namespace

Hub::Hub(HubOptions options) : options_(options), next_seq_(options.first_seq.value_or(default_first_seq()))
{
    if (options_.max_operations == 0)
    {
        throw std::invalid_argument("HubOptions max_operations must be > 0");
    }
}

OperationResult Hub::view(const Operation& op)
{
    OperationResult result;
    result.seq = op.seq;
    result.request = op.request;
    for (const auto& t : op.targets)
    {
        result.targets.push_back(t.result);
    }
    return result;
}

const Hub::Connection* Hub::connection(ConnectionId id) const
{
    const auto it = connections_.find(id);
    return it == connections_.end() ? nullptr : &it->second;
}

void Hub::for_subscribers(const std::string& peer, const std::function<void(Subscription&)>& fn)
{
    for (auto it = subscriptions_.begin(); it != subscriptions_.end();)
    {
        auto sub = it->lock();
        if (!sub || sub->closed())
        {
            it = subscriptions_.erase(it);
            continue;
        }
        if (sub->wants(peer))
        {
            fn(*sub);
        }
        ++it;
    }
}

void Hub::announce_peer(const PeerEntry& entry)
{
    for_subscribers(entry.info.participant, [&](Subscription& s) { s.put_peer(entry.info); });
}

void Hub::announce_availability(const PeerEntry& entry)
{
    for_subscribers(entry.info.participant, [&](Subscription& s) {
        if (s.options_.availability)
        {
            s.put_availability(entry.info.participant,
                               entry.reports_availability
                                   ? std::optional(AvailabilityUpdate{entry.info.participant, entry.info.incarnation, entry.availability})
                                   : std::nullopt);
        }
    });
}

void Hub::target_changed(Operation& op)
{
    // Status-derived counts (Applied, Late, Busy, Invalid::applied_writes, non-final/Unknown) are
    // normalized here where every status change passes. Agent-reported counts (Rejected, Cancelled)
    // and validation-reported positions (Invalid::failed_write) are settled at transition time and
    // preserved across later target_changed() calls when sibling targets update.
    for (Target& t : op.targets)
    {
        switch (t.result.status)
        {
        case TargetStatus::Applied:
            t.result.applied_writes = t.writes;
            t.result.failed_write.reset();
            break;
        case TargetStatus::Late:
        case TargetStatus::Busy:
            t.result.applied_writes = 0;
            t.result.failed_write.reset();
            break;
        case TargetStatus::Invalid:
            t.result.applied_writes = 0;
            break;
        case TargetStatus::Rejected:
        case TargetStatus::Cancelled:
            break;
        case TargetStatus::Sent:
        case TargetStatus::Queued:
        case TargetStatus::Disconnected:
        case TargetStatus::Unknown:
            t.result.applied_writes.reset();
            t.result.failed_write.reset();
            break;
        }
    }
    changed_.notify_all();
    const auto result = view(op);
    for (auto it = subscriptions_.begin(); it != subscriptions_.end();)
    {
        auto sub = it->lock();
        if (!sub || sub->closed())
        {
            it = subscriptions_.erase(it);
            continue;
        }
        if (sub->wants(result))
        {
            sub->put_operation(result);
        }
        ++it;
    }
    if (!op.finished && result.done())
    {
        op.finished = true;
        open_.erase(op.seq);
        finished_.push_back(op.seq);
    }
}

void Hub::forget_finished()
{
    while (finished_.size() > options_.max_operations)
    {
        operations_.erase(finished_.front());
        finished_.pop_front();
    }
}

Hub::Target* Hub::find_target(const std::string& participant, const std::string& incarnation, std::uint64_t seq)
{
    auto op = operations_.find(seq);
    if (op == operations_.end())
    {
        return nullptr;
    }
    for (auto& t : op->second.targets)
    {
        if (t.result.peer == participant && t.incarnation == incarnation)
        {
            return &t;
        }
    }
    return nullptr;
}

std::size_t Hub::open_targets(const std::string& participant) const
{
    std::size_t n = 0;
    for (const auto seq : open_)
    {
        const auto& op = operations_.at(seq);
        if (op.finished) // never true while open_ holds exactly the unfinished ones; keeps the predicate as it was
        {
            continue;
        }
        for (const auto& t : op.targets)
        {
            n += t.result.peer == participant && !is_final(t.result.status) ? 1 : 0;
        }
    }
    return n;
}

void Hub::settle_open(const std::string& participant, const std::string& incarnation, TargetStatus from,
                      TargetStatus status, const std::string& reason)
{
    // `from` selects the targets: Sent (not yet queued), Queued and Disconnected, or Unknown for
    // "every open one".
    for (auto& [seq, op] : operations_)
    {
        if (op.finished)
        {
            continue;
        }
        bool changed = false;
        for (auto& t : op.targets)
        {
            if (t.result.peer != participant || t.incarnation != incarnation || is_final(t.result.status))
            {
                continue;
            }
            if (from != TargetStatus::Unknown && t.result.status != from)
            {
                continue;
            }
            t.result.status = status;
            t.result.reason = reason;
            changed = true;
        }
        if (changed)
        {
            target_changed(op);
        }
    }
}

void Hub::drop_outbox(PeerEntry& entry, const std::string& reason)
{
    // Not handed to the link yet: never sent.
    for (const auto seq : std::exchange(entry.outbox, {}))
    {
        if (auto* t = find_target(entry.info.participant, entry.info.incarnation, seq);
            t != nullptr && t->result.status == TargetStatus::Sent)
        {
            t->result.status = TargetStatus::Invalid;
            t->result.reason = reason;
            target_changed(operations_.at(seq));
        }
    }
}

void Hub::drop_mismatched_bound_outbox(PeerEntry& entry, ConnectionId live_connection, const std::string& reason)
{
    std::deque<std::uint64_t> kept;
    for (const auto seq : std::exchange(entry.outbox, {}))
    {
        if (auto* t = find_target(entry.info.participant, entry.info.incarnation, seq);
            t != nullptr && t->result.status == TargetStatus::Sent && t->bound_connection != 0
            && t->bound_connection != live_connection)
        {
            t->result.status = TargetStatus::Invalid;
            t->result.reason = reason;
            target_changed(operations_.at(seq));
            continue;
        }
        kept.push_back(seq);
    }
    entry.outbox = std::move(kept);
}

ConnectionId Hub::agent_connected(PeerHello hello, std::shared_ptr<AgentLink> link)
{
    if (hello.participant.empty() || !link || hello.max_pending == 0)
    {
        throw std::invalid_argument("Hub: an agent needs a participant name, a link and max_pending > 0");
    }
    if (hello.open_seqs)
    {
        std::sort(hello.open_seqs->begin(), hello.open_seqs->end()); // looked up under the lock
    }
    // The seen schema is made outside the lock (its cost grows with the hello, which comes from
    // outside); a map set meanwhile applies from the next connection.
    std::shared_ptr<const MappedSchema> mapped;
    {
        VariableMap map;
        {
            const std::lock_guard maps(mutex_);
            if (const auto found = variable_maps_.find(hello.participant); found != variable_maps_.end())
            {
                map = found->second;
            }
        }
        if (!map.empty())
        {
            mapped = std::make_shared<const MappedSchema>(MappedSchema::make(hello.schema, map));
        }
    }
    // Pre-build both the seen schema and its shared pointer outside the lock so no schema copy
    // or allocation happens while holding `mutex_`.
    std::vector<VariableInfo> seen_schema = mapped ? mapped->schema() : std::move(hello.schema);
    SchemaPtr schema_ptr = std::make_shared<const std::vector<VariableInfo>>(seen_schema);
    std::shared_ptr<AgentLink> old_link; // released after the lock: its destructor may wait for a thread that calls the hub
    std::unique_lock lock(mutex_);
    const auto id = next_connection_++;
    const bool has_map_problems = mapped && !mapped->problems().empty();
    connections_[id] = Connection{hello.participant, hello.incarnation, has_map_problems};
    auto [it, inserted] = peers_.try_emplace(hello.participant);
    auto& entry = it->second;
    const bool new_entry_incarnation = inserted || entry.info.incarnation != hello.incarnation;
    bool is_new_generation = new_entry_incarnation;
    std::uint64_t peer_generation = 0;
    FirstStepOrigin first_step_origin = FirstStepOrigin::Zero;
    if (const auto history = incarnation_history_.find(hello.participant); history != incarnation_history_.end())
    {
        if (history->second.generation == 0 || history->second.last_incarnation != hello.incarnation)
        {
            ++history->second.generation;
            history->second.last_incarnation = hello.incarnation;
            history->second.first_step_origin =
                (history->second.unknown_origin_after_generation.has_value()
                 && history->second.generation > *history->second.unknown_origin_after_generation)
                    ? FirstStepOrigin::Unknown
                    : FirstStepOrigin::Zero;
            is_new_generation = true;
        }
        else
        {
            is_new_generation = false;
        }
        peer_generation = history->second.generation;
        first_step_origin = history->second.first_step_origin;
    }
    else
    {
        peer_generation = new_entry_incarnation ? (entry.info.generation + 1) : entry.info.generation;
    }
    if (!inserted && entry.info.incarnation != hello.incarnation)
    {
        const bool was_connected = entry.info.connected;
        drop_outbox(entry, "the peer restarted before the command was sent");
        settle_open(hello.participant, entry.info.incarnation, TargetStatus::Unknown, TargetStatus::Unknown,
                    "the peer restarted");
        entry.latest.reset();
        entry.has_live_sample = false;
        entry.info.first_step.reset();
        entry.availability_time.reset();
        entry.has_live_availability = false;
        entry.last_availability_time.reset();
        entry.availability_since.clear();
        for_subscribers(hello.participant, [&](Subscription& s) { s.drop_values(hello.participant); });
        if (was_connected && disconnect_tap_)
        {
            disconnect_tap_(entry.info.participant, entry.info.incarnation);
        }
    }
    else if (!inserted)
    {
        drop_mismatched_bound_outbox(entry, id, "the peer reconnected before the bound command was sent");
        entry.has_live_sample = false;
        entry.has_live_availability = false;
        entry.last_availability_time.reset();
        entry.availability_since.clear();
        for_subscribers(hello.participant, [&](Subscription& s) { s.drop_values(hello.participant); });
        if (reconnect_tap_)
        {
            reconnect_tap_(hello.participant, hello.incarnation);
        }
        if (hello.open_seqs)
        {
            // The same process again: what it no longer holds will not report a result.
            const auto& open = *hello.open_seqs;
            for (auto& [seq, op] : operations_)
            {
                if (op.finished)
                {
                    continue;
                }
                bool changed = false;
                for (auto& t : op.targets)
                {
                    if (t.result.peer != hello.participant || t.incarnation != hello.incarnation || is_final(t.result.status)
                        || t.handed_to == 0)
                    {
                        continue;
                    }
                    if (!std::binary_search(open.begin(), open.end(), seq))
                    {
                        t.result.status = TargetStatus::Unknown;
                        t.result.reason = "the agent no longer holds it after the reconnect";
                    }
                    else
                    {
                        // The agent holds it: queued, and now on the new connection (the end of the
                        // old one does not touch it).
                        t.result.status = TargetStatus::Queued;
                        t.result.reason.clear();
                        t.handed_to = id;
                    }
                    changed = true;
                }
                if (changed)
                {
                    target_changed(op);
                }
            }
        }
    }
    if (inserted)
    {
        // Unique across the hub: an entry made again after forget_peer() is told apart from the
        // old one by a sender that was in send() meanwhile. A restart keeps the entry (and its
        // sender, which goes on with the new link).
        entry.generation = id;
    }
    old_link = std::exchange(entry.link, std::move(link));
    entry.info.participant = hello.participant;
    entry.info.incarnation = std::move(hello.incarnation);
    entry.info.generation = peer_generation;
    entry.info.schema = std::move(seen_schema);
    entry.schema_ptr = std::move(schema_ptr);
    entry.info.sources = mapped ? mapped->sources() : std::vector<std::string>{};
    entry.info.map_problems.clear();
    if (mapped)
    {
        for (const MapProblem& problem : mapped->problems())
        {
            entry.info.map_problems.push_back(problem.message);
        }
    }
    entry.mapped = std::move(mapped);
    entry.info.connected = true;
    entry.info.virtual_time = hello.virtual_time;
    entry.info.step = hello.step;
    entry.info.sample_period = hello.sample_period;
    entry.info.connection_id = id;
    entry.info.first_step_origin = first_step_origin;
    entry.connection = id;
    entry.max_pending = hello.max_pending;
    entry.has_live_availability = false;
    entry.last_availability_time.reset();
    entry.availability_since.assign(entry.info.schema.size(), std::nullopt);
    announce_peer(entry);
    if (is_new_generation && lifecycle_tap_)
    {
        lifecycle_tap_(PeerLifecycleEvent{
            PeerLifecycleKind::Connected,
            entry.info.participant,
            entry.info.incarnation,
            entry.info.generation,
            entry.info.first_step,
            entry.info.first_step_origin,
            entry.schema_ptr,
        });
    }
    else if (inserted && !is_new_generation && reconnect_tap_)
    {
        reconnect_tap_(entry.info.participant, entry.info.incarnation);
    }
    if (new_entry_incarnation || entry.availability.size() != entry.info.schema.size())
    {
        // Another process: its variables have the states their declarations give, whatever the
        // one before said, and what a subscription still holds of that one is replaced.
        entry.availability.resize(entry.info.schema.size());
        entry.reports_availability = false;
        for (std::size_t i = 0; i < entry.info.schema.size(); ++i)
        {
            entry.availability[i] = entry.info.schema[i].availability.value_or(Availability::Active);
            entry.reports_availability = entry.reports_availability || entry.info.schema[i].availability.has_value();
        }
        entry.availability_version = 0;
        entry.availability_time.reset();
        announce_availability(entry);
    }
    values_changed_.notify_all();
    lock.unlock();
    if (old_link)
    {
        try
        {
            old_link->close(); // the replaced connection: let its agent see the end
        }
        catch (const std::exception&)
        {
            // Best effort: the new connection is in place either way.
        }
    }
    old_link.reset();
    return id;
}

void Hub::disconnect_locked(ConnectionId id, std::shared_ptr<AgentLink>& old_link)
{
    const auto* c = connection(id);
    if (c == nullptr)
    {
        return;
    }
    const Connection conn = *c;
    connections_.erase(id);
    // Handed to this connection and not queued: it may or may not have reached the agent. This
    // also holds for a connection that was replaced already.
    for (auto& [seq, op] : operations_)
    {
        if (op.finished)
        {
            continue;
        }
        bool changed = false;
        for (auto& t : op.targets)
        {
            if (t.handed_to == id && t.result.status == TargetStatus::Sent)
            {
                t.result.status = TargetStatus::Unknown;
                t.result.reason = "the link was lost before the agent queued it";
                changed = true;
            }
        }
        if (changed)
        {
            target_changed(op);
        }
    }
    auto it = peers_.find(conn.participant);
    if (it != peers_.end() && it->second.connection == id)
    {
        auto& entry = it->second;
        const bool was_connected = entry.info.connected;
        entry.info.connected = false;
        entry.connection = 0;
        entry.has_live_availability = false;
        entry.last_availability_time.reset();
        entry.availability_since.assign(entry.info.schema.size(), std::nullopt);
        old_link = std::move(entry.link);
        drop_outbox(entry, "the link was lost before the command was sent");
        settle_open(conn.participant, conn.incarnation, TargetStatus::Queued, TargetStatus::Disconnected,
                    "the link was lost; the agent may still report the result");
        for_subscribers(conn.participant, [&](Subscription& s) { s.drop_values(conn.participant); });
        announce_peer(entry);
        if (was_connected && disconnect_tap_)
        {
            disconnect_tap_(entry.info.participant, entry.info.incarnation);
        }
        values_changed_.notify_all();
    }
}

void Hub::agent_disconnected(ConnectionId id)
{
    std::shared_ptr<AgentLink> old_link;
    {
        const std::lock_guard lock(mutex_);
        disconnect_locked(id, old_link);
        forget_finished();
    }
    old_link.reset();
}

void Hub::mark_run_ending()
{
    const std::lock_guard lock(mutex_);
    if (run_ending_.load(std::memory_order_relaxed))
    {
        return;
    }
    for (auto& [name, entry] : peers_)
    {
        auto& end = entry.run_end;
        end = {};
        end.known = true;
        end.connected = entry.info.connected;
        end.incarnation = entry.info.incarnation;
        end.virtual_time = entry.info.virtual_time;
        end.step = entry.info.step;
        end.sample_period = entry.info.sample_period;
        if (entry.info.connected)
        {
            end.connection = entry.connection;
            end.snapshot = entry.has_live_sample ? entry.latest : nullptr;
            end.first_step = entry.info.first_step;
            end.first_step_origin = entry.info.first_step_origin;
            if (entry.reports_availability)
            {
                end.availability = entry.availability;
                end.availability_time = entry.availability_time;
            }
        }
    }
    run_ending_.store(true, std::memory_order_release);
}

void Hub::agent_ended(ConnectionId id, const std::string& reason, bool clean)
{
    std::shared_ptr<AgentLink> old_link;
    {
        const std::lock_guard lock(mutex_);
        const auto* c = connection(id);
        if (c == nullptr)
        {
            return;
        }
        const Connection conn = *c;
        if (!clean)
        {
            const auto it = peers_.find(conn.participant);
            if (it != peers_.end() && it->second.run_end.connection == id)
            {
                it->second.run_end.connected = false;
                it->second.run_end.snapshot.reset();
                it->second.run_end.first_step.reset();
                it->second.run_end.first_step_origin = FirstStepOrigin::Zero;
                it->second.run_end.availability.clear();
                it->second.run_end.availability_time.reset();
            }
        }
        disconnect_locked(id, old_link);
        // Not if the same incarnation is connected (again, or by another connection all along), and
        // a new incarnation has settled the old one's commands itself.
        const auto it = peers_.find(conn.participant);
        if (it != peers_.end() && it->second.info.incarnation == conn.incarnation && !it->second.info.connected)
        {
            settle_open(conn.participant, conn.incarnation, TargetStatus::Unknown, TargetStatus::Unknown, reason);
        }
        forget_finished();
    }
    old_link.reset();
}

void Hub::set_variable_map(const std::string& participant, VariableMap map)
{
    const std::lock_guard lock(mutex_);
    if (map.empty())
    {
        variable_maps_.erase(participant);
    }
    else
    {
        variable_maps_[participant] = std::move(map);
    }
}

void Hub::retain_incarnation_history(std::string participant)
{
    if (participant.empty())
    {
        return;
    }
    const std::lock_guard lock(mutex_);
    incarnation_history_.try_emplace(std::move(participant));
}

bool Hub::expect_late_join(std::string_view participant)
{
    const std::lock_guard lock(mutex_);
    const auto it = incarnation_history_.find(participant);
    if (it == incarnation_history_.end())
    {
        return false;
    }
    if (!it->second.unknown_origin_after_generation.has_value())
    {
        it->second.unknown_origin_after_generation = it->second.generation;
    }
    return true;
}

std::string Hub::reason_as_seen(const std::string& participant, const std::string& reason) const
{
    const auto it = peers_.find(participant);
    return it != peers_.end() && it->second.mapped ? it->second.mapped->reason_to_seen(reason) : reason;
}

void Hub::agent_submitted(ConnectionId id, std::uint64_t seq, const SubmitResult& result)
{
    const std::lock_guard lock(mutex_);
    const auto* c = connection(id);
    if (c == nullptr)
    {
        return;
    }
    auto* t = find_target(c->participant, c->incarnation, seq);
    if (t == nullptr || t->result.status != TargetStatus::Sent)
    {
        return;
    }
    switch (result.status)
    {
    case SubmitStatus::Queued:
        t->result.status = TargetStatus::Queued;
        break;
    case SubmitStatus::Busy:
        t->result.status = TargetStatus::Busy;
        break;
    case SubmitStatus::Invalid:
        t->result.status = TargetStatus::Invalid;
        // The write it is about: what the agent says (not a position the command does not have).
        t->result.failed_write =
            result.failed_write && *result.failed_write < t->writes ? result.failed_write : std::nullopt;
        break;
    }
    t->result.reason = reason_as_seen(c->participant, result.reason);
    target_changed(operations_.at(seq));
    forget_finished();
}

void Hub::agent_result(ConnectionId id, const CommandResult& result)
{
    const std::lock_guard lock(mutex_);
    const auto* c = connection(id);
    if (c == nullptr)
    {
        return;
    }
    auto* t = find_target(c->participant, c->incarnation, result.seq);
    if (t == nullptr || is_final(t->result.status))
    {
        return;
    }
    switch (result.status)
    {
    case CommandStatus::Applied:
        t->result.status = TargetStatus::Applied;
        break;
    case CommandStatus::Late:
        t->result.status = TargetStatus::Late;
        break;
    case CommandStatus::Rejected:
    case CommandStatus::Cancelled:
    {
        const bool is_rejected = result.status == CommandStatus::Rejected;
        t->result.status = is_rejected ? TargetStatus::Rejected : TargetStatus::Cancelled;
        t->result.applied_writes.reset();
        t->result.failed_write.reset();
        if (result.applied_writes)
        {
            // Neither Rejected nor Cancelled applied all n writes, so a count >= n is not believed.
            if (const std::uint32_t applied = *result.applied_writes; applied < t->writes)
            {
                t->result.applied_writes = applied;
                // Only Rejected identifies a failing write; a parameter after the first step in a
                // multi-write command has applied == 0 with no setter called, so failed_write stays empty.
                if (is_rejected && !(applied == 0 && t->writes_parameter && t->writes > 1))
                {
                    t->result.failed_write = applied;
                }
            }
        }
        else if (is_rejected && t->writes == 1)
        {
            t->result.applied_writes = 0;
            t->result.failed_write = 0;
        }
        break;
    }
    }
    t->result.applied_at = result.applied_at;
    t->result.late = result.late;
    t->result.reason = reason_as_seen(c->participant, result.reason);
    target_changed(operations_.at(result.seq));
    forget_finished();
}

void Hub::agent_values(ConnectionId id, Snapshot snapshot)
{
    const std::lock_guard lock(mutex_);
    const auto* c = connection(id);
    if (c == nullptr)
    {
        return;
    }
    auto it = peers_.find(c->participant);
    if (it == peers_.end() || it->second.connection != id)
    {
        return;
    }
    auto& entry = it->second;
    if (snapshot.values.size() != entry.info.schema.size()
        || (entry.latest && snapshot.sequence <= entry.latest->sequence))
    {
        return; // not for this schema, or not newer
    }
    if (entry.mapped)
    {
        entry.mapped->to_seen(snapshot); // before anyone sees it: every reader shares this one sample
    }
    entry.latest = std::make_shared<const Snapshot>(std::move(snapshot));
    entry.has_live_sample = true;
    const bool first_step_latched = !entry.info.first_step.has_value() && entry.latest->sequence == 1;
    if (first_step_latched)
    {
        entry.info.first_step = entry.latest->time;
    }
    if (run_ending_.load(std::memory_order_relaxed) && entry.run_end.connected && entry.run_end.connection == id)
    {
        entry.run_end.snapshot = entry.latest;
        if (!entry.run_end.first_step.has_value() && entry.info.first_step.has_value())
        {
            entry.run_end.first_step = entry.info.first_step;
        }
    }
    values_changed_.notify_all();
    if (first_step_latched)
    {
        announce_peer(entry);
    }
    if (first_step_latched && lifecycle_tap_)
    {
        lifecycle_tap_(PeerLifecycleEvent{
            PeerLifecycleKind::FirstStep,
            entry.info.participant,
            entry.info.incarnation,
            entry.info.generation,
            entry.info.first_step,
            entry.info.first_step_origin,
            entry.schema_ptr,
        });
    }
    if (values_tap_)
    {
        values_tap_(entry.info.participant, entry.info.incarnation, entry.latest);
    }
    for_subscribers(c->participant, [&](Subscription& s) {
        if (s.options_.values)
        {
            s.put_values(entry.info.participant, entry.info.incarnation, entry.latest);
        }
    });
}

void Hub::agent_availability(ConnectionId id, SimTime time, std::uint64_t version, std::vector<Availability> states)
{
    const std::lock_guard lock(mutex_);
    const auto* c = connection(id);
    if (c == nullptr)
    {
        return;
    }
    auto it = peers_.find(c->participant);
    if (it == peers_.end() || it->second.connection != id)
    {
        return;
    }
    auto& entry = it->second;
    if (!entry.reports_availability || states.size() != entry.info.schema.size() || version < entry.availability_version)
    {
        return; // not for this schema, or older than what is known
    }
    if (entry.last_availability_time &&
        (time < *entry.last_availability_time ||
         (time == *entry.last_availability_time && version == entry.availability_version)))
    {
        return; // non-monotonic step time, or duplicate (time, version)
    }
    if (entry.availability_since.size() != entry.info.schema.size())
    {
        entry.availability_since.assign(entry.info.schema.size(), std::nullopt);
    }
    const bool was_live = entry.has_live_availability;
    for (std::size_t i = 0; i < entry.info.schema.size(); ++i)
    {
        if (entry.info.schema[i].availability.has_value())
        {
            if (!was_live || states[i] != entry.availability[i])
            {
                entry.availability_since[i] = time;
            }
        }
        else
        {
            entry.availability_since[i].reset();
        }
    }
    entry.availability_version = version;
    entry.availability_time = time;
    entry.has_live_availability = true;
    entry.last_availability_time = time;
    const bool changed = states != entry.availability;
    if (availability_tap_)
    {
        if (changed)
        {
            entry.availability = states;
        }
        auto snapshot = std::make_shared<const AvailabilitySnapshot>(
            AvailabilitySnapshot{time, version, std::move(states), entry.availability_since});
        availability_tap_(entry.info.participant, entry.info.incarnation, snapshot);
    }
    else if (changed)
    {
        entry.availability = std::move(states);
    }
    if (run_ending_.load(std::memory_order_relaxed) && entry.run_end.connected && entry.run_end.connection == id)
    {
        entry.run_end.availability = entry.availability;
        entry.run_end.availability_time = entry.availability_time;
    }
    if (!changed)
    {
        return; // said again (the agent repeats it for a hub that came late): nothing new for subscriptions
    }
    announce_availability(entry);
}

void Hub::set_values_tap(ValuesTap tap)
{
    const std::lock_guard lock(mutex_);
    values_tap_ = std::move(tap);
}

void Hub::set_availability_tap(AvailabilityTap tap)
{
    const std::lock_guard lock(mutex_);
    availability_tap_ = std::move(tap);
}

void Hub::set_events_tap(EventsTap tap)
{
    const std::lock_guard lock(mutex_);
    events_tap_ = std::move(tap);
}

void Hub::set_disconnect_tap(DisconnectTap tap)
{
    const std::lock_guard lock(mutex_);
    disconnect_tap_ = std::move(tap);
}

void Hub::set_reconnect_tap(ReconnectTap tap)
{
    const std::lock_guard lock(mutex_);
    reconnect_tap_ = std::move(tap);
}

std::vector<PeerLifecycleEvent> Hub::set_lifecycle_tap(LifecycleTap tap)
{
    std::vector<PeerLifecycleEvent> initial;
    const std::lock_guard lock(mutex_);
    lifecycle_tap_ = std::move(tap);
    if (lifecycle_tap_)
    {
        initial.reserve(peers_.size());
        for (const auto& [name, entry] : peers_)
        {
            if (entry.info.connected)
            {
                initial.push_back(PeerLifecycleEvent{
                    PeerLifecycleKind::Connected,
                    entry.info.participant,
                    entry.info.incarnation,
                    entry.info.generation,
                    entry.info.first_step,
                    entry.info.first_step_origin,
                    entry.schema_ptr,
                });
            }
        }
    }
    return initial;
}

void Hub::agent_events(ConnectionId id, const std::vector<Event>& events, std::uint64_t agent_dropped)
{
    const std::lock_guard lock(mutex_);
    const auto* c = connection(id);
    if (c == nullptr)
    {
        return;
    }
    auto it = peers_.find(c->participant);
    if (it == peers_.end() || it->second.connection != id)
    {
        return;
    }
    if (events_tap_ && (!events.empty() || agent_dropped > 0))
    {
        events_tap_(c->participant, c->incarnation, events, agent_dropped);
    }
    for_subscribers(c->participant, [&](Subscription& s) {
        if (s.options_.events)
        {
            for (const auto& e : events)
            {
                s.put_event(EventUpdate{c->participant, c->incarnation, e});
            }
        }
    });
}

bool Hub::connection_has_map_problems(ConnectionId id) const
{
    const std::lock_guard lock(mutex_);
    const auto* c = connection(id);
    return c != nullptr && c->has_map_problems;
}

bool Hub::publish_start_catalog(StartCatalog catalog)
{
    const std::lock_guard lock(mutex_);
    if (start_catalog_ != nullptr)
    {
        return false;
    }
    start_catalog_ = std::make_shared<const StartCatalog>(std::move(catalog));
    for (auto it = subscriptions_.begin(); it != subscriptions_.end();)
    {
        auto sub = it->lock();
        if (!sub || sub->closed())
        {
            it = subscriptions_.erase(it);
            continue;
        }
        if (sub->options_.start_catalog)
        {
            sub->put_start_catalog(start_catalog_);
        }
        ++it;
    }
    return true;
}

std::shared_ptr<const StartCatalog> Hub::start_catalog() const
{
    const std::lock_guard lock(mutex_);
    return start_catalog_;
}

std::vector<PeerInfo> Hub::peers() const
{
    const std::lock_guard lock(mutex_);
    std::vector<PeerInfo> out;
    for (const auto& [name, entry] : peers_)
    {
        out.push_back(entry.info);
    }
    return out;
}

std::shared_ptr<const Snapshot> Hub::latest(const std::string& peer) const
{
    const std::lock_guard lock(mutex_);
    const auto it = peers_.find(peer);
    return it == peers_.end() ? nullptr : it->second.latest;
}

std::vector<LatestValues> Hub::latest_of(const std::vector<std::string>& peers, bool include_ended) const
{
    std::vector<LatestValues> out;
    // The strings are made outside the lock where they can be: the transport's handler waits for it.
    out.reserve(peers.size());
    for (const auto& name : peers)
    {
        const bool again = std::any_of(out.begin(), out.end(), [&](const LatestValues& v) { return v.participant == name; });
        if (!again)
        {
            out.push_back(LatestValues{name, {}, nullptr});
        }
    }
    const std::lock_guard lock(mutex_);
    const bool is_ending = run_ending_.load(std::memory_order_relaxed);
    const bool use_run_end = include_ended && is_ending;
    if (peers.empty())
    {
        out.reserve(peers_.size());
        for (const auto& [name, entry] : peers_)
        {
            if (use_run_end)
            {
                if (!entry.run_end.known)
                {
                    continue;
                }
                const auto& end = entry.run_end;
                out.push_back(LatestValues{name, end.incarnation, end.connected ? end.snapshot : nullptr,
                                           end.virtual_time, entry.info.connected, end.step, end.sample_period,
                                           end.connected ? end.availability : std::vector<Availability>{},
                                           end.connected ? end.availability_time : std::optional<SimTime>{},
                                           end.connected, true, end.connection,
                                           end.connected ? end.first_step : std::optional<SimTime>{},
                                           end.connected ? end.first_step_origin : FirstStepOrigin::Zero});
                continue;
            }
            const bool valid = entry.info.connected;
            const auto live = valid && entry.has_live_sample ? entry.latest : nullptr;
            std::vector<Availability> availability;
            std::optional<SimTime> availability_time;
            if (valid && entry.reports_availability)
            {
                availability = entry.availability;
                availability_time = entry.availability_time;
            }
            out.push_back(LatestValues{name, entry.info.incarnation, live, entry.info.virtual_time, entry.info.connected,
                                       entry.info.step, entry.info.sample_period, std::move(availability), availability_time,
                                       entry.run_end.connected, is_ending, entry.info.connection_id,
                                       entry.info.first_step, entry.info.first_step_origin});
        }
        return out;
    }
    for (auto& values : out)
    {
        values.run_ending = is_ending;
        const auto it = peers_.find(values.participant);
        if (it == peers_.end())
        {
            continue;
        }
        const auto& entry = it->second;
        if (use_run_end)
        {
            if (!entry.run_end.known)
            {
                continue;
            }
            const auto& end = entry.run_end;
            values.incarnation = end.incarnation;
            values.connected = entry.info.connected;
            values.connected_at_run_end = end.connected;
            values.snapshot = end.connected ? end.snapshot : nullptr;
            values.virtual_time = end.virtual_time;
            values.step = end.step;
            values.sample_period = end.sample_period;
            values.connection_id = end.connection;
            values.first_step = end.connected ? end.first_step : std::nullopt;
            values.first_step_origin = end.connected ? end.first_step_origin : FirstStepOrigin::Zero;
            if (end.connected)
            {
                values.availability = end.availability;
                values.availability_time = end.availability_time;
            }
            continue;
        }
        const bool valid = entry.info.connected;
        values.incarnation = entry.info.incarnation;
        values.connected = entry.info.connected;
        values.connected_at_run_end = entry.run_end.connected;
        values.snapshot = valid && entry.has_live_sample ? entry.latest : nullptr;
        values.virtual_time = entry.info.virtual_time;
        values.step = entry.info.step;
        values.sample_period = entry.info.sample_period;
        values.connection_id = entry.info.connection_id;
        values.first_step = entry.info.first_step;
        values.first_step_origin = entry.info.first_step_origin;
        if (valid && entry.reports_availability)
        {
            values.availability = entry.availability;
            values.availability_time = entry.availability_time;
        }
    }
    return out;
}

bool none_after(const std::vector<LatestValues>& values, SimTime now) noexcept
{
    return std::none_of(values.begin(), values.end(), [&](const LatestValues& v) {
        return v.virtual_time &&
               ((v.snapshot != nullptr && v.snapshot->time > now) ||
                (v.availability_time.has_value() && *v.availability_time > now));
    });
}

bool schedules_sample_at(SimTime now, SimDuration step, SimDuration sample_period, SimTime first_step) noexcept
{
    const std::int64_t p = to_ns(now);
    const std::int64_t f = to_ns(first_step);
    const std::int64_t s = step.count();
    const std::int64_t sp = sample_period.count();
    if (p < 0 || f < 0 || s <= 0 || p < f || ((p - f) % s) != 0)
    {
        return false;
    }
    if (p == f || sp <= 0)
    {
        return true;
    }
    // Inductive invariant of Agent::on_step_end(): the actual first step at f always samples
    // (setting next_sample_ = (floor(f / sp) + 1) * sp), and after every step q >= f,
    // next_sample_ == (floor(q / sp) + 1) * sp. Thus step p = q + s samples iff
    // floor(p / sp) > floor((p - s) / sp).
    return (p / sp) > ((p - s) / sp);
}

bool schedules_sample_at(SimTime now, SimDuration step, SimDuration sample_period) noexcept
{
    return schedules_sample_at(now, step, sample_period, SimTime{});
}

SettleState peer_settle_state(const LatestValues& peer, SimTime now) noexcept
{
    return classify_settle_state(peer.connected, peer.virtual_time, peer.step, peer.sample_period, peer.snapshot.get(),
                                 peer.first_step, peer.first_step_origin, now);
}

bool peer_settled_at(const LatestValues& v, SimTime now) noexcept
{
    return peer_settle_state(v, now) == SettleState::Settled;
}

bool all_settled_at(const std::vector<LatestValues>& values, SimTime now) noexcept
{
    return std::all_of(values.begin(), values.end(), [&](const LatestValues& v) { return peer_settled_at(v, now); });
}

bool any_waiting_at(const std::vector<LatestValues>& values, SimTime now) noexcept
{
    return std::any_of(values.begin(), values.end(),
                       [&](const LatestValues& v) { return peer_settle_state(v, now) == SettleState::Waiting; });
}

bool Hub::wait_settled(const std::vector<std::string>& peers, SimTime paused_at,
                       std::chrono::milliseconds timeout) const
{
    const auto entry_state = [&](const PeerEntry& entry) noexcept {
        const Snapshot* live_snapshot = entry.has_live_sample ? entry.latest.get() : nullptr;
        return classify_settle_state(entry.info.connected, entry.info.virtual_time, entry.info.step,
                                     entry.info.sample_period, live_snapshot, entry.info.first_step,
                                     entry.info.first_step_origin, paused_at);
    };
    const auto any_waiting = [&]() noexcept {
        if (peers.empty())
        {
            return std::any_of(peers_.begin(), peers_.end(),
                               [&](const auto& kv) { return entry_state(kv.second) == SettleState::Waiting; });
        }
        for (const auto& name : peers)
        {
            const auto it = peers_.find(name);
            if (it != peers_.end() && entry_state(it->second) == SettleState::Waiting)
            {
                return true;
            }
        }
        return false;
    };
    const auto all_settled = [&]() noexcept {
        if (peers.empty())
        {
            return std::all_of(peers_.begin(), peers_.end(),
                               [&](const auto& kv) { return entry_state(kv.second) == SettleState::Settled; });
        }
        for (const auto& name : peers)
        {
            const auto it = peers_.find(name);
            if (it != peers_.end() && entry_state(it->second) != SettleState::Settled)
            {
                return false;
            }
        }
        return true;
    };
    std::unique_lock lock(mutex_);
    if (any_waiting() && timeout > std::chrono::milliseconds::zero())
    {
        values_changed_.wait_for(lock, timeout, [&] { return !any_waiting(); });
    }
    return all_settled();
}

bool Hub::forget_peer(const std::string& peer)
{
    const std::lock_guard lock(mutex_);
    const auto it = peers_.find(peer);
    if (it == peers_.end() || it->second.info.connected)
    {
        return false;
    }
    settle_open(peer, it->second.info.incarnation, TargetStatus::Unknown, TargetStatus::Unknown, "the peer was forgotten");
    for_subscribers(peer, [&](Subscription& s) { s.put_peer(it->second.info, true); });
    peers_.erase(it);
    values_changed_.notify_all();
    forget_finished();
    return true;
}

std::uint64_t Hub::write(OperationRequest request)
{
    const auto admitted = admit_impl(std::move(request), nullptr, nullptr);
    flush_admitted(admitted);
    return admitted.seq;
}

std::uint64_t Hub::write_bound(OperationRequest request, const std::map<std::string, ConnectionId>& expected)
{
    const auto admitted = admit_impl(std::move(request), &expected, nullptr);
    flush_admitted(admitted);
    return admitted.seq;
}

std::uint64_t Hub::write_bound_targets(OperationRequest request, const std::map<std::string, PeerTarget>& expected)
{
    const auto admitted = admit_impl(std::move(request), nullptr, &expected);
    flush_admitted(admitted);
    return admitted.seq;
}

AdmittedWrite Hub::admit_bound_targets(OperationRequest request, const std::map<std::string, PeerTarget>& expected)
{
    return admit_impl(std::move(request), nullptr, &expected);
}

void Hub::flush_admitted(const AdmittedWrite& admitted)
{
    if (admitted.to_flush.empty())
    {
        return;
    }
    std::unique_lock lock(mutex_);
    for (const auto& peer : admitted.to_flush)
    {
        flush(peer, lock);
    }
}

AdmittedWrite Hub::admit_impl(OperationRequest request,
                              const std::map<std::string, ConnectionId>* expected_connections,
                              const std::map<std::string, PeerTarget>* expected_targets)
{
    if (request.writes.empty())
    {
        throw std::invalid_argument("write requires at least one variable");
    }
    for (const auto& w : request.writes)
    {
        if (w.value.has_value() && w.item.has_value())
        {
            throw std::invalid_argument("write to '" + w.peer + "." + w.name + "' cannot set both value and item");
        }
        if (!w.value.has_value() && !w.item.has_value())
        {
            throw std::invalid_argument("write to '" + w.peer + "." + w.name + "' must set either value or item");
        }
    }
    // The profiling trace (docs/internals/trace.md): from the request to the commands sent.
    trace::Span traceWrite("hub.write", request.at ? to_ns(*request.at) : -1);
    Operation op;
    op.request = std::move(request);
    // Group by peer, keeping the order in which the peers and their writes appear. Done before
    // taking the lock: its cost grows with the request, which comes from outside.
    std::vector<std::vector<std::size_t>> target_request_indices;
    {
        std::unordered_map<std::string_view, std::size_t> index; // peer -> its target
        for (std::size_t req_i = 0; req_i < op.request.writes.size(); ++req_i)
        {
            const auto& w = op.request.writes[req_i];
            const auto [it, inserted] = index.try_emplace(w.peer, op.targets.size());
            if (inserted)
            {
                Target target;
                target.result.peer = w.peer;
                target.command = Command{0, {}, op.request.at, op.request.late};
                op.targets.push_back(std::move(target));
                target_request_indices.emplace_back();
            }
            op.targets[it->second].command.writes.push_back({w.name, w.value.value_or(Value{})});
            target_request_indices[it->second].push_back(req_i);
        }
    }
    std::unique_lock lock(mutex_);
    const auto seq = next_seq_++;
    op.seq = seq;
    traceWrite.set_arg(seq);
    for (auto& t : op.targets)
    {
        t.command.seq = seq;
        t.writes = static_cast<std::uint32_t>(t.command.writes.size());
    }
    std::vector<std::string> to_flush;
    for (std::size_t ti = 0; ti < op.targets.size(); ++ti)
    {
        auto& t = op.targets[ti];
        const auto entry = peers_.find(t.result.peer);
        std::string why;
        auto status = TargetStatus::Invalid;
        if (entry == peers_.end())
        {
            std::vector<std::string> connected;
            std::vector<std::string> disconnected;
            std::vector<std::string> all_peers;
            for (const auto& [name, peer_entry] : peers_)
            {
                all_peers.push_back(name);
                if (peer_entry.info.connected)
                {
                    connected.push_back(name);
                }
                else
                {
                    disconnected.push_back(name);
                }
            }
            const std::string guess = detail::closest_name(t.result.peer, all_peers);
            why = "unknown peer '" + t.result.peer + "'";
            if (!guess.empty())
            {
                why += ": did you mean '" + guess + "'?";
            }
            if (connected.empty() && disconnected.empty())
            {
                why += " (no peers connected)";
            }
            else if (disconnected.empty())
            {
                why += " (connected peers: " + join_peer_names(connected) + ")";
            }
            else if (connected.empty())
            {
                why += " (no peers connected; disconnected peers: " + join_peer_names(disconnected) + ")";
            }
            else
            {
                why += " (connected peers: " + join_peer_names(connected) + "; disconnected peers: "
                       + join_peer_names(disconnected) + ")";
            }
        }
        else if (!entry->second.info.connected)
        {
            why = "peer '" + t.result.peer + "' is disconnected";
        }
        else if (expected_connections != nullptr
                 && !check_expected_connection(t.result.peer, entry->second.connection, *expected_connections, why))
        {
            // Target settles as Invalid with applied_writes = 0 and failed_write empty.
        }
        else if (expected_targets != nullptr
                 && !check_expected_target(t.result.peer, entry->second.info.incarnation, entry->second.connection,
                                           *expected_targets, why))
        {
            // Target settles as Invalid with applied_writes = 0 and failed_write empty.
        }
        else
        {
            t.incarnation = entry->second.info.incarnation;
            if (expected_connections != nullptr || expected_targets != nullptr)
            {
                t.bound_connection = entry->second.connection;
            }
            const auto& schema = entry->second.info.schema;
            for (std::size_t wi = 0; wi < t.command.writes.size(); ++wi)
            {
                auto& w = t.command.writes[wi];
                const auto& req_write = op.request.writes[target_request_indices[ti][wi]];
                // The write at which the check stops, if it does.
                t.result.failed_write = static_cast<std::uint32_t>(wi);
                // A name of a mapping that was not applied is not what its writer takes it for.
                if (const std::string* unfit = entry->second.mapped ? entry->second.mapped->not_writable(w.name) : nullptr)
                {
                    why = w.name + ": not written: " + *unfit;
                    break;
                }
                const auto v = std::find_if(schema.begin(), schema.end(), [&](const VariableInfo& i) { return i.name == w.name; });
                if (v == schema.end())
                {
                    why = detail::unknown_variable_reason(t.result.peer, w.name, schema);
                    break;
                }
                if (v->causality == Causality::Output)
                {
                    why = w.name + ": an output is not writable";
                    break;
                }
                if (req_write.item)
                {
                    if (v->type != ValueType::Enum)
                    {
                        why = w.name + ": enum item name '" + *req_write.item
                              + "' is only valid for an enum variable (variable is "
                              + detail::value_type_name(v->type) + ")";
                        break;
                    }
                    const auto item_it = std::find_if(v->items.begin(), v->items.end(),
                                                      [&](const EnumItem& item) { return item.name == *req_write.item; });
                    if (item_it == v->items.end())
                    {
                        why = detail::unknown_enum_item_reason(w.name, *req_write.item, v->items);
                        break;
                    }
                    w.value = item_it->value;
                }
                t.writes_parameter = t.writes_parameter || v->causality == Causality::Parameter;
                // Checked against the seen schema; from here the write is the executable's own
                // (the command is sent only to this incarnation).
                if (entry->second.mapped)
                {
                    if (auto refused = entry->second.mapped->to_actual(w))
                    {
                        why = std::move(*refused);
                        break;
                    }
                }
            }
            if (why.empty())
            {
                t.result.failed_write.reset(); // every write passed
            }
            if (why.empty() && open_targets(t.result.peer) >= entry->second.max_pending)
            {
                why = "the peer has too many commands in flight";
                status = TargetStatus::Busy;
            }
        }
        if (why.empty())
        {
            t.result.status = TargetStatus::Sent;
            entry->second.outbox.push_back(seq);
            to_flush.push_back(t.result.peer);
        }
        else
        {
            t.result.status = status;
            t.result.reason = std::move(why);
        }
    }
    // Into open_ first: if the second insert threw after the first, the operation would be
    // missing from the count.
    open_.insert(seq);
    std::map<std::uint64_t, Operation>::iterator it;
    try
    {
        it = operations_.emplace(seq, std::move(op)).first;
    }
    catch (...)
    {
        open_.erase(seq);
        throw;
    }
    target_changed(it->second);
    OperationResult snapshot = view(it->second);
    forget_finished();
    return AdmittedWrite{seq, std::move(to_flush), std::move(snapshot)};
}

void Hub::flush(const std::string& participant, std::unique_lock<std::mutex>& lock)
{
    while (true)
    {
        auto it = peers_.find(participant);
        if (it == peers_.end() || it->second.sending || it->second.outbox.empty() || !it->second.link)
        {
            return; // another thread sends, or nothing to send
        }
        auto& entry = it->second;
        const auto seq = entry.outbox.front();
        entry.outbox.pop_front();
        auto* t = find_target(participant, entry.info.incarnation, seq);
        if (t == nullptr || t->result.status != TargetStatus::Sent || t->handed_to != 0)
        {
            continue;
        }
        if (t->bound_connection != 0 && t->bound_connection != entry.connection)
        {
            t->result.status = TargetStatus::Invalid;
            t->result.reason = "peer '" + participant + "' connection changed before the command was sent";
            target_changed(operations_.at(seq));
            forget_finished();
            continue;
        }
        const Command command = t->command;
        auto link = entry.link;
        const auto incarnation = entry.info.incarnation;
        const auto connection = entry.connection;
        const auto generation = entry.generation;
        t->handed_to = connection; // a disconnect of it during send() settles the command
        entry.sending = true;
        lock.unlock();
        enum class Outcome
        {
            Sent,
            Refused,
            Threw,
        } outcome = Outcome::Refused;
        try
        {
            outcome = link->send(command) ? Outcome::Sent : Outcome::Refused;
        }
        catch (...)
        {
            outcome = Outcome::Threw;
        }
        link.reset(); // never the last reference under the lock
        lock.lock();
        auto again = peers_.find(participant);
        const bool same_entry = again != peers_.end() && again->second.generation == generation;
        if (same_entry)
        {
            again->second.sending = false;
        }
        if (auto* target = find_target(participant, incarnation, seq))
        {
            if (outcome == Outcome::Sent)
            {
                target->command = Command{}; // no longer needed
            }
            else if (target->result.status == TargetStatus::Sent)
            {
                target->result.status = outcome == Outcome::Refused ? TargetStatus::Invalid : TargetStatus::Unknown;
                target->result.reason = outcome == Outcome::Refused ? "the link refused the command"
                                                                    : "the link failed while sending the command";
                target_changed(operations_.at(seq));
                forget_finished();
            }
        }
        if (!same_entry)
        {
            return; // the peer was replaced meanwhile: its own sender takes over
        }
    }
}

std::optional<OperationResult> Hub::operation(std::uint64_t seq) const
{
    const std::lock_guard lock(mutex_);
    const auto it = operations_.find(seq);
    if (it == operations_.end())
    {
        return std::nullopt;
    }
    return view(it->second);
}

std::optional<OperationResult> Hub::wait_queued(std::uint64_t seq, std::chrono::milliseconds timeout)
{
    std::unique_lock lock(mutex_);
    std::optional<OperationResult> result;
    changed_.wait_for(lock, timeout, [&] {
        const auto it = operations_.find(seq);
        if (it == operations_.end())
        {
            return true; // unknown: nothing to wait for
        }
        if (std::none_of(it->second.targets.begin(), it->second.targets.end(),
                         [](const Target& t) { return t.result.status == TargetStatus::Sent; }))
        {
            result = view(it->second);
            return true;
        }
        return false;
    });
    return result;
}

std::optional<OperationResult> Hub::wait_done(std::uint64_t seq, std::chrono::milliseconds timeout)
{
    std::unique_lock lock(mutex_);
    std::optional<OperationResult> result;
    changed_.wait_for(lock, timeout, [&] {
        const auto it = operations_.find(seq);
        if (it == operations_.end())
        {
            return true;
        }
        auto v = view(it->second);
        if (v.done())
        {
            result = std::move(v);
            return true;
        }
        return false;
    });
    return result;
}

std::shared_ptr<Subscription> Hub::subscribe(SubscriptionOptions options)
{
    if (options.capacity == 0)
    {
        throw std::invalid_argument("SubscriptionOptions capacity must be > 0");
    }
    std::shared_ptr<Subscription> sub(new Subscription(std::move(options)));
    const std::lock_guard lock(mutex_);
    std::erase_if(subscriptions_, [](const std::weak_ptr<Subscription>& w) { return w.expired(); });
    subscriptions_.push_back(sub);
    for (const auto& [name, entry] : peers_)
    {
        if (sub->wants(name))
        {
            sub->put_peer(entry.info);
            if (sub->options_.values && entry.info.connected && entry.has_live_sample && entry.latest)
            {
                sub->put_values(name, entry.info.incarnation, entry.latest);
            }
            if (sub->options_.availability && entry.reports_availability)
            {
                sub->put_availability(name, AvailabilityUpdate{name, entry.info.incarnation, entry.availability});
            }
        }
    }
    if (sub->options_.start_catalog && start_catalog_ != nullptr)
    {
        sub->put_start_catalog(start_catalog_);
    }
    return sub;
}

bool Hub::with_live_connection(std::string_view participant, ConnectionId expected_connection,
                               std::string_view expected_incarnation, const std::function<void()>& fn) const
{
    if (expected_connection == 0 || expected_incarnation.empty())
    {
        return false;
    }
    const std::lock_guard lock(mutex_);
    const auto it = peers_.find(participant);
    if (it == peers_.end())
    {
        return false;
    }
    const PeerEntry& entry = it->second;
    if (!entry.info.connected || entry.connection != expected_connection ||
        entry.info.incarnation != expected_incarnation || entry.link == nullptr ||
        !entry.has_live_sample || entry.latest == nullptr)
    {
        return false;
    }
    if (fn)
    {
        fn();
    }
    return true;
}

bool Hub::with_connected_peer(
    std::string_view participant, ConnectionId expected_connection, std::string_view expected_incarnation,
    const std::function<void(ConnectionId, std::string_view, std::uint64_t)>& fn) const
{
    if (participant.empty() || expected_connection == 0)
    {
        return false;
    }
    const std::lock_guard lock(mutex_);
    const auto it = peers_.find(participant);
    if (it == peers_.end())
    {
        return false;
    }
    const PeerEntry& entry = it->second;
    if (!entry.info.connected || entry.connection != expected_connection || entry.link == nullptr ||
        (!expected_incarnation.empty() && entry.info.incarnation != expected_incarnation))
    {
        return false;
    }
    if (fn)
    {
        const auto history = incarnation_history_.find(entry.info.participant);
        const std::uint64_t generation = history != incarnation_history_.end() ? history->second.generation : 0;
        fn(entry.connection, entry.info.incarnation, generation);
    }
    return true;
}

} // namespace vehicle_sil::control
