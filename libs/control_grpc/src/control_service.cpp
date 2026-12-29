// SPDX-License-Identifier: MIT
#include "control_service.hpp"

#include "convert.hpp"
#include "vehicle_sil/control/v1/control.grpc.pb.h"
#include "vehicle_sil/control_grpc/simulation_monitor.hpp"
#include "vehicle_sil/ecu/describe.hpp"

#include <algorithm>
#include <array>
#include <charconv>
#include <condition_variable>
#include <deque>
#include <map>
#include <mutex>
#include <optional>
#include <set>
#include <stdexcept>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

namespace vehicle_sil::control_grpc::detail {
namespace {

/// Snapshots of the simulation a Watch holds before it sends them; beyond, the oldest are dropped.
constexpr std::size_t kMaxPendingSnapshots = 64;
/// Waits are cut into slices this long to see cancellation and shutdown.
constexpr auto kWaitSlice = std::chrono::milliseconds(200);
/// Maximum byte length of WriteTarget.peer and WriteTarget.incarnation.
constexpr std::size_t kMaxWriteTargetStringBytes = 256;

// ---- the client service ------------------------------------------------------------------------

grpc::Status error_status(const std::exception& e)
{
    const bool argument = dynamic_cast<const std::invalid_argument*>(&e) != nullptr;
    return grpc::Status(argument ? grpc::StatusCode::INVALID_ARGUMENT : grpc::StatusCode::FAILED_PRECONDITION, e.what());
}

bool same_stop_state(const TimeView& a, const TimeView& b) noexcept
{
    return a.available == b.available && a.paused == b.paused && a.holding == b.holding && a.running == b.running
           && a.ended == b.ended && a.now == b.now && a.time_epoch == b.time_epoch && a.time_step == b.time_step
           && a.pause_target == b.pause_target;
}

std::string peer_of(const grpc::ServerContext& context)
{
    return context.peer();
}

std::string format_sim_time(SimTime t)
{
    const std::int64_t ns = detail::ns_of(t);
    if (ns % 1'000'000 == 0)
    {
        return std::to_string(ns / 1'000'000) + " ms";
    }
    const double ms = static_cast<double>(ns) / 1e6;
    std::array<char, 32> buf{};
    const auto res = std::to_chars(buf.data(), buf.data() + buf.size(), ms);
    if (res.ec == std::errc{})
    {
        return std::string(buf.data(), res.ptr) + " ms";
    }
    return std::to_string(ns) + " ns";
}

class ControlServiceImpl final : public v1::ControlService::Service
{
public:
    ControlServiceImpl(Hub& hub, const ServerOptions& options, SimulationMonitor* monitor, const std::atomic<bool>& stopping,
                       const Authorizer& auth, const AuditLog& audit) :
      hub_(hub), options_(options), monitor_(monitor), stopping_(stopping), auth_(auth), audit_(audit)
    {
    }

    /// Counts a call that waits (holds a server thread); empty if too many wait already.
    class WaitingCall
    {
    public:
        explicit WaitingCall(std::atomic<std::size_t>& count) : count_(&count) {}
        WaitingCall(const WaitingCall&) = delete;
        WaitingCall& operator=(const WaitingCall&) = delete;
        ~WaitingCall() { count_->fetch_sub(1, std::memory_order_acq_rel); }

    private:
        std::atomic<std::size_t>* count_;
    };

    std::optional<WaitingCall> enter_waiting()
    {
        if (waiting_.fetch_add(1, std::memory_order_acq_rel) >= options_.max_waiting_calls)
        {
            waiting_.fetch_sub(1, std::memory_order_acq_rel);
            return std::nullopt;
        }
        return std::optional<WaitingCall>(std::in_place, waiting_);
    }

    static grpc::Status too_many_waiting()
    {
        return grpc::Status(grpc::StatusCode::RESOURCE_EXHAUSTED,
                            "too many calls wait at the same time (Watch, WaitOperation, WaitPaused, GetSnapshot)");
    }

    /// The wait of WaitOperation and WaitPaused, as a calling place of max_waiting_calls: calls
    /// `slice_wait(slice)` (it waits up to `slice`) until it returns the call's status, the call
    /// is cancelled or the server stops (CANCELLED), or `timeout_ms` (at most max_wait) passes
    /// (DEADLINE_EXCEEDED with `late`). The slices are short so that a cancel or a shutdown ends
    /// the wait soon.
    template <typename F>
    grpc::Status wait_in_slices(grpc::ServerContext* context, std::uint32_t timeout_ms, const char* late, F&& slice_wait)
    {
        const auto waiting = enter_waiting();
        if (!waiting)
        {
            return too_many_waiting();
        }
        const auto deadline = std::chrono::steady_clock::now() + std::min(options_.max_wait, std::chrono::milliseconds(timeout_ms));
        while (true)
        {
            const auto slice = std::chrono::duration_cast<std::chrono::milliseconds>(std::min<std::chrono::steady_clock::duration>(
                kWaitSlice, std::max<std::chrono::steady_clock::duration>(deadline - std::chrono::steady_clock::now(), {})));
            if (auto status = slice_wait(slice))
            {
                return *status;
            }
            if (context->IsCancelled() || stopping_.load())
            {
                return grpc::Status(grpc::StatusCode::CANCELLED, "the wait was cancelled");
            }
            if (std::chrono::steady_clock::now() >= deadline)
            {
                return grpc::Status(grpc::StatusCode::DEADLINE_EXCEEDED, late);
            }
        }
    }

    /// An allowed call: who makes it, and the rule of the authorization table that allows it.
    struct Call
    {
        Who who;
        const RpcRule* rule;
        grpc::ServerContext* context;
    };

    /// Why a call is not for this server's run (ServerOptions::run): kRunRequired, kRunChanged, or
    /// nullptr if it is. Every value of the metadata must name the run (`options_.run` is always
    /// non-empty after ControlServer construction; defensively refuse any value if empty).
    [[nodiscard]] const char* other_run(const grpc::ServerContext& context) const
    {
        const auto [first, last] = context.client_metadata().equal_range(grpc::string_ref(kRunKey));
        if (first == last)
        {
            return options_.run_required ? kRunRequired : nullptr;
        }
        if (options_.run.empty())
        {
            return kRunChanged;
        }
        for (auto it = first; it != last; ++it)
        {
            if (std::string_view(it->second.data(), it->second.size()) != options_.run)
            {
                return kRunChanged;
            }
        }
        return nullptr;
    }

    /// The mismatched run a call names (the first metadata value differing from `options_.run`,
    /// else the first value), bounded, for the audit log and the message.
    [[nodiscard]] std::string asked_run(const grpc::ServerContext& context) const
    {
        constexpr std::size_t kMaxShown = 128;
        const auto [first, last] = context.client_metadata().equal_range(grpc::string_ref(kRunKey));
        if (first == last)
        {
            return {};
        }
        auto pick = first;
        for (auto it = first; it != last; ++it)
        {
            if (options_.run.empty() || std::string_view(it->second.data(), it->second.size()) != options_.run)
            {
                pick = it;
                break;
            }
        }
        return clean(cut_utf8(std::string(pick->second.data(), pick->second.size()), kMaxShown));
    }

    /// The first line of every RPC: runs `body` with the caller if the authorization table lets
    /// them call `method` and the call is for this server's run, or else refuses the call (and
    /// logs the refusal). A method without a rule is refused for everyone.
    ///
    /// The order: who calls (UNAUTHENTICATED), what they may do (PERMISSION_DENIED), then the run
    /// (FAILED_PRECONDITION, ServerOptions::run). A caller without a valid token learns nothing of
    /// the run; one who may call learns no more than Ping tells them. Ping is never refused for
    /// the run: it is how a client learns it.
    template <typename F>
    grpc::Status guarded(grpc::ServerContext* context, std::string_view method, F&& body)
    {
        const RpcRule* rule = find_rule(kControlService, method);
        const auto found = auth_.identify(*context);
        if (rule != nullptr && found && allows(*found, rule->need))
        {
            const Call call{*found, rule, context};
            if (const char* why = method == "Ping" ? nullptr : other_run(*context))
            {
                // Before the call's body: nothing of a call for another run reaches the hub or the
                // time (the client of an earlier run, reconnected to this server at the same address).
                const std::string asked = asked_run(*context);
                audit_.refused(call.who.name + "@" + context->peer() + " " + std::string(rule->what) + ": refused (" + why +
                               (asked.empty() ? std::string() : ", the call names run " + asked) + ")");
                context->AddTrailingMetadata(kRefusalReasonKey, why);
                if (std::string_view(why) == kRunRequired)
                {
                    return grpc::Status(grpc::StatusCode::FAILED_PRECONDITION,
                                        "cannot " + std::string(rule->what) + ": this control server takes calls that name its run "
                                        "only: send the metadata " + std::string(kRunKey) + " with the run's ID (Ping reports it "
                                        "as PingReply.run)");
                }
                return grpc::Status(grpc::StatusCode::FAILED_PRECONDITION,
                                    "cannot " + std::string(rule->what) + ": the call is for the run '" + asked +
                                        "', and this control server belongs to the run '" + options_.run +
                                        "' (a client of an earlier run cannot act on a later one): bind a client to the "
                                        "current run, which Ping reports as PingReply.run");
            }
            if (options_.observe_only &&
                (rule->effect == Effect::Write ||
                 (rule->effect == Effect::Time && options_.observe_only->refuses == ObserveOnly::Refuses::Changes)))
            {
                // The one place that keeps an observe-only server's clients from changing the
                // simulation: before the call's body, so nothing of it reaches the hub or the time.
                const ObserveOnly& only = *options_.observe_only;
                audit(call, std::string(rule->what), "refused (" + only.reason + ")");
                context->AddTrailingMetadata(kRefusalReasonKey, only.reason);
                return grpc::Status(grpc::StatusCode::FAILED_PRECONDITION, "cannot " + std::string(rule->what) + ": " + only.message);
            }
            if (rule->effect == Effect::Write && options_.write_refusal)
            {
                if (const auto refusal = options_.write_refusal())
                {
                    return refuse_write(call, *refusal);
                }
            }
            return body(call);
        }
        const std::string what = rule != nullptr ? std::string(rule->what) : "call " + std::string(method);
        audit_.refused((found ? found->name : std::string("unauthenticated")) + "@" + context->peer() + " " + what + ": refused");
        if (!found)
        {
            return grpc::Status(grpc::StatusCode::UNAUTHENTICATED, "a valid token is required");
        }
        if (rule == nullptr)
        {
            return grpc::Status(grpc::StatusCode::PERMISSION_DENIED,
                                "the server has no authorization rule for '" + std::string(method) + "', so nobody may call it");
        }
        return grpc::Status(grpc::StatusCode::PERMISSION_DENIED, "the role " + role_name(found->role) + " may not " + what);
    }

    /// Logs the outcome of an allowed call, if its rule says it is audited.
    void audit(const Call& call, const std::string& what, const std::string& outcome)
    {
        if (call.rule->audited)
        {
            audit_(call.who.name + "@" + call.context->peer() + " " + what + ": " + outcome);
        }
    }

    grpc::Status refuse_write(const Call& call, const WriteRefusal& refusal)
    {
        audit(call, std::string(call.rule->what), "refused (" + refusal.reason + ")");
        if (!refusal.reason.empty() &&
            refusal.reason.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-") == std::string::npos)
        {
            call.context->AddTrailingMetadata(kRefusalReasonKey, refusal.reason);
        }
        return grpc::Status(grpc::StatusCode::FAILED_PRECONDITION,
                            "cannot " + std::string(call.rule->what) + ": " + refusal.message);
    }

    bool local_peer_start_available(const Call& call) const
    {
        if (!options_.local_peer_start_available || options_.observe_only || stopping_.load() ||
            !auth_.allows_local_peer(call.who, options_.gui_operator, options_.run, call.context->client_metadata()))
        {
            return false;
        }
        try
        {
            return (!options_.write_refusal || !options_.write_refusal()) &&
                   options_.local_peer_start_available() && !stopping_.load();
        }
        catch (...)
        {
            // An unavailable backend must not prevent ordinary Ping discovery.
            return false;
        }
    }

    grpc::Status Ping(grpc::ServerContext* context, const v1::PingRequest* request, v1::PingReply* reply) override
    {
        return guarded(context, "Ping", [&](const Call& call) -> grpc::Status {
            reply->set_text(request->text());
            reply->set_server_version("vehicle-sil control v1");
            reply->set_vehicle_sil(vehicle_sil::version());
            reply->set_run(options_.run);
            reply->add_features("bound-write-v1");
            if (options_.peer_control != nullptr)
            {
                reply->add_features("peer-control-v1");
                if (local_peer_start_available(call))
                {
                    reply->add_features("local-peer-start-v1");
                    reply->add_features("local-peer-prepare-v1");
                    if (options_.accepted_local_definitions)
                    {
                        for (const auto& receipt : options_.accepted_local_definitions())
                        {
                            reply->add_accepted_local_definitions(receipt);
                        }
                    }
                }
            }
            return grpc::Status::OK;
        });
    }

    grpc::Status ListPeers(grpc::ServerContext* context, const v1::ListPeersRequest*, v1::ListPeersReply* reply) override
    {
        return guarded(context, "ListPeers", [&](const Call&) -> grpc::Status {
            // The agents that connected, joined with the participants SIL Kit knows (with a time
            // control: the simulation's participants on every PC, also those without an agent).
            std::optional<SimulationSnapshot> snapshot;
            if (monitor_ != nullptr)
            {
                snapshot = monitor_->snapshot();
                if (!snapshot->participants_error.empty())
                {
                    reply->set_simulation_error("cannot read the participants' states: " + snapshot->participants_error);
                }
            }
            const auto agents = hub_.peers();
            for (const auto& p : agents)
            {
                detail::peer_to_proto(p.participant, &p, snapshot ? &*snapshot : nullptr, *reply->add_peers());
            }
            if (snapshot)
            {
                for (const auto& [name, state] : snapshot->participants)
                {
                    const auto known = std::any_of(agents.begin(), agents.end(), [&](const PeerInfo& p) { return p.participant == name; });
                    if (!known)
                    {
                        detail::peer_to_proto(name, nullptr, &*snapshot, *reply->add_peers());
                    }
                }
            }
            return grpc::Status::OK;
        });
    }

    grpc::Status GetValues(grpc::ServerContext* context, const v1::GetValuesRequest* request, v1::GetValuesReply* reply) override
    {
        return guarded(context, "GetValues", [&](const Call&) -> grpc::Status {
            for (const auto& p : hub_.peers())
            {
                if (p.participant == request->peer())
                {
                    const auto latest = hub_.latest_of({p.participant});
                    if (!latest.empty() && latest.front().connected && latest.front().snapshot)
                    {
                        reply->set_has_values(true);
                        reply->set_incarnation(latest.front().incarnation);
                        reply->set_connection_id(latest.front().connection_id);
                        detail::to_proto(*latest.front().snapshot, *reply->mutable_snapshot());
                    }
                    return grpc::Status::OK;
                }
            }
            return grpc::Status(grpc::StatusCode::NOT_FOUND, "no peer " + request->peer());
        });
    }

    grpc::Status handle_write(grpc::ServerContext* context, std::string_view method, const v1::WriteRequest* request,
                              v1::WriteReply* reply)
    {
        return guarded(context, method, [&](const Call& call) -> grpc::Status {
            if (static_cast<std::size_t>(request->writes_size()) > options_.max_writes_per_request)
            {
                audit(call, "write " + std::to_string(request->writes_size()) + " values", "refused (too many)");
                return grpc::Status(grpc::StatusCode::INVALID_ARGUMENT,
                                    "at most " + std::to_string(options_.max_writes_per_request) + " writes in one request");
            }
            if (static_cast<std::size_t>(request->targets_size()) > options_.max_writes_per_request)
            {
                audit(call, "write " + std::to_string(request->targets_size()) + " targets", "refused (too many targets)");
                return grpc::Status(grpc::StatusCode::INVALID_ARGUMENT,
                                    "at most " + std::to_string(options_.max_writes_per_request) + " write targets in one request");
            }
            for (const auto& t : request->targets())
            {
                if (t.peer().size() > kMaxWriteTargetStringBytes)
                {
                    audit(call, "write", "refused (target peer name too long)");
                    return grpc::Status(grpc::StatusCode::INVALID_ARGUMENT,
                                        "write target peer exceeds " + std::to_string(kMaxWriteTargetStringBytes) + " bytes");
                }
                if (t.incarnation().size() > kMaxWriteTargetStringBytes)
                {
                    audit(call, "write", "refused (target incarnation too long)");
                    return grpc::Status(grpc::StatusCode::INVALID_ARGUMENT,
                                        "write target incarnation exceeds " + std::to_string(kMaxWriteTargetStringBytes) + " bytes");
                }
            }
            OperationRequest r;
            std::string parse_error;
            if (!from_proto(*request, r, &parse_error))
            {
                audit(call, "write", "refused (" + parse_error + ")");
                return grpc::Status(grpc::StatusCode::INVALID_ARGUMENT, parse_error);
            }
            r.client = call.who.name + "@" + peer_of(*context);
            std::map<std::string, PeerTarget> expected_targets;
            for (const auto& t : r.targets)
            {
                expected_targets.emplace(t.peer, PeerTarget{t.connection_id, t.incarnation});
            }
            std::string what = "write";
            constexpr std::size_t kNamed = 16; // the audit line names the first ones
            for (std::size_t i = 0; i < r.writes.size() && i < kNamed; ++i)
            {
                what += " " + r.writes[i].peer + "/" + r.writes[i].name;
                if (r.writes[i].item)
                {
                    what += "=" + *r.writes[i].item;
                }
            }
            if (r.writes.size() > kNamed)
            {
                what += " (+" + std::to_string(r.writes.size() - kNamed) + " more)";
            }

            // Serialize admission across concurrent gRPC writes so accepted_at_ns is monotonic
            // non-decreasing with seq. Lock hierarchy: write_admit_mutex_ ->
            // (TimeControl::state() acquires/releases TimeCommands::mutex) ->
            // (Hub::admit_bound_targets() acquires/releases Hub::mutex_). TimeCommands::mutex and
            // Hub::mutex_ stay strictly disjoint, and flush_admitted() / AgentLink::send() runs
            // strictly outside write_admit_mutex_.
            std::optional<std::int64_t> accepted_at_ns;
            AdmittedWrite admitted;
            {
                std::unique_lock admit_lock(write_admit_mutex_);
                if (options_.write_refusal)
                {
                    if (const auto refusal = options_.write_refusal())
                    {
                        admit_lock.unlock();
                        return refuse_write(call, *refusal);
                    }
                }
                if (options_.time != nullptr)
                {
                    try
                    {
                        const TimeView tv = options_.time->state();
                        if (tv.available)
                        {
                            accepted_at_ns = detail::ns_of(tv.now);
                        }
                    }
                    catch (const std::exception&)
                    {
                        // Best-effort acceptance timestamp: never fail an otherwise valid write.
                    }
                }
                try
                {
                    admitted = hub_.admit_bound_targets(std::move(r), expected_targets);
                }
                catch (const std::exception& e)
                {
                    admit_lock.unlock();
                    audit(call, what, e.what());
                    return error_status(e);
                }
            }

            hub_.flush_admitted(admitted);
            reply->set_seq(admitted.seq);
            if (accepted_at_ns)
            {
                reply->set_accepted_at_ns(*accepted_at_ns);
            }
            if (const auto op = hub_.operation(admitted.seq))
            {
                detail::to_proto(*op, *reply->mutable_operation());
            }
            else if (admitted.snapshot)
            {
                detail::to_proto(*admitted.snapshot, *reply->mutable_operation());
            }
            audit(call, what, "seq " + std::to_string(admitted.seq));
            return grpc::Status::OK;
        });
    }

    grpc::Status Write(grpc::ServerContext* context, const v1::WriteRequest* request, v1::WriteReply* reply) override
    {
        return handle_write(context, "Write", request, reply);
    }

    grpc::Status WriteBound(grpc::ServerContext* context, const v1::WriteRequest* request, v1::WriteReply* reply) override
    {
        return handle_write(context, "WriteBound", request, reply);
    }

    grpc::Status GetOperation(grpc::ServerContext* context, const v1::GetOperationRequest* request, v1::Operation* reply) override
    {
        return guarded(context, "GetOperation", [&](const Call&) -> grpc::Status {
            const auto op = hub_.operation(request->seq());
            if (!op)
            {
                return grpc::Status(grpc::StatusCode::NOT_FOUND, "no operation " + std::to_string(request->seq()));
            }
            detail::to_proto(*op, *reply);
            return grpc::Status::OK;
        });
    }

    grpc::Status WaitOperation(grpc::ServerContext* context, const v1::WaitOperationRequest* request, v1::Operation* reply) override
    {
        return guarded(context, "WaitOperation", [&](const Call&) -> grpc::Status {
            const bool queued = request->until() == v1::WAIT_FOR_QUEUED;
            auto status = wait_in_slices(context, request->timeout_ms(), "the operation did not get there in time",
                                         [&](std::chrono::milliseconds slice) -> std::optional<grpc::Status> {
                                             const auto op = queued ? hub_.wait_queued(request->seq(), slice) : hub_.wait_done(request->seq(), slice);
                                             if (op)
                                             {
                                                 detail::to_proto(*op, *reply);
                                                 return grpc::Status::OK;
                                             }
                                             if (!hub_.operation(request->seq()))
                                             {
                                                 return grpc::Status(grpc::StatusCode::NOT_FOUND, "no operation " + std::to_string(request->seq()));
                                             }
                                             return std::nullopt;
                                         });
            // Checked outside Hub's lock and WaitOperation's slice loop so lock ordering stays
            // leaf-only (TimeControl::state() is thread safe and non-blocking).
            if (status.error_code() == grpc::StatusCode::DEADLINE_EXCEEDED && !queued && options_.time != nullptr && !stopping_.load())
            {
                try
                {
                    const TimeView time = options_.time->state();
                    if (time.available && time.paused && !time.ended)
                    {
                        return grpc::Status(grpc::StatusCode::DEADLINE_EXCEEDED,
                                            status.error_message() + ": the simulation is paused at " + format_sim_time(time.now) +
                                                "; the result is decided when time advances (step/run_until/resume), or wait with until=\"queued\"");
                    }
                }
                catch (const std::exception&)
                {
                    // Best-effort diagnostic: keep the original DEADLINE_EXCEEDED status.
                }
            }
            return status;
        });
    }

    grpc::Status Watch(grpc::ServerContext* context, const v1::WatchRequest* request, grpc::ServerWriter<v1::Update>* writer) override
    {
        return guarded(context, "Watch", [&](const Call&) -> grpc::Status {
            const auto waiting = enter_waiting();
            if (!waiting)
            {
                return too_many_waiting();
            }
            SubscriptionOptions o;
            o.peers.assign(request->peers().begin(), request->peers().end());
            o.values = request->values();
            o.events = request->events();
            o.operations = request->operations();
            o.operation_clients_excluded.assign(request->operation_clients_excluded().begin(),
                                                request->operation_clients_excluded().end());
            o.availability = request->availability();
            o.start_catalog = request->start_catalog();
            o.capacity = std::min<std::size_t>(request->capacity() == 0 ? options_.default_watch_capacity : request->capacity(),
                                               options_.max_watch_capacity);
            const bool watch_time = request->time() && monitor_ != nullptr;
            const bool watch_simulation = request->simulation();
            const auto wants = [&o](const std::string& peer) {
                return o.peers.empty() || std::find(o.peers.begin(), o.peers.end(), peer) != o.peers.end();
            };
            const auto sub = hub_.subscribe(o);
            const ActiveWatch active_watch(*this, sub);
            // The monitor's changes, in order, taken by this stream between its waits on the hub.
            SnapshotQueue pending(kMaxPendingSnapshots);
            const auto write = [&](v1::Update& out) {
                out.set_dropped(sub->dropped() + pending.dropped());
                return writer->Write(out);
            };
            SimulationMonitor::Subscription simulation_sub;
            std::optional<SimulationSnapshot> current; ///< taken from the monitor, not handled yet
            std::optional<SimulationSnapshot> known;   ///< the latest handled: the peers' SIL Kit states
            if (monitor_ != nullptr)
            {
                simulation_sub = monitor_->subscribe([&pending](const SimulationSnapshot& snapshot) { pending.push(snapshot); });
                current = monitor_->snapshot();
                known = current;
            }
            // The peers as ListPeers reports them (the hub's, then the participants without an agent),
            // kept up to date: the hub's peers of this watch and the state each was last sent with.
            std::map<std::string, PeerInfo> agents;
            std::map<std::string, std::string> sent_states;
            const auto send_peer = [&](const std::string& name) {
                const auto agent = agents.find(name);
                const bool participant = known && std::any_of(known->participants.begin(), known->participants.end(),
                                                               [&](const auto& p) { return p.first == name; });
                v1::Update out;
                if (agent == agents.end() && !participant)
                {
                    sent_states.erase(name);
                    out.set_removed_peer(name);
                    return write(out);
                }
                if (agent != agents.end())
                {
                    detail::refresh_unobserved_first_step(hub_, agent->second);
                }
                detail::peer_to_proto(name, agent != agents.end() ? &agent->second : nullptr, known ? &*known : nullptr, *out.mutable_peer());
                sent_states[name] = out.peer().simulation_state();
                return write(out);
            };
            std::optional<TimeView> sent_time;
            std::optional<SimulationSnapshot> sent_simulation;
            bool sent_unavailable = false;
            // Sends what changed in the simulation since the last time; false if the client went away.
            const auto send_simulation = [&]() {
                if (watch_simulation && monitor_ == nullptr && !std::exchange(sent_unavailable, true))
                {
                    v1::Update out;
                    detail::to_proto(nullptr, *out.mutable_simulation());
                    return write(out);
                }
                if (!current)
                {
                    return true;
                }
                known = std::move(current);
                current.reset();
                const auto& snapshot = *known;
                if (watch_time && snapshot.time_error.empty() && sent_time != snapshot.time)
                {
                    v1::Update out;
                    detail::time_to_proto(snapshot.time, *out.mutable_time());
                    if (!write(out))
                    {
                        return false;
                    }
                    sent_time = snapshot.time;
                }
                if (watch_simulation && (!sent_simulation || !sent_simulation->same_state(snapshot)))
                {
                    v1::Update out;
                    detail::to_proto(&snapshot, *out.mutable_simulation());
                    if (!write(out))
                    {
                        return false;
                    }
                    sent_simulation = snapshot;
                }
                // The peers whose SIL Kit state changed, and participants not sent yet.
                for (const auto& [name, state] : snapshot.participants)
                {
                    const auto sent = sent_states.find(name);
                    if (wants(name) && (sent == sent_states.end() || sent->second != state) && !send_peer(name))
                    {
                        return false;
                    }
                }
                return true;
            };
            bool initial = true;
            while (!context->IsCancelled() && !stopping_.load())
            {
                // The first poll takes everything the subscription starts with (peers, latest values).
                for (auto& update : sub->poll(initial ? 0 : 64, initial ? std::chrono::milliseconds(0) : std::chrono::milliseconds(100)))
                {
                    bool sent = true;
                    // One branch below per kind of hub update: a new kind must get one.
                    static_assert(std::variant_size_v<Update> == 6, "a new kind of control::Update needs a branch here");
                    if (const auto* p = std::get_if<PeerUpdate>(&update))
                    {
                        if (p->removed)
                        {
                            agents.erase(p->peer.participant);
                        }
                        else
                        {
                            agents.insert_or_assign(p->peer.participant, p->peer);
                        }
                        sent = send_peer(p->peer.participant);
                    }
                    else
                    {
                        v1::Update out;
                        if (const auto* v = std::get_if<ValuesUpdate>(&update))
                        {
                            auto* pv = out.mutable_values();
                            pv->set_peer(v->peer);
                            pv->set_incarnation(v->incarnation);
                            pv->set_connected(true);
                            if (const auto agent = agents.find(v->peer); agent != agents.end())
                            {
                                pv->set_virtual_time(agent->second.virtual_time);
                            }
                            detail::to_proto(*v->snapshot, *pv->mutable_snapshot());
                        }
                        else if (const auto* e = std::get_if<EventUpdate>(&update))
                        {
                            auto* pe = out.mutable_event();
                            pe->set_peer(e->peer);
                            pe->set_incarnation(e->incarnation);
                            detail::to_proto(e->event, *pe->mutable_event());
                        }
                        else if (const auto* a = std::get_if<AvailabilityUpdate>(&update))
                        {
                            detail::to_proto(*a, *out.mutable_availability());
                        }
                        else if (const auto* op = std::get_if<OperationUpdate>(&update))
                        {
                            detail::to_proto(op->operation, *out.mutable_operation());
                        }
                        else if (const auto* sc = std::get_if<StartCatalogUpdate>(&update))
                        {
                            auto* out_sc = out.mutable_initial();
                            if (sc->catalog)
                            {
                                detail::to_proto(*sc->catalog, *out_sc);
                            }
                        }
                        sent = write(out);
                    }
                    if (!sent)
                    {
                        sub->close();
                        return grpc::Status::OK; // the client went away
                    }
                }
                if (context->IsCancelled() || stopping_.load())
                {
                    break;
                }
                auto taken = pending.take();
                bool sent = send_simulation(); // the initial snapshot, or the unavailable one
                for (auto& snapshot : taken)
                {
                    if (!sent)
                    {
                        break;
                    }
                    if (!known || snapshot.version > known->version)
                    {
                        current = std::move(snapshot);
                        sent = send_simulation();
                    }
                }
                if (!sent)
                {
                    break;
                }
                if (std::exchange(initial, false))
                {
                    v1::Update done;
                    done.set_initial_done(true);
                    if (!writer->Write(done))
                    {
                        break;
                    }
                }
            }
            sub->close();
            return grpc::Status::OK;
        });
    }

    grpc::Status ForgetPeer(grpc::ServerContext* context, const v1::ForgetPeerRequest* request, v1::ForgetPeerReply*) override
    {
        return guarded(context, "ForgetPeer", [&](const Call& call) -> grpc::Status {
            const bool forgotten = hub_.forget_peer(request->peer());
            audit(call, "forget " + request->peer(), forgotten ? "ok" : "refused (unknown or connected)");
            if (!forgotten)
            {
                return grpc::Status(grpc::StatusCode::FAILED_PRECONDITION, "no disconnected peer " + request->peer());
            }
            return grpc::Status::OK;
        });
    }

    static grpc::Status permission_denied_status(grpc::ServerContext* context, const PermissionDenied& e)
    {
        if (context != nullptr && !e.reason().empty() &&
            e.reason().find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-") == std::string::npos)
        {
            context->AddTrailingMetadata(kRefusalReasonKey, e.reason());
        }
        return grpc::Status(grpc::StatusCode::PERMISSION_DENIED, e.what());
    }

    grpc::Status PreparePeer(grpc::ServerContext* context, const v1::PreparePeerRequest* request,
                             v1::PreparePeerReply* reply) override
    {
        return guarded(context, "PreparePeer", [&](const Call& call) -> grpc::Status {
            const std::string what = "prepare a peer";
            if (!auth_.allows_local_peer(call.who, options_.gui_operator, options_.run, context->client_metadata()))
            {
                audit(call, what, "not authorized");
                return {grpc::StatusCode::PERMISSION_DENIED, "cannot prepare a local definition"};
            }
            if (!options_.peer_control || !local_peer_start_available(call))
            {
                audit(call, what, "unavailable");
                return {grpc::StatusCode::FAILED_PRECONDITION, "local peer preparation is unavailable"};
            }
            if (!detail::valid_peer_version(request->resolved_path(), request->sha256()))
            {
                audit(call, what, "invalid selection");
                return {grpc::StatusCode::INVALID_ARGUMENT, "select a peer path and SHA-256"};
            }
            const auto waiting = enter_waiting();
            if (!waiting)
            {
                audit(call, what, "too many waiting calls");
                return too_many_waiting();
            }
            const auto timeout = request->timeout_ms() == 0
                                     ? options_.max_wait
                                     : std::min(options_.max_wait, std::chrono::milliseconds(request->timeout_ms()));
            const PeerOpContext ctx{std::chrono::steady_clock::now() + timeout,
                                    [context, this] { return context->IsCancelled() || stopping_.load(); }, true};
            try
            {
                const auto result = options_.peer_control->prepare_peer(
                    request->resolved_path(), request->sha256(), request->saved(), ctx);
                if (result.status != PeerOpStatus::Ok)
                {
                    audit(call, what, "interrupted");
                    return {result.status == PeerOpStatus::Cancelled ? grpc::StatusCode::CANCELLED
                                                                    : grpc::StatusCode::DEADLINE_EXCEEDED,
                            result.detail};
                }
                reply->set_peer(result.peer);
                reply->set_selection_id(result.selection_id);
                for (const auto& port : result.ports)
                {
                    auto* row = reply->add_ports();
                    row->set_executable_port(port.executable_port);
                    for (const auto& bus : port.candidate_buses)
                    {
                        row->add_candidate_buses(bus);
                    }
                }
                audit(call, what, "ok");
                return grpc::Status::OK;
            }
            catch (const PermissionDenied& e)
            {
                audit(call, what, e.what());
                return permission_denied_status(context, e);
            }
            catch (const Refused& e)
            {
                audit(call, what, e.what());
                return refused_status(context, e);
            }
            catch (const std::exception& e)
            {
                audit(call, what, e.what());
                return {grpc::StatusCode::INVALID_ARGUMENT, e.what()};
            }
        });
    }

    grpc::Status StartPeer(grpc::ServerContext* context, const v1::StartPeerRequest* request,
                           v1::StartPeerReply* reply) override
    {
        return guarded(context, "StartPeer", [&](const Call& call) -> grpc::Status {
            const std::string what =
                (!request->peer().empty() && request->peer().size() <= kMaxWriteTargetStringBytes)
                    ? "start peer " + request->peer()
                    : std::string("start a peer");
            if (!options_.peer_control)
            {
                audit(call, what, "refused (not supported)");
                return grpc::Status(grpc::StatusCode::FAILED_PRECONDITION,
                                    "this server does not support individual peer control");
            }
            control_grpc::StartPeerRequest req;
            const bool local_authorized = request->has_local_definition() &&
                auth_.allows_local_peer(call.who, options_.gui_operator, options_.run, context->client_metadata());
            if (request->has_local_definition() && !local_authorized)
            {
                audit(call, what, "refused (local peer definition)");
                return grpc::Status(grpc::StatusCode::PERMISSION_DENIED, "cannot start a local peer definition");
            }
            std::string parse_error;
            if (!detail::from_proto(*request, req, options_.max_writes_per_request, kMaxWriteTargetStringBytes,
                                    &parse_error))
            {
                audit(call, what, "refused (" + parse_error + ")");
                return grpc::Status(grpc::StatusCode::INVALID_ARGUMENT, parse_error);
            }
            const auto waiting = enter_waiting();
            if (!waiting)
            {
                audit(call, what, "refused (too many waiting calls)");
                return too_many_waiting();
            }
            const auto timeout = request->timeout_ms() == 0
                                     ? options_.max_wait
                                     : std::min(options_.max_wait, std::chrono::milliseconds(request->timeout_ms()));
            PeerOpContext op_ctx;
            op_ctx.local_peer_authorized = local_authorized;
            op_ctx.deadline = std::chrono::steady_clock::now() + timeout;
            op_ctx.is_cancelled = [context, this] {
                return context->IsCancelled() || stopping_.load(std::memory_order_acquire);
            };
            try
            {
                const StartPeerResult result = options_.peer_control->start_peer(req, op_ctx);
                if (result.status == PeerOpStatus::TimedOut)
                {
                    const std::string msg =
                        result.detail.empty() ? std::string("peer start did not finish in time") : result.detail;
                    audit(call, what, "timed out");
                    return grpc::Status(grpc::StatusCode::DEADLINE_EXCEEDED, msg);
                }
                if (result.status == PeerOpStatus::Cancelled)
                {
                    const std::string msg =
                        result.detail.empty() ? std::string("peer start was cancelled") : result.detail;
                    audit(call, what, "cancelled");
                    return grpc::Status(grpc::StatusCode::CANCELLED, msg);
                }
                detail::to_proto(result, *reply);
                audit(call, what, "ok (conn " + std::to_string(result.connection_id) + ")");
                return grpc::Status::OK;
            }
            catch (const PermissionDenied& e)
            {
                audit(call, what, e.what());
                return permission_denied_status(context, e);
            }
            catch (const Refused& e)
            {
                audit(call, what, e.what());
                return refused_status(context, e);
            }
            catch (const std::exception& e)
            {
                audit(call, what, e.what());
                return error_status(e);
            }
        });
    }

    grpc::Status StopPeer(grpc::ServerContext* context, const v1::StopPeerRequest* request,
                          v1::StopPeerReply* reply) override
    {
        return guarded(context, "StopPeer", [&](const Call& call) -> grpc::Status {
            const std::string what =
                (request->has_target() && !request->target().peer().empty() &&
                 request->target().peer().size() <= kMaxWriteTargetStringBytes)
                    ? "stop peer " + request->target().peer()
                    : std::string("stop a peer");
            if (!options_.peer_control)
            {
                audit(call, what, "refused (not supported)");
                return grpc::Status(grpc::StatusCode::FAILED_PRECONDITION,
                                    "this server does not support individual peer control");
            }
            control_grpc::StopPeerRequest req;
            std::string parse_error;
            if (!detail::from_proto(*request, req, kMaxWriteTargetStringBytes, &parse_error))
            {
                audit(call, what, "refused (" + parse_error + ")");
                return grpc::Status(grpc::StatusCode::INVALID_ARGUMENT, parse_error);
            }
            req.allow_run_end = allows(call.who, Role::Admin);
            const auto waiting = enter_waiting();
            if (!waiting)
            {
                audit(call, what, "refused (too many waiting calls)");
                return too_many_waiting();
            }
            const auto timeout = request->timeout_ms() == 0
                                     ? options_.max_wait
                                     : std::min(options_.max_wait, std::chrono::milliseconds(request->timeout_ms()));
            PeerOpContext op_ctx;
            op_ctx.deadline = std::chrono::steady_clock::now() + timeout;
            op_ctx.is_cancelled = [context, this] {
                return context->IsCancelled() || stopping_.load(std::memory_order_acquire);
            };
            try
            {
                const StopPeerResult result = options_.peer_control->stop_peer(req, op_ctx);
                if (result.status == PeerOpStatus::TimedOut)
                {
                    const std::string msg =
                        result.detail.empty() ? std::string("peer stop did not finish in time") : result.detail;
                    audit(call, what, "timed out");
                    return grpc::Status(grpc::StatusCode::DEADLINE_EXCEEDED, msg);
                }
                if (result.status == PeerOpStatus::Cancelled)
                {
                    const std::string msg =
                        result.detail.empty() ? std::string("peer stop was cancelled") : result.detail;
                    audit(call, what, "cancelled");
                    return grpc::Status(grpc::StatusCode::CANCELLED, msg);
                }
                detail::to_proto(result, *reply);
                audit(call, what, result.forced ? "forced" : "ok");
                return grpc::Status::OK;
            }
            catch (const PermissionDenied& e)
            {
                audit(call, what, e.what());
                return permission_denied_status(context, e);
            }
            catch (const Refused& e)
            {
                audit(call, what, e.what());
                return refused_status(context, e);
            }
            catch (const std::exception& e)
            {
                audit(call, what, e.what());
                return error_status(e);
            }
        });
    }

    // ---- time ----------------------------------------------------------------------------

    static grpc::Status refused_status(grpc::ServerContext* context, const Refused& e)
    {
        // Why, for a program: sent as metadata, so only a word that is one there.
        if (context != nullptr && !e.reason().empty() &&
            e.reason().find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-") == std::string::npos)
        {
            context->AddTrailingMetadata(kRefusalReasonKey, e.reason());
        }
        return error_status(e);
    }

    template <typename F>
    grpc::Status with_time(v1::TimeState* reply, F&& f, const Call* call = nullptr, const char* what = nullptr)
    {
        auto status = with_time_impl(reply, std::forward<F>(f), call != nullptr ? call->context : nullptr);
        if (call != nullptr)
        {
            audit(*call, what != nullptr ? what : std::string(call->rule->what), status.ok() ? "ok" : status.error_message());
        }
        return status;
    }

    template <typename F>
    grpc::Status with_time_impl(v1::TimeState* reply, F&& f, grpc::ServerContext* context)
    {
        if (options_.time == nullptr)
        {
            if (reply != nullptr)
            {
                reply->set_available(false);
            }
            return grpc::Status(grpc::StatusCode::FAILED_PRECONDITION, "this server does not control the time");
        }
        try
        {
            f(*options_.time);
            // The watches get the change in their next round (at most about 100 ms, while they wait
            // for hub updates), not only after the monitor's next read.
            monitor_->poll();
            detail::time_to_proto(options_.time->state(), *reply);
        }
        catch (const Refused& e)
        {
            return refused_status(context, e);
        }
        catch (const std::exception& e)
        {
            return error_status(e);
        }
        return grpc::Status::OK;
    }

    grpc::Status GetTime(grpc::ServerContext* context, const v1::GetTimeRequest*, v1::TimeState* reply) override
    {
        return guarded(context, "GetTime", [&](const Call&) -> grpc::Status {
            if (options_.time == nullptr)
            {
                reply->set_available(false);
                return grpc::Status::OK;
            }
            try
            {
                detail::time_to_proto(options_.time->state(), *reply);
            }
            catch (const Refused& e)
            {
                return refused_status(context, e);
            }
            catch (const std::exception& e)
            {
                return error_status(e);
            }
            return grpc::Status::OK;
        });
    }
    grpc::Status GetSnapshot(grpc::ServerContext* context, const v1::GetSnapshotRequest* request, v1::GetSnapshotReply* reply) override
    {
        return guarded(context, "GetSnapshot", [&](const Call&) -> grpc::Status {
            if (static_cast<std::size_t>(request->peers_size()) > options_.max_peers_per_request)
            {
                return grpc::Status(grpc::StatusCode::INVALID_ARGUMENT,
                                    "at most " + std::to_string(options_.max_peers_per_request) + " peers in one request");
            }
            const std::vector<std::string> requested_peers(request->peers().begin(), request->peers().end());
            // The time first, then the values (no lock is held across the two). The hub's samples
            // only get newer, and when the gate says P, the hub has every step before P (the
            // gate's step and the transport's handler run on one thread). So the values are never
            // older than the time, and they are those of the moment P if the time stood still at
            // P and none of them is of a step after P: whatever happened between the two reads.
            TimeView time;
            std::vector<LatestValues> values;
            bool consistent = false;
            bool settled = false;
            bool has_waiting = false;
            bool include_ended = false;
            const auto read_time = [&](TimeView& out) -> grpc::Status {
                out = TimeView{};
                if (options_.time == nullptr)
                {
                    return grpc::Status::OK;
                }
                try
                {
                    out = options_.time->state();
                }
                catch (const Refused& e)
                {
                    return refused_status(context, e);
                }
                catch (const std::exception& e)
                {
                    return error_status(e);
                }
                return grpc::Status::OK;
            };
            const auto read_once = [&]() -> grpc::Status {
                if (const auto status = read_time(time); !status.ok())
                {
                    return status;
                }
                include_ended = time.available && time.ended;
                values = hub_.latest_of(requested_peers, include_ended);
                if (request->stable_stop())
                {
                    TimeView time_after;
                    if (const auto status = read_time(time_after); !status.ok())
                    {
                        return status;
                    }
                    if (!same_stop_state(time, time_after))
                    {
                        context->AddTrailingMetadata(kRefusalReasonKey, "stop-changed");
                        return grpc::Status(grpc::StatusCode::ABORTED,
                                            "simulation stop state changed while reading snapshot");
                    }
                }
                consistent = time.available && time.paused && !time.ended && none_after(values, time.now);
                settled = consistent && (!time.running || all_settled_at(values, time.now));
                has_waiting = consistent && time.running && any_waiting_at(values, time.now);
                return grpc::Status::OK;
            };
            if (const auto status = read_once(); !status.ok())
            {
                return status;
            }
            // Slow path only when the caller asked to settle AND the simulation is paused+running
            // with at least one peer classified as SettleState::Waiting at time.now. Non-blocking,
            // non-paused, pre-start hold, already-settled, or undetermined-only reads take zero
            // WaitingCall slots and return immediately.
            if (request->settle_timeout_ms() > 0 && time.available && time.paused && time.running && !time.ended && consistent
                && has_waiting)
            {
                const SimTime target_now = time.now;
                constexpr auto kSettleSlice = std::chrono::milliseconds(20);
                const auto wait_status =
                    wait_in_slices(context, request->settle_timeout_ms(), "the snapshot did not settle in time",
                                   [&](std::chrono::milliseconds slice) -> std::optional<grpc::Status> {
                                       static_cast<void>(hub_.wait_settled(requested_peers, target_now, std::min(slice, kSettleSlice)));
                                       if (const auto status = read_once(); !status.ok())
                                       {
                                           return status;
                                       }
                                       if (!has_waiting || !consistent || !time.available || !time.paused || !time.running || time.ended
                                           || time.now != target_now)
                                       {
                                           return grpc::Status::OK;
                                       }
                                       return std::nullopt;
                                   });
                if (!wait_status.ok())
                {
                    return wait_status;
                }
            }
            detail::time_to_proto(time, *reply->mutable_time());
            reply->set_consistent(consistent);
            reply->set_settled(settled);
            for (const auto& v : values)
            {
                const bool peer_present = (include_ended && v.run_ending) ? v.connected_at_run_end : v.connected;
                auto* out = reply->add_values();
                out->set_peer(v.participant);
                out->set_incarnation(v.incarnation);
                out->set_connected(peer_present);
                out->set_virtual_time(v.virtual_time);
                out->set_settled(consistent && (!time.running || peer_settled_at(v, time.now)));
                out->set_connection_id(v.connection_id);
                for (const auto av : v.availability)
                {
                    out->add_availability(detail::to_proto(av));
                }
                if (peer_present && v.snapshot)
                {
                    detail::to_proto(*v.snapshot, *out->mutable_snapshot());
                }
            }
            if (const auto bytes = reply->ByteSizeLong(); bytes > options_.max_snapshot_bytes)
            {
                return grpc::Status(grpc::StatusCode::RESOURCE_EXHAUSTED,
                                    "the snapshot of " + std::to_string(values.size()) + " peers has " + std::to_string(bytes)
                                        + " bytes, more than the " + std::to_string(options_.max_snapshot_bytes)
                                        + " a reply may have: name fewer peers in one request (GetSnapshotRequest.peers)");
            }
            if (include_ended)
            {
                note_post_end_snapshot(requested_peers);
            }
            return grpc::Status::OK;
        });
    }
    grpc::Status Pause(grpc::ServerContext* context, const v1::PauseRequest* r, v1::TimeState* reply) override
    {
        return guarded(context, "Pause", [&](const Call& call) -> grpc::Status {
            return with_time(reply, [&](TimeControl& t) { t.pause(r->has_at_ns() ? std::optional(time_of(r->at_ns())) : std::nullopt); }, &call);
        });
    }
    grpc::Status Resume(grpc::ServerContext* context, const v1::ResumeRequest*, v1::TimeState* reply) override
    {
        return guarded(context, "Resume", [&](const Call& call) -> grpc::Status {
            return with_time(reply, [](TimeControl& t) { t.resume(); }, &call);
        });
    }
    grpc::Status RunUntil(grpc::ServerContext* context, const v1::RunUntilRequest* r, v1::TimeState* reply) override
    {
        return guarded(context, "RunUntil", [&](const Call& call) -> grpc::Status {
            return with_time(reply, [&](TimeControl& t) { t.run_until(time_of(r->at_ns())); }, &call);
        });
    }
    grpc::Status Step(grpc::ServerContext* context, const v1::StepRequest* r, v1::TimeState* reply) override
    {
        return guarded(context, "Step", [&](const Call& call) -> grpc::Status {
            return with_time(reply, [&](TimeControl& t) { t.step(std::chrono::nanoseconds(r->duration_ns())); }, &call);
        });
    }
    grpc::Status SetSpeed(grpc::ServerContext* context, const v1::SetSpeedRequest* r, v1::TimeState* reply) override
    {
        return guarded(context, "SetSpeed", [&](const Call& call) -> grpc::Status {
            return with_time(reply, [&](TimeControl& t) { t.set_speed(r->has_speed() ? std::optional(r->speed()) : std::nullopt); }, &call);
        });
    }
    grpc::Status WaitPaused(grpc::ServerContext* context, const v1::WaitPausedRequest* r, v1::TimeState* reply) override
    {
        return guarded(context, "WaitPaused", [&](const Call&) -> grpc::Status {
            return wait_in_slices(context, r->timeout_ms(), "the simulation did not stand still in time",
                                  [&](std::chrono::milliseconds slice) -> std::optional<grpc::Status> {
                                      if (options_.time == nullptr)
                                      {
                                          reply->set_available(false);
                                          return grpc::Status(grpc::StatusCode::FAILED_PRECONDITION,
                                                              "this server does not control the time");
                                      }
                                      bool reached = false;
                                      TimeView state;
                                      try
                                      {
                                          reached = options_.time->wait_paused(slice).has_value();
                                          if (reached)
                                          {
                                              // Refresh the monitor once at the pause point so ListPeers and Watch
                                              // immediately reflect the reached state (e.g. ReadyToRun -> Running).
                                              monitor_->poll();
                                              state = options_.time->state();
                                          }
                                          else
                                          {
                                              state = options_.time->state();
                                              if (state.ended)
                                              {
                                                  // If the simulation detached between wait_paused(slice)
                                                  // and state(), let wait_paused(0) throw Refused(not-running)
                                                  // with the end cause (standalone TimeControl returns nullopt).
                                                  static_cast<void>(options_.time->wait_paused(std::chrono::milliseconds(0)));
                                                  monitor_->poll();
                                              }
                                          }
                                      }
                                      catch (const Refused& e)
                                      {
                                          // The simulation is over (the time control says how): the
                                          // peers' states as of the end, as below.
                                          if (monitor_)
                                          {
                                              monitor_->poll();
                                          }
                                          return refused_status(context, e);
                                      }
                                      catch (const std::exception& e)
                                      {
                                          return error_status(e);
                                      }
                                      if (reached)
                                      {
                                          detail::time_to_proto(state, *reply);
                                          return grpc::Status::OK;
                                      }
                                      if (state.ended)
                                      {
                                          // It will not stand still again (and wait_paused() returns at once: no busy loop).
                                          return grpc::Status(grpc::StatusCode::FAILED_PRECONDITION, "the simulation has ended");
                                      }
                                      return std::nullopt;
                                  });
        });
    }
    grpc::Status Stop(grpc::ServerContext* context, const v1::StopRequest* r, v1::TimeState* reply) override
    {
        return guarded(context, "Stop", [&](const Call& call) -> grpc::Status {
            // The reason goes to every participant and into SIL Kit's logs: cleaned and bounded.
            constexpr std::size_t kMaxReason = 200;
            auto reason = clean(cut_utf8(r->reason(), kMaxReason));
            if (reason.empty())
            {
                reason = "stopped by a client";
            }
            const auto what = "stop (" + reason + ")";
            return with_time(reply, [&](TimeControl& t) { t.stop(reason); }, &call, what.c_str());
        });
    }

    grpc::Status GetCanSummary(grpc::ServerContext* context, const v1::GetCanSummaryRequest*,
                               v1::GetCanSummaryReply* reply) override
    {
        return guarded(context, "GetCanSummary", [&](const Call&) -> grpc::Status {
            if (!options_.can_query)
            {
                CanSummaryResult empty;
                empty.retention.available = false;
                detail::to_proto(empty, *reply);
                return grpc::Status::OK;
            }
            detail::to_proto(options_.can_query->summary(), *reply);
            return grpc::Status::OK;
        });
    }

    grpc::Status QueryCanFrames(grpc::ServerContext* context, const v1::QueryCanFramesRequest* r,
                                v1::QueryCanFramesReply* reply) override
    {
        return guarded(context, "QueryCanFrames", [&](const Call&) -> grpc::Status {
            CanQueryRequest req;
            if (r->has_filter())
            {
                std::string error;
                if (!detail::from_proto(r->filter(), req.filter, error))
                {
                    return grpc::Status(grpc::StatusCode::INVALID_ARGUMENT, error);
                }
            }
            if (!options_.can_query)
            {
                CanQueryResult empty;
                empty.retention.available = false;
                detail::to_proto(empty, *reply);
                return grpc::Status::OK;
            }
            req.direction = (r->direction() == v1::CAN_SCAN_DIRECTION_BACKWARD) ? CanScanDirection::Backward
                                                                                : CanScanDirection::Forward;
            if (r->has_after_seq())
            {
                req.after_seq = r->after_seq();
            }
            if (r->has_before_seq())
            {
                req.before_seq = r->before_seq();
            }
            req.limit = r->limit();
            req.scan_limit_chunks = r->scan_limit_chunks();
            detail::to_proto(options_.can_query->query(req), *reply);
            return grpc::Status::OK;
        });
    }

    grpc::Status GetCanBuckets(grpc::ServerContext* context, const v1::GetCanBucketsRequest* r,
                               v1::GetCanBucketsReply* reply) override
    {
        return guarded(context, "GetCanBuckets", [&](const Call&) -> grpc::Status {
            CanBucketsRequest req;
            if (r->has_filter())
            {
                std::string error;
                if (!detail::from_proto(r->filter(), req.filter, error))
                {
                    return grpc::Status(grpc::StatusCode::INVALID_ARGUMENT, error);
                }
            }
            if (!options_.can_query)
            {
                CanBucketsResult empty;
                empty.retention.available = false;
                detail::to_proto(empty, *reply);
                return grpc::Status::OK;
            }
            if (r->has_from_ns())
            {
                req.from_ns = r->from_ns();
            }
            if (r->has_to_ns())
            {
                req.to_ns = r->to_ns();
            }
            req.bucket_count = r->bucket_count();
            req.scan_limit_chunks = r->scan_limit_chunks();
            if (r->has_after_seq())
            {
                req.after_seq = r->after_seq();
            }
            req.exact = r->exact();
            detail::to_proto(options_.can_query->buckets(req), *reply);
            return grpc::Status::OK;
        });
    }

    grpc::Status GetCanLatest(grpc::ServerContext* context, const v1::GetCanLatestRequest* r,
                              v1::GetCanLatestReply* reply) override
    {
        return guarded(context, "GetCanLatest", [&](const Call&) -> grpc::Status {
            std::uint32_t max_keys = kDefaultCanLatestMaxKeys;
            if (r->has_max_keys())
            {
                max_keys = r->max_keys();
                if (max_keys < 1 || max_keys > kMaxCanLatestMaxKeys)
                {
                    return grpc::Status(grpc::StatusCode::INVALID_ARGUMENT,
                                        "max_keys must be between 1 and " + std::to_string(kMaxCanLatestMaxKeys)
                                            + ", not " + std::to_string(max_keys));
                }
            }
            if (!options_.can_query)
            {
                CanLatestResult empty;
                empty.retention.available = false;
                detail::to_proto(empty, *reply);
                return grpc::Status::OK;
            }
            detail::to_proto(options_.can_query->latest(max_keys), *reply);
            return grpc::Status::OK;
        });
    }

    grpc::Status QueryCanJ1939Messages(grpc::ServerContext* context, const v1::QueryCanJ1939MessagesRequest* r,
                                       v1::QueryCanJ1939MessagesReply* reply) override
    {
        return guarded(context, "QueryCanJ1939Messages", [&](const Call&) -> grpc::Status {
            CanJ1939MessagesRequest req;
            if (r->has_filter())
            {
                std::string error;
                if (!detail::from_proto(r->filter(), req.filter, error))
                {
                    return grpc::Status(grpc::StatusCode::INVALID_ARGUMENT, error);
                }
            }
            if (!options_.can_query)
            {
                CanJ1939MessagesResult empty;
                empty.retention.available = false;
                detail::to_proto(empty, *reply);
                return grpc::Status::OK;
            }
            req.direction = (r->direction() == v1::CAN_SCAN_DIRECTION_BACKWARD) ? CanScanDirection::Backward
                                                                                : CanScanDirection::Forward;
            if (r->has_after_at_ns())
            {
                req.after_at_ns = r->after_at_ns();
            }
            if (r->has_after_seq())
            {
                req.after_seq = r->after_seq();
            }
            if (r->has_before_at_ns())
            {
                req.before_at_ns = r->before_at_ns();
            }
            if (r->has_before_seq())
            {
                req.before_seq = r->before_seq();
            }
            req.limit = r->limit();
            req.scan_limit_chunks = r->scan_limit_chunks();
            detail::to_proto(options_.can_query->j1939_messages(req), *reply);
            return grpc::Status::OK;
        });
    }

    grpc::Status GetCanJ1939MessageDetail(grpc::ServerContext* context, const v1::GetCanJ1939MessageDetailRequest* r,
                                          v1::GetCanJ1939MessageDetailReply* reply) override
    {
        return guarded(context, "GetCanJ1939MessageDetail", [&](const Call&) -> grpc::Status {
            if (r->first_seq() == 0)
            {
                return grpc::Status(grpc::StatusCode::INVALID_ARGUMENT, "first_seq must be >= 1");
            }
            if (!options_.can_query)
            {
                CanJ1939MessageDetailResult empty;
                empty.retention.available = false;
                detail::to_proto(empty, *reply);
                return grpc::Status::OK;
            }
            detail::to_proto(options_.can_query->j1939_message_detail(r->first_seq()), *reply);
            return grpc::Status::OK;
        });
    }

    void note_post_end_snapshot(const std::vector<std::string>& requested_peers)
    {
        const auto known_peers = requested_peers.empty() ? std::vector<PeerInfo>{} : hub_.peers();
        const std::lock_guard lock(watches_mutex_);
        if (requested_peers.empty())
        {
            post_end_snapshot_complete_ = true;
        }
        else
        {
            for (const auto& name : requested_peers)
            {
                served_post_end_peers_.insert(name);
            }
            bool all_served = true;
            for (const auto& peer : known_peers)
            {
                if (!served_post_end_peers_.contains(peer.participant))
                {
                    all_served = false;
                    break;
                }
            }
            if (all_served)
            {
                post_end_snapshot_complete_ = true;
            }
        }
        if (post_end_snapshot_complete_)
        {
            watches_cv_.notify_all();
        }
    }

    void wait_for_final_snapshot(std::chrono::milliseconds timeout,
                                 const std::function<bool()>& should_abort)
    {
        if (timeout <= std::chrono::milliseconds::zero())
        {
            return;
        }
        const bool credentialed = !options_.security.credentials.empty();
        const auto deadline = std::chrono::steady_clock::now() + timeout;
        std::unique_lock lock(watches_mutex_);
        const auto ready_to_leave = [&]() noexcept {
            return watches_closed_ || stopping_.load() || post_end_snapshot_complete_ ||
                   (!credentialed && active_watches_.empty()) ||
                   (ever_watched_ && active_watches_.empty());
        };
        while (!ready_to_leave())
        {
            lock.unlock();
            if (should_abort && should_abort())
            {
                return;
            }
            const auto now = std::chrono::steady_clock::now();
            if (now >= deadline)
            {
                return;
            }
            const auto slice =
                std::min<std::chrono::nanoseconds>(deadline - now, std::chrono::milliseconds(25));
            lock.lock();
            if (ready_to_leave())
            {
                return;
            }
            watches_cv_.wait_for(lock, slice);
        }
    }

    void close_watches()
    {
        std::vector<std::shared_ptr<control::Subscription>> to_close;
        {
            const std::lock_guard lock(watches_mutex_);
            watches_closed_ = true;
            to_close.reserve(active_watches_.size());
            for (const auto& [id, weak] : active_watches_)
            {
                if (auto sub = weak.lock())
                {
                    to_close.push_back(std::move(sub));
                }
            }
            active_watches_.clear();
            watches_cv_.notify_all();
        }
        // Close outside watches_mutex_ so watches_mutex_ remains a leaf lock (never held across
        // Subscription::mutex_).
        for (const auto& sub : to_close)
        {
            sub->close();
        }
    }

private:
    /// Tracks an active Watch subscription so close_watches() can wake its poll() on shutdown.
    class ActiveWatch
    {
    public:
        ActiveWatch(ControlServiceImpl& service, const std::shared_ptr<control::Subscription>& sub) : service_(&service)
        {
            bool already_closed = false;
            {
                const std::lock_guard lock(service_->watches_mutex_);
                if (service_->watches_closed_)
                {
                    already_closed = true;
                }
                else
                {
                    id_ = ++service_->next_watch_id_;
                    service_->ever_watched_ = true;
                    service_->active_watches_.emplace(id_, sub);
                }
            }
            if (already_closed)
            {
                sub->close();
            }
        }
        ActiveWatch(const ActiveWatch&) = delete;
        ActiveWatch& operator=(const ActiveWatch&) = delete;
        ~ActiveWatch()
        {
            if (id_ != 0)
            {
                const std::lock_guard lock(service_->watches_mutex_);
                service_->active_watches_.erase(id_);
                service_->watches_cv_.notify_all();
            }
        }

    private:
        ControlServiceImpl* service_;
        std::uint64_t id_ = 0;
    };

    Hub& hub_;
    const ServerOptions& options_;
    SimulationMonitor* monitor_;
    const std::atomic<bool>& stopping_;
    const Authorizer& auth_;
    const AuditLog& audit_;
    std::mutex write_admit_mutex_;
    std::atomic<std::size_t> waiting_{0};
    std::mutex watches_mutex_;
    std::condition_variable watches_cv_;
    bool watches_closed_ = false;
    bool ever_watched_ = false;
    bool post_end_snapshot_complete_ = false;
    std::set<std::string> served_post_end_peers_;
    std::uint64_t next_watch_id_ = 0;
    std::map<std::uint64_t, std::weak_ptr<control::Subscription>> active_watches_;
};

} // namespace

ControlServiceHandle make_control_service(Hub& hub, const ServerOptions& options, SimulationMonitor* monitor,
                                          const std::atomic<bool>& stopping, const Authorizer& auth, const AuditLog& audit)
{
    auto impl = std::make_unique<ControlServiceImpl>(hub, options, monitor, stopping, auth, audit);
    auto* raw = impl.get();
    return ControlServiceHandle{
        .service = std::move(impl),
        .close_watches = [raw] { raw->close_watches(); },
        .wait_for_final_snapshot =
            [raw](std::chrono::milliseconds timeout, const std::function<bool()>& should_abort) {
                raw->wait_for_final_snapshot(timeout, should_abort);
            },
    };
}

} // namespace vehicle_sil::control_grpc::detail
