// SPDX-License-Identifier: MIT
//
// run --control: the Control Server (gRPC, Control API v1) of vehicle_sil_launch, on the run's hub
// (the ECUs' variables over SIL Kit) and its time commands, as run_file() makes it for its run
// from the request (run_control_server.hpp). Only in a build with
// VEHICLE_SIL_BUILD_CONTROL_SERVER. What the request names
// is read and checked here (the address, the files of TLS, the credentials, the audit log), and
// what is wrong with it is a usage finding. Nothing here knows the command line; the messages
// name its options, which is how the request is given.
//
// The server's time operations are commands of the run like those on standard input: they go
// through TimeCommands with the source "control_server" (one mutex for every source, the
// command event before the effect, the same rules). Its view of the time and of the participants
// is read through TimeCommands' snapshot queries while the run's controller is attached, and kept
// from the final detach snapshot once it is detached (the controller goes then), so no call of
// the server ever reaches a controller that has gone.
#include "run_control_server.hpp"

#include "usecases/peer_start_available.hpp"

#include "vehicle_sil/can_log/can_log.hpp"
#include "vehicle_sil/can_log/j1939_messages.hpp"
#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control_grpc/server.hpp"
#include "vehicle_sil/process/child_process.hpp"
#include "vehicle_sil/runner/stop_requests.hpp"

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <exception>
#include <fstream>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::launch {
namespace {

constexpr const char* kSource = "control_server";
/// A wait for the time (WaitPaused), as the refusals of the run's rules quote it.
constexpr const char* kWaitName = "wait_paused";

/// Nanoseconds as whole milliseconds, rounded up (the controller stands still only at whole ones).
std::int64_t ceil_ms(std::int64_t ns)
{
    constexpr std::int64_t kNs = 1'000'000;
    return ns / kNs + (ns % kNs > 0 ? 1 : 0);
}

class LaunchTimeControl final : public control_grpc::TimeControl
{
public:
    LaunchTimeControl(runner::TimeCommands& commands, std::function<void()> stop) :
      commands_(&commands), stop_(std::move(stop))
    {
        // The last look, as the controller goes: what the server reports from then on is where the
        // run ended (the result's sim_ms), not the last time someone happened to look.
        commands_->set_on_detach([this](const ControllerSnapshot& snapshot) {
            const std::lock_guard lock(mutex_);
            last_view_ = snapshot.time;
            last_participants_ = snapshot.participants;
            if (snapshot.left_participant)
            {
                last_left_ = snapshot.left_participant;
            }
        });
    }
    ~LaunchTimeControl() override { detach(); }
    LaunchTimeControl(const LaunchTimeControl&) = delete;
    LaunchTimeControl& operator=(const LaunchTimeControl&) = delete;

    /// Releases the references to the run's TimeCommands and StopRequests (and clears
    /// TimeCommands::set_on_detach()). Idempotent. After this returns, this object holds no
    /// reference to RunControls and may outlive it.
    void detach()
    {
        // The refusal of a wait once the run is over, kept for the calls after this: read before
        // mutex_ is taken (TimeCommands' mutex comes first).
        runner::TimeCommands* current = nullptr;
        {
            const std::lock_guard lock(mutex_);
            current = commands_;
        }
        std::optional<runner::Decision> ended = current != nullptr ? current->ended_refusal(kWaitName) : std::nullopt;
        const std::optional<std::uint64_t> final_epoch =
            current != nullptr ? std::optional<std::uint64_t>(current->time_epoch()) : std::nullopt;
        runner::TimeCommands* commands = nullptr;
        std::function<void()> stop;
        {
            const std::lock_guard lock(mutex_);
            commands = std::exchange(commands_, nullptr);
            stop = std::exchange(stop_, {});
            if (commands != nullptr)
            {
                if (ended)
                {
                    ended_wait_ = std::move(ended);
                }
                if (final_epoch)
                {
                    last_view_.time_epoch = std::max(last_view_.time_epoch, *final_epoch);
                }
            }
        }
        if (commands != nullptr)
        {
            // Called without mutex_: TimeCommands::detach() holds its own mutex while invoking
            // on_detach, which acquires mutex_. Clearing on_detach here waits for any in-flight
            // callback to finish before detach() returns.
            commands->set_on_detach({});
        }
    }

    control_grpc::TimeView state() const override
    {
        runner::TimeCommands* commands = nullptr;
        {
            const std::lock_guard lock(mutex_);
            commands = commands_;
            if (commands == nullptr)
            {
                control_grpc::TimeView v = last_view_;
                v.available = true;
                v.ended = true;
                return v;
            }
        }
        control_grpc::TimeView v;
        v.available = true;
        // Kept under TimeCommands' mutex too: a later look never loses to an earlier one.
        const auto stage = commands->inspect_time([&](const TimeView& view) {
            v = view;
            // Not ended until TimeCommands::detach() has run and recorded how the simulation ended.
            v.ended = false;
            const std::lock_guard lock(mutex_);
            last_view_ = v;
        });
        if (stage == runner::TimeCommands::Stage::SettingUp)
        {
            v.time_epoch = commands->time_epoch();
        }
        else if (stage == runner::TimeCommands::Stage::Detached)
        {
            // The run is over (or did not start): where it got, for good.
            const std::uint64_t epoch = commands->time_epoch();
            const std::lock_guard lock(mutex_);
            v = last_view_;
            v.available = true;
            v.ended = true;
            v.time_epoch = std::max(v.time_epoch, epoch);
        }
        return v;
    }

    void pause(std::optional<SimTime> at) override
    {
        runner::Command c = command("pause");
        if (at)
        {
            c.at_ms = at_ms(*at);
        }
        apply(c);
    }
    void resume() override { apply(command("resume")); }
    void run_until(SimTime t) override
    {
        runner::Command c = command("run_until");
        c.at_ms = at_ms(t);
        apply(c);
    }
    void step(SimDuration d) override
    {
        runner::Command c = command("step");
        c.ms = d.count() > 0 ? ceil_ms(d.count()) : 0;
        apply(c);
    }
    void set_speed(std::optional<double> speed) override
    {
        runner::Command c = command("speed");
        c.speed = speed;
        apply(c);
    }
    std::optional<SimTime> wait_paused(std::chrono::milliseconds timeout) override
    {
        runner::TimeCommands* commands = nullptr;
        std::optional<runner::Decision> ended;
        {
            const std::lock_guard lock(mutex_);
            commands = commands_;
            ended = ended_wait_;
        }
        if (commands == nullptr)
        {
            if (ended)
            {
                throw control_grpc::Refused(ended->reason, ended->message);
            }
            return std::nullopt;
        }
        const std::optional<SimTime> at = commands->wait_paused(timeout);
        // Over: refused as the time commands are, with how the simulation ended (the run's rules
        // say it, not this server), so that a client that waited learns why.
        if (!at)
        {
            if (const auto refused = commands->ended_refusal(kWaitName))
            {
                throw control_grpc::Refused(refused->reason, refused->message);
            }
        }
        return at;
    }
    void stop(const std::string&) override
    {
        std::function<void()> stop;
        {
            const std::lock_guard lock(mutex_);
            stop = stop_;
        }
        // Decided and written with the time commands (refused once the run is over), and, under
        // their mutex, a stop request as {"command":"stop"} on standard input: an accepted stop
        // reaches the run before it detaches the commands (not while it ends the participants).
        apply(command("stop"), stop);
    }

    std::vector<std::pair<std::string, std::string>> participants() const override
    {
        runner::TimeCommands* commands = nullptr;
        {
            const std::lock_guard lock(mutex_);
            commands = commands_;
            if (commands == nullptr)
            {
                return last_participants_;
            }
        }
        std::vector<std::pair<std::string, std::string>> out;
        const auto stage = commands->inspect_participants([&](const std::vector<std::pair<std::string, std::string>>& current) {
            out = current;
            const std::lock_guard lock(mutex_);
            last_participants_ = out;
        });
        if (stage == runner::TimeCommands::Stage::Detached)
        {
            const std::lock_guard lock(mutex_);
            out = last_participants_;
        }
        return out;
    }

    std::optional<LeftParticipant> left_participant() const override
    {
        runner::TimeCommands* commands = nullptr;
        {
            const std::lock_guard lock(mutex_);
            commands = commands_;
            if (commands == nullptr)
            {
                return last_left_;
            }
        }
        std::optional<LeftParticipant> left;
        const auto stage = commands->inspect_left_participant([&](const std::optional<LeftParticipant>& current) {
            left = current;
            const std::lock_guard lock(mutex_);
            if (left)
            {
                last_left_ = left;
            }
        });
        if (stage == runner::TimeCommands::Stage::Detached)
        {
            const std::lock_guard lock(mutex_);
            left = last_left_;
        }
        return left;
    }

    std::optional<control_grpc::WriteRefusal> write_refusal() const
    {
        runner::TimeCommands* commands = nullptr;
        {
            const std::lock_guard lock(mutex_);
            commands = commands_;
        }
        if (commands == nullptr)
        {
            return std::nullopt;
        }
        if (const auto refused = commands->write_refusal())
        {
            return control_grpc::WriteRefusal{refused->reason, refused->message};
        }
        return std::nullopt;
    }

private:
    static runner::Command command(const char* name) { return runner::Command::make(name); }

    /// A time in whole milliseconds, rounded up; a time before 0 as -1 (refused).
    static std::int64_t at_ms(SimTime t)
    {
        const std::int64_t ns = t.time_since_epoch().count();
        return ns < 0 ? -1 : ceil_ms(ns);
    }

    /// The command through the run's time commands (its event, its rules; `accepted` as
    /// TimeCommands::apply() calls it); a refusal as the
    /// exception the server answers with, chosen by the rule that refused (so the client and the
    /// command event name the same reason): std::invalid_argument (INVALID_ARGUMENT) when it was
    /// the argument (out-of-range, missing-argument), else control_grpc::Refused
    /// (FAILED_PRECONDITION, with the code of the refusal, as the command event's "reason", for
    /// the client's program).
    void apply(const runner::Command& c, const std::function<void()>& accepted = {})
    {
        runner::TimeCommands* commands = nullptr;
        {
            const std::lock_guard lock(mutex_);
            commands = commands_;
        }
        if (commands == nullptr)
        {
            throw control_grpc::Refused(runner::reason::kNotRunning,
                                        "the run is over: " + c.name.value_or("command") + " is refused");
        }
        const runner::Command done = commands->apply(c, kSource, accepted);
        if (done.pending)
        {
            // Not while this server listens: the run gives its time commands the time lock before
            // it starts the server. If it ever happens, the client is told what became of its call.
            throw std::logic_error("the run has not read its configuration yet: the command waits and is decided once "
                                   "it has (its command event says how); it is not sent again by this call");
        }
        if (!done.accepted)
        {
            if (done.reason == runner::reason::kOutOfRange || done.reason == runner::reason::kMissingArgument)
            {
                throw std::invalid_argument(done.message);
            }
            throw control_grpc::Refused(done.reason, done.message);
        }
    }

    mutable std::mutex mutex_; ///< after TimeCommands' mutex
    runner::TimeCommands* commands_;
    std::function<void()> stop_;
    /// Once detach() has let go of the run's time commands: the refusal of a wait (ended_refusal()).
    std::optional<runner::Decision> ended_wait_{};
    mutable control_grpc::TimeView last_view_{};
    mutable std::vector<std::pair<std::string, std::string>> last_participants_{};
    mutable std::optional<LeftParticipant> last_left_{};
};

/// The address with the port the server listens on (port 0 picks one).
std::string actual_address(const std::string& listen, int port)
{
    if (listen.rfind("unix:", 0) == 0)
    {
        return listen;
    }
    return listen.substr(0, listen.rfind(':') + 1) + std::to_string(port);
}

/// Bridges control_grpc::CanQuerySource to the run's shared can_log::CanRingLog.
/// Holds its own shared_ptr so queries stay safe across concurrent eviction and run teardown.
class LaunchCanQuerySource final : public control_grpc::CanQuerySource
{
public:
    explicit LaunchCanQuerySource(std::shared_ptr<can_log::CanRingLog> ring) : ring_(std::move(ring)) {}

    control_grpc::CanSummaryResult summary() const override
    {
        if (!ring_)
        {
            return {};
        }
        const can_log::CanSummaryResult in = ring_->summary();
        control_grpc::CanSummaryResult out;
        out.retention = convert_retention(in.retention);
        out.can_networks.reserve(in.can_networks.size());
        for (const auto& ns : in.can_networks)
        {
            out.can_networks.push_back(control_grpc::CanNetworkSummary{
                ns.name, ns.total_frames, ns.dropped_frames, ns.untimed_dropped, ns.dropped_from_ns,
                ns.dropped_before_ns});
        }
        return out;
    }

    control_grpc::CanQueryResult query(const control_grpc::CanQueryRequest& req) const override
    {
        if (!ring_)
        {
            return {};
        }
        can_log::CanQueryRequest sreq;
        sreq.filter = convert_filter(req.filter);
        sreq.direction = req.direction == control_grpc::CanScanDirection::Backward
                             ? can_log::CanScanDirection::Backward
                             : can_log::CanScanDirection::Forward;
        sreq.after_seq = req.after_seq;
        sreq.before_seq = req.before_seq;
        sreq.limit = req.limit;
        sreq.scan_limit_chunks = req.scan_limit_chunks;
        const can_log::CanQueryResult in = ring_->query(sreq);
        control_grpc::CanQueryResult out;
        out.retention = convert_retention(in.retention);
        out.can_networks = in.can_networks;
        out.items.reserve(in.items.size());
        for (const auto& f : in.items)
        {
            control_grpc::CanFrameRecord rec;
            rec.seq = f.seq;
            rec.at_ns = f.at_ns;
            rec.net_idx = f.net_idx;
            rec.id = f.id;
            rec.flags = f.flags;
            rec.dlc = f.dlc;
            rec.data_len = f.data_len;
            rec.data = f.data;
            out.items.push_back(rec);
        }
        out.has_more = in.has_more;
        out.scan_limited = in.scan_limited;
        out.cursor_seq = in.cursor_seq;
        out.scanned_chunks = in.scanned_chunks;
        out.skipped_chunks = in.skipped_chunks;
        out.total_chunks_in_range = in.total_chunks_in_range;
        out.requested_evicted = in.requested_evicted;
        return out;
    }

    control_grpc::CanBucketsResult buckets(const control_grpc::CanBucketsRequest& req) const override
    {
        if (!ring_)
        {
            return {};
        }
        can_log::CanBucketsRequest sreq;
        sreq.filter = convert_filter(req.filter);
        sreq.from_ns = req.from_ns;
        sreq.to_ns = req.to_ns;
        sreq.bucket_count = req.bucket_count;
        sreq.scan_limit_chunks = req.scan_limit_chunks;
        sreq.after_seq = req.after_seq;
        sreq.exact = req.exact;
        const can_log::CanBucketsResult in = ring_->buckets(sreq);
        control_grpc::CanBucketsResult out;
        out.retention = convert_retention(in.retention);
        out.buckets.reserve(in.buckets.size());
        for (const auto& b : in.buckets)
        {
            out.buckets.push_back(control_grpc::CanBucket{b.from_ns, b.to_ns, b.count, b.first_seq, b.last_seq});
        }
        out.approximate = in.approximate;
        out.complete = in.complete;
        out.cursor_seq = in.cursor_seq;
        out.scanned_chunks = in.scanned_chunks;
        out.skipped_chunks = in.skipped_chunks;
        return out;
    }

    control_grpc::CanLatestResult latest(std::uint32_t max_keys) const override
    {
        if (!ring_)
        {
            return {};
        }
        const can_log::CanLatestResult in = ring_->latest(static_cast<std::size_t>(max_keys));
        control_grpc::CanLatestResult out;
        out.retention = convert_retention(in.retention);
        out.can_networks = in.can_networks;
        out.entries.reserve(in.entries.size());
        for (const auto& e : in.entries)
        {
            control_grpc::CanLatestEntry entry;
            entry.latest.seq = e.latest.seq;
            entry.latest.at_ns = e.latest.at_ns;
            entry.latest.net_idx = e.latest.net_idx;
            entry.latest.id = e.latest.id;
            entry.latest.flags = e.latest.flags;
            entry.latest.dlc = e.latest.dlc;
            entry.latest.data_len = e.latest.data_len;
            entry.latest.data = e.latest.data;
            entry.prev_data = e.prev_data;
            entry.prev_dlc = e.prev_dlc;
            entry.count = e.count;
            entry.last_interval_ns = e.last_interval_ns;
            entry.last_at_ns = e.last_at_ns;
            out.entries.push_back(std::move(entry));
        }
        out.overflow = in.overflow;
        return out;
    }

    control_grpc::CanJ1939MessagesResult j1939_messages(const control_grpc::CanJ1939MessagesRequest& req) const override
    {
        if (!ring_)
        {
            return {};
        }
        can_log::CanJ1939MessagesRequest sreq;
        sreq.filter = convert_j1939_filter(req.filter);
        sreq.direction = req.direction == control_grpc::CanScanDirection::Backward
                             ? can_log::CanScanDirection::Backward
                             : can_log::CanScanDirection::Forward;
        sreq.after_at_ns = req.after_at_ns;
        sreq.after_seq = req.after_seq;
        sreq.before_at_ns = req.before_at_ns;
        sreq.before_seq = req.before_seq;
        sreq.limit = req.limit;
        sreq.scan_limit_chunks = req.scan_limit_chunks;
        const can_log::CanJ1939MessagesResult in = can_log::query_j1939_messages(*ring_, sreq, &j1939_cache_);
        control_grpc::CanJ1939MessagesResult out;
        out.retention = convert_retention(in.retention);
        out.can_networks = in.can_networks;
        out.items.reserve(in.items.size());
        for (const auto& m : in.items)
        {
            out.items.push_back(convert_j1939_message(m));
        }
        out.has_more = in.has_more;
        out.scan_limited = in.scan_limited;
        out.cursor_at_ns = in.cursor_at_ns;
        out.cursor_seq = in.cursor_seq;
        out.scanned_chunks = in.scanned_chunks;
        out.skipped_chunks = in.skipped_chunks;
        out.total_chunks_in_range = in.total_chunks_in_range;
        out.requested_evicted = in.requested_evicted;
        out.skipped_non_j1939_frames = in.skipped_non_j1939_frames;
        return out;
    }

    control_grpc::CanJ1939MessageDetailResult j1939_message_detail(std::uint64_t first_seq) const override
    {
        if (!ring_)
        {
            return {};
        }
        const can_log::CanJ1939MessageDetailResult in =
            can_log::get_j1939_message_detail(*ring_, first_seq, &j1939_cache_);
        control_grpc::CanJ1939MessageDetailResult out;
        out.retention = convert_retention(in.retention);
        out.can_networks = in.can_networks;
        out.found = in.found;
        out.evicted = in.evicted;
        out.partial_frames_evicted = in.partial_frames_evicted;
        if (in.found)
        {
            out.message = convert_j1939_message(in.message);
        }
        out.frames.reserve(in.frames.size());
        for (const auto& cf : in.frames)
        {
            control_grpc::CanJ1939ConstituentFrame dst;
            dst.frame.seq = cf.frame.seq;
            dst.frame.at_ns = cf.frame.at_ns;
            dst.frame.net_idx = cf.frame.net_idx;
            dst.frame.id = cf.frame.id;
            dst.frame.flags = cf.frame.flags;
            dst.frame.dlc = cf.frame.dlc;
            dst.frame.data_len = cf.frame.data_len;
            dst.frame.data = cf.frame.data;
            dst.role = static_cast<control_grpc::CanJ1939FrameRole>(cf.role);
            dst.tp_seq = cf.tp_seq;
            dst.retransmit = cf.retransmit;
            dst.conflicting = cf.conflicting;
            dst.bad_packet = cf.bad_packet;
            dst.from_responder = cf.from_responder;
            out.frames.push_back(std::move(dst));
        }
        return out;
    }

private:
    static can_log::CanJ1939MessageFilter convert_j1939_filter(const control_grpc::CanJ1939MessageFilter& in)
    {
        can_log::CanJ1939MessageFilter out;
        out.can_networks = in.can_networks;
        out.pgns = in.pgns;
        out.pgn_prefix = in.pgn_prefix;
        out.sas = in.sas;
        out.das = in.das;
        if (in.da_kind)
        {
            switch (*in.da_kind)
            {
            case control_grpc::CanDaKind::Specific: out.da_kind = can_log::CanDaKind::Specific; break;
            case control_grpc::CanDaKind::Global: out.da_kind = can_log::CanDaKind::Global; break;
            case control_grpc::CanDaKind::None: out.da_kind = can_log::CanDaKind::None; break;
            }
        }
        out.transports.reserve(in.transports.size());
        for (const auto t : in.transports)
        {
            out.transports.push_back(static_cast<can_log::CanJ1939Transport>(t));
        }
        out.statuses.reserve(in.statuses.size());
        for (const auto st : in.statuses)
        {
            out.statuses.push_back(static_cast<can_log::CanJ1939MessageStatus>(st));
        }
        out.from_ns = in.from_ns;
        out.to_ns = in.to_ns;
        return out;
    }

    static control_grpc::CanJ1939Message convert_j1939_message(const can_log::CanJ1939Message& in)
    {
        control_grpc::CanJ1939Message out;
        out.first_seq = in.first_seq;
        out.last_seq = in.last_seq;
        out.at_ns = in.at_ns;
        out.started_at_ns = in.started_at_ns;
        out.ack_at_ns = in.ack_at_ns;
        out.net_idx = in.net_idx;
        out.transport = static_cast<control_grpc::CanJ1939Transport>(in.transport);
        out.status = static_cast<control_grpc::CanJ1939MessageStatus>(in.status);
        out.abort_reason = in.abort_reason;
        out.priority = in.priority;
        out.pgn = in.pgn;
        out.has_pgn = in.has_pgn;
        out.pdu1 = in.pdu1;
        out.sa = in.sa;
        out.da = in.da;
        switch (in.da_kind)
        {
        case can_log::CanDaKind::Specific: out.da_kind = control_grpc::CanDaKind::Specific; break;
        case can_log::CanDaKind::Global: out.da_kind = control_grpc::CanDaKind::Global; break;
        case can_log::CanDaKind::None: out.da_kind = control_grpc::CanDaKind::None; break;
        }
        out.length = in.length;
        out.expected_length = in.expected_length;
        out.packets_expected = in.packets_expected;
        out.packets_received = in.packets_received;
        out.frame_count = in.frame_count;
        out.retransmit_count = in.retransmit_count;
        out.conflicting_packets = in.conflicting_packets;
        out.data = in.data;
        return out;
    }
    static control_grpc::CanRetention convert_retention(const can_log::CanRetention& in)
    {
        control_grpc::CanRetention out;
        out.available = in.available;
        out.recording = in.recording;
        out.closed = in.closed;
        out.clean_close = in.clean_close;
        out.max_bytes = in.max_bytes;
        out.retained_bytes = in.retained_bytes;
        out.chunk_count = in.chunk_count;
        out.chunk_target_bytes = in.chunk_target_bytes;
        out.total_frames = in.total_frames;
        out.retained_frames = in.retained_frames;
        out.dropped_frames = in.dropped_frames;
        out.untimed_dropped = in.untimed_dropped;
        out.oldest_seq = in.oldest_seq;
        out.latest_seq = in.latest_seq;
        out.oldest_at_ns = in.oldest_at_ns;
        out.latest_at_ns = in.latest_at_ns;
        return out;
    }

    static can_log::CanFilter convert_filter(const control_grpc::CanFilter& in)
    {
        can_log::CanFilter out;
        out.can_networks = in.can_networks;
        out.can_ids = in.can_ids;
        out.can_id_prefix = in.can_id_prefix;
        out.extended = in.extended;
        out.rtr = in.rtr;
        out.fd = in.fd;
        out.pgns = in.pgns;
        out.pgn_prefix = in.pgn_prefix;
        out.sas = in.sas;
        out.das = in.das;
        if (in.da_kind)
        {
            switch (*in.da_kind)
            {
            case control_grpc::CanDaKind::Specific: out.da_kind = can_log::CanDaKind::Specific; break;
            case control_grpc::CanDaKind::Global: out.da_kind = can_log::CanDaKind::Global; break;
            case control_grpc::CanDaKind::None: out.da_kind = can_log::CanDaKind::None; break;
            }
        }
        out.from_ns = in.from_ns;
        out.to_ns = in.to_ns;
        return out;
    }

    std::shared_ptr<can_log::CanRingLog> ring_;
    mutable can_log::J1939IndexCache j1939_cache_{};
};

/// Thin adapter translating control_grpc::PeerControl calls onto launch::PeerControlOps.
class LaunchPeerControl final : public control_grpc::PeerControl
{
public:
    explicit LaunchPeerControl(std::shared_ptr<PeerControlOps> ops) : ops_(std::move(ops)) {}

    control_grpc::PreparePeerResult prepare_peer(const std::string& path, const std::string& sha256, bool saved,
                                                  const control_grpc::PeerOpContext& ctx) override
    {
        if (!ops_ || !ctx.local_peer_authorized)
        {
            throw control_grpc::PermissionDenied("not-authorized", "cannot prepare a local peer definition");
        }
        if (!process::path_from_utf8(path).is_absolute())
        {
            throw std::invalid_argument("a local peer definition requires an absolute resolved path");
        }
        PeerPreparation choices;
        const auto out = ops_->prepare_peer(path, sha256, saved, {ctx.deadline, ctx.is_cancelled}, choices);
        control_grpc::PreparePeerResult result;
        switch (out.status)
        {
        case PeerControlStatus::Ok:
            result.peer = out.peer;
            result.selection_id = std::move(choices.selection_id);
            for (auto& port : choices.ports)
            {
                result.ports.push_back({std::move(port.executable_port), std::move(port.candidate_buses)});
            }
            return result;
        case PeerControlStatus::TimedOut:
        case PeerControlStatus::Cancelled:
            result.status = out.status == PeerControlStatus::TimedOut ? control_grpc::PeerOpStatus::TimedOut
                                                                     : control_grpc::PeerOpStatus::Cancelled;
            result.detail = out.message;
            return result;
        case PeerControlStatus::InvalidArgument:
            throw std::invalid_argument(out.message);
        case PeerControlStatus::PermissionDenied:
            throw control_grpc::PermissionDenied(out.reason, out.message);
        case PeerControlStatus::Refused:
            throw control_grpc::Refused(out.reason, out.message);
        }
        throw control_grpc::Refused("peer-prepare-failed", out.message);
    }

    control_grpc::StartPeerResult start_peer(const control_grpc::StartPeerRequest& req,
                                             const control_grpc::PeerOpContext& ctx) override
    {
        if (!ops_)
        {
            throw control_grpc::Refused("not-running", "individual peer control is not attached");
        }
        PeerControlStartRequest lreq;
        lreq.peer = req.peer;
        if (req.local_definition)
        {
            if (!ctx.local_peer_authorized || !req.peer.empty())
            {
                throw control_grpc::PermissionDenied("not-authorized", "cannot start a local peer definition");
            }
            const auto& local = *req.local_definition;
            if (!process::path_from_utf8(local.resolved_path).is_absolute())
            {
                throw std::invalid_argument("a local peer definition requires an absolute resolved path");
            }
            lreq.peer = local.peer;
            auto& approved = lreq.approved_definition.emplace();
            approved.authorized = ctx.local_peer_authorized;
            approved.resolved_path = local.resolved_path;
            approved.sha256 = local.sha256;
            approved.selection_id = local.selection_id;
            for (const auto& a : local.assignments)
            {
                approved.assignments.push_back({a.executable_port, a.simulation_bus});
            }
        }
        lreq.initial_inputs.reserve(req.initial_inputs.size());
        for (const auto& input : req.initial_inputs)
        {
            lreq.initial_inputs.push_back(control::Write{input.name, input.value});
        }
        const PeerControlCallContext lctx{ctx.deadline, ctx.is_cancelled};
        const PeerControlStartOutcome out = ops_->start_peer(lreq, lctx);
        switch (out.status)
        {
        case PeerControlStatus::Ok:
            return control_grpc::StartPeerResult{
                control_grpc::PeerOpStatus::Ok, out.peer, out.connection_id, out.incarnation, {}};
        case PeerControlStatus::TimedOut:
            return control_grpc::StartPeerResult{control_grpc::PeerOpStatus::TimedOut, {}, 0, {}, out.message};
        case PeerControlStatus::Cancelled:
            return control_grpc::StartPeerResult{control_grpc::PeerOpStatus::Cancelled, {}, 0, {}, out.message};
        case PeerControlStatus::InvalidArgument:
            throw std::invalid_argument(out.message);
        case PeerControlStatus::PermissionDenied:
            throw control_grpc::PermissionDenied(out.reason, out.message);
        case PeerControlStatus::Refused:
            throw control_grpc::Refused(out.reason, out.message);
        }
        throw control_grpc::Refused("peer-start-failed", out.message);
    }

    control_grpc::StopPeerResult stop_peer(const control_grpc::StopPeerRequest& req,
                                           const control_grpc::PeerOpContext& ctx) override
    {
        if (!ops_)
        {
            throw control_grpc::Refused("not-running", "individual peer control is not attached");
        }
        PeerControlStopRequest lreq;
        lreq.peer = req.peer;
        lreq.connection_id = req.connection_id;
        lreq.incarnation = req.incarnation;
        lreq.allow_run_end = req.allow_run_end;
        const PeerControlCallContext lctx{ctx.deadline, ctx.is_cancelled};
        const PeerControlStopOutcome out = ops_->stop_peer(lreq, lctx);
        switch (out.status)
        {
        case PeerControlStatus::Ok:
            return control_grpc::StopPeerResult{
                control_grpc::PeerOpStatus::Ok, out.peer, out.connection_id, out.incarnation, out.forced, {}};
        case PeerControlStatus::TimedOut:
            return control_grpc::StopPeerResult{control_grpc::PeerOpStatus::TimedOut, {}, 0, {}, false, out.message};
        case PeerControlStatus::Cancelled:
            return control_grpc::StopPeerResult{control_grpc::PeerOpStatus::Cancelled, {}, 0, {}, false, out.message};
        case PeerControlStatus::InvalidArgument:
            throw std::invalid_argument(out.message);
        case PeerControlStatus::PermissionDenied:
            throw control_grpc::PermissionDenied(out.reason, out.message);
        case PeerControlStatus::Refused:
            throw control_grpc::Refused(out.reason, out.message);
        }
        throw control_grpc::Refused("peer-stop-failed", out.message);
    }

private:
    std::shared_ptr<PeerControlOps> ops_;
};

class Server final : public ControlEndpoint
{
public:
    Server(control_grpc::ServerOptions options, std::unique_ptr<LaunchTimeControl> time) :
      options_(std::move(options)), time_(std::move(time))
    {
    }
    ~Server() override { end(); }

    void set_can_log(std::shared_ptr<can_log::CanRingLog> can_log) override
    {
        can_log_ = std::move(can_log);
    }

    void set_peer_control(std::shared_ptr<PeerControlOps> peer_control) override
    {
        const std::lock_guard lock(end_mutex_);
        peer_control_ = std::move(peer_control);
    }

    void clear_peer_control() override
    {
        std::shared_ptr<PeerControlOps> ops;
        {
            const std::lock_guard lock(end_mutex_);
            ops = peer_control_;
        }
        if (ops)
        {
            ops->detach();
        }
    }

    runner::ControlServerInfo start(std::shared_ptr<control::Hub> hub) override
    {
        hub_ = std::move(hub);
        control_grpc::ServerOptions o = options_;
        o.external_hub = hub_.get();
        o.time = time_.get();
        if (can_log_)
        {
            o.can_query = std::make_shared<LaunchCanQuerySource>(can_log_);
        }
        if (peer_control_)
        {
            o.peer_control = std::make_shared<LaunchPeerControl>(peer_control_);
            o.local_peer_start_available = [ops = peer_control_] {
                return detail::local_peer_start_available(*ops);
            };
            o.accepted_local_definitions = [ops = peer_control_] {
                return detail::accepted_local_definitions(*ops);
            };
        }
        server_ = std::make_unique<control_grpc::ControlServer>(std::move(o));
        runner::ControlServerInfo info;
        info.address = actual_address(options_.listen, server_->port());
        info.tls = !options_.security.certificate_chain_pem.empty();
        info.credentials = !options_.security.credentials.empty();
        return info;
    }

    void drain_before_end(const std::function<bool()>& should_abort) override
    {
        control_grpc::ControlServer* srv = nullptr;
        {
            const std::lock_guard lock(end_mutex_);
            srv = server_.get();
        }
        if (srv == nullptr || !hub_ || hub_->peers().empty())
        {
            return;
        }
        const bool credentialed = !options_.security.credentials.empty();
        srv->wait_for_final_snapshot(std::chrono::milliseconds(credentialed ? 500 : 150), should_abort);
    }

    void end() override
    {
        const std::lock_guard lock(end_mutex_);
        if (peer_control_)
        {
            peer_control_->detach();
        }
        if (server_)
        {
            server_->shutdown();
        }
        if (time_)
        {
            time_->detach();
        }
    }

    [[nodiscard]] TimeView time_state() const { return time_->state(); }

private:
    std::mutex end_mutex_;
    control_grpc::ServerOptions options_;
    std::unique_ptr<LaunchTimeControl> time_; ///< outlives the server
    std::shared_ptr<can_log::CanRingLog> can_log_;
    std::shared_ptr<PeerControlOps> peer_control_;
    std::shared_ptr<control::Hub> hub_; ///< the run's, from start(); before server_, which serves it: it goes after it
    std::unique_ptr<control_grpc::ControlServer> server_;
};

/// What is wrong with the request for a control server: the message of the usage finding.
struct Refused
{
    explicit Refused(std::string text) : message(std::move(text)) {}
    std::string message;
};

std::string read_file(const std::string& path, const char* option)
{
    // The argument is UTF-8 (on Windows too): as a path, not as the narrow code page.
    std::ifstream in(process::path_from_utf8(path), std::ios::binary);
    if (!in)
    {
        throw Refused("cannot read " + path + " (" + option + ")");
    }
    std::ostringstream text;
    text << in.rdbuf();
    return text.str();
}

/// --control's value as a gRPC address: a port alone is on 127.0.0.1.
std::string listen_address(const std::string& value)
{
    if (!value.empty() && value.find_first_not_of("0123456789") == std::string::npos)
    {
        if (value.size() > 5 || std::stoi(value) > 65535)
        {
            throw Refused("--control " + value + ": a port is from 0 to 65535 (0: any free port)");
        }
        return "127.0.0.1:" + value;
    }
    if (value.rfind("unix:", 0) == 0)
    {
        if (const std::string problem = control_grpc::unix_socket_path_problem(value); !problem.empty())
        {
            throw Refused("--control " + value + ": " + problem);
        }
        return value;
    }
    const auto colon = value.rfind(':');
    const std::string port = colon == std::string::npos ? std::string() : value.substr(colon + 1);
    if (colon == std::string::npos || colon == 0 || port.empty() || port.find_first_not_of("0123456789") != std::string::npos ||
        port.size() > 5 || std::stoi(port) > 65535)
    {
        throw Refused("--control must be <port> (on 127.0.0.1; 0: any free port), <host>:<port> (a port from 0 to "
                              "65535) or unix:<path>, not '" + value + "'");
    }
    return value;
}

/// What `asked` names, read and checked: the options of the server (listen address, run ID, TLS
/// PEM texts, credentials, audit function). Refused for the first thing that is wrong.
control_grpc::ServerOptions read_control_options(const ControlHost& asked)
{
    control_grpc::ServerOptions options;
    options.listen = listen_address(asked.listen);
    // The run the server belongs to (the launcher's ID; not from the user): a client of an earlier
    // run that names it cannot act on this one, and with serve every call must name it.
    options.run = asked.run_id;
    options.run_required = asked.run_id_required;
    options.gui_operator = asked.gui_operator;
    if (asked.tls_cert.empty() != asked.tls_key.empty())
    {
        throw Refused("--control-tls-cert and --control-tls-key go together: TLS needs the certificate chain and "
                              "the private key");
    }
    if (!asked.tls_cert.empty())
    {
        options.security.certificate_chain_pem = read_file(asked.tls_cert, "--control-tls-cert");
        options.security.private_key_pem = read_file(asked.tls_key, "--control-tls-key");
    }
    if (!asked.credentials.empty())
    {
        const std::string text = read_file(asked.credentials, "--control-credentials");
        try
        {
            options.security.credentials = control_grpc::parse_credentials(text, asked.credentials);
        }
        catch (const std::exception& e)
        {
            throw Refused(std::string("--control-credentials: ") + e.what());
        }
        // An empty file would leave the server open to everyone, against what the option says.
        if (options.security.credentials.empty())
        {
            throw Refused("--control-credentials: " + asked.credentials +
                                  " has no credential: write one line per token, <role> <name> <token> (the roles are "
                                  "viewer, operator and admin)");
        }
    }
    if (!control_grpc::is_loopback_address(options.listen) &&
        (options.security.certificate_chain_pem.empty() || options.security.credentials.empty()))
    {
        throw Refused("--control " + asked.listen +
                              " is reachable from other computers: a control server there needs TLS and credentials "
                              "(--control-tls-cert, --control-tls-key and --control-credentials); on this computer only, "
                              "give a port (on 127.0.0.1) or 127.0.0.1:<port>");
    }
    std::shared_ptr<std::ofstream> audit;
    if (!asked.audit_log.empty())
    {
        audit = std::make_shared<std::ofstream>(process::path_from_utf8(asked.audit_log), std::ios::app);
        if (!*audit)
        {
            throw Refused("cannot open " + asked.audit_log + " (--control-audit-log)");
        }
        auto mutex = std::make_shared<std::mutex>();
        options.audit = [audit, mutex](const std::string& line) {
            const std::lock_guard lock(*mutex);
            *audit << line << std::endl;
        };
    }
    return options;
}

/// The server of a run on `controls`, from the checked options: its time operations go through
/// their time commands, and a client's Stop is a stop request of theirs. Not started.
std::unique_ptr<ControlEndpoint> make_server(control_grpc::ServerOptions options, runner::RunControls& controls)
{
    // While a scenario plays (static --scenario before handover, or a dynamic run_scenario while
    // running), what a client writes is not in the scenario's file, so writes are refused until the
    // scenario ends or hands over. Reading changes nothing (the hub's subscriptions are bounded and
    // never make the simulation wait), the time operations go to the time commands as in any run,
    // and a stop is the run's to take as always. The rule is the controls'; the refusal is
    // evaluated dynamically per write RPC before it reaches the hub.
    auto time = std::make_unique<LaunchTimeControl>(
      controls.time(), [&controls] { controls.stops().request(runner::stop_source::kControlStop); });
    options.write_refusal = [t = time.get()] { return t->write_refusal(); };
    return std::make_unique<Server>(std::move(options), std::move(time));
}

} // namespace

namespace detail {

ControlServerOfRun make_control_server_of_run(const ControlHost& asked, runner::RunControls& controls)
{
    ControlServerOfRun out;
    try
    {
        out.server = make_server(read_control_options(asked), controls);
    }
    catch (const Refused& refused)
    {
        out.findings.push_back(config::Finding{config::Severity::Error, "usage", refused.message, 0, "", ""});
    }
    return out;
}

bool launch_time_ended_for_test(const ControlEndpoint& endpoint)
{
    const auto* server = dynamic_cast<const Server*>(&endpoint);
    if (server == nullptr)
    {
        throw std::invalid_argument("endpoint is not a launch control server");
    }
    return server->time_state().ended;
}

} // namespace detail

} // namespace vehicle_sil::launch
