// SPDX-License-Identifier: MIT
#include "run_can_recorder.hpp"

#include "vehicle_sil/can/bus_model.hpp"

#include <silkit/services/can/ICanController.hpp>

#include <algorithm>
#include <cassert>
#include <limits>
#include <stdexcept>
#include <utility>

namespace vehicle_sil::runner::detail {

namespace {

namespace sk = SilKit::Services::Can;

inline constexpr std::uint32_t kPgnTpCm = 0xEC00u;
inline constexpr std::uint32_t kPgnTpDt = 0xEB00u;

constexpr sk::CanFrameFlagMask can_flag(sk::CanFrameFlag f) noexcept
{
    return static_cast<sk::CanFrameFlagMask>(f);
}

constexpr std::uint32_t frame_arbitration_key(const CapturedCanFrame& f) noexcept
{
    vehicle_sil::can::Frame can_frame{};
    can_frame.id = f.id;
    can_frame.format = f.extended() ? vehicle_sil::can::IdFormat::Extended : vehicle_sil::can::IdFormat::Standard;
    return vehicle_sil::can::arbitration_key(can_frame);
}

constexpr bool is_classic_j1939_tp_frame(const CapturedCanFrame& f) noexcept
{
    if (!f.extended() || f.rtr() || f.fd() || f.dlc > 8u || f.data_len > 8u)
    {
        return false;
    }
    const std::uint32_t pgn = can_log::can_j1939_pgn(f.id);
    return pgn == kPgnTpCm || pgn == kPgnTpDt;
}

bool staged_frame_less(const CapturedCanFrame& a, const CapturedCanFrame& b) noexcept
{
    if (a.at != b.at)
    {
        return a.at < b.at;
    }
    if (a.net_idx != b.net_idx)
    {
        return a.net_idx < b.net_idx;
    }
    return frame_arbitration_key(a) < frame_arbitration_key(b);
}

bool ungated_frame_less(const CapturedCanFrame& a, const CapturedCanFrame& b) noexcept
{
    if (a.at != b.at)
    {
        return a.at < b.at;
    }
    if (a.net_idx != b.net_idx)
    {
        return a.net_idx < b.net_idx;
    }
    const std::uint32_t ka = frame_arbitration_key(a);
    const std::uint32_t kb = frame_arbitration_key(b);
    if (ka != kb)
    {
        return ka < kb;
    }
    return a.seq < b.seq;
}

} // namespace

struct RunCanRecorder::TpBusTracker
{
    j1939::TransferSniffer sniffer{trace_matching_sniffer_options()};
    std::vector<TpSessionSeqSlot> session_seqs{};

    TpBusTracker()
    {
        session_seqs.resize(sniffer.options().sessions);
        sniffer.on_frame_event([this](const j1939::SniffFrameEvent& ev) noexcept { on_frame_event(ev); });
        sniffer.on_transfer_end([this](const j1939::SniffedTransfer& transfer) noexcept { on_transfer_end(transfer); });
    }
    TpBusTracker(const TpBusTracker&) = delete;
    TpBusTracker& operator=(const TpBusTracker&) = delete;

    void feed_frame(const CapturedCanFrame& frame) noexcept
    {
        const std::uint32_t pgn = can_log::can_j1939_pgn(frame.id);
        const auto ps = static_cast<std::uint8_t>((frame.id >> 8) & 0xFFu);
        const auto sa = static_cast<std::uint8_t>(frame.id & 0xFFu);
        const auto priority = static_cast<std::uint8_t>((frame.id >> 26) & 0x7u);
        j1939::SniffFrame sf;
        sf.time = frame.at;
        sf.pgn = j1939::Pgn{pgn};
        sf.priority = priority;
        sf.source = sa;
        sf.destination = ps;
        sf.data = std::span<const std::uint8_t>(frame.data.data(), frame.data_len);
        sf.tag = frame.seq;
        try
        {
            sniffer.feed(sf);
        }
        catch (...)
        {
        }
    }

    [[nodiscard]] TpBusSnapshot snapshot() const
    {
        TpBusSnapshot out;
        out.sniffer = sniffer.checkpoint();
        out.session_seqs = session_seqs;
        return out;
    }

    void restore(const TpBusSnapshot& snap)
    {
        sniffer.restore(snap.sniffer);
        session_seqs.assign(sniffer.options().sessions, TpSessionSeqSlot{});
        const std::size_t n = std::min(session_seqs.size(), snap.session_seqs.size());
        std::copy_n(snap.session_seqs.begin(), n, session_seqs.begin());
    }

    void on_frame_event(const j1939::SniffFrameEvent& ev) noexcept
    {
        if (ev.role == j1939::SniffFrameRole::IgnoredAnnouncement || ev.session_id == 0)
        {
            return;
        }
        TpSessionSeqSlot* empty = nullptr;
        for (TpSessionSeqSlot& slot : session_seqs)
        {
            if (slot.session_id == ev.session_id)
            {
                if (slot.first_seq == 0 || (ev.tag != 0 && ev.tag < slot.first_seq))
                {
                    slot.first_seq = ev.tag;
                }
                slot.last_seq = std::max(slot.last_seq, ev.tag);
                return;
            }
            if (empty == nullptr && slot.session_id == 0)
            {
                empty = &slot;
            }
        }
        if (empty != nullptr)
        {
            empty->session_id = ev.session_id;
            empty->first_seq = ev.tag;
            empty->last_seq = ev.tag;
        }
    }

    void on_transfer_end(const j1939::SniffedTransfer& transfer) noexcept
    {
        for (TpSessionSeqSlot& slot : session_seqs)
        {
            if (slot.session_id == transfer.session_id)
            {
                slot = TpSessionSeqSlot{};
                return;
            }
        }
    }
};

RunCanRecorder::~RunCanRecorder()
{
    untap();
}

void RunCanRecorder::init_ring(ConsumerRing& ring, bool enabled, std::size_t capacity, std::size_t net_count)
{
    ring.enabled = enabled;
    ring.active = false;
    ring.head = 0;
    ring.size = 0;
    if (enabled)
    {
        ring.storage.assign(capacity, CapturedCanFrame{});
        ring.queue_dropped.assign(net_count, 0);
        ring.queue_dropped_from.assign(net_count, std::nullopt);
        ring.untimed_dropped.assign(net_count, 0);
    }
    else
    {
        ring.storage.clear();
        ring.queue_dropped.clear();
        ring.queue_dropped_from.clear();
        ring.untimed_dropped.clear();
    }
}

void RunCanRecorder::reset_ring(ConsumerRing& ring, bool active) noexcept
{
    ring.active = active && ring.enabled;
    ring.head = 0;
    ring.size = 0;
    std::fill(ring.queue_dropped.begin(), ring.queue_dropped.end(), 0);
    std::fill(ring.queue_dropped_from.begin(), ring.queue_dropped_from.end(), std::nullopt);
    std::fill(ring.untimed_dropped.begin(), ring.untimed_dropped.end(), 0);
}

void RunCanRecorder::push_ring(ConsumerRing& ring, const CapturedCanFrame& frame) noexcept
{
    const std::size_t cap = ring.storage.size();
    if (cap == 0)
    {
        return;
    }
    if (ring.size < cap)
    {
        ring.storage[(ring.head + ring.size) % cap] = frame;
        ++ring.size;
        return;
    }
    const CapturedCanFrame& evicted = ring.storage[ring.head];
    if (evicted.net_idx < ring.queue_dropped.size())
    {
        ++ring.queue_dropped[evicted.net_idx];
        if (!evicted.untimed())
        {
            auto& oldest = ring.queue_dropped_from[evicted.net_idx];
            oldest = oldest ? std::min(*oldest, evicted.at) : evicted.at;
        }
    }
    ring.storage[ring.head] = frame;
    ring.head = (ring.head + 1) % cap;
}

RunCanRecorder::Taken RunCanRecorder::drain_ring(ConsumerRing& ring, std::size_t max_frames, bool end_after)
{
    Taken out;
    if (!ring.enabled)
    {
        return out;
    }
    const std::size_t net_count = ring.untimed_dropped.size();
    const std::size_t take_count = std::min(ring.size, max_frames);
    // Reserve/allocate output buffers before mutating ring state so an allocation failure leaves
    // the ring completely intact.
    if (take_count > 0)
    {
        out.frames.resize(take_count);
    }
    out.queue_dropped.resize(net_count, 0);
    out.queue_dropped_from.resize(net_count, std::nullopt);
    out.untimed_dropped.resize(net_count, 0);

    const std::size_t cap = ring.storage.size();
    for (std::size_t i = 0; i < take_count; ++i)
    {
        out.frames[i] = ring.storage[(ring.head + i) % cap];
    }
    ring.size -= take_count;
    ring.head = ring.size == 0 ? 0 : (ring.head + take_count) % cap;

    for (std::size_t i = 0; i < net_count; ++i)
    {
        out.queue_dropped[i] = std::exchange(ring.queue_dropped[i], 0);
        out.queue_dropped_from[i] = std::exchange(ring.queue_dropped_from[i], std::nullopt);
        out.untimed_dropped[i] = std::exchange(ring.untimed_dropped[i], 0);
    }
    if (end_after)
    {
        ring.active = false;
        ring.head = 0;
        ring.size = 0;
    }
    return out;
}

void RunCanRecorder::tap(ParticipantRuntime& runtime, std::vector<std::string> networks, TapOptions options)
{
    untap();
    if (networks.empty() || (!options.live && !options.scenario && !options.ring_log))
    {
        networks_.clear();
        ring_log_.reset();
        return;
    }
    if (networks.size() > std::numeric_limits<std::uint16_t>::max())
    {
        throw std::invalid_argument("RunCanRecorder: too many CAN networks");
    }
    auto state = std::make_shared<State>();
    init_ring(state->live, options.live, kLiveRingCapacity, networks.size());
    state->ring_log = options.ring_log;
    state->ring_active = false;
    state->accept_untimed = options.accept_untimed;
    networks_ = std::move(networks);
    ring_log_ = std::move(options.ring_log);
    state_ = state;
    tapped_ = true;

    try
    {
        for (std::size_t idx = 0; idx < networks_.size(); ++idx)
        {
            const std::string& net = networks_[idx];
            const auto net_idx = static_cast<std::uint16_t>(idx);
            sk::ICanController* const can =
                runtime.participant().CreateCanController("vehicle_sil_can_tap_" + net, net);
            // RX-only passive observer: never calls SetBaudRate() or SendFrame().
            static_cast<void>(can->AddFrameHandler(
                [state, net_idx](sk::ICanController*, const sk::CanFrameEvent& event) {
                    on_frame(*state, net_idx, event);
                },
                static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX)));
            runtime.add_communication_ready_handler([can, state] {
                {
                    const std::lock_guard lock(state->mutex);
                    if (state->closed)
                    {
                        return;
                    }
                }
                can->Start();
            });
        }
    }
    catch (...)
    {
        untap();
        throw;
    }
}

void RunCanRecorder::untap() noexcept
{
    if (state_)
    {
        const std::lock_guard lock(state_->mutex);
        state_->closed = true;
        state_->ring_active = false;
        state_->ring_gated = false;
        state_->ring_staged.clear();
        state_->scenario_active = false;
        state_->scenario_gated = false;
        state_->scenario_from.reset();
        state_->next_gated_seq = 1;
        state_->pending_commit.clear();
        state_->scenario_ungated.clear();
        state_->tp_history_active = false;
        state_->tp_buses.clear();
        reset_ring(state_->live, false);
    }
    state_.reset();
    ring_log_.reset();
    tapped_ = false;
}

bool RunCanRecorder::live_recording() const noexcept
{
    if (!state_)
    {
        return false;
    }
    const std::lock_guard lock(state_->mutex);
    return !state_->closed && state_->live.active;
}

bool RunCanRecorder::ring_recording() const noexcept
{
    if (!state_)
    {
        return false;
    }
    const std::lock_guard lock(state_->mutex);
    return !state_->closed && state_->ring_active && state_->ring_log != nullptr;
}

bool RunCanRecorder::scenario_recording() const noexcept
{
    if (!state_)
    {
        return false;
    }
    const std::lock_guard lock(state_->mutex);
    return !state_->closed && state_->scenario_active;
}

bool RunCanRecorder::recording() const noexcept
{
    if (!state_)
    {
        return false;
    }
    const std::lock_guard lock(state_->mutex);
    return !state_->closed && (state_->live.active || state_->ring_active || state_->scenario_active);
}

std::string_view RunCanRecorder::network_name(std::uint16_t net_idx) const noexcept
{
    return net_idx < networks_.size() ? std::string_view(networks_[net_idx]) : std::string_view{};
}

void RunCanRecorder::commit_ring_frame_locked(State& state, CapturedCanFrame& frame) noexcept
{
    [[maybe_unused]] const std::uint64_t expected_seq = frame.seq;
    const std::uint64_t committed_seq =
        state.ring_log->append(frame.at, frame.net_idx, frame.id, frame.extended(), frame.rtr(), frame.fd(), frame.dlc,
                               std::span<const std::uint8_t>(frame.data.data(), frame.data_len));
    assert(committed_seq == 0 || expected_seq == 0 || committed_seq == expected_seq);
    frame.seq = committed_seq;
    if (committed_seq != 0)
    {
        state.next_gated_seq = std::max(state.next_gated_seq, committed_seq + 1);
        feed_tp_tracker_locked(state, frame);
    }
    if (state.live.active && committed_seq != 0)
    {
        push_ring(state.live, frame);
    }
}

void RunCanRecorder::feed_tp_tracker_locked(State& state, const CapturedCanFrame& frame) noexcept
{
    if (!state.tp_history_active || !is_classic_j1939_tp_frame(frame) || frame.net_idx >= state.tp_buses.size())
    {
        return;
    }
    if (TpBusTracker* const bus = state.tp_buses[frame.net_idx].get())
    {
        bus->feed_frame(frame);
    }
}

void RunCanRecorder::ring_begins(bool gated) noexcept
{
    if (!state_)
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    if (state_->closed || !state_->ring_log)
    {
        return;
    }
    state_->ring_active = true;
    state_->ring_gated = gated;
    state_->ring_staged.clear();
    state_->pending_commit.clear();
    state_->next_gated_seq = 1;
    if (!gated)
    {
        state_->scenario_gated = false;
    }
}

void RunCanRecorder::enable_ring_gating() noexcept
{
    if (!state_)
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    if (state_->closed || !state_->ring_active || !state_->ring_log)
    {
        return;
    }
    if (!state_->ring_gated)
    {
        state_->ring_gated = true;
        state_->ring_staged.clear();
        state_->pending_commit.clear();
        try
        {
            const std::uint64_t latest_seq = state_->ring_log->summary().retention.latest_seq;
            state_->next_gated_seq = std::max(state_->next_gated_seq, latest_seq + 1);
        }
        catch (...)
        {
        }
    }
}

void RunCanRecorder::flush_ring_before_locked(State& state, std::optional<SimTime> before) noexcept
{
    if (state.closed || !state.ring_active || !state.ring_log ||
        (state.pending_commit.empty() && state.ring_staged.empty()))
    {
        return;
    }

    // 1. Commit the contiguous prefix `< *before` from `pending_commit` (already stable-sorted
    //    by `(at, net_idx, arbitration_key)` with pre-assigned 1-based `seq` from
    //    `take_scenario_before()`). Stop at the first retained entry so monotonic `seq` assignment
    //    into `CanRingLog` is never violated even under out-of-order test inputs.
    if (!state.pending_commit.empty())
    {
        std::size_t committed = 0;
        for (; committed < state.pending_commit.size(); ++committed)
        {
            CapturedCanFrame& f = state.pending_commit[committed];
            if (before && !(f.at < *before))
            {
                break;
            }
            commit_ring_frame_locked(state, f);
        }
        if (committed > 0)
        {
            state.pending_commit.erase(state.pending_commit.begin(),
                                       state.pending_commit.begin() + static_cast<std::ptrdiff_t>(committed));
        }
    }

    // 2. Commit any directly staged `< *before` frames (e.g. when `take_scenario_before()` was
    //    not called) in the exact same deterministic `(at, net_idx, arbitration_key)` stable-sorted
    //    order. Never commit `ring_staged` ahead of retained `pending_commit` frames, because those
    //    already carry pre-assigned 1-based `seq` numbers that must commit next.
    if (state.pending_commit.empty() && !state.ring_staged.empty())
    {
        if (!before)
        {
            std::stable_sort(state.ring_staged.begin(), state.ring_staged.end(), staged_frame_less);
            for (CapturedCanFrame& f : state.ring_staged)
            {
                commit_ring_frame_locked(state, f);
            }
            state.ring_staged.clear();
        }
        else
        {
            const SimTime cutoff = *before;
            const auto split = std::stable_partition(
                state.ring_staged.begin(), state.ring_staged.end(),
                [cutoff](const CapturedCanFrame& f) noexcept { return f.at < cutoff; });
            if (split != state.ring_staged.begin())
            {
                std::stable_sort(state.ring_staged.begin(), split, staged_frame_less);
                for (auto it = state.ring_staged.begin(); it != split; ++it)
                {
                    commit_ring_frame_locked(state, *it);
                }
                state.ring_staged.erase(state.ring_staged.begin(), split);
            }
        }
    }
}

void RunCanRecorder::flush_ring_before(std::optional<SimTime> before) noexcept
{
    if (!state_)
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    flush_ring_before_locked(*state_, before);
}

void RunCanRecorder::release_ring_gating(bool flush_staged) noexcept
{
    if (!state_)
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    state_->ring_gated = false;
    state_->scenario_gated = false;
    if (flush_staged && !state_->closed && state_->ring_active && state_->ring_log)
    {
        for (CapturedCanFrame& f : state_->pending_commit)
        {
            commit_ring_frame_locked(*state_, f);
        }
        if (!state_->ring_staged.empty())
        {
            std::stable_sort(state_->ring_staged.begin(), state_->ring_staged.end(), staged_frame_less);
            for (CapturedCanFrame& f : state_->ring_staged)
            {
                commit_ring_frame_locked(*state_, f);
            }
        }
    }
    state_->pending_commit.clear();
    state_->ring_staged.clear();
}

void RunCanRecorder::ring_ends() noexcept
{
    if (!state_)
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    state_->ring_active = false;
    state_->ring_gated = false;
    state_->ring_staged.clear();
    state_->pending_commit.clear();
}

void RunCanRecorder::scenario_begins(bool gated, std::optional<SimTime> from) noexcept
{
    if (!state_)
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    if (state_->closed)
    {
        return;
    }
    state_->scenario_active = true;
    state_->scenario_gated = gated && (!state_->ring_active || state_->ring_gated);
    state_->scenario_from = from;
    state_->scenario_ungated.clear();
    if (!state_->ring_active)
    {
        state_->ring_staged.clear();
        state_->pending_commit.clear();
        state_->next_gated_seq = 1;
    }
}

std::vector<CapturedCanFrame> RunCanRecorder::take_scenario_before(SimTime cutoff)
{
    std::vector<CapturedCanFrame> out;
    if (!state_)
    {
        return out;
    }
    const std::lock_guard lock(state_->mutex);
    if (state_->closed || !state_->scenario_active)
    {
        return out;
    }

    if (state_->ring_gated || state_->scenario_gated)
    {
        for (const CapturedCanFrame& f : state_->ring_staged)
        {
            if (f.at < cutoff)
            {
                out.push_back(f);
            }
        }
        std::stable_sort(out.begin(), out.end(), staged_frame_less);

        const bool defer_to_ring = state_->ring_active && state_->ring_log != nullptr;
        if (defer_to_ring && !out.empty())
        {
            state_->pending_commit.reserve(state_->pending_commit.size() + out.size());
        }

        // All allocations succeeded: commit state mutations without risk of partial state.
        std::erase_if(state_->ring_staged, [cutoff](const CapturedCanFrame& f) noexcept { return f.at < cutoff; });
        if (!defer_to_ring && state_->scenario_from)
        {
            const SimTime from = *state_->scenario_from;
            if (state_->tp_history_active)
            {
                for (const CapturedCanFrame& f : out)
                {
                    if (f.at < from)
                    {
                        feed_tp_tracker_locked(*state_, f);
                    }
                }
            }
            std::erase_if(out, [from](const CapturedCanFrame& f) noexcept { return f.at < from; });
        }
        for (CapturedCanFrame& f : out)
        {
            f.seq = state_->next_gated_seq++;
        }
        if (defer_to_ring && !out.empty())
        {
            state_->pending_commit.insert(state_->pending_commit.end(), out.begin(), out.end());
            if (state_->scenario_from)
            {
                const SimTime from = *state_->scenario_from;
                std::erase_if(out, [from](const CapturedCanFrame& f) noexcept { return f.at < from; });
            }
        }
        else if (!defer_to_ring && state_->tp_history_active)
        {
            for (const CapturedCanFrame& f : out)
            {
                feed_tp_tracker_locked(*state_, f);
            }
        }
        return out;
    }

    // Ungated dynamic scenario path (e.g. `serve --allow-scenarios --record-can`):
    // `on_frame()` already appended to `CanRingLog` (populating canonical `f.seq`) and copied
    // into `scenario_ungated`.
    for (const CapturedCanFrame& f : state_->scenario_ungated)
    {
        if (f.at < cutoff && (!state_->scenario_from || f.at >= *state_->scenario_from))
        {
            out.push_back(f);
        }
    }
    std::erase_if(state_->scenario_ungated, [cutoff](const CapturedCanFrame& f) noexcept { return f.at < cutoff; });
    std::stable_sort(out.begin(), out.end(), ungated_frame_less);
    return out;
}

void RunCanRecorder::scenario_ends() noexcept
{
    if (!state_)
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    state_->scenario_active = false;
    state_->scenario_gated = false;
    state_->scenario_from.reset();
    state_->scenario_ungated.clear();
    if (!state_->ring_active || !state_->ring_gated)
    {
        state_->pending_commit.clear();
    }
    if (!state_->ring_active)
    {
        if (state_->tp_history_active && !state_->ring_staged.empty())
        {
            std::stable_sort(state_->ring_staged.begin(), state_->ring_staged.end(), staged_frame_less);
            for (const CapturedCanFrame& f : state_->ring_staged)
            {
                feed_tp_tracker_locked(*state_, f);
            }
        }
        state_->ring_staged.clear();
    }
}

void RunCanRecorder::tp_history_begins() noexcept
{
    if (!state_)
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    if (state_->closed)
    {
        return;
    }
    try
    {
        std::vector<std::unique_ptr<TpBusTracker>> trackers;
        trackers.reserve(networks_.size());
        for (std::size_t i = 0; i < networks_.size(); ++i)
        {
            trackers.push_back(std::make_unique<TpBusTracker>());
        }
        state_->tp_buses = std::move(trackers);
        state_->tp_history_active = true;
    }
    catch (...)
    {
        state_->tp_buses.clear();
        state_->tp_history_active = false;
    }
}

void RunCanRecorder::tp_history_ends() noexcept
{
    if (!state_)
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    state_->tp_history_active = false;
    state_->tp_buses.clear();
}

std::vector<TpBusSnapshot> RunCanRecorder::snapshot_tp_before(SimTime to_exclusive)
{
    std::vector<TpBusSnapshot> out;
    if (!state_)
    {
        return out;
    }
    const std::lock_guard lock(state_->mutex);
    if (state_->closed || !state_->tp_history_active || state_->tp_buses.empty())
    {
        return out;
    }

    if (state_->ring_active && state_->ring_log != nullptr)
    {
        flush_ring_before_locked(*state_, to_exclusive);
    }
    else if ((state_->ring_gated || state_->scenario_gated) && !state_->ring_staged.empty() && state_->scenario_from)
    {
        const SimTime perm_cutoff = std::min(to_exclusive, *state_->scenario_from);
        const auto split = std::stable_partition(
            state_->ring_staged.begin(), state_->ring_staged.end(),
            [perm_cutoff](const CapturedCanFrame& f) noexcept { return f.at < perm_cutoff; });
        if (split != state_->ring_staged.begin())
        {
            std::stable_sort(state_->ring_staged.begin(), split, staged_frame_less);
            for (auto it = state_->ring_staged.begin(); it != split; ++it)
            {
                feed_tp_tracker_locked(*state_, *it);
            }
            state_->ring_staged.erase(state_->ring_staged.begin(), split);
        }
    }

    out.reserve(state_->tp_buses.size());
    for (const auto& bus : state_->tp_buses)
    {
        out.push_back(bus ? bus->snapshot() : TpBusSnapshot{});
    }

    if (!state_->ring_active && (state_->ring_gated || state_->scenario_gated) && !state_->ring_staged.empty())
    {
        std::vector<CapturedCanFrame> extra;
        for (const CapturedCanFrame& f : state_->ring_staged)
        {
            if (f.at < to_exclusive && is_classic_j1939_tp_frame(f))
            {
                extra.push_back(f);
            }
        }
        if (!extra.empty())
        {
            std::stable_sort(extra.begin(), extra.end(), staged_frame_less);
            std::vector<std::unique_ptr<TpBusTracker>> temp_buses(out.size());
            for (const CapturedCanFrame& f : extra)
            {
                if (f.net_idx >= out.size())
                {
                    continue;
                }
                if (!temp_buses[f.net_idx])
                {
                    temp_buses[f.net_idx] = std::make_unique<TpBusTracker>();
                    temp_buses[f.net_idx]->restore(out[f.net_idx]);
                }
                temp_buses[f.net_idx]->feed_frame(f);
            }
            for (std::size_t i = 0; i < temp_buses.size(); ++i)
            {
                if (temp_buses[i])
                {
                    out[i] = temp_buses[i]->snapshot();
                }
            }
        }
    }
    return out;
}

std::size_t RunCanRecorder::active_tp_sessions(std::uint16_t net_idx) const noexcept
{
    if (!state_)
    {
        return 0;
    }
    const std::lock_guard lock(state_->mutex);
    if (state_->closed || !state_->tp_history_active || net_idx >= state_->tp_buses.size() || !state_->tp_buses[net_idx])
    {
        return 0;
    }
    return state_->tp_buses[net_idx]->sniffer.active();
}

void RunCanRecorder::live_begins() noexcept
{
    if (!state_)
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    if (state_->closed)
    {
        return;
    }
    reset_ring(state_->live, true);
}

void RunCanRecorder::live_ends() noexcept
{
    if (!state_)
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    reset_ring(state_->live, false);
}

RunCanRecorder::Taken RunCanRecorder::take_live(std::size_t max_frames)
{
    if (!state_)
    {
        return {};
    }
    const std::lock_guard lock(state_->mutex);
    return drain_ring(state_->live, max_frames, false);
}

RunCanRecorder::Taken RunCanRecorder::take_live_and_end()
{
    if (!state_)
    {
        return {};
    }
    const std::lock_guard lock(state_->mutex);
    return drain_ring(state_->live, std::numeric_limits<std::size_t>::max(), true);
}

void RunCanRecorder::initialize_for_test(std::vector<std::string> networks, TapOptions options)
{
    untap();
    if (networks.empty() || (!options.live && !options.scenario && !options.ring_log))
    {
        networks_.clear();
        ring_log_.reset();
        return;
    }
    if (networks.size() > std::numeric_limits<std::uint16_t>::max())
    {
        throw std::invalid_argument("RunCanRecorder: too many CAN networks");
    }
    auto state = std::make_shared<State>();
    init_ring(state->live, options.live, kLiveRingCapacity, networks.size());
    state->ring_log = options.ring_log;
    state->ring_active = false;
    state->accept_untimed = options.accept_untimed;
    networks_ = std::move(networks);
    ring_log_ = std::move(options.ring_log);
    state_ = std::move(state);
    tapped_ = true;
}

void RunCanRecorder::feed_for_test(std::uint16_t net_idx, const sk::CanFrameEvent& event) noexcept
{
    if (state_)
    {
        on_frame(*state_, net_idx, event);
    }
}

void RunCanRecorder::on_frame(State& state, std::uint16_t net_idx, const sk::CanFrameEvent& event) noexcept
{
    const std::lock_guard lock(state.mutex);
    if (state.closed ||
        (!state.live.active && !state.ring_active && !state.scenario_active && !state.tp_history_active))
    {
        return;
    }
    // When backed by CanRingLog, ring_ends() freezes canonical seq assignment: ignore any
    // post-ring_ends() shutdown frames (both timed and untimed) so they cannot leak into live
    // can_batch events with seq == 0 while state.live remains active for final buffer drain.
    if (state.ring_log != nullptr && !state.ring_active)
    {
        return;
    }
    const bool is_untimed = event.timestamp.count() < 0;
    // Reject untimed frames (event.timestamp < 0, e.g. before the controller's first step) during
    // Run recording rather than fabricating a virtual timestamp; standalone monitor opts in via
    // accept_untimed to surface them explicitly as untimed (at_ms: null).
    if (is_untimed && !state.accept_untimed)
    {
        if (state.ring_active && state.ring_log)
        {
            state.ring_log->note_untimed_dropped(net_idx);
        }
        if (state.live.active && net_idx < state.live.untimed_dropped.size())
        {
            ++state.live.untimed_dropped[net_idx];
        }
        return;
    }
    CapturedCanFrame f{};
    f.at = is_untimed ? SimTime{} : from_silkit_time(event.timestamp);
    f.net_idx = net_idx;
    const sk::CanFrame& in = event.frame;
    const bool extended = (in.flags & can_flag(sk::CanFrameFlag::Ide)) != 0;
    const bool rtr = (in.flags & can_flag(sk::CanFrameFlag::Rtr)) != 0;
    const bool fd = (in.flags & can_flag(sk::CanFrameFlag::Fdf)) != 0;
    f.id = in.canId & (extended ? 0x1FFFFFFFu : 0x7FFu);
    f.flags = static_cast<std::uint8_t>((extended ? CapturedCanFrame::kFlagExtended : 0u) |
                                        (rtr ? CapturedCanFrame::kFlagRtr : 0u) |
                                        (fd ? CapturedCanFrame::kFlagFd : 0u) |
                                        (is_untimed ? CapturedCanFrame::kFlagUntimed : 0u));
    f.dlc = static_cast<std::uint8_t>(std::min<std::uint16_t>(in.dlc, 15u));
    const std::size_t max_len = fd ? std::size_t{64} : std::size_t{8};
    const std::size_t len = rtr ? std::size_t{0} : std::min<std::size_t>(in.dataField.size(), max_len);
    f.data_len = static_cast<std::uint8_t>(len);
    if (len > 0)
    {
        std::copy_n(in.dataField.data(), len, f.data.begin());
    }
    if (is_untimed)
    {
        if (state.ring_active && state.ring_log)
        {
            state.ring_log->note_untimed_dropped(net_idx);
        }
        if (state.live.active)
        {
            push_ring(state.live, f);
        }
        return;
    }
    if (state.ring_active && state.ring_log)
    {
        if (state.ring_gated || state.scenario_gated)
        {
            try
            {
                state.ring_staged.push_back(f);
            }
            catch (...)
            {
            }
            return;
        }
        f.seq = state.ring_log->append(f.at, f.net_idx, f.id, extended, rtr, fd, f.dlc,
                                       std::span<const std::uint8_t>(f.data.data(), f.data_len));
        if (f.seq != 0)
        {
            state.next_gated_seq = std::max(state.next_gated_seq, f.seq + 1);
        }
        if (state.scenario_active)
        {
            try
            {
                state.scenario_ungated.push_back(f);
            }
            catch (...)
            {
            }
        }
    }
    else if (state.scenario_active)
    {
        try
        {
            if (state.scenario_gated)
            {
                state.ring_staged.push_back(f);
                if (state.live.active)
                {
                    push_ring(state.live, f);
                }
                return;
            }
            state.scenario_ungated.push_back(f);
        }
        catch (...)
        {
        }
    }
    feed_tp_tracker_locked(state, f);
    if (state.live.active)
    {
        push_ring(state.live, f);
    }
}

} // namespace vehicle_sil::runner::detail
