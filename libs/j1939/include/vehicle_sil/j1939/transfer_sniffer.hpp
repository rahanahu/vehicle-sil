// SPDX-License-Identifier: MIT
//
// TransferSniffer: follows the transport protocol transfers of other ECUs from the frames on
// the bus and reports how each one ended, with the assembled message if it completed. It only
// listens: it sends nothing, has no timers and reads no clock.
//
// Depends on the value types only (types.hpp): no Network, so it also works on raw CAN frames
// (can::RawChannel) without the rest of the stack.
//
// NOT COMPARED WITH THE STANDARD. The rules below follow the receiver of this repository's
// engine (a completed transfer without conflicting packets gives the message the receiving node
// of the engine gets). Where
// another stack may differ, SnifferOptions has a value to change: the timeouts, when a
// transfer counts as complete and what a second announcement does.
#pragma once

#include "vehicle_sil/can/frame.hpp"
#include "vehicle_sil/core/sim_time.hpp"
#include "vehicle_sil/j1939/types.hpp"

#include <bitset>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <exception>
#include <functional>
#include <optional>
#include <span>
#include <vector>

namespace vehicle_sil::j1939 {

/// One frame of the bus with its 29-bit identifier decoded (a frame, not an assembled message).
struct SniffFrame
{
    SimTime time{};
    Pgn pgn{};
    Priority priority = kDefaultPriority;
    Address source = kNullAddress;
    Address destination = kGlobalAddress;
    std::span<const std::uint8_t> data{}; ///< Read during the call only.
    std::uint64_t tag = 0; ///< Optional caller-assigned opaque frame tag (e.g. raw log sequence number).
};

/// Role of a TP.CM / TP.DT frame observed by TransferSniffer during feed().
enum class SniffFrameRole : std::uint8_t
{
    Rts,
    Bam,
    Cts,
    Data,
    EndOfMsgAck,
    Abort,
    OrphanData,
    OrphanControl,
    MalformedAnnouncement,
    NoSession,
    IgnoredAnnouncement,
};

/// Synchronous frame-association event emitted by TransferSniffer::feed() (zero heap allocations).
struct SniffFrameEvent
{
    std::uint64_t session_id = 0; ///< 0 when not bound to a followed session (Orphan*, MalformedAnnouncement, NoSession).
    std::uint64_t tag = 0;        ///< Caller tag of the associated frame (original RTS tag when promoted from waiting).
    SniffFrameRole role = SniffFrameRole::Data;
    std::uint8_t tp_seq = 0;      ///< Packet sequence number for Data/OrphanData; 0 otherwise.
    bool retransmit = false;      ///< Repeated Data packet, or CTS requesting already-seen packets.
    bool conflicting = false;     ///< Repeated Data packet whose bytes differed from the first seen.
    bool bad_packet = false;      ///< Malformed or out-of-range Data/TP.CM packet.
    bool from_responder = false;  ///< True for receiver -> sender control frames (CTS, EndOfMsgAck, AbortedByReceiver).
};

/// How a followed transfer ended.
enum class SniffResult : std::uint8_t
{
    Completed,         ///< Every packet was seen (and, by default, the receiver acknowledged): `data` is the message.
    Incomplete,        ///< The receiver acknowledged, but the sniffer missed packets.
    AbortedBySender,   ///< Connection Abort from the sender; `reason` is its reason.
    AbortedByReceiver, ///< Connection Abort from the receiver; `reason` is its reason.
    Replaced,          ///< The sender announced again before the transfer ended (for another group:
                       ///< when the receiver answered that announcement, see SniffSecondAnnouncement).
    Lost,              ///< A broadcast with a missing, repeated or out-of-order packet, or a transfer
                       ///< ended by TransferSniffer::end_transfers_of() (its address is no longer followed).
    TimedOut,          ///< No frame of the transfer for too long.
    Refused,           ///< Complete, but of a group that is single-frame only (Request, Address
                       ///< Claimed): the engine's receiver does not hand such a message on either.
};

/// A transfer that ended.
///
/// The three times:
/// - `started`: the time of the announcement (RTS or BAM).
/// - `time`: when the transfer ended on the bus. Use this one in conditions; it follows from the
///   frame times alone. Completed and Refused: the time of the data packet with which the
///   receiver had the message, which is the time of the receiver's message (after a
///   retransmission: the last packet the receiver asked for). Incomplete: the time of the
///   acknowledgement. AbortedBySender, AbortedByReceiver, Replaced, Lost: the time of the frame
///   that ended it. TimedOut: the time of the transfer's last frame + the timeout
///   (SnifferOptions::timeout or, for a broadcast, broadcast_timeout; without the grace).
/// - `noticed`: the time at which the sniffer reported it (the frame or advance() that made it
///   decide). It depends on the listener's step size and on what else is on the bus.
struct SniffedTransfer
{
    SniffResult result = SniffResult::Completed;
    Pgn pgn{};
    Priority priority = kDefaultPriority; ///< Of the announcement.
    Address source = kNullAddress;
    Address destination = kGlobalAddress; ///< kGlobalAddress for a broadcast.
    std::size_t length = 0;               ///< The announced length in bytes.
    SimTime started{};
    SimTime time{};
    SimTime noticed{};
    /// AbortedBySender, AbortedByReceiver: the reason of the Connection Abort (a byte that
    /// AbortReason has no name for is passed as it is); else AbortReason::None.
    AbortReason reason = AbortReason::None;
    /// Repeated packets of this transfer whose bytes differed from the first one seen (each is
    /// also counted in SnifferStatistics::conflicting_packets). Not 0: the sniffer cannot know
    /// which of the two the receiver took, so the bytes of a Completed transfer may differ from
    /// the receiver's message (the sniffer keeps the first). It happens when a late packet of
    /// the transfer before arrives during this one; a sender that repeats a packet repeats its
    /// bytes.
    std::uint32_t conflicting_packets = 0;
    /// Completed: the message (`length` bytes), valid during the handler call only. Else empty.
    std::span<const std::uint8_t> data{};
    /// Monotonic 1-based identifier of the followed transfer session within this sniffer.
    std::uint64_t session_id = 0;
    /// True for a broadcast (BAM) transfer, false for a connection (RTS/CTS).
    bool broadcast = false;
    /// Announced number of data packets (TP.CM byte 3).
    std::uint16_t packets = 0;
    /// Number of distinct valid data packets observed for this transfer.
    std::uint16_t packets_seen = 0;
    /// Timestamp of the receiver's End of Message Acknowledgement when observed, distinct from `time`
    /// (the last needed data packet's time) and `noticed`. Empty for broadcasts and unacknowledged transfers.
    std::optional<SimTime> acknowledged_at{};

    /// The transfer as a Message. For a Completed transfer whose conflicting_packets is 0 it has
    /// the fields of the message the receiving node of this repository's engine gets for the
    /// same frames: group, priority (of the announcement), source, destination, time (of the
    /// packet that completed it) and bytes. With conflicting_packets not 0 the bytes may differ.
    /// Code that reads a Message from a node's handler can read this one. `data` stays valid
    /// during the handler call only.
    [[nodiscard]] Message message() const noexcept { return Message{pgn, priority, source, destination, time, data}; }
};

/// Read-only view of an in-progress transfer currently followed by TransferSniffer.
struct ActiveTransfer
{
    std::uint64_t session_id = 0;
    bool broadcast = false;
    Pgn pgn{};
    Priority priority = kDefaultPriority;
    Address source = kNullAddress;
    Address destination = kGlobalAddress;
    std::uint16_t length = 0;
    std::uint16_t packets = 0;
    std::uint16_t packets_seen = 0;
    std::uint32_t conflicting_packets = 0;
    SimTime started{};
    SimTime last{};
    SimTime last_data{};
    std::optional<SimTime> acknowledged_at{};
};

/// When a connection (RTS/CTS) counts as complete.
enum class SniffDelivery : std::uint8_t
{
    /// When the receiver acknowledged the message (End of Message Acknowledgement) and every
    /// packet was seen. What is reported is what the receiver took.
    WhenAcknowledged,
    /// As soon as every packet was seen, without waiting for the acknowledgement (for receivers
    /// whose acknowledgement cannot be relied on). The frames of the transfer that follow
    /// (the acknowledgement, repeated packets) then find no transfer and are counted in
    /// orphan_control and orphan_data, and `time` is the time of the packet that filled the
    /// last gap, which can be earlier than the time of the receiver's message.
    WhenAllPacketsSeen,
};

/// What an RTS for another group does while a connection of the same sender and receiver runs.
enum class SniffSecondAnnouncement : std::uint8_t
{
    /// The running transfer goes on and the new announcement is ignored (counted in
    /// announcements_ignored), as the engine's receiver refuses it. A transfer during which an
    /// announcement was ignored completes only by an acknowledgement for its group, also with
    /// SniffDelivery::WhenAllPacketsSeen: the packets may belong to the ignored message.
    ///
    /// The ignored announcement is remembered until the receiver refuses it (an abort for its
    /// group). If the receiver answers it instead, the sniffer follows it:
    /// - a clear-to-send for its group: for the receiver the running transfer is over (it ended
    ///   it without a frame, e.g. because the sender's address changed hands). It is reported
    ///   as Replaced with the time of the announcement, or as Incomplete if the receiver had
    ///   acknowledged it, and the announced transfer starts.
    /// - the receiver acknowledges or aborts the running transfer: the announced transfer
    ///   starts when that one ends, unless the announcement is older than timeout + grace then.
    /// - the running transfer times out: the announced transfer starts, as an announcement
    ///   without a running transfer does (the receiver may have ended the running one without
    ///   a frame long ago). If nobody answers it, it is reported as TimedOut in its turn.
    /// A transfer started this way counts its time from its announcement.
    KeepRunning,
    /// The new announcement replaces the running transfer (which ends as Replaced).
    Replace,
};

/// The defaults are the values of this repository's engine. They were not compared with the
/// standard: change them if the ECUs on your bus behave differently.
///
/// The two timeouts follow the engine's timing (ProtocolTiming) unless they are set: a
/// TransferSniffer takes them from the ProtocolTiming its constructor is given, a Listener from
/// its Network (NetworkOptions::timing). Set them yourself only when the ECUs you listen to use
/// other times than that Network, or than the ProtocolTiming you give a TransferSniffer that
/// reads raw CAN frames.
struct SnifferOptions
{
    /// The transfers followed at the same time (connections and broadcasts together). The
    /// constructor reserves sessions x kMaxTransportLength bytes; nothing is allocated later.
    /// An announcement that finds no free place is counted in no_session and not followed.
    std::size_t sessions = 32;
    /// A connection without a frame for longer than this is over. Empty: the longest of the
    /// engine's T1..T4 (1250 ms by default), the longest any side of a connection waits.
    std::optional<SimDuration> timeout{};
    /// How much longer the sniffer waits before it reports a connection as TimedOut. The ECU
    /// that gives up sends a Connection Abort, which arrives a little after the timeout (its
    /// step, the transmission, the listener's step); within the grace it ends the transfer as
    /// AbortedBySender or AbortedByReceiver instead. Raise it for step sizes above a few 10 ms.
    SimDuration grace = std::chrono::milliseconds(250);
    /// A broadcast without a packet for longer than this is over (no grace: nobody aborts one).
    /// Empty: the engine's T1 (750 ms by default).
    std::optional<SimDuration> broadcast_timeout{};
    SniffDelivery delivery = SniffDelivery::WhenAcknowledged;
    SniffSecondAnnouncement other_group = SniffSecondAnnouncement::KeepRunning;
    /// Also follow broadcasts (BAM). Off by default: a Network assembles the broadcasts itself
    /// and hands them to its handlers. Turn it on when feeding raw CAN frames. While it is off,
    /// BAM frames and data packets to the global address are not read and not counted.
    bool broadcasts = false;
};

/// Counters since construction. The names are stable: tools show them and scenarios may name
/// variables after them.
struct SnifferStatistics
{
    std::uint64_t started = 0;             ///< Transfers followed (announcements taken).
    // One per ended transfer, by SniffResult:
    std::uint64_t completed = 0;
    std::uint64_t incomplete = 0;
    std::uint64_t aborted_by_sender = 0;
    std::uint64_t aborted_by_receiver = 0;
    std::uint64_t replaced = 0;
    std::uint64_t lost = 0; ///< Broken broadcasts and transfers ended by end_transfers_of().
    std::uint64_t timed_out = 0;
    std::uint64_t refused = 0;
    // Announcements not followed:
    std::uint64_t announcements_malformed = 0; ///< An RTS or BAM the engine's receiver would not accept.
    std::uint64_t announcements_ignored = 0;   ///< An RTS for another group during a transfer (KeepRunning).
    std::uint64_t no_session = 0;              ///< No free place (SnifferOptions::sessions).
    // Frames that belong to no followed transfer: the sniffer started listening in the middle
    // of a transfer, the transfer has ended already (also: an abort later than timeout + grace),
    // or the announcement was not followed (malformed, or no free place: no_session).
    std::uint64_t orphan_data = 0;    ///< TP.DT.
    std::uint64_t orphan_control = 0; ///< Clear-to-send, acknowledgement, abort.
    // Within followed transfers:
    std::uint64_t bad_packets = 0;         ///< Sequence number 0 or beyond the last packet, or too short for its data.
    std::uint64_t repeated_packets = 0;    ///< A packet seen before (the first one is kept).
    std::uint64_t conflicting_packets = 0; ///< A repeated packet whose bytes differ from the first one.
    std::uint64_t retransmit_requests = 0; ///< A clear-to-send for packets that were sent already.

    [[nodiscard]] friend bool operator==(const SnifferStatistics&, const SnifferStatistics&) noexcept = default;
};

/// Follows the transfers on a bus from its frames.
///
/// Feed every frame in the order of the frame times (the sniffer does not sort) and call
/// advance() once per step, so that transfers that stopped are reported even when the bus is
/// silent. Results depend only on the frames and their times, not on when advance() is called
/// (except SniffedTransfer::noticed).
///
/// Rules (those of the engine's receiver unless said otherwise):
/// - A transfer is known by its sender and receiver (a broadcast: the sender). An RTS of the
///   same sender, receiver and group replaces the running transfer; for another group see
///   SniffSecondAnnouncement.
/// - Data packets are stored by their sequence number, in any order; of a repeated packet the
///   first one is kept. Clear-to-send frames are not needed to follow the data, so
///   retransmissions and windows of any size are followed; they are read only to tell with
///   which packet the receiver had the message (SniffedTransfer::time). A broadcast takes its
///   packets in order only and is Lost otherwise.
/// - Timeouts compare with "longer than": a frame exactly at the timeout still belongs to the
///   transfer. A connection is reported as TimedOut only after the timeout and the grace, so
///   that the abort of the ECU that gave up ends it (SnifferOptions::grace).
/// - An acknowledgement that arrives while packets are missing is decided when the time moves
///   on: packets with the same time as the acknowledgement still count (frames with equal
///   times may arrive in either order).
/// - Not known (the standard was not read): which transfer an abort ends when the same two
///   ECUs send the same group to each other at the same time (here: the transfer to the sender
///   of the abort first), and whether the size in an acknowledgement must match the
///   announcement (not checked here).
///
/// No allocation after the constructor. Not thread safe: use it from one thread (the step).
class TransferSniffer
{
public:
    using Handler = std::function<void(const SniffedTransfer&)>;
    using FrameEventHandler = std::function<void(const SniffFrameEvent&)>;

    /// Compact, copyable state snapshot of TransferSniffer for chunk-boundary checkpointing.
    struct Checkpoint
    {
        struct AnnouncementSnapshot
        {
            Address source = kNullAddress;
            Address destination = kGlobalAddress;
            Priority priority = kDefaultPriority;
            std::uint32_t raw_pgn = 0;
            std::uint16_t length = 0;
            std::uint16_t packets = 0;
            SimTime time{};
            std::uint64_t tag = 0;
        };

        struct SessionSnapshot
        {
            std::uint64_t id = 0;
            bool broadcast = false;
            bool ignored = false;
            bool acknowledged = false;
            bool has_ack_time = false;
            bool settled = false;
            std::uint16_t unanswered = 0;
            AnnouncementSnapshot waiting{};
            Address source = kNullAddress;
            Address destination = kGlobalAddress;
            Priority priority = kDefaultPriority;
            std::uint32_t raw_pgn = 0;
            std::uint32_t ignored_pgn = 0;
            std::uint16_t length = 0;
            std::uint16_t packets = 0;
            std::uint16_t seen = 0;
            std::uint16_t next = 1;
            std::uint16_t highest = 0;
            std::uint16_t requested_end = 0;
            std::uint32_t conflicts = 0;
            SimTime started{};
            SimTime last{};
            SimTime last_data{};
            SimTime completed_at{};
            SimTime acknowledged_at{};
            std::bitset<256> have{};
            std::bitset<256> latest{};
            std::vector<std::uint8_t> buffer{};
        };

        SimTime now{};
        bool started = false;
        std::uint64_t next_session_id = 1;
        std::vector<SessionSnapshot> sessions{};
    };

    /// Throws std::invalid_argument if sessions is 0, timeout or broadcast_timeout is not
    /// positive, or grace is negative. An empty timeout or broadcast_timeout is first taken
    /// from `timing` (see SnifferOptions); options() has the values used.
    explicit TransferSniffer(SnifferOptions options = {}, const ProtocolTiming& timing = {});
    ~TransferSniffer();
    TransferSniffer(const TransferSniffer&) = delete;
    TransferSniffer& operator=(const TransferSniffer&) = delete;

    /// Sets the handler called for every transfer that ends, from feed() or advance(). The
    /// handler must not call feed(), advance() or on_transfer_end() of this sniffer
    /// (std::logic_error). If the handler throws, feed() or advance() first finishes its work
    /// (the frame is handled, every transfer that is due has ended and was reported) and then
    /// passes the exception on; if several calls threw, the first one. Nothing is left for the
    /// next call, so do not feed the frame again.
    void on_transfer_end(Handler handler);

    /// Sets an optional synchronous observer called during feed() for each TP.CM / TP.DT frame
    /// to report session association, role, retransmission, conflict, and orphan classification.
    /// Zero heap allocations during feed()/advance(). The same re-entrancy rules as
    /// on_transfer_end() apply.
    void on_frame_event(FrameEventHandler handler);

    /// One frame of the bus. Frames other than TP.CM and TP.DT only move the time on.
    void feed(const SniffFrame& frame);
    /// A raw CAN frame. Only 29-bit frames are read; an 11-bit frame only moves the time on.
    void feed(const can::TimedFrame& frame);

    /// Moves the time on to `now` without a frame: reports the transfers that timed out and
    /// decides the acknowledgements that waited for the time to move. A `now` before the latest
    /// time seen does nothing.
    void advance(SimTime now);

    /// Ends every transfer followed from or to `address` as Lost (SniffedTransfer::time is
    /// `time`) and reports each one; announcements remembered for them (SniffSecondAnnouncement)
    /// are forgotten. Returns how many it ended. For the moment the caller stops feeding the
    /// frames of an address: what happens there is no longer a conversation between other ECUs
    /// (a Listener does this when a node of its own Network takes the address), or the ECU that
    /// had the address lost it (code that feeds raw CAN frames may call it when it sees the
    /// address claimed by another NAME; the sniffer does not read Address Claimed itself).
    ///
    /// `time` moves the time on first, like a frame of that time (a transfer that had timed out
    /// before is reported as TimedOut, not as Lost); a `time` before the latest time seen moves
    /// nothing. The handler rules of feed() apply (not from the handler: std::logic_error; what
    /// the handler throws leaves this function when it is done).
    std::size_t end_transfers_of(Address address, SimTime time);

    /// Visits every currently active (in-progress) transfer in ascending session_id order without
    /// mutating state or advancing time. Zero heap allocations.
    void for_each_active(const std::function<void(const ActiveTransfer&)>& fn) const;

    /// Captures a compact snapshot of active sessions and sniffer clock for later restore().
    [[nodiscard]] Checkpoint checkpoint() const;

    /// Restores sniffer clock and active sessions from a previously captured Checkpoint (does not
    /// touch registered handlers or options). Throws std::invalid_argument if the checkpoint has
    /// more active sessions than options().sessions.
    void restore(const Checkpoint& state);

    /// The transfers followed right now.
    [[nodiscard]] std::size_t active() const noexcept { return active_; }
    [[nodiscard]] const SnifferStatistics& statistics() const noexcept { return statistics_; }
    [[nodiscard]] const SnifferOptions& options() const noexcept { return options_; }

private:
    struct Announcement;
    struct Session;

    [[nodiscard]] Session* find(Address source, Address destination) noexcept;
    void check_not_in_handler(const char* what) const;
    void emit_frame_event(const SniffFrameEvent& event);
    void move_time(SimTime time);
    [[nodiscard]] bool expired(const Session& session, SimTime time) const noexcept;
    void time_out(Session& session);
    [[nodiscard]] static Announcement announcement(const SniffFrame& frame) noexcept;
    Session* start(const Announcement& announcement, bool broadcast); ///< nullptr: no free place
    void end(Session& session, SniffResult how, SimTime time, AbortReason reason = AbortReason::None);
    void report(const Session& session, SniffResult how, SimTime time, AbortReason reason);
    void pass_on_what_the_handler_threw();
    void complete(Session& session, SimTime time);
    void on_control(const SniffFrame& frame);
    void on_rts(const SniffFrame& frame);
    void on_bam(const SniffFrame& frame);
    void on_cts(const SniffFrame& frame);
    void on_acknowledgement(const SniffFrame& frame);
    void on_abort(const SniffFrame& frame);
    void on_data(const SniffFrame& frame);

    SnifferOptions options_;
    std::vector<Session> sessions_;
    Handler handler_;
    FrameEventHandler frame_event_handler_;
    SnifferStatistics statistics_;
    std::size_t active_ = 0;
    std::uint64_t next_session_id_ = 1;
    SimTime now_{};
    bool started_ = false; ///< a time was seen
    bool in_handler_ = false;
    std::exception_ptr thrown_; ///< the first exception of a handler call in this feed() or advance()
};

} // namespace vehicle_sil::j1939
