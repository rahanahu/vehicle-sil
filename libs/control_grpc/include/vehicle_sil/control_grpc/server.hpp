// SPDX-License-Identifier: MIT
//
// The control server: a vehicle_sil::control::Hub served over gRPC (Control API v1), with the
// time gate of a SimulationController (vehicle_sil::control_grpc).
#pragma once

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/core/controller_snapshot.hpp"
#include "vehicle_sil/core/sim_time.hpp"

#include <array>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil {
class SimulationController;
} // namespace vehicle_sil

namespace vehicle_sil::control_grpc {

/// Where the simulation time stands, as the server reports it (vehicle_sil::TimeView).
using TimeView = vehicle_sil::TimeView;

/// The time operations the server offers. All are thread safe and do not wait, except
/// wait_paused(). Errors: std::invalid_argument or std::logic_error (reported to the client as
/// INVALID_ARGUMENT and FAILED_PRECONDITION); Refused, a std::logic_error, also tells the client
/// a code for why.
class TimeControl
{
public:
    virtual ~TimeControl() = default;
    [[nodiscard]] virtual TimeView state() const = 0;
    virtual void pause(std::optional<SimTime> at) = 0;
    virtual void resume() = 0;
    virtual void run_until(SimTime t) = 0;
    virtual void step(SimDuration d) = 0;
    virtual void set_speed(std::optional<double> speed) = 0;
    /// The time it stands still at, or empty on the timeout and once the simulation is over (or
    /// Refused, which then says why it is over).
    virtual std::optional<SimTime> wait_paused(std::chrono::milliseconds timeout) = 0;
    /// Asks the simulation to stop; does not wait for it.
    virtual void stop(const std::string& reason) = 0;
    /// The participants of the simulation and their SIL Kit lifecycle state ("" if not seen yet),
    /// as the controller sees them through the registry (on any PC, with or without an agent).
    [[nodiscard]] virtual std::vector<std::pair<std::string, std::string>> participants() const = 0;
    /// The first required participant that has left the running simulation, with its state
    /// (FailureCheck::left_participant()); empty if none. Pure: an implementation that forgot it
    /// would let a simulation run on after a participant left, without a word.
    [[nodiscard]] virtual std::optional<LeftParticipant> left_participant() const = 0;
};

/// The time gate of `controller` (SimulationControllerOptions::time_control must be set).
/// The controller must outlive the result.
[[nodiscard]] std::unique_ptr<TimeControl> time_control_of(SimulationController& controller);

// ---- live CAN ring buffer query interface (decoupled from vehicle_sil::scenario/runner) ---------

enum class CanDaKind
{
    Specific,
    Global,
    None,
};

enum class CanScanDirection
{
    Forward,
    Backward,
};

struct CanFilter
{
    std::vector<std::string> can_networks{};
    std::vector<std::uint32_t> can_ids{};
    std::string can_id_prefix{};
    std::optional<bool> extended{};
    std::optional<bool> rtr{};
    std::optional<bool> fd{};
    std::vector<std::uint32_t> pgns{};
    std::string pgn_prefix{};
    std::vector<std::uint8_t> sas{};
    std::vector<std::uint8_t> das{};
    std::optional<CanDaKind> da_kind{};
    std::optional<std::int64_t> from_ns{};
    std::optional<std::int64_t> to_ns{};
};

struct CanRetention
{
    bool available = false;
    bool recording = false;
    bool closed = false;
    bool clean_close = true;
    std::uint64_t max_bytes = 0;
    std::uint64_t retained_bytes = 0;
    std::uint32_t chunk_count = 0;
    std::uint32_t chunk_target_bytes = 0;
    std::uint64_t total_frames = 0;
    std::uint64_t retained_frames = 0;
    std::uint64_t dropped_frames = 0;
    std::uint64_t untimed_dropped = 0;
    std::uint64_t oldest_seq = 0;
    std::uint64_t latest_seq = 0;
    std::optional<std::int64_t> oldest_at_ns{};
    std::optional<std::int64_t> latest_at_ns{};
};

struct CanNetworkSummary
{
    std::string name{};
    std::uint64_t total_frames = 0;
    std::uint64_t dropped_frames = 0;
    std::uint64_t untimed_dropped = 0;
    std::optional<std::int64_t> dropped_from_ns{};
    std::optional<std::int64_t> dropped_before_ns{};
};

struct CanSummaryResult
{
    CanRetention retention{};
    std::vector<CanNetworkSummary> can_networks{};
};

struct CanFrameRecord
{
    std::uint64_t seq = 0;
    std::int64_t at_ns = 0;
    std::uint16_t net_idx = 0;
    std::uint32_t id = 0;
    std::uint8_t flags = 0;
    std::uint8_t dlc = 0;
    std::uint8_t data_len = 0;
    std::array<std::uint8_t, 64> data{};
};

struct CanQueryRequest
{
    CanFilter filter{};
    CanScanDirection direction = CanScanDirection::Forward;
    std::optional<std::uint64_t> after_seq{};
    std::optional<std::uint64_t> before_seq{};
    std::uint32_t limit = 500;
    std::uint32_t scan_limit_chunks = 64;
};

struct CanQueryResult
{
    CanRetention retention{};
    std::vector<std::string> can_networks{};
    std::vector<CanFrameRecord> items{};
    bool has_more = false;
    bool scan_limited = false;
    std::optional<std::uint64_t> cursor_seq{};
    std::uint32_t scanned_chunks = 0;
    std::uint32_t skipped_chunks = 0;
    std::uint32_t total_chunks_in_range = 0;
    bool requested_evicted = false;
};

struct CanBucketsRequest
{
    CanFilter filter{};
    std::optional<std::int64_t> from_ns{};
    std::optional<std::int64_t> to_ns{};
    std::uint32_t bucket_count = 120;
    std::uint32_t scan_limit_chunks = 256;
    std::optional<std::uint64_t> after_seq{};
    bool exact = false;
};

struct CanBucket
{
    std::int64_t from_ns = 0;
    std::int64_t to_ns = 0;
    std::uint64_t count = 0;
    std::uint64_t first_seq = 0;
    std::uint64_t last_seq = 0;
};

struct CanBucketsResult
{
    CanRetention retention{};
    std::vector<CanBucket> buckets{};
    bool approximate = false;
    bool complete = true;
    std::optional<std::uint64_t> cursor_seq{};
    std::uint32_t scanned_chunks = 0;
    std::uint32_t skipped_chunks = 0;
};

inline constexpr std::uint32_t kDefaultCanLatestMaxKeys = 4096;
inline constexpr std::uint32_t kMaxCanLatestMaxKeys = 65536;

struct CanLatestEntry
{
    CanFrameRecord latest{};
    std::optional<std::vector<std::uint8_t>> prev_data{};
    std::optional<std::uint8_t> prev_dlc{};
    std::uint64_t count = 0;
    std::optional<std::int64_t> last_interval_ns{};
    std::optional<std::int64_t> last_at_ns{};
};

struct CanLatestResult
{
    CanRetention retention{};
    std::vector<std::string> can_networks{};
    std::vector<CanLatestEntry> entries{};
    std::uint64_t overflow = 0;
};

enum class CanJ1939Transport : std::uint8_t
{
    Single = 0,
    Bam = 1,
    RtsCts = 2,
};

enum class CanJ1939MessageStatus : std::uint8_t
{
    Complete = 0,
    InProgress = 1,
    Incomplete = 2,
    AbortedBySender = 3,
    AbortedByReceiver = 4,
    TimedOut = 5,
    Replaced = 6,
    Lost = 7,
    Refused = 8,
    Evicted = 9,
    Orphan = 10,
};

enum class CanJ1939FrameRole : std::uint8_t
{
    Single = 0,
    Bam = 1,
    Rts = 2,
    Cts = 3,
    Data = 4,
    EndOfMsgAck = 5,
    Abort = 6,
    OrphanData = 7,
    OrphanControl = 8,
    MalformedAnnouncement = 9,
    NoSession = 10,
};

struct CanJ1939MessageFilter
{
    std::vector<std::string> can_networks{};
    std::vector<std::uint32_t> pgns{};
    std::string pgn_prefix{};
    std::vector<std::uint8_t> sas{};
    std::vector<std::uint8_t> das{};
    std::optional<CanDaKind> da_kind{};
    std::vector<CanJ1939Transport> transports{};
    std::vector<CanJ1939MessageStatus> statuses{};
    std::optional<std::int64_t> from_ns{};
    std::optional<std::int64_t> to_ns{};
};

struct CanJ1939Message
{
    std::uint64_t first_seq = 0;
    std::uint64_t last_seq = 0;
    std::int64_t at_ns = 0;
    std::int64_t started_at_ns = 0;
    std::optional<std::int64_t> ack_at_ns{};
    std::uint16_t net_idx = 0;
    CanJ1939Transport transport = CanJ1939Transport::Single;
    CanJ1939MessageStatus status = CanJ1939MessageStatus::Complete;
    std::uint8_t abort_reason = 0;
    std::uint8_t priority = 6;
    std::uint32_t pgn = 0;
    bool has_pgn = true;
    bool pdu1 = false;
    std::uint8_t sa = 0;
    std::optional<std::uint8_t> da{};
    CanDaKind da_kind = CanDaKind::None;
    std::uint32_t length = 0;
    std::uint32_t expected_length = 0;
    std::uint16_t packets_expected = 1;
    std::uint16_t packets_received = 1;
    std::uint32_t frame_count = 1;
    std::uint32_t retransmit_count = 0;
    std::uint32_t conflicting_packets = 0;
    std::vector<std::uint8_t> data{};
};

struct CanJ1939ConstituentFrame
{
    CanFrameRecord frame{};
    CanJ1939FrameRole role = CanJ1939FrameRole::Single;
    std::optional<std::uint8_t> tp_seq{};
    bool retransmit = false;
    bool conflicting = false;
    bool bad_packet = false;
    bool from_responder = false;
};

struct CanJ1939MessagesRequest
{
    CanJ1939MessageFilter filter{};
    CanScanDirection direction = CanScanDirection::Forward;
    std::optional<std::int64_t> after_at_ns{};
    std::optional<std::uint64_t> after_seq{};
    std::optional<std::int64_t> before_at_ns{};
    std::optional<std::uint64_t> before_seq{};
    std::uint32_t limit = 500;
    std::uint32_t scan_limit_chunks = 64;
};

struct CanJ1939MessagesResult
{
    CanRetention retention{};
    std::vector<std::string> can_networks{};
    std::vector<CanJ1939Message> items{};
    bool has_more = false;
    bool scan_limited = false;
    std::optional<std::int64_t> cursor_at_ns{};
    std::optional<std::uint64_t> cursor_seq{};
    std::uint32_t scanned_chunks = 0;
    std::uint32_t skipped_chunks = 0;
    std::uint32_t total_chunks_in_range = 0;
    bool requested_evicted = false;
    std::uint64_t skipped_non_j1939_frames = 0;
};

struct CanJ1939MessageDetailResult
{
    CanRetention retention{};
    std::vector<std::string> can_networks{};
    bool found = false;
    bool evicted = false;
    bool partial_frames_evicted = false;
    CanJ1939Message message{};
    std::vector<CanJ1939ConstituentFrame> frames{};
};

/// Read-only, thread-safe, non-blocking live CAN query backend served by ControlService.
class CanQuerySource
{
public:
    virtual ~CanQuerySource() = default;
    [[nodiscard]] virtual CanSummaryResult summary() const = 0;
    [[nodiscard]] virtual CanQueryResult query(const CanQueryRequest& request) const = 0;
    [[nodiscard]] virtual CanBucketsResult buckets(const CanBucketsRequest& request) const = 0;
    [[nodiscard]] virtual CanLatestResult latest(std::uint32_t max_keys = kDefaultCanLatestMaxKeys) const = 0;
    [[nodiscard]] virtual CanJ1939MessagesResult j1939_messages(const CanJ1939MessagesRequest&) const
    {
        CanJ1939MessagesResult empty;
        empty.retention.available = false;
        return empty;
    }
    [[nodiscard]] virtual CanJ1939MessageDetailResult j1939_message_detail(std::uint64_t) const
    {
        CanJ1939MessageDetailResult empty;
        empty.retention.available = false;
        return empty;
    }
};

/// What a client may do. Each role includes the ones before it.
enum class Role
{
    Viewer,   ///< read: peers, values, operations, watch, time, snapshots
    Operator, ///< and change: write variables, pause, resume, step, run until, speed
    Admin,    ///< and end the simulation: stop
};

/// A client's credential: a bearer token ("authorization: Bearer <token>").
struct Credential
{
    std::string name;  ///< for the audit log
    std::string token; ///< a long random secret
    Role role = Role::Viewer;
};

/// Reads credentials from a text file: one per line, "<role> <name> <token>" (role: viewer,
/// operator, admin). A word that starts with '#' starts a comment. A token has at least 16
/// characters and is not repeated. An "agent" line (agents connected with a token once; they
/// reach the hub over SIL Kit now) is an error that says to delete it. std::runtime_error on
/// errors, with the file, the line and how to fix it.
[[nodiscard]] std::vector<Credential> load_credentials(const std::string& path);
/// load_credentials() of the text of such a file (`source`: the file's name in the messages). The
/// messages name the line and what is wrong with it, never a word of it (one may be a token).
[[nodiscard]] std::vector<Credential> parse_credentials(const std::string& text, const std::string& source);

struct SecurityOptions
{
    /// PEM text of the server's certificate chain and private key. Both set: TLS.
    std::string certificate_chain_pem{};
    std::string private_key_pem{};
    /// Empty: no authentication; every client may do everything.
    std::vector<Credential> credentials{};
    /// Listening on an address other than the loopback needs TLS and credentials unless this is
    /// set (std::invalid_argument otherwise).
    bool allow_insecure = false;
};

/// Whether `listen` (a gRPC address) is only reachable from this computer: localhost, [::1], a
/// numeric 127.x.y.z, or a unix: socket. Another address needs TLS and credentials
/// (SecurityOptions::allow_insecure).
[[nodiscard]] bool is_loopback_address(const std::string& listen);

/// Why the server cannot listen on `listen` when it is a unix: address whose path is longer than
/// a socket's address holds on this system (what is wrong and what to do), or empty. The server
/// refuses such an address with this text (std::runtime_error). A %XX in the path counts as the
/// one byte it stands for. Always empty on Windows.
[[nodiscard]] std::string unix_socket_path_problem(const std::string& listen);

/// The name of the trailing metadata that says why a call was refused, for a client that must
/// tell the refusals apart without reading the message (ObserveOnly::reason, Refused::reason()).
inline constexpr const char* kRefusalReasonKey = "vehicle-sil-reason";

/// The name of the metadata a client names the run it means with (ServerOptions::run).
inline constexpr const char* kRunKey = "vehicle-sil-run";
/// The refusal reasons (kRefusalReasonKey) of a call for another run (ServerOptions::run): a call
/// without the run where it is required, and a call that names another run.
inline constexpr const char* kRunRequired = "run-required";
inline constexpr const char* kRunChanged = "run-changed";

/// What a TimeControl or PeerControl operation throws when it refuses the call for a reason that a
/// program must tell apart: the client gets FAILED_PRECONDITION with what(), and reason() as the
/// trailing metadata kRefusalReasonKey (left out unless it is a word of a-z, 0-9 and '-').
class Refused : public std::logic_error
{
public:
    Refused(std::string reason, const std::string& message) : std::logic_error(message), reason_(std::move(reason)) {}
    [[nodiscard]] const std::string& reason() const noexcept { return reason_; }

private:
    std::string reason_;
};

/// What a PeerControl operation throws when the caller lacks the role required for the operation
/// (for example, stopping the last live virtual ECU when the run cannot pause at zero ECUs): the
/// client gets PERMISSION_DENIED with what(), and reason() as the trailing metadata
/// kRefusalReasonKey (left out unless it is a word of a-z, 0-9 and '-').
class PermissionDenied : public std::logic_error
{
public:
    PermissionDenied(std::string reason, const std::string& message) :
      std::logic_error(message), reason_(std::move(reason)) {}
    [[nodiscard]] const std::string& reason() const noexcept { return reason_; }

private:
    std::string reason_;
};

// ---- individual peer lifecycle control interface (decoupled from runner/launch/config) ---------

enum class PeerOpStatus
{
    Ok,
    TimedOut,
    Cancelled,
};

struct PeerInputValue
{
    std::string name{};
    control::Value value{};
};

struct PreparePeerResult
{
    struct Port
    {
        std::string executable_port;
        std::vector<std::string> candidate_buses;
    };
    PeerOpStatus status = PeerOpStatus::Ok;
    std::string peer;
    std::string selection_id;
    std::vector<Port> ports;
    std::string detail;
};

struct StartPeerRequest
{
    std::string peer{};
    std::vector<PeerInputValue> initial_inputs{};
    /// Only for the run's designated GUI Operator. The registered peer field stays empty.
    struct LocalDefinition
    {
        struct Assignment
        {
            std::string executable_port;
            std::string simulation_bus;
        };
        std::string peer;
        std::string resolved_path;
        std::string sha256;
        std::vector<Assignment> assignments;
        std::string selection_id;
    };
    std::optional<LocalDefinition> local_definition{};
};

struct StartPeerResult
{
    PeerOpStatus status = PeerOpStatus::Ok;
    std::string peer{};
    control::ConnectionId connection_id = 0;
    std::string incarnation{};
    std::string detail{};
};

struct StopPeerRequest
{
    std::string peer{};
    control::ConnectionId connection_id = 0;
    std::string incarnation{};
    bool allow_run_end = false;
};

struct StopPeerResult
{
    PeerOpStatus status = PeerOpStatus::Ok;
    std::string peer{};
    control::ConnectionId connection_id = 0;
    std::string incarnation{};
    bool forced = false;
    std::string detail{};
};

struct PeerOpContext
{
    std::chrono::steady_clock::time_point deadline{};
    std::function<bool()> is_cancelled{};
    /// Result of this call's local peer authorization, never supplied by the client.
    bool local_peer_authorized = false;

    [[nodiscard]] bool cancelled() const { return is_cancelled && is_cancelled(); }
};

/// Thread-safe individual peer Start/Stop backend served by ControlService (StartPeer / StopPeer).
/// Distinct from TimeControl so TimeControl operations remain non-blocking.
class PeerControl
{
public:
    virtual ~PeerControl() = default;
    [[nodiscard]] virtual PreparePeerResult prepare_peer(const std::string&, const std::string&, bool,
                                                         const PeerOpContext&)
    {
        throw Refused("launcher-unsupported", "local peer preparation is unavailable");
    }
    [[nodiscard]] virtual StartPeerResult start_peer(const StartPeerRequest& request, const PeerOpContext& ctx) = 0;
    [[nodiscard]] virtual StopPeerResult stop_peer(const StopPeerRequest& request, const PeerOpContext& ctx) = 0;
};

/// A server whose clients do not change what the simulation computes (ServerOptions::observe_only).
struct ObserveOnly
{
    /// The calls it refuses.
    enum class Refuses
    {
        /// Every call that changes the simulation: Write, ForgetPeer, Pause, Resume, RunUntil, Step,
        /// SetSpeed. The server only shows the simulation.
        Changes,
        /// Write and ForgetPeer alone. The time operations go to ServerOptions::time as always:
        /// for a simulation whose result does not depend on where the time stands still or on its
        /// speed, but does on what is written.
        Writes,
    };
    /// Why, for programs: a short lower-case ASCII word ("scenario-running"), sent as the trailing
    /// metadata kRefusalReasonKey of every refused call.
    std::string reason;
    /// Why, and what to do instead, for people: the refusal is "cannot <action>: <message>".
    std::string message;
    Refuses refuses = Refuses::Changes;
};

/// A dynamic write refusal returned by ServerOptions::write_refusal for Effect::Write RPCs.
struct WriteRefusal
{
    std::string reason;
    std::string message;
};

struct ServerOptions
{
    /// gRPC address to listen on; port 0 picks a free port (see ControlServer::port()).
    std::string listen = "127.0.0.1:0";
    control::HubOptions hub{};
    /// The hub to serve instead of a hub of the server's own (`hub` is then not used). Must
    /// outlive the server. The server does not connect agents: the caller connects them to the
    /// hub (control_silkit::HubTransport over SIL Kit).
    control::Hub* external_hub = nullptr;
    /// The time operations; nullptr: GetTime reports available = false and the others fail.
    /// Must outlive the server, or until shutdown() returns.
    TimeControl* time = nullptr;
    /// Optional read-only live CAN query source (--record-can); null: CAN RPCs report available = false.
    std::shared_ptr<CanQuerySource> can_query{};
    /// Optional individual peer Start/Stop controller; non-null advertises "peer-control-v1" in PingReply.features.
    std::shared_ptr<PeerControl> peer_control{};
    /// Capacity of a Watch whose request leaves it 0, and the largest a request may ask for.
    std::size_t default_watch_capacity = 1024;
    std::size_t max_watch_capacity = 65536;
    /// The longest a WaitOperation or WaitPaused may wait.
    std::chrono::milliseconds max_wait{60000};
    /// Calls that wait (Watch, WaitOperation, WaitPaused) at the same time; each holds a thread
    /// of the server. More are refused with RESOURCE_EXHAUSTED. Must be > 0.
    std::size_t max_waiting_calls = 256;
    /// Writes in one Write request (INVALID_ARGUMENT beyond). Must be > 0.
    std::size_t max_writes_per_request = 4096;
    /// Peer names in one GetSnapshot request (INVALID_ARGUMENT beyond). Must be > 0.
    std::size_t max_peers_per_request = 1024;
    /// The largest GetSnapshot reply, in bytes (RESOURCE_EXHAUSTED beyond, with the advice to ask
    /// for fewer peers). The default is what a gRPC client receives unless it was told otherwise.
    std::size_t max_snapshot_bytes = std::size_t{4} * 1024 * 1024;
    SecurityOptions security{};
    /// Set: the server only shows the simulation. Every call that changes it (Write, ForgetPeer,
    /// Pause, Resume, RunUntil, Step, SetSpeed; with ObserveOnly::Refuses::Writes only the first
    /// two) is refused with FAILED_PRECONDITION for every role, before it reaches the hub or
    /// `time`, with a line in the audit log. The calls that read or wait are served as always, and
    /// so is Stop (a simulation can always be ended).
    std::optional<ObserveOnly> observe_only{};
    /// Optional dynamic refusal checked for Effect::Write RPCs (Write, ForgetPeer) before reaching
    /// the hub, and for eligible Ping calls before checking local peer availability.
    /// Evaluated under the caller's own synchronization; empty permits the write.
    std::function<std::optional<WriteRefusal>()> write_refusal{};
    /// The ID of the run the server belongs to: an opaque string of printable ASCII without spaces,
    /// at most 128 bytes (std::invalid_argument otherwise). When empty, ControlServer generates
    /// one unique valid non-empty ID at construction for the lifetime of this server instance
    /// (std::runtime_error if ID generation fails); an explicit non-empty value is validated and
    /// preserved untouched (never auto-replaced). Ping always reports the effective non-empty ID
    /// (PingReply.run). Every other call that carries the metadata kRunKey with another value is
    /// refused with FAILED_PRECONDITION and the reason kRunChanged, after the authentication and
    /// the role and before anything else: so a client of an earlier run, whose channel reconnected
    /// by itself to a later server at the same address, cannot act on this one. Not a credential:
    /// whoever may call Ping can read it.
    std::string run{};
    /// Every call but Ping must carry kRunKey (refused with the reason kRunRequired without it).
    /// Applies to both explicit and auto-generated `run` IDs. false: a call without it is served.
    bool run_required = false;
    /// Called with one line for every call that changes something (write, time operations) and
    /// for refused calls: who, from where, what, and the outcome; always prefixed with
    /// "[run <run>] " using the server's effective run ID (explicit or auto-generated; one audit
    /// file can hold the lines of several runs). Control
    /// characters become '?' and a line is cut at about 1000 bytes. Refused calls are thinned
    /// out (anyone who reaches the port can make them): at most 20 lines per second, and a line
    /// with the number left out. Must be thread safe.
    std::function<void(const std::string& line)> audit{};
    /// How often the server reads `time` for Watch, ListPeers and simulation() (0: only when
    /// simulation()->poll() is called), and the grace of its failure check (SimulationMonitor).
    std::chrono::milliseconds monitor_period{50};
    std::chrono::steady_clock::duration leave_grace = kDefaultLeaveGrace;
    /// Operator name designated by the launcher for local peer definitions in this run only.
    /// Empty means no designation. This is never a bearer token.
    std::string gui_operator{};
    /// Optional read-only availability check for Ping. Leave unset unless this
    /// backend supports local definitions. Check current admission including scenario
    /// restrictions in one snapshot. StartPeer always checks admission anew.
    std::function<bool()> local_peer_start_available{};
    std::function<std::vector<std::string>()> accepted_local_definitions{};
};

class SimulationMonitor;

/// Serves the Control API to clients (ControlService) for a hub whose agents someone else
/// connects (control_silkit::HubTransport). Starts listening in the constructor
/// (std::runtime_error if it cannot) and stops in the destructor.
class ControlServer
{
public:
    explicit ControlServer(ServerOptions options);
    ~ControlServer();
    ControlServer(const ControlServer&) = delete;
    ControlServer& operator=(const ControlServer&) = delete;

    /// The port the server listens on.
    [[nodiscard]] int port() const noexcept;
    [[nodiscard]] control::Hub& hub() noexcept;
    /// The monitor of `time` (its snapshot and its changes); nullptr without ServerOptions::time.
    [[nodiscard]] SimulationMonitor* simulation() noexcept;
    /// Polls the simulation monitor once and waits up to `timeout` for a connected or
    /// credentialed client to collect a post-end GetSnapshot (or disconnect) before shutdown.
    void wait_for_final_snapshot(std::chrono::milliseconds timeout,
                                 const std::function<bool()>& should_abort = {});
    /// Stops serving and stops the simulation monitor: open watches and waits end, and the server
    /// no longer reads `time`. Idempotent.
    void shutdown();

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace vehicle_sil::control_grpc
