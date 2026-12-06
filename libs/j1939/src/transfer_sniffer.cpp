// SPDX-License-Identifier: MIT
#include "vehicle_sil/j1939/transfer_sniffer.hpp"

#include "transport_wire.hpp"

#include <algorithm>
#include <bitset>
#include <exception>
#include <limits>
#include <stdexcept>
#include <string>
#include <utility>

namespace vehicle_sil::j1939 {

using namespace transport_wire;

/// What an RTS or BAM says, kept to start a transfer from it.
struct TransferSniffer::Announcement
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

struct TransferSniffer::Session
{
    std::uint64_t id = 0;
    bool active = false;
    bool broadcast = false;
    /// An RTS for another group was ignored: only an acknowledgement completes the transfer.
    bool ignored = false;
    /// The receiver acknowledged while packets were missing: decided when the time moves on.
    bool acknowledged = false;
    /// True once an End of Message Acknowledgement frame has been seen for this session.
    bool has_ack_time = false;
    /// `completed_at` is set (see on_data()).
    bool settled = false;
    /// `waiting` is the latest RTS for another group that was ignored, and `unanswered` says
    /// how many RTS for that group the receiver has not refused yet (it answers each one). Not
    /// 0: if the receiver answers with a clear-to-send, the sniffer follows `waiting` (see
    /// on_cts() and end()).
    std::uint16_t unanswered = 0;
    Announcement waiting;
    Address source = kNullAddress;
    Address destination = kGlobalAddress;
    Priority priority = kDefaultPriority;
    std::uint32_t raw_pgn = 0;
    std::uint32_t ignored_pgn = 0;
    std::uint16_t length = 0;
    std::uint16_t packets = 0;
    std::uint16_t seen = 0;          ///< different packets stored
    std::uint16_t next = 1;          ///< broadcast: the packet expected
    std::uint16_t highest = 0;       ///< the highest sequence number seen
    std::uint16_t requested_end = 0; ///< the last packet the latest clear-to-send asked for
    std::uint32_t conflicts = 0;     ///< repeated packets with other bytes
    SimTime started{};
    SimTime last{};            ///< the last frame that keeps the transfer alive
    SimTime last_data{};       ///< the last data packet
    SimTime completed_at{};    ///< the packet with which the receiver had what it asked for
    SimTime acknowledged_at{}; ///< with `acknowledged`
    std::bitset<256> have;
    std::bitset<256> latest;   ///< the packets with the time `last_data`
    std::vector<std::uint8_t> buffer;
};

namespace {

struct Flag
{
    explicit Flag(bool& flag) noexcept : flag_(flag) { flag_ = true; }
    ~Flag() { flag_ = false; }
    Flag(const Flag&) = delete;
    Flag& operator=(const Flag&) = delete;

private:
    bool& flag_;
};

[[nodiscard]] std::string nanoseconds(SimDuration d) { return std::to_string(d.count()) + " ns"; }

} // namespace

TransferSniffer::TransferSniffer(SnifferOptions options, const ProtocolTiming& timing) : options_(options)
{
    if (!options_.timeout)
    {
        // The longest wait of either side of a connection: until then nobody has given up.
        options_.timeout = std::max({timing.t1, timing.t2, timing.t3, timing.t4});
    }
    if (!options_.broadcast_timeout)
    {
        options_.broadcast_timeout = timing.t1;
    }
    if (options_.sessions == 0)
    {
        throw std::invalid_argument("vehicle_sil::j1939::TransferSniffer: SnifferOptions::sessions is 0. Give the number "
                                    "of transfers to follow at the same time (at least 1; the default is 32)");
    }
    if (*options_.timeout <= SimDuration::zero())
    {
        throw std::invalid_argument("vehicle_sil::j1939::TransferSniffer: SnifferOptions::timeout is " +
                                    nanoseconds(*options_.timeout) +
                                    ". It must be greater than 0 (left empty it is the longest of T1..T4, 1250 ms "
                                    "by default)");
    }
    if (*options_.broadcast_timeout <= SimDuration::zero())
    {
        throw std::invalid_argument("vehicle_sil::j1939::TransferSniffer: SnifferOptions::broadcast_timeout is " +
                                    nanoseconds(*options_.broadcast_timeout) +
                                    ". It must be greater than 0 (left empty it is T1, 750 ms by default)");
    }
    if (options_.grace < SimDuration::zero())
    {
        throw std::invalid_argument("vehicle_sil::j1939::TransferSniffer: SnifferOptions::grace is " +
                                    nanoseconds(options_.grace) + ". It must be 0 or more (the default is 250 ms)");
    }
    sessions_.resize(options_.sessions);
    for (Session& s : sessions_)
    {
        s.buffer.resize(kMaxTransportLength);
    }
}

TransferSniffer::~TransferSniffer() = default;

void TransferSniffer::check_not_in_handler(const char* what) const
{
    if (in_handler_)
    {
        throw std::logic_error(std::string("vehicle_sil::j1939::TransferSniffer: ") + what +
                               " was called from the on_transfer_end handler. Copy what the handler needs and call it "
                               "after feed() or advance() has returned");
    }
}

void TransferSniffer::on_transfer_end(Handler handler)
{
    check_not_in_handler("on_transfer_end()");
    handler_ = std::move(handler);
}

void TransferSniffer::on_frame_event(FrameEventHandler handler)
{
    check_not_in_handler("on_frame_event()");
    frame_event_handler_ = std::move(handler);
}

void TransferSniffer::emit_frame_event(const SniffFrameEvent& event)
{
    if (!frame_event_handler_)
    {
        return;
    }
    const Flag calling(in_handler_);
    try
    {
        frame_event_handler_(event);
    }
    catch (...)
    {
        if (!thrown_)
        {
            thrown_ = std::current_exception();
        }
    }
}

void TransferSniffer::for_each_active(const std::function<void(const ActiveTransfer&)>& fn) const
{
    if (!fn || active_ == 0)
    {
        return;
    }
    std::uint64_t prev_id = 0;
    for (std::size_t visited = 0; visited < active_; ++visited)
    {
        const Session* best = nullptr;
        for (const Session& s : sessions_)
        {
            if (!s.active || s.id <= prev_id)
            {
                continue;
            }
            if (best == nullptr || s.id < best->id)
            {
                best = &s;
            }
        }
        if (best == nullptr)
        {
            break;
        }
        prev_id = best->id;
        ActiveTransfer active;
        active.session_id = best->id;
        active.broadcast = best->broadcast;
        active.pgn = Pgn{best->raw_pgn};
        active.priority = best->priority;
        active.source = best->source;
        active.destination = best->destination;
        active.length = best->length;
        active.packets = best->packets;
        active.packets_seen = best->seen;
        active.conflicting_packets = best->conflicts;
        active.started = best->started;
        active.last = best->last;
        active.last_data = best->last_data;
        if (best->has_ack_time)
        {
            active.acknowledged_at = best->acknowledged_at;
        }
        fn(active);
    }
}

TransferSniffer::Checkpoint TransferSniffer::checkpoint() const
{
    Checkpoint out;
    out.now = now_;
    out.started = started_;
    out.next_session_id = next_session_id_;
    out.sessions.reserve(active_);
    for (const Session& s : sessions_)
    {
        if (!s.active)
        {
            continue;
        }
        Checkpoint::SessionSnapshot snap;
        snap.id = s.id;
        snap.broadcast = s.broadcast;
        snap.ignored = s.ignored;
        snap.acknowledged = s.acknowledged;
        snap.has_ack_time = s.has_ack_time;
        snap.settled = s.settled;
        snap.unanswered = s.unanswered;
        snap.waiting = Checkpoint::AnnouncementSnapshot{s.waiting.source, s.waiting.destination, s.waiting.priority,
                                                        s.waiting.raw_pgn, s.waiting.length, s.waiting.packets,
                                                        s.waiting.time, s.waiting.tag};
        snap.source = s.source;
        snap.destination = s.destination;
        snap.priority = s.priority;
        snap.raw_pgn = s.raw_pgn;
        snap.ignored_pgn = s.ignored_pgn;
        snap.length = s.length;
        snap.packets = s.packets;
        snap.seen = s.seen;
        snap.next = s.next;
        snap.highest = s.highest;
        snap.requested_end = s.requested_end;
        snap.conflicts = s.conflicts;
        snap.started = s.started;
        snap.last = s.last;
        snap.last_data = s.last_data;
        snap.completed_at = s.completed_at;
        snap.acknowledged_at = s.acknowledged_at;
        snap.have = s.have;
        snap.latest = s.latest;
        const std::size_t copy_len = std::min<std::size_t>(s.length, s.buffer.size());
        snap.buffer.assign(s.buffer.begin(), s.buffer.begin() + static_cast<std::ptrdiff_t>(copy_len));
        out.sessions.push_back(std::move(snap));
    }
    std::sort(out.sessions.begin(), out.sessions.end(),
              [](const Checkpoint::SessionSnapshot& a, const Checkpoint::SessionSnapshot& b) { return a.id < b.id; });
    return out;
}

void TransferSniffer::restore(const Checkpoint& state)
{
    check_not_in_handler("restore()");
    if (state.sessions.size() > sessions_.size())
    {
        throw std::invalid_argument("vehicle_sil::j1939::TransferSniffer::restore: checkpoint has more active sessions "
                                    "than SnifferOptions::sessions");
    }
    for (Session& s : sessions_)
    {
        s.active = false;
        s.id = 0;
        s.unanswered = 0;
    }
    now_ = state.now;
    started_ = state.started;
    next_session_id_ = state.next_session_id == 0 ? 1 : state.next_session_id;
    active_ = state.sessions.size();
    for (std::size_t i = 0; i < state.sessions.size(); ++i)
    {
        const Checkpoint::SessionSnapshot& snap = state.sessions[i];
        Session& s = sessions_[i];
        s.id = snap.id;
        s.active = true;
        s.broadcast = snap.broadcast;
        s.ignored = snap.ignored;
        s.acknowledged = snap.acknowledged;
        s.has_ack_time = snap.has_ack_time;
        s.settled = snap.settled;
        s.unanswered = snap.unanswered;
        s.waiting = Announcement{snap.waiting.source, snap.waiting.destination, snap.waiting.priority,
                                 snap.waiting.raw_pgn, snap.waiting.length, snap.waiting.packets, snap.waiting.time,
                                 snap.waiting.tag};
        s.source = snap.source;
        s.destination = snap.destination;
        s.priority = snap.priority;
        s.raw_pgn = snap.raw_pgn;
        s.ignored_pgn = snap.ignored_pgn;
        s.length = snap.length;
        s.packets = snap.packets;
        s.seen = snap.seen;
        s.next = snap.next;
        s.highest = snap.highest;
        s.requested_end = snap.requested_end;
        s.conflicts = snap.conflicts;
        s.started = snap.started;
        s.last = snap.last;
        s.last_data = snap.last_data;
        s.completed_at = snap.completed_at;
        s.acknowledged_at = snap.acknowledged_at;
        s.have = snap.have;
        s.latest = snap.latest;
        const std::size_t copy_len = std::min<std::size_t>(snap.buffer.size(), s.buffer.size());
        if (copy_len > 0)
        {
            std::copy_n(snap.buffer.begin(), copy_len, s.buffer.begin());
        }
    }
}

// --- time ---------------------------------------------------------------------------------

bool TransferSniffer::expired(const Session& session, SimTime time) const noexcept
{
    // "Longer than": a frame exactly at the timeout still belongs to the transfer, as the
    // engine handles a frame before a timer that is due at the frame's time. For a connection
    // the grace is added: the ECU that gives up sends its abort after its own timeout, and that
    // abort is to end the transfer, not to find it gone. Decided by the frame times alone, so
    // the result does not depend on when advance() is called.
    const SimDuration limit = session.broadcast ? *options_.broadcast_timeout : *options_.timeout + options_.grace;
    return time - session.last > limit;
}

void TransferSniffer::time_out(Session& session)
{
    end(session, SniffResult::TimedOut, session.last + (session.broadcast ? *options_.broadcast_timeout : *options_.timeout));
}

void TransferSniffer::move_time(SimTime time)
{
    if (!started_ || time > now_)
    {
        now_ = time;
        started_ = true;
    }
    for (Session& s : sessions_)
    {
        if (!s.active)
        {
            continue;
        }
        if (s.acknowledged)
        {
            // Packets with the time of the acknowledgement could still fill the gaps; a later
            // time means they will not.
            if (time > s.acknowledged_at)
            {
                end(s, SniffResult::Incomplete, s.acknowledged_at);
            }
            continue;
        }
        if (expired(s, time))
        {
            time_out(s);
        }
    }
}

void TransferSniffer::advance(SimTime now)
{
    check_not_in_handler("advance()");
    if (started_ && now < now_)
    {
        return;
    }
    move_time(now);
    pass_on_what_the_handler_threw();
}

std::size_t TransferSniffer::end_transfers_of(Address address, SimTime time)
{
    check_not_in_handler("end_transfers_of()");
    if (!started_ || time >= now_)
    {
        // What timed out before `time` ended then, whether or not advance() was called between.
        move_time(time);
    }
    std::size_t ended = 0;
    for (Session& s : sessions_)
    {
        if (s.active && (s.source == address || s.destination == address))
        {
            // Not by the receiver: end() forgets the announcement that waited behind it.
            end(s, SniffResult::Lost, time);
            ++ended;
        }
    }
    pass_on_what_the_handler_threw();
    return ended;
}

void TransferSniffer::pass_on_what_the_handler_threw()
{
    if (thrown_)
    {
        std::rethrow_exception(std::exchange(thrown_, nullptr));
    }
}

// --- frames -------------------------------------------------------------------------------

TransferSniffer::Session* TransferSniffer::find(Address source, Address destination) noexcept
{
    for (Session& s : sessions_)
    {
        if (s.active && s.source == source && s.destination == destination)
        {
            return &s;
        }
    }
    return nullptr;
}

void TransferSniffer::feed(const SniffFrame& frame)
{
    check_not_in_handler("feed()");
    // First the time: transfers that stopped make room before a new one looks for a place.
    move_time(frame.time);
    if (frame.pgn == kPgnTransportControl)
    {
        on_control(frame);
    }
    else if (frame.pgn == kPgnTransportData)
    {
        on_data(frame);
    }
    pass_on_what_the_handler_threw();
}

void TransferSniffer::feed(const can::TimedFrame& frame)
{
    const auto id = Identifier::decode(frame.frame);
    if (!id)
    {
        check_not_in_handler("feed()");
        move_time(frame.time);
        pass_on_what_the_handler_threw();
        return;
    }
    feed(SniffFrame{frame.time, id->pgn, id->priority, id->source, id->destination, frame.frame.payload()});
}

void TransferSniffer::end(Session& session, SniffResult how, SimTime time, AbortReason reason)
{
    // Released first: the handler sees a sniffer without this transfer. The buffer stays as it
    // is until a later frame starts a transfer in it.
    session.active = false;
    --active_;
    // An announcement the receiver neither refused nor answered while this transfer ran: if it
    // is the receiver that says this transfer is over (it acknowledged or aborted), its next
    // answer is for that announcement. Not after the time in which an announcement is answered.
    // If this transfer timed out, the receiver may have ended it without a frame long ago, and
    // its answer to the announcement may be on its way: the announcement is followed as one
    // without a running transfer is.
    const bool byReceiver = how == SniffResult::Completed || how == SniffResult::Refused || how == SniffResult::Incomplete ||
                            how == SniffResult::AbortedByReceiver;
    const bool follow = session.unanswered != 0 &&
                        (how == SniffResult::TimedOut ||
                         (byReceiver && time - session.waiting.time <= *options_.timeout + options_.grace));
    const Announcement next = session.waiting;
    session.unanswered = 0;
    report(session, how, time, reason);
    if (follow)
    {
        // The transfer counts its time from the announcement, which can be too long ago by now.
        // It ends here then: the loop of move_time() may be past its place, and the next packet
        // would revive it, so that the result would depend on when advance() was called.
        if (Session* started = start(next, false); started != nullptr && expired(*started, now_))
        {
            time_out(*started);
        }
    }
}

void TransferSniffer::report(const Session& session, SniffResult how, SimTime time, AbortReason reason)
{
    switch (how)
    {
    case SniffResult::Completed:
        ++statistics_.completed;
        break;
    case SniffResult::Incomplete:
        ++statistics_.incomplete;
        break;
    case SniffResult::AbortedBySender:
        ++statistics_.aborted_by_sender;
        break;
    case SniffResult::AbortedByReceiver:
        ++statistics_.aborted_by_receiver;
        break;
    case SniffResult::Replaced:
        ++statistics_.replaced;
        break;
    case SniffResult::Lost:
        ++statistics_.lost;
        break;
    case SniffResult::TimedOut:
        ++statistics_.timed_out;
        break;
    case SniffResult::Refused:
        ++statistics_.refused;
        break;
    }
    if (!handler_)
    {
        return;
    }
    SniffedTransfer transfer;
    transfer.result = how;
    transfer.pgn = Pgn{session.raw_pgn};
    transfer.priority = session.priority;
    transfer.source = session.source;
    transfer.destination = session.destination;
    transfer.length = session.length;
    transfer.started = session.started;
    transfer.time = time;
    transfer.noticed = now_;
    transfer.reason = reason;
    transfer.conflicting_packets = session.conflicts;
    transfer.session_id = session.id;
    transfer.broadcast = session.broadcast;
    transfer.packets = session.packets;
    transfer.packets_seen = session.seen;
    if (session.has_ack_time)
    {
        transfer.acknowledged_at = session.acknowledged_at;
    }
    if (how == SniffResult::Completed)
    {
        transfer.data = std::span<const std::uint8_t>(session.buffer.data(), session.length);
    }
    const Flag calling(in_handler_);
    try
    {
        handler_(transfer);
    }
    catch (...)
    {
        // The frame is handled to its end first: feed() and advance() pass the first exception
        // on when they are done, so no frame is half handled and nothing waits for the next call.
        if (!thrown_)
        {
            thrown_ = std::current_exception();
        }
    }
}

void TransferSniffer::complete(Session& session, SimTime time)
{
    // The same decision as the engine's receiver makes before it hands the message on.
    end(session, single_frame_only(Pgn{session.raw_pgn}) ? SniffResult::Refused : SniffResult::Completed, time);
}

TransferSniffer::Announcement TransferSniffer::announcement(const SniffFrame& frame) noexcept
{
    return Announcement{frame.source,
                        frame.destination,
                        frame.priority,
                        raw_pgn_of(frame.data),
                        static_cast<std::uint16_t>(announced_size(frame.data)),
                        frame.data[3],
                        frame.time,
                        frame.tag};
}

TransferSniffer::Session* TransferSniffer::start(const Announcement& a, bool broadcast)
{
    const auto free = std::find_if(sessions_.begin(), sessions_.end(), [](const Session& s) { return !s.active; });
    if (free == sessions_.end())
    {
        ++statistics_.no_session;
        emit_frame_event(SniffFrameEvent{0, a.tag, SniffFrameRole::NoSession, 0, false, false, false, false});
        return nullptr;
    }
    Session& s = *free;
    s.id = next_session_id_++;
    s.active = true;
    s.broadcast = broadcast;
    s.ignored = false;
    s.acknowledged = false;
    s.has_ack_time = false;
    s.settled = false;
    s.unanswered = 0;
    s.source = a.source;
    s.destination = a.destination;
    s.priority = a.priority;
    s.raw_pgn = a.raw_pgn;
    s.ignored_pgn = 0;
    s.length = a.length;
    s.packets = a.packets;
    s.seen = 0;
    s.next = 1;
    s.highest = 0;
    s.requested_end = s.packets;
    s.conflicts = 0;
    s.started = a.time;
    s.last = a.time;
    s.last_data = a.time;
    s.have.reset();
    s.latest.reset();
    ++active_;
    ++statistics_.started;
    emit_frame_event(
        SniffFrameEvent{s.id, a.tag, broadcast ? SniffFrameRole::Bam : SniffFrameRole::Rts, 0, false, false, false, false});
    return &s;
}

void TransferSniffer::on_control(const SniffFrame& frame)
{
    if (frame.data.size() < 8)
    {
        emit_frame_event(SniffFrameEvent{0, frame.tag, SniffFrameRole::OrphanControl, 0, false, false, true, false});
        return;
    }
    switch (frame.data[0])
    {
    case kRts:
        on_rts(frame);
        break;
    case kBam:
        on_bam(frame);
        break;
    case kCts:
        on_cts(frame);
        break;
    case kEndOfMessageAck:
        on_acknowledgement(frame);
        break;
    case kAbort:
        on_abort(frame);
        break;
    default:
        emit_frame_event(SniffFrameEvent{0, frame.tag, SniffFrameRole::OrphanControl, 0, false, false, true, false});
        break;
    }
}

void TransferSniffer::on_rts(const SniffFrame& frame)
{
    if (frame.destination == kGlobalAddress)
    {
        ++statistics_.announcements_malformed;
        emit_frame_event(
            SniffFrameEvent{0, frame.tag, SniffFrameRole::MalformedAnnouncement, 0, false, false, true, false});
        return;
    }
    const std::uint32_t raw = raw_pgn_of(frame.data);
    const bool wellFormed = check_rts(announced_size(frame.data), frame.data[3], frame.data[4], raw) == Shape::Ok;
    // In the order of the engine's receiver: what the announcement does to the running transfer
    // is decided before its shape is checked.
    if (Session* existing = find(frame.source, frame.destination))
    {
        if (existing->raw_pgn != raw)
        {
            if (options_.other_group == SniffSecondAnnouncement::KeepRunning)
            {
                ++statistics_.announcements_ignored;
                existing->ignored = true;
                existing->ignored_pgn = raw;
                // Remembered: the receiver may have ended the running transfer without a frame
                // (the sender's address changed hands, or it has the message already), and then
                // it answers this announcement.
                if (existing->unanswered != 0 && existing->waiting.raw_pgn == raw)
                {
                    ++existing->unanswered;
                }
                else if (wellFormed)
                {
                    existing->unanswered = 1;
                }
                if (wellFormed)
                {
                    existing->waiting = announcement(frame);
                }
                emit_frame_event(SniffFrameEvent{existing->id, frame.tag, SniffFrameRole::IgnoredAnnouncement, 0, false,
                                                 false, !wellFormed, false});
                return;
            }
            if (!wellFormed)
            {
                ++statistics_.announcements_malformed;
                emit_frame_event(SniffFrameEvent{0, frame.tag, SniffFrameRole::MalformedAnnouncement, 0, false, false,
                                                 true, false});
                return;
            }
        }
        end(*existing, SniffResult::Replaced, frame.time);
    }
    if (!wellFormed)
    {
        ++statistics_.announcements_malformed;
        emit_frame_event(
            SniffFrameEvent{0, frame.tag, SniffFrameRole::MalformedAnnouncement, 0, false, false, true, false});
        return;
    }
    start(announcement(frame), false);
}

void TransferSniffer::on_bam(const SniffFrame& frame)
{
    if (!options_.broadcasts)
    {
        return;
    }
    if (frame.destination != kGlobalAddress ||
        check_bam(announced_size(frame.data), frame.data[3], raw_pgn_of(frame.data)) != Shape::Ok)
    {
        ++statistics_.announcements_malformed; // the running broadcast (if any) goes on
        emit_frame_event(
            SniffFrameEvent{0, frame.tag, SniffFrameRole::MalformedAnnouncement, 0, false, false, true, false});
        return;
    }
    if (Session* existing = find(frame.source, kGlobalAddress))
    {
        end(*existing, SniffResult::Replaced, frame.time);
    }
    start(announcement(frame), true);
}

void TransferSniffer::on_cts(const SniffFrame& frame)
{
    // From the receiver to the sender.
    Session* s = frame.destination == kGlobalAddress ? nullptr : find(frame.destination, frame.source);
    const std::uint32_t raw = raw_pgn_of(frame.data);
    if (s != nullptr && s->raw_pgn != raw && s->unanswered != 0 && s->waiting.raw_pgn == raw)
    {
        // The receiver answers the announcement that was ignored here: for the receiver the
        // running transfer is over. It ends at the time of that announcement, as when an
        // announcement replaces a transfer (or as Incomplete, if the receiver acknowledged it).
        const Announcement next = s->waiting;
        s->unanswered = 0;
        if (s->acknowledged)
        {
            end(*s, SniffResult::Incomplete, s->acknowledged_at);
        }
        else
        {
            end(*s, SniffResult::Replaced, next.time);
        }
        start(next, false);
        s = find(frame.destination, frame.source);
    }
    if (s == nullptr || s->raw_pgn != raw)
    {
        ++statistics_.orphan_control;
        emit_frame_event(SniffFrameEvent{0, frame.tag, SniffFrameRole::OrphanControl, 0, false, false, false, true});
        return;
    }
    s->last = frame.time;
    const std::uint8_t count = frame.data[1];
    const std::uint8_t first = frame.data[2];
    const bool retransmit_req = (count != 0 && first <= s->highest);
    emit_frame_event(SniffFrameEvent{s->id, frame.tag, SniffFrameRole::Cts, 0, retransmit_req, false, false, true});
    if (count == 0)
    {
        return; // holds the connection
    }
    if (retransmit_req)
    {
        ++statistics_.retransmit_requests;
    }
    // The data is stored by number whatever was asked for. The request only tells when the
    // receiver has everything: with the last packet it asked for (see on_data()).
    s->requested_end = static_cast<std::uint16_t>(std::min<unsigned>(first + count - 1u, s->packets));
    // A packet with the time of the request counts as its answer, whichever of the two frames
    // came first here: the receiver handles the frames of that time after it has sent the request.
    s->settled = s->seen == s->packets && s->last_data == frame.time && s->latest.test(s->requested_end);
    s->completed_at = frame.time;
}

void TransferSniffer::on_acknowledgement(const SniffFrame& frame)
{
    Session* s = frame.destination == kGlobalAddress ? nullptr : find(frame.destination, frame.source);
    if (s == nullptr || s->raw_pgn != raw_pgn_of(frame.data))
    {
        ++statistics_.orphan_control;
        emit_frame_event(SniffFrameEvent{0, frame.tag, SniffFrameRole::OrphanControl, 0, false, false, false, true});
        return;
    }
    emit_frame_event(SniffFrameEvent{s->id, frame.tag, SniffFrameRole::EndOfMsgAck, 0, false, false, false, true});
    if (s->seen == s->packets)
    {
        s->has_ack_time = true;
        s->acknowledged_at = frame.time;
        complete(*s, s->settled ? s->completed_at : s->last_data);
        return;
    }
    if (!s->acknowledged)
    {
        s->acknowledged = true;
        s->has_ack_time = true;
        s->acknowledged_at = frame.time;
    }
}

void TransferSniffer::on_abort(const SniffFrame& frame)
{
    if (frame.destination == kGlobalAddress)
    {
        ++statistics_.orphan_control;
        emit_frame_event(SniffFrameEvent{0, frame.tag, SniffFrameRole::OrphanControl, 0, false, false, false, false});
        return;
    }
    const std::uint32_t raw = raw_pgn_of(frame.data);
    // The receiver's abort first (the transfer to the sender of this frame), as the engine
    // looks for the transfer it sends first.
    Session* toSender = find(frame.destination, frame.source);
    if (toSender != nullptr && toSender->raw_pgn == raw)
    {
        emit_frame_event(SniffFrameEvent{toSender->id, frame.tag, SniffFrameRole::Abort, 0, false, false, false, true});
        end(*toSender, SniffResult::AbortedByReceiver, frame.time, static_cast<AbortReason>(frame.data[1]));
        return;
    }
    if (Session* fromSender = find(frame.source, frame.destination); fromSender != nullptr && fromSender->raw_pgn == raw)
    {
        emit_frame_event(
            SniffFrameEvent{fromSender->id, frame.tag, SniffFrameRole::Abort, 0, false, false, false, false});
        end(*fromSender, SniffResult::AbortedBySender, frame.time, static_cast<AbortReason>(frame.data[1]));
        return;
    }
    if (toSender != nullptr && toSender->ignored)
    {
        // The receiver refuses the announcement that was ignored here too. The one remembered
        // is not always the last one ignored (a malformed one is not remembered).
        const bool remembered = toSender->unanswered != 0 && toSender->waiting.raw_pgn == raw;
        if (remembered)
        {
            --toSender->unanswered;
        }
        if (remembered || toSender->ignored_pgn == raw)
        {
            emit_frame_event(
                SniffFrameEvent{toSender->id, frame.tag, SniffFrameRole::IgnoredAnnouncement, 0, false, false, false, true});
            return;
        }
    }
    ++statistics_.orphan_control;
    emit_frame_event(SniffFrameEvent{0, frame.tag, SniffFrameRole::OrphanControl, 0, false, false, false, false});
}

void TransferSniffer::on_data(const SniffFrame& frame)
{
    if (frame.destination == kGlobalAddress && !options_.broadcasts)
    {
        return; // told not to follow broadcasts: their packets are not frames without a transfer
    }
    const std::uint8_t sequence = frame.data.empty() ? std::uint8_t{0} : frame.data[0];
    Session* s = find(frame.source, frame.destination);
    if (s == nullptr)
    {
        ++statistics_.orphan_data;
        emit_frame_event(SniffFrameEvent{0, frame.tag, SniffFrameRole::OrphanData, sequence, false, false, false, false});
        return;
    }
    if (s->broadcast)
    {
        if (frame.data.empty())
        {
            ++statistics_.bad_packets;
            emit_frame_event(SniffFrameEvent{s->id, frame.tag, SniffFrameRole::Data, 0, false, false, true, false});
            return;
        }
        if (sequence != s->next)
        {
            // A broadcast cannot ask for packets again.
            emit_frame_event(
                SniffFrameEvent{s->id, frame.tag, SniffFrameRole::Data, sequence, sequence < s->next, false, true, false});
            end(*s, SniffResult::Lost, frame.time);
            return;
        }
    }
    else
    {
        s->last = frame.time; // any packet keeps a connection alive, as for the engine's receiver
        if (sequence == 0 || sequence > s->packets)
        {
            ++statistics_.bad_packets;
            emit_frame_event(SniffFrameEvent{s->id, frame.tag, SniffFrameRole::Data, sequence, false, false, true, false});
            return;
        }
    }
    const std::size_t offset = static_cast<std::size_t>(sequence - 1) * 7;
    const std::size_t count = std::min<std::size_t>(7, s->length - offset);
    if (frame.data.size() < 1 + count)
    {
        ++statistics_.bad_packets; // too short: as if it had not arrived
        emit_frame_event(SniffFrameEvent{s->id, frame.tag, SniffFrameRole::Data, sequence, false, false, true, false});
        return;
    }
    const auto at = s->buffer.begin() + static_cast<std::ptrdiff_t>(offset);
    bool repeated = false;
    bool conflicting = false;
    if (s->have.test(sequence))
    {
        // The first one stays: the receiver took it (or asks again, and gets the same bytes).
        repeated = true;
        ++statistics_.repeated_packets;
        if (!std::equal(frame.data.begin() + 1, frame.data.begin() + 1 + static_cast<std::ptrdiff_t>(count), at))
        {
            conflicting = true;
            ++statistics_.conflicting_packets;
            ++s->conflicts;
        }
    }
    else
    {
        std::copy_n(frame.data.begin() + 1, count, at);
        s->have.set(sequence);
        ++s->seen;
    }
    emit_frame_event(
        SniffFrameEvent{s->id, frame.tag, SniffFrameRole::Data, sequence, repeated, conflicting, false, false});
    s->highest = std::max<std::uint16_t>(s->highest, sequence);
    if (s->last_data != frame.time)
    {
        s->latest.reset();
    }
    s->latest.set(sequence);
    s->last = frame.time;
    s->last_data = frame.time;
    const bool all = s->seen == s->packets;
    if (s->broadcast)
    {
        ++s->next;
        if (all)
        {
            complete(*s, frame.time);
        }
        return;
    }
    if (!all)
    {
        return;
    }
    // The receiver has the message with the last packet it asked for, which can be later than
    // the packet that filled the last gap here (it asks again from the first packet it missed).
    // That packet's time is the time of the receiver's message.
    if (!s->settled && sequence == s->requested_end)
    {
        s->settled = true;
        s->completed_at = frame.time;
    }
    if (s->acknowledged || (options_.delivery == SniffDelivery::WhenAllPacketsSeen && !s->ignored))
    {
        complete(*s, frame.time);
    }
}

} // namespace vehicle_sil::j1939
