// SPDX-License-Identifier: MIT
//
// The core of a control server: the directory of connected agents, the routing of writes to them
// with one sequence number per operation, the results per peer, the latest values, and bounded
// subscriptions (vehicle_sil::control). It has no transport: a server plugs its connections in.
#pragma once

#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/control/connection_id.hpp"
#include "vehicle_sil/control/variable_map.hpp"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <span>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

namespace vehicle_sil::control {

/// The server's end of one connection to an agent (implemented by the transport).
class AgentLink
{
public:
    virtual ~AgentLink() = default;
    /// Hands the command to the agent. The hub calls it without holding its lock, for one peer
    /// from one thread at a time and in sequence order, so it may block briefly and may call
    /// back into the hub. @returns false if the link is down (the command was not sent).
    virtual bool send(const Command& command) = 0;
    /// Ends the connection. The hub calls it, without holding its lock, on a link that another
    /// connection of the same participant replaced, so that the replaced agent sees the end and
    /// does not go on believing it is connected. The transport reports the end with
    /// agent_disconnected() as usual (see there: for a replaced connection it settles only the
    /// commands handed to it and not yet queued). An exception from it is ignored.
    virtual void close() {}
};

/// What an agent says about itself when it connects. Build it from a complete schema
/// (Agent::complete_schema(): a Peer adds its monitoring outputs then).
struct PeerHello
{
    std::string participant; ///< the SIL Kit participant name (unique in the simulation, not empty)
    std::string incarnation; ///< new for every start of the agent's process
    std::vector<VariableInfo> schema;
    std::size_t max_pending = 256; ///< the agent's AgentOptions::max_pending (> 0)
    /// On a reconnect of the same process: the commands of this incarnation that the agent still
    /// holds, i.e. that it queued and whose result the transport has not delivered yet (the
    /// transport resends those results on the new connection). They become Queued on the new
    /// connection; every other command of this incarnation that is not final becomes Unknown. Empty: the transport does not know (nothing
    /// is settled; a result that never comes leaves its command open).
    std::optional<std::vector<std::uint64_t>> open_seqs{};
    /// The agent's steps run on the simulation's time (false: in real time; its samples carry
    /// another clock, see none_after()).
    bool virtual_time = true;
    /// Fixed virtual-time step size of the agent (0 if real-time or unspecified).
    SimDuration step{};
    /// Variable sampling period of the agent (0: every step).
    SimDuration sample_period{};
};

/// Whether an incarnation's unobserved first step defaults to virtual time 0 (`Zero`) or is
/// unknown because the participant is expected to late-join or restart mid-run (`Unknown`).
enum class FirstStepOrigin : std::uint8_t
{
    Zero,
    Unknown,
};

/// Three-way settling classification of a single peer at a paused simulation time.
enum class SettleState : std::uint8_t
{
    Settled,
    Waiting,
    Undetermined,
};

struct PeerInfo
{
    std::string participant;
    std::string incarnation;
    bool connected = false;
    /// Its variables as the clients see them: what its agent announced, under the names and with
    /// the types, ranges and units that the peer's variable map gives (Hub::set_variable_map()).
    std::vector<VariableInfo> schema;
    bool virtual_time = true; ///< PeerHello::virtual_time of its incarnation
    /// With a variable map: for each variable of `schema`, the name its agent announced it under
    /// if a mapping applies to it, else "". Empty without a map.
    std::vector<std::string> sources{};
    /// The mappings of the peer's variable map that do not fit what its agent announced (what is
    /// wrong and how to correct it). They are not applied: those variables are seen as announced.
    std::vector<std::string> map_problems{};
    /// PeerHello::step of its incarnation (0 if real-time or unspecified).
    SimDuration step{};
    /// PeerHello::sample_period of its incarnation (0: every step).
    SimDuration sample_period{};
    /// Hub's non-zero ConnectionId assigned when this peer's agent connected (changes on every
    /// reconnect, including same-incarnation reconnects). Retained across disconnect alongside
    /// `incarnation` while `connected` becomes false.
    ConnectionId connection_id = 0;
    /// Authoritative 1-based monotonic incarnation generation of this peer (always >= 1 once
    /// connected; increments on each different-incarnation replacement, unchanged on
    /// same-incarnation reconnect, and preserved across `forget_peer()` for participants
    /// registered via `Hub::retain_incarnation_history()`).
    std::uint64_t generation = 0;
    /// Observed virtual time of this incarnation's actual first step (latched only when the
    /// authoritative first sample `sequence == 1` is accepted by the hub), or empty if not yet
    /// observed (never substituted with 0, and never guessed from a later sample `sequence > 1`).
    /// Preserved across disconnect and same-incarnation reconnect; cleared on a new incarnation.
    std::optional<SimTime> first_step{};
    /// Unobserved first-step origin policy assigned to this incarnation when it connected
    /// (`FirstStepOrigin::Zero` by default; `FirstStepOrigin::Unknown` for generations that
    /// connect after `Hub::expect_late_join()`). Observed `first_step` always takes precedence.
    FirstStepOrigin first_step_origin = FirstStepOrigin::Zero;
};

/// One expected target row of a run's frozen StartCatalog.
/// Invariant: on success, `connection != 0 && reason.empty()`; on failure, `connection == 0 && !reason.empty()`.
struct StartCatalogRow
{
    std::string peer;
    ConnectionId connection = 0; ///< non-zero Hub ConnectionId on success; 0 on failure
    std::string reason;          ///< "" on success; canonical failure code on failure
};

/// Immutable startup confirmation catalog for the run's expected control agents (E).
/// An empty `rows` vector represents a valid empty expected set E (distinguished from
/// not-yet-published by `std::shared_ptr<const StartCatalog>` presence).
struct StartCatalog
{
    std::vector<StartCatalogRow> rows;
};

/// One write of a client: a variable of a peer.
/// Exactly one of `value` or `item` must be set (`item` names an enum item and is resolved by the
/// hub against the target incarnation's schema before any variable mapping).
struct PeerWrite
{
    std::string peer;
    std::string name;
    std::optional<Value> value{};
    std::optional<std::string> item{};
};

/// Target identity carried on OperationRequest::targets (echoed in OperationResult::request).
struct WriteTarget
{
    std::string peer;
    std::string incarnation{};
    ConnectionId connection_id = 0;

    friend bool operator==(const WriteTarget&, const WriteTarget&) = default;
};

/// Expected live peer identity for Hub::write_bound_targets() and Hub::admit_bound_targets()
/// (both boot generation and connection ID).
struct PeerTarget
{
    ConnectionId connection_id = 0;
    std::string incarnation{};

    PeerTarget() = default;
    PeerTarget(ConnectionId conn, std::string inc) : connection_id(conn), incarnation(std::move(inc)) {}

    friend bool operator==(const PeerTarget&, const PeerTarget&) = default;
};

struct OperationRequest
{
    std::vector<PeerWrite> writes;
    std::optional<SimTime> at{};
    LatePolicy late = LatePolicy::Reject;
    std::string client{}; ///< who asked (for the record)
    std::vector<WriteTarget> targets{}; ///< per-peer target bindings supplied with the request
};

/// Where the part of an operation for one peer stands.
enum class TargetStatus
{
    Sent,         ///< handed to (or waiting for) the link
    Queued,       ///< the agent queued it (it will report a result)
    Disconnected, ///< the link was lost after it was queued; the same process may still report a result
    Applied,
    Late,
    Rejected,
    Cancelled,
    Invalid,      ///< refused before it took effect (unknown peer or variable, the agent refused it, not sent)
    Busy,         ///< the peer had too many commands in flight
    Unknown,      ///< no result will come (lost while being sent, the peer restarted or was forgotten): it may or may not have taken effect
};

/// Sent, Queued and Disconnected may still change; every other status is final.
[[nodiscard]] bool is_final(TargetStatus status) noexcept;

/// The writes of an operation for one peer are that peer's command: the writes of the request
/// for it, in the order they appear there (none is dropped, also not a variable written twice).
/// The positions below count in that command, from 0, and `n` is the number of its writes.
///
/// | status                               | applied_writes        | failed_write                      |
/// |--------------------------------------|-----------------------|-----------------------------------|
/// | Applied                              | n                     | empty                             |
/// | Late, Busy                           | 0                     | empty                             |
/// | Invalid                              | 0                     | the write that was refused, if one |
/// | Rejected                             | what the agent says   | the write whose setter threw      |
/// | Cancelled                            | what the agent says   | empty                             |
/// | Sent, Queued, Disconnected, Unknown  | empty                 | empty                             |
///
/// Invalid: the write at which the hub's own check stopped, or the one the agent names; empty
/// when the command as a whole was refused (the peer is not connected, the link refused it).
/// Rejected: the agent applied the writes before the one whose setter threw, so both numbers are
/// its position. A command that the agent took before its first step and that writes a parameter
/// at a later step is rejected with nothing applied and no setter called, and the agent says 0 for
/// that too. So for a command that writes a parameter and has two or more writes, a 0 from the
/// agent gives applied_writes 0 and an empty failed_write: the hub cannot tell which of the two
/// happened. A number from the agent that is n or larger is not believed (a rejected command has
/// a write that did not take effect): both are empty. An agent that does not say (a transport of
/// its own): both are 0 for a command of one write, and empty otherwise.
/// Cancelled: preserves what the agent reported when it is below n (0 when nothing ran before
/// cancellation, or a known prefix count < n). Empty when the agent left it out (e.g. a mixed
/// command cancelled after pre-step writes already ran, or a transport that omitted it) or gave
/// a number of n or larger; never coerced to 0, even for a command of one write. failed_write is
/// always empty. The reason is never read to find a write.
struct TargetResult
{
    std::string peer;
    TargetStatus status = TargetStatus::Sent;
    std::optional<SimTime> applied_at;
    bool late = false;
    std::string reason;
    /// How many writes of the peer's command took effect, counted from the first: the writes
    /// [0, applied_writes) did and the rest did not. Empty: not known (yet). Tell which writes
    /// took effect from this number, not from `reason`.
    std::optional<std::uint32_t> applied_writes = std::nullopt;
    /// The write `reason` is about, as its position in the peer's command. Empty: none, or not
    /// known.
    std::optional<std::uint32_t> failed_write = std::nullopt;
};

struct OperationResult
{
    std::uint64_t seq = 0;
    OperationRequest request;
    std::vector<TargetResult> targets; ///< one per peer, in the order the peers first appear
    [[nodiscard]] bool done() const noexcept;
};

/// Result of Hub::admit_bound_targets(): the operation is admitted under Hub::mutex_ without
/// calling AgentLink::send() yet; pass to Hub::flush_admitted() outside any caller lock.
struct AdmittedWrite
{
    std::uint64_t seq = 0;
    std::vector<std::string> to_flush;
    std::optional<OperationResult> snapshot;
};

/// What a subscriber receives. Peers, operations, values and the availability are kept as the
/// latest state per peer or operation; events are kept in order.
struct PeerUpdate
{
    PeerInfo peer;
    bool removed = false; ///< forget_peer(): the peer is gone from the directory
};
struct ValuesUpdate
{
    std::string peer;
    std::string incarnation; ///< the schema the values follow
    std::shared_ptr<const Snapshot> snapshot;
};
struct EventUpdate
{
    std::string peer;
    std::string incarnation;
    Event event;
};
struct OperationUpdate
{
    OperationResult operation;
};
/// The availability of all variables of a peer now (control::Availability): `states` has one
/// entry per variable of PeerInfo::schema of that incarnation, in its order (a variable that does
/// not report is Active). Only for a peer with a variable that reports
/// (VariableInfo::availability), and only to a subscription that asks
/// (SubscriptionOptions::availability). It is what the ECU's application said, passed on as it
/// is: the hub decides nothing by it (a write to an Inactive variable is routed like any other).
/// The states stay as they are when the peer disconnects.
struct AvailabilityUpdate
{
    std::string peer;
    std::string incarnation; ///< the schema the states follow
    std::vector<Availability> states;
};
/// One accepted availability report of a peer at the end of a step, together with the simulation
/// time at which each reporting variable transitioned to its current state.
struct AvailabilitySnapshot
{
    SimTime time{};
    std::uint64_t version = 0;
    std::vector<Availability> states;
    /// One entry per variable in schema order: the simulation time at which this variable first
    /// took its current state since the current connection's first live availability report, or
    /// empty for a variable that does not report availability.
    std::vector<std::optional<SimTime>> since;
};
struct StartCatalogUpdate
{
    std::shared_ptr<const StartCatalog> catalog;
};
using Update = std::variant<PeerUpdate, ValuesUpdate, EventUpdate, OperationUpdate, AvailabilityUpdate, StartCatalogUpdate>;

/// The latest sample of a peer, as Hub::latest_of() reads it.
struct LatestValues
{
    std::string participant;
    std::string incarnation;                  ///< of the sample's schema; "" if the hub has no such peer
    std::shared_ptr<const Snapshot> snapshot; ///< nullptr: no live sample (none yet since connect, disconnected, or unknown)
    bool virtual_time = false;                ///< PeerInfo::virtual_time (false if the hub has no such peer)
    bool connected = false;                   ///< PeerInfo::connected (false if the hub has no such peer)
    SimDuration step{};                       ///< PeerInfo::step (0 if unknown, real-time, or unspecified)
    SimDuration sample_period{};              ///< PeerInfo::sample_period (0: every step)
    std::vector<Availability> availability{}; ///< current availability in schema order when reported; else empty
    std::optional<SimTime> availability_time{}; ///< step time of `availability` when from a live report; else empty
    /// True if the peer was connected when mark_run_ending() ran and did not end via a fault
    /// disconnect (agent_ended(..., clean=false)).
    bool connected_at_run_end = false;
    /// True if mark_run_ending() had already run when latest_of() read the hub.
    bool run_ending = false;
    /// Hub's ConnectionId for the state this entry reflects: PeerInfo::connection_id on a live
    /// read (retained across disconnect while `connected == false`), RunEndState::connection
    /// when serving latched run-end state (`include_ended && run_ending`), or 0 for an unknown
    /// peer / peer disconnected before run end.
    ConnectionId connection_id = 0;
    /// Observed virtual time of this incarnation's actual first step (`PeerInfo::first_step` on a
    /// live read, latched `RunEndState::first_step` when serving run-end state), or empty if
    /// unobserved / unknown (never substituted with 0).
    std::optional<SimTime> first_step{};
    /// Unobserved first-step origin policy (`PeerInfo::first_step_origin` on a live read, latched
    /// `RunEndState::first_step_origin` when serving run-end state, or `FirstStepOrigin::Zero`
    /// for an unknown / disconnected-before-run-end peer).
    FirstStepOrigin first_step_origin = FirstStepOrigin::Zero;
};

/// Whether no sample or live availability report in `values` of a peer on the simulation's
/// time (LatestValues::virtual_time) is of a step that started after `now`. With a time state
/// read before the values that stood still at `now`, their values and availability are then
/// those of that moment (see Hub::latest_of()); a peer in real time is not looked at (its
/// samples carry another clock).
[[nodiscard]] bool none_after(const std::vector<LatestValues>& values, SimTime now) noexcept;

/// Whether a virtual-time agent with fixed `step` and `sample_period` starting at T = 0 executes
/// and publishes a sample at simulation time `now`. Returns false if `now < 0`, `step <= 0`
/// (step grid unknown), or `now` is not on the `step` grid. Matches `Agent::on_step_end()`.
[[nodiscard]] bool schedules_sample_at(SimTime now, SimDuration step, SimDuration sample_period) noexcept;

/// Whether a virtual-time agent with fixed `step`, `sample_period`, and observed actual first step
/// `first_step` executes and publishes a sample at simulation time `now`. Execution steps lie on
/// `first_step + k * step` (`k >= 0`); sampling follows `Agent::on_step_end()` (the first step at
/// `first_step` always samples, and later steps sample when crossing an absolute `sample_period`
/// multiple from virtual-time origin 0). Returns false if `now < 0`, `first_step < 0`, `step <= 0`,
/// `now < first_step`, or `(now - first_step)` is not a multiple of `step`.
[[nodiscard]] bool schedules_sample_at(SimTime now, SimDuration step, SimDuration sample_period,
                                       SimTime first_step) noexcept;

/// Classifies whether a single peer entry is `Settled`, `Waiting` (definitely schedules a sample
/// at `now` that has not yet arrived), or `Undetermined` (`first_step` is unobserved and
/// `first_step_origin == FirstStepOrigin::Unknown`, so whether a step executes at `now` cannot be
/// proven without an authoritative sample at or after `now`).
[[nodiscard]] SettleState peer_settle_state(const LatestValues& peer, SimTime now) noexcept;

/// Whether a single peer entry is settled at `now` (`peer_settle_state(v, now) == SettleState::Settled`).
[[nodiscard]] bool peer_settled_at(const LatestValues& v, SimTime now) noexcept;

/// Whether every peer entry in `values` is `SettleState::Settled` at `now`.
[[nodiscard]] bool all_settled_at(const std::vector<LatestValues>& values, SimTime now) noexcept;

/// Whether any peer entry in `values` is `SettleState::Waiting` at `now` (and therefore worth
/// waiting on event-driven sample delivery).
[[nodiscard]] bool any_waiting_at(const std::vector<LatestValues>& values, SimTime now) noexcept;

struct SubscriptionOptions
{
    std::vector<std::string> peers{}; ///< empty: all
    bool values = true;
    bool events = true;
    bool operations = true;
    /// The operations whose OperationRequest::client is one of these are not delivered at all
    /// (they are not dropped and not counted). Empty: every operation.
    std::vector<std::string> operation_clients_excluded{};
    /// AvailabilityUpdate for the peers with a variable that reports its availability: when such
    /// a peer connects as a new incarnation (the states its variables start with) and whenever
    /// its states change. Off unless asked for.
    bool availability = false;
    /// Opt-in: deliver the run's frozen StartCatalog once (via a dedicated slot, never mixed into
    /// the bounded event FIFO). Off unless asked for.
    bool start_catalog = false;
    /// Bound of the unread events and of the unread operation updates (each). Beyond it the
    /// oldest event, or the operation that changed longest ago, is dropped and counted. Peers,
    /// values and the availability keep one entry per peer. Must be > 0.
    std::size_t capacity = 1024;
};

class Hub;

/// The updates for one client. Thread safe.
class Subscription
{
public:
    /// Takes up to `max` updates (0: all), in this order: peers, the availability, operations (by
    /// seq), events (in order), values. Waits up to `timeout` if there is none and the
    /// subscription is open.
    std::vector<Update> poll(std::size_t max, std::chrono::milliseconds timeout);
    /// Updates dropped because a queue was full, since the subscription began.
    [[nodiscard]] std::uint64_t dropped() const;
    /// Ends the subscription: a waiting poll() returns, no more updates arrive.
    void close();
    [[nodiscard]] bool closed() const;

private:
    friend class Hub;
    explicit Subscription(SubscriptionOptions options) : options_(std::move(options)) {}
    [[nodiscard]] bool wants(const std::string& peer) const;
    /// Whether `op` goes to this subscription: operations asked for, its client not excluded, and
    /// one of its peers wanted.
    [[nodiscard]] bool wants(const OperationResult& op) const;
    // Called by the hub with its lock held.
    void put_peer(const PeerInfo& info, bool removed = false);
    void put_operation(const OperationResult& op);
    void put_event(EventUpdate update);
    void put_values(const std::string& peer, const std::string& incarnation, std::shared_ptr<const Snapshot> snapshot);
    void drop_values(const std::string& peer);
    /// The peer's entry is replaced by `update`, or removed for none.
    void put_availability(const std::string& peer, std::optional<AvailabilityUpdate> update);
    /// Sets the single dedicated slot for the run's frozen StartCatalog and wakes poll().
    void put_start_catalog(std::shared_ptr<const StartCatalog> catalog);

    SubscriptionOptions options_;
    mutable std::mutex mutex_;
    std::condition_variable cv_;
    bool closed_ = false;
    std::map<std::string, PeerUpdate> peers_;
    std::shared_ptr<const StartCatalog> pending_start_catalog_;
    std::map<std::uint64_t, std::pair<std::uint64_t, OperationResult>> operations_; ///< seq -> (change order, latest)
    std::map<std::uint64_t, std::uint64_t> change_index_; ///< change order -> seq
    std::uint64_t change_order_ = 0;
    std::deque<EventUpdate> events_;
    std::map<std::string, ValuesUpdate> values_;
    std::map<std::string, AvailabilityUpdate> availability_;
    std::uint64_t dropped_ = 0;
};

struct HubOptions
{
    /// Finished operations remembered for operation(); the oldest are forgotten beyond it. Open
    /// operations are not forgotten; they are bounded by the peers' max_pending. Must be > 0.
    std::size_t max_operations = 4096;
    /// The first sequence number. The default (the wall clock in microseconds) keeps numbers of
    /// a restarted server above those of the previous one, which agents may still hold.
    std::optional<std::uint64_t> first_seq{};
};

/// Shared immutable view of a peer's seen schema, built outside `Hub::mutex_` in
/// `Hub::agent_connected()` so lifecycle taps and recorders can share it without copying under lock.
using SchemaPtr = std::shared_ptr<const std::vector<VariableInfo>>;

/// Authoritative peer lifecycle transitions emitted via `Hub::set_lifecycle_tap()`.
enum class PeerLifecycleKind : std::uint8_t
{
    Connected, ///< a new generation connected (fires once per generation in `agent_connected()`)
    FirstStep, ///< `first_step` was latched by Hub on `sequence == 1` (fires once per generation)
};

/// One authoritative peer lifecycle event emitted under `Hub::mutex_` via `Hub::set_lifecycle_tap()`.
struct PeerLifecycleEvent
{
    PeerLifecycleKind kind = PeerLifecycleKind::Connected;
    std::string participant;
    std::string incarnation;
    std::uint64_t generation = 0;
    std::optional<SimTime> first_step{};
    FirstStepOrigin first_step_origin = FirstStepOrigin::Zero;
    SchemaPtr schema{};
};

/// The core of a control server. Thread safe: transports call the agent side, clients the client
/// side, from any threads. The hub never calls a link while it holds its own lock.
///
/// Every write() gets one sequence number, increasing across the hub, and is split into one
/// Command per peer that carries that number. The commands of a peer are sent in sequence order,
/// one at a time. The hub checks only that the peer is connected, has the variable, can write it
/// and has room (its max_pending); the agent checks the rest and decides the step.
class Hub
{
public:
    explicit Hub(HubOptions options = {});

    /// Sets the variable map of `participant` (empty: none): the names and values under which
    /// every client of the hub sees the variables of that participant's agent, and writes them.
    /// It takes effect when an agent of the participant connects; set it before (a connection
    /// that is there keeps what it had).
    ///
    /// Where it applies, with the map of the incarnation concerned (the seen schema is made
    /// outside the hub's lock and put in place under it; the other three run under the lock):
    /// - agent_connected(): the announced schema becomes the seen one (PeerInfo::schema, sources,
    ///   map_problems), once per connection.
    /// - agent_values(): a sample is converted before the hub keeps it, so latest(), latest_of(),
    ///   the values tap and every subscription share one converted sample. Its time and sequence
    ///   are the agent's.
    /// - write(): where the names are checked, each write becomes the executable's name and value
    ///   (MappedSchema::to_actual()); a value that cannot be converted makes the target Invalid,
    ///   and so does a write to a name of a mapping that was not applied (map_problems: the name
    ///   and the `from` of each; MappedSchema::not_writable()). Such a variable is still read, as
    ///   the executable announced it.
    ///   The request kept for the record has the names and values as the client gave them. The
    ///   converted command goes only to the incarnation it was converted for.
    /// - agent_submitted(), agent_result(): a reason that starts with the executable's name of a
    ///   variable gets the seen name in front.
    /// Events are not touched.
    void set_variable_map(const std::string& participant, VariableMap map);

    /// Retains monotonic incarnation-generation history for `participant` across `forget_peer()`
    /// (bounded to registered participants so arbitrary transient peer names do not grow memory).
    /// Call before any agent of `participant` connects; idempotent if called again, and ignores an
    /// empty name. Unregistered peers are not inserted into `incarnation_history_` and report
    /// generation `0` (unknown) in `with_connected_peer()`.
    void retain_incarnation_history(std::string participant);

    /// Declares that subsequent new incarnations of registered `participant` may join after
    /// virtual time 0 with an unknown actual first step (`FirstStepOrigin::Unknown`).
    ///
    /// Applies only to participants registered via `retain_incarnation_history()`; returns `false`
    /// without allocating history if `participant` is unregistered. On the first call for a
    /// registered participant, records its current `generation` as the boundary once; subsequent
    /// calls are idempotent and return `true`. Lasts for the `Hub`'s lifetime across all
    /// subsequent new generations (`generation > boundary`, including across `forget_peer()`,
    /// failed retries, and incarnation reuse), never affects the currently active or earlier
    /// generations (`generation <= boundary`), and an observed `first_step` (`sequence == 1`)
    /// always takes precedence.
    bool expect_late_join(std::string_view participant);

    // ---- agent side (transports) -----------------------------------------------------------

    /// An agent connected. The same participant with the same incarnation is the same process
    /// reconnecting: the new connection replaces the old one, and its open commands go on.
    /// Another incarnation is a restarted process: what was open for the old one becomes Unknown.
    /// In both cases the old link, if any, is closed (AgentLink::close()): also when the old
    /// process still runs (two processes with the same name), the old one learns that it was
    /// replaced instead of being ignored silently.
    /// std::invalid_argument for an empty participant name, no link or max_pending 0.
    ConnectionId agent_connected(PeerHello hello, std::shared_ptr<AgentLink> link);
    /// The connection is gone. Commands handed to it and not yet queued become Unknown (they may
    /// or may not have reached the agent), also when the connection was replaced already. If it is
    /// the peer's current connection, the peer is disconnected: its queued commands become
    /// Disconnected and commands not yet handed to a link become Invalid.
    void agent_disconnected(ConnectionId connection);
    /// Marks that the simulation run is beginning to stop or end (idempotent). Latches each
    /// known peer's run-end state so latest_of(..., include_ended=true) retains final values and
    /// availability only for peers that were connected when the run began ending, immune to later
    /// reconnects or newly arriving peers.
    void mark_run_ending();
    /// True once mark_run_ending() has run. Lock-free and safe to call from transport handlers.
    [[nodiscard]] bool is_run_ending() const noexcept { return run_ending_.load(std::memory_order_acquire); }
    /// The connection is gone and the agent's process will not connect again as this incarnation
    /// (a transport that knows: the participant left the simulation, or the agent said its last
    /// word): as agent_disconnected(), and if it was the peer's current connection, every command
    /// still open for the incarnation becomes Unknown with `reason` (no result will come), so
    /// that nothing waits for it. `clean == false` marks a fault/error disconnect (such as
    /// ParticipantState::Error), clearing the latched run-end state for `connection` even if it
    /// races with mark_run_ending().
    void agent_ended(ConnectionId connection, const std::string& reason, bool clean = true);
    /// What Agent::submit() returned for the command `seq`.
    void agent_submitted(ConnectionId connection, std::uint64_t seq, const SubmitResult& result);
    /// A result of the agent. Accepted from any connection of the incarnation the command was
    /// sent to (also after a reconnect, for a Disconnected command).
    void agent_result(ConnectionId connection, const CommandResult& result);
    /// The agent's latest sample (only from the current connection; an older sample and one that
    /// does not match the schema are ignored).
    void agent_values(ConnectionId connection, Snapshot snapshot);
    /// The availability of all variables of the agent at step `time`, in the order of its schema,
    /// and Agent::availability_version() of them (only from the current connection; states of an
    /// older version or earlier step time than the hub has, a duplicate `(time, version)`, a list
    /// that does not match the schema, and one from an agent none of whose variables report are
    /// ignored). A variable map does not touch it: the seen schema has the same variables in the
    /// same order.
    void agent_availability(ConnectionId connection, SimTime time, std::uint64_t version,
                            std::vector<Availability> states);
    void agent_events(ConnectionId connection, const std::vector<Event>& events, std::uint64_t agent_dropped = 0);
    /// Whether the active connection `connection` had variable-map problems when its schema was
    /// built in agent_connected(). False if unknown or without map problems.
    [[nodiscard]] bool connection_has_map_problems(ConnectionId connection) const;

    /// Invokes `fn()` under the hub's lock if and only if `participant` is currently connected on
    /// `expected_connection` (non-zero) with `expected_incarnation` (non-empty), a non-null link,
    /// and a live sample on that connection. `fn` must be short, non-blocking, and must not call
    /// back into the hub, transport, or user callbacks.
    [[nodiscard]] bool with_live_connection(std::string_view participant, ConnectionId expected_connection,
                                            std::string_view expected_incarnation,
                                            const std::function<void()>& fn) const;

    /// Invokes `fn(live_connection, live_incarnation, incarnation_generation)` under the hub's lock
    /// if and only if `participant` is currently connected on `expected_connection` (non-zero) with
    /// a non-null link and, when `expected_incarnation` is non-empty, matching incarnation.
    /// For a participant registered via `retain_incarnation_history()`, `incarnation_generation`
    /// starts at `1` on its first hello in this hub, increments by `1` on each different-incarnation
    /// replacement (including ABA), and stays unchanged across same-incarnation reconnects,
    /// persisting across `forget_peer()`. For an unregistered participant, `incarnation_generation`
    /// is `0` (unknown, never mistaken for generation `1`). Does not require a live sample on that
    /// connection. `fn` must be short, non-blocking, and must not call back into the hub,
    /// transport, SIL Kit, I/O, or user callbacks.
    [[nodiscard]] bool with_connected_peer(
        std::string_view participant, ConnectionId expected_connection, std::string_view expected_incarnation,
        const std::function<void(ConnectionId, std::string_view, std::uint64_t)>& fn) const;

    /// Publishes the run's frozen StartCatalog once (idempotent: a second call is ignored and
    /// returns false). Serialized with subscribe() under the Hub mutex; wakes waiting opt-in
    /// subscriptions immediately via their condition variable.
    bool publish_start_catalog(StartCatalog catalog);
    /// Returns the published StartCatalog, or nullptr if not yet published.
    [[nodiscard]] std::shared_ptr<const StartCatalog> start_catalog() const;

    // ---- client side ----------------------------------------------------------------------

    [[nodiscard]] std::vector<PeerInfo> peers() const;
    /// The latest sample of a peer (nullptr if none since its current incarnation connected).
    [[nodiscard]] std::shared_ptr<const Snapshot> latest(const std::string& peer) const;
    /// The latest samples of several peers as they are at one moment (one look under the hub's
    /// lock; the samples are shared, not copied). `peers` empty: every peer, by name. Else: one
    /// entry per name in the order given (a name given again is left out), also for a name the hub
    /// does not know (no incarnation, no sample).
    ///
    /// For a caller that wants the time and the values of one moment: read the time state first,
    /// then call this. Samples only get newer, so the values then hold everything the hub had when
    /// the time was read (with a transport on a time-synchronised participant: every step that
    /// started before that time), and none_after() tells whether they hold anything later.
    [[nodiscard]] std::vector<LatestValues> latest_of(const std::vector<std::string>& peers,
                                                      bool include_ended = false) const;
    /// Waits up to `timeout` only while any requested peer is `SettleState::Waiting` at `paused_at`
    /// (never waiting for `SettleState::Undetermined` peers). `peers` empty checks all known peers
    /// in the hub. Returns `true` iff every requested peer is `SettleState::Settled` upon return.
    [[nodiscard]] bool wait_settled(const std::vector<std::string>& peers, SimTime paused_at,
                                    std::chrono::milliseconds timeout) const;
    /// Removes a disconnected peer (subscribers get a PeerUpdate with removed); its open commands
    /// become Unknown. @returns false if it is connected or unknown.
    bool forget_peer(const std::string& peer);
    /// Routes the writes (grouped per peer, in the order given) and returns the operation's
    /// sequence number. std::invalid_argument if there are no writes or if any write sets both
    /// `value` and `item` or sets neither. The calling thread may also send commands of earlier
    /// operations to the same peers (one sender per peer), so it may wait for AgentLink::send().
    std::uint64_t write(OperationRequest request);
    /// Same as write(), except each target peer must appear in `expected` with a non-zero
    /// ConnectionId matching its current live connection under the hub's lock. A missing peer, 0,
    /// or a mismatched ConnectionId settles that peer's entire target as Invalid (applied_writes 0,
    /// failed_write empty) without sending to its link, while other target peers proceed normally.
    /// `expected` is borrowed only for the duration of this call and is never stored.
    std::uint64_t write_bound(OperationRequest request, const std::map<std::string, ConnectionId>& expected);
    /// Same as write_bound() above, additionally requiring a non-empty `incarnation` matching the
    /// peer's live boot generation alongside its non-zero `connection_id` under the hub's lock.
    std::uint64_t write_bound_targets(OperationRequest request, const std::map<std::string, PeerTarget>& expected);
    /// Admits a target-bound write under Hub::mutex_ (allocates seq, validates targets, enqueues
    /// into outboxes, records the operation, and captures an immediate post-intake snapshot)
    /// without calling flush() / AgentLink::send(). Call flush_admitted() outside caller locks.
    AdmittedWrite admit_bound_targets(OperationRequest request, const std::map<std::string, PeerTarget>& expected);
    /// Flushes outboxes for the peers returned by admit_bound_targets(), releasing Hub::mutex_
    /// around AgentLink::send().
    void flush_admitted(const AdmittedWrite& admitted);
    [[nodiscard]] std::optional<OperationResult> operation(std::uint64_t seq) const;
    /// Waits until no target of `seq` is Sent any more, e.g. before resuming a paused simulation.
    /// @returns the operation then (check that every target is Queued or final as wanted), or
    /// nullopt on timeout or for an unknown seq.
    std::optional<OperationResult> wait_queued(std::uint64_t seq, std::chrono::milliseconds timeout);
    /// Waits until every target is final. @returns the operation, or nullopt on timeout or for an
    /// unknown seq.
    std::optional<OperationResult> wait_done(std::uint64_t seq, std::chrono::milliseconds timeout);
    /// The current peers and their latest values are delivered first, and with
    /// SubscriptionOptions::availability the availability of the peers that report it.
    std::shared_ptr<Subscription> subscribe(SubscriptionOptions options = {});

    /// Every sample the hub takes, as it takes it: `participant`, the incarnation whose schema it
    /// follows, the sample (shared, not copied).
    using ValuesTap = std::function<void(const std::string& participant, const std::string& incarnation,
                                         const std::shared_ptr<const Snapshot>& sample)>;
    /// Sets the one tap of the hub (empty: none): it is called for every sample that agent_values()
    /// takes, in the order taken, on the thread of the transport that brings it and under the
    /// hub's lock. For a reader that must see every sample (a subscription keeps only the latest
    /// one per peer). It must be short, must not wait and must not call the hub: with
    /// control_silkit::HubTransport the whole simulation waits for it. Once this returns, the tap
    /// set before is not running and is not called again.
    void set_values_tap(ValuesTap tap);

    /// Every accepted availability report the hub takes, as it takes it: `participant`, the
    /// incarnation whose schema it follows, and the snapshot (shared, not copied).
    using AvailabilityTap = std::function<void(const std::string& participant, const std::string& incarnation,
                                               const std::shared_ptr<const AvailabilitySnapshot>& snapshot)>;
    /// Sets the one availability tap of the hub (empty: none): it is called for every report that
    /// agent_availability() accepts, in the order taken (including periodic resends whose states
    /// have not changed, before subscription deduplication), on the thread of the transport that
    /// brings it and under the hub's lock. It must be short, must not wait and must not call the
    /// hub: with control_silkit::HubTransport the whole simulation waits for it. Once this
    /// returns, the tap set before is not running and is not called again.
    void set_availability_tap(AvailabilityTap tap);

    /// Every batch of structured events the hub takes from an agent, as it takes it: `participant`,
    /// the incarnation, the events in step order, and `agent_dropped` (events dropped by the agent
    /// before reaching the hub, if reported; 0 otherwise).
    using EventsTap = std::function<void(const std::string& participant, const std::string& incarnation,
                                         std::span<const Event> events, std::uint64_t agent_dropped)>;
    /// Sets the one events tap of the hub (empty: none): it is called for every batch that
    /// agent_events() takes from the peer's current connection, in the order taken, on the thread
    /// of the transport that brings it and under the hub's lock. It must be short, must not wait
    /// and must not call the hub: with control_silkit::HubTransport the whole simulation waits for
    /// it. Once this returns, the tap set before is not running and is not called again.
    void set_events_tap(EventsTap tap);

    /// Called when a peer's connected incarnation disconnects (PeerInfo::connected transitions from
    /// true to false in agent_disconnected() / agent_ended(), or a connected incarnation is
    /// replaced by a different incarnation in agent_connected()): `participant` and the disconnected
    /// `incarnation`.
    using DisconnectTap = std::function<void(const std::string& participant, const std::string& incarnation)>;
    /// Sets the one disconnect tap of the hub (empty: none): it is called under the hub's lock on
    /// every true -> false transition of PeerInfo::connected in agent_disconnected() (including via
    /// agent_ended()) and whenever agent_connected() replaces a connected incarnation with a
    /// different incarnation. It must be short, must not wait and must not call the hub: with
    /// control_silkit::HubTransport the whole simulation waits for it. Once this returns, the tap
    /// set before is not running and is not called again.
    void set_disconnect_tap(DisconnectTap tap);

    /// Called when an existing incarnation reconnects in agent_connected() (either after
    /// agent_disconnected() or by directly replacing an active connection of the same incarnation):
    /// `participant` and the reconnected `incarnation`.
    using ReconnectTap = std::function<void(const std::string& participant, const std::string& incarnation)>;
    /// Sets the one reconnect tap of the hub (empty: none): it is called under the hub's lock
    /// whenever agent_connected() reconnects an existing incarnation and resets its live sample /
    /// availability caches. It must be short, must not wait and must not call the hub. Once this
    /// returns, the tap set before is not running and is not called again.
    void set_reconnect_tap(ReconnectTap tap);

    using SchemaPtr = vehicle_sil::control::SchemaPtr;
    /// Called under the hub's lock on authoritative generation-level lifecycle transitions:
    /// `Connected` (once per new generation in `agent_connected()`) and `FirstStep` (once per
    /// generation in `agent_values()` when Hub latches `PeerInfo::first_step` on `sequence == 1`).
    using LifecycleTap = std::function<void(const PeerLifecycleEvent& event)>;
    /// Sets the one lifecycle tap of the hub (empty: none). When installing a non-empty tap,
    /// atomically returns an initial `Connected` snapshot of all currently connected peers
    /// (including their current `generation`, `first_step`, `first_step_origin`, and `schema`)
    /// captured under `Hub::mutex_`. The tap must be short, must not wait, and must not call back
    /// into the hub. Once this returns, the tap set before is not running and is not called again.
    std::vector<PeerLifecycleEvent> set_lifecycle_tap(LifecycleTap tap);

private:
    struct PeerEntry
    {
        PeerInfo info;
        std::shared_ptr<AgentLink> link;
        ConnectionId connection = 0;
        std::size_t max_pending = 0;
        std::shared_ptr<const Snapshot> latest;
        /// True once a sample arrived on the current/last ConnectionId (cleared whenever
        /// agent_connected() establishes a new connection so latest_of(..., false) never serves
        /// stale values across mid-run disconnects/reconnects).
        bool has_live_sample = false;
        /// Immutable-to-reconnects snapshot of this peer latched when mark_run_ending() first ran.
        /// Only updated by in-flight agent_values() / agent_availability() from the latched
        /// `connection` or invalidated by a fault agent_ended(..., clean=false) on `connection`.
        struct RunEndState
        {
            bool known = false;
            bool connected = false;
            ConnectionId connection = 0;
            std::string incarnation;
            bool virtual_time = false;
            SimDuration step{};
            SimDuration sample_period{};
            std::shared_ptr<const Snapshot> snapshot;
            std::vector<Availability> availability;
            std::optional<SimTime> availability_time;
            std::optional<SimTime> first_step;
            FirstStepOrigin first_step_origin = FirstStepOrigin::Zero;
        };
        RunEndState run_end;
        std::shared_ptr<const MappedSchema> mapped; ///< of its incarnation; nullptr: no variable map
        SchemaPtr schema_ptr;                       ///< shared copy of `info.schema`, built outside `mutex_`
        /// Of its incarnation, one per variable: what the schema declares until the agent says
        /// otherwise (agent_availability()).
        std::vector<Availability> availability;
        std::uint64_t availability_version = 0; ///< of `availability`, as the agent counts
        bool reports_availability = false;      ///< a variable of the schema reports
        /// Step time of the latest live report currently reflected in `availability` (empty while
        /// `availability` still holds the incarnation's declared states).
        std::optional<SimTime> availability_time;
        /// True once a live availability report arrived on the current ConnectionId (not set on
        /// Hello; reset on disconnect and on every reconnect).
        bool has_live_availability = false;
        /// Step time of the last accepted live availability report on the current connection.
        std::optional<SimTime> last_availability_time;
        /// One per variable in schema order: step time at which each reporting variable entered
        /// its current state on the current connection (empty until the first live report, or for
        /// variables that do not report).
        std::vector<std::optional<SimTime>> availability_since;
        std::deque<std::uint64_t> outbox; ///< seqs to send, in order
        bool sending = false;            ///< a thread is in AgentLink::send() for this peer
        std::uint64_t generation = 0;    ///< unique per entry: tells an entry made again after forget_peer() apart
    };
    struct IncarnationHistory
    {
        std::string last_incarnation{};
        std::uint64_t generation = 0;
        std::optional<std::uint64_t> unknown_origin_after_generation{};
        FirstStepOrigin first_step_origin = FirstStepOrigin::Zero;
    };
    struct Target
    {
        TargetResult result;
        std::string incarnation; ///< the one the command was meant for
        Command command;         ///< kept until it is sent
        std::uint32_t writes = 0;      ///< of the command (which is not kept)
        bool writes_parameter = false; ///< one of them is for a parameter
        ConnectionId bound_connection = 0; ///< non-zero for write_bound(): send only on this exact connection
        ConnectionId handed_to = 0; ///< the connection whose link took it
    };
    struct Operation
    {
        std::uint64_t seq = 0;
        OperationRequest request;
        std::vector<Target> targets;
        bool finished = false;
    };
    struct Connection
    {
        std::string participant;
        std::string incarnation;
        bool has_map_problems = false;
    };

    [[nodiscard]] static OperationResult view(const Operation& op);
    [[nodiscard]] const Connection* connection(ConnectionId id) const;
    Target* find_target(const std::string& participant, const std::string& incarnation, std::uint64_t seq);
    [[nodiscard]] std::size_t open_targets(const std::string& participant) const;
    /// Settles the open targets of `participant`/`incarnation` whose status is `from` (Unknown:
    /// every open one) to `status`.
    void settle_open(const std::string& participant, const std::string& incarnation, TargetStatus from_at_least,
                     TargetStatus status, const std::string& reason);
    void target_changed(Operation& op);
    void for_subscribers(const std::string& peer, const std::function<void(Subscription&)>& fn);
    void announce_peer(const PeerEntry& entry);
    /// The peer's availability to the subscriptions that ask for it.
    void announce_availability(const PeerEntry& entry);
    /// An agent's reason in the names the clients see (with the hub's lock held).
    [[nodiscard]] std::string reason_as_seen(const std::string& participant, const std::string& reason) const;
    void forget_finished();
    /// Disconnects `id` while `mutex_` is held, moving any replaced link into `old_link` so the
    /// caller can destroy it after unlocking `mutex_`.
    void disconnect_locked(ConnectionId id, std::shared_ptr<AgentLink>& old_link);
    /// Commands still in the outbox (never handed to the link) become Invalid.
    void drop_outbox(PeerEntry& entry, const std::string& reason);
    /// Drops only bound outbox commands whose `bound_connection` differs from `live_connection`.
    void drop_mismatched_bound_outbox(PeerEntry& entry, ConnectionId live_connection, const std::string& reason);
    /// Shared admission implementation of write(), write_bound(), write_bound_targets(), and
    /// admit_bound_targets() (never calls flush() / AgentLink::send()).
    AdmittedWrite admit_impl(OperationRequest request, const std::map<std::string, ConnectionId>* expected_connections,
                             const std::map<std::string, PeerTarget>* expected_targets);
    /// Sends what the peer's outbox holds, one command at a time, releasing `lock` around send().
    void flush(const std::string& participant, std::unique_lock<std::mutex>& lock);

    HubOptions options_;
    mutable std::mutex mutex_;
    std::condition_variable changed_;
    mutable std::condition_variable values_changed_;
    std::uint64_t next_seq_;
    ConnectionId next_connection_ = 1;
    std::atomic<bool> run_ending_{false};
    std::map<std::string, PeerEntry, std::less<>> peers_;
    std::map<ConnectionId, Connection> connections_;
    std::map<std::uint64_t, Operation> operations_;
    std::deque<std::uint64_t> finished_; ///< finished operations, oldest first
    /// The seq of every operation in operations_ that is not finished, so that counting a peer's
    /// commands in flight does not walk the finished ones kept for operation(). Added only after
    /// write() inserts an operation, removed only where target_changed() finishes it; an operation
    /// leaves operations_ (forget_finished()) only once finished.
    std::set<std::uint64_t> open_;
    std::vector<std::weak_ptr<Subscription>> subscriptions_;
    std::shared_ptr<const StartCatalog> start_catalog_;
    ValuesTap values_tap_;
    AvailabilityTap availability_tap_;
    EventsTap events_tap_;
    DisconnectTap disconnect_tap_;
    ReconnectTap reconnect_tap_;
    LifecycleTap lifecycle_tap_;
    std::map<std::string, VariableMap, std::less<>> variable_maps_;
    /// Per-registered-participant distinct-incarnation generation history under `mutex_`,
    /// populated only via `retain_incarnation_history()` and preserved across `forget_peer()` so
    /// recreating a `PeerEntry` never resets a registered participant's generation to 1 while
    /// unregistered transient peer names retain zero state.
    std::map<std::string, IncarnationHistory, std::less<>> incarnation_history_;
};

} // namespace vehicle_sil::control
