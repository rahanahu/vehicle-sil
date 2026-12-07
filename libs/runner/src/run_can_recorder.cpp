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
    return can_log::is_classic_j1939_frame_fields(f.extended(), f.rtr(), f.fd(), f.dlc, f.data_len) &&
           can_log::is_classic_j1939_tp_pgn(can_log::can_j1939_pgn(f.id));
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

RunCanRecorder::~RunCanRecorder()
{
    untap();
}

std::shared_ptr<RunCanRecorder::State> RunCanRecorder::acquire_state() const noexcept
{
    const std::lock_guard lock(lifecycle_mutex_);
    return state_;
}

std::shared_ptr<can_log::CanRingLog> RunCanRecorder::ring_log() const noexcept
{
    const std::lock_guard lock(lifecycle_mutex_);
    return ring_log_;
}

bool RunCanRecorder::has_ring_log() const noexcept
{
    const std::lock_guard lock(lifecycle_mutex_);
    return ring_log_ != nullptr;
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
        return;
    }
    if (networks.size() > std::numeric_limits<std::uint16_t>::max())
    {
        throw std::invalid_argument("RunCanRecorder: too many CAN networks");
    }
    auto state = std::make_shared<State>();
    state->net_count = networks.size();
    state->ring_net_count = options.ring_log ? options.ring_log->summary().can_networks.size() : 0;
    init_ring(state->live, options.live, kLiveRingCapacity, networks.size());
    state->ring_log = options.ring_log;
    state->ring_active = false;
    state->accept_untimed = options.accept_untimed;
    networks_ = std::move(networks);
    {
        const std::lock_guard ptr_lock(lifecycle_mutex_);
        ring_log_ = std::move(options.ring_log);
        state_ = state;
        tapped_.store(true, std::memory_order_release);
    }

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
    const std::shared_ptr<State> state = acquire_state();
    if (state)
    {
        const std::lock_guard lock(state->mutex);
        state->closed = true;
        state->ring_active = false;
        state->ring_gated = false;
        state->ring_staged.clear();
        state->scenario_active = false;
        state->scenario_gated = false;
        state->scenario_from.reset();
        state->next_gated_seq = 1;
        state->pending_commit.clear();
        state->scenario_ungated.clear();
        state->tp_history_active = false;
        state->tp_buses.clear();
        reset_ring(state->live, false);
    }
    std::shared_ptr<State> released_state;
    std::shared_ptr<can_log::CanRingLog> released_ring;
    {
        const std::lock_guard ptr_lock(lifecycle_mutex_);
        if (state_ == state)
        {
            released_state = std::move(state_);
            released_ring = std::move(ring_log_);
            tapped_.store(false, std::memory_order_release);
        }
    }
}

bool RunCanRecorder::live_recording() const noexcept
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return false;
    }
    const std::lock_guard lock(state->mutex);
    return !state->closed && state->live.active;
}

bool RunCanRecorder::ring_recording() const noexcept
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return false;
    }
    const std::lock_guard lock(state->mutex);
    return !state->closed && state->ring_active && state->ring_log != nullptr;
}

bool RunCanRecorder::scenario_recording() const noexcept
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return false;
    }
    const std::lock_guard lock(state->mutex);
    return !state->closed && state->scenario_active;
}

bool RunCanRecorder::recording() const noexcept
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return false;
    }
    const std::lock_guard lock(state->mutex);
    return !state->closed && (state->live.active || state->ring_active || state->scenario_active);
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
    if (can_log::J1939SessionTracker* const bus = state.tp_buses[frame.net_idx].get())
    {
        try
        {
            bus->feed_frame(frame.at, frame.id, std::span<const std::uint8_t>(frame.data.data(), frame.data_len),
                            frame.seq);
        }
        catch (...)
        {
        }
    }
}

void RunCanRecorder::ring_begins(bool gated) noexcept
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return;
    }
    const std::lock_guard lock(state->mutex);
    if (state->closed || !state->ring_log)
    {
        return;
    }
    state->ring_active = true;
    state->ring_gated = gated;
    state->ring_staged.clear();
    state->pending_commit.clear();
    state->next_gated_seq = 1;
    if (!gated)
    {
        state->scenario_gated = false;
    }
}

void RunCanRecorder::enable_ring_gating() noexcept
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return;
    }
    const std::lock_guard lock(state->mutex);
    if (state->closed || !state->ring_active || !state->ring_log)
    {
        return;
    }
    if (!state->ring_gated)
    {
        state->ring_gated = true;
        state->ring_staged.clear();
        state->pending_commit.clear();
        try
        {
            const std::uint64_t latest_seq = state->ring_log->summary().retention.latest_seq;
            state->next_gated_seq = std::max(state->next_gated_seq, latest_seq + 1);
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
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return;
    }
    const std::lock_guard lock(state->mutex);
    flush_ring_before_locked(*state, before);
}

void RunCanRecorder::release_ring_gating(bool flush_staged) noexcept
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return;
    }
    const std::lock_guard lock(state->mutex);
    state->ring_gated = false;
    state->scenario_gated = false;
    if (flush_staged && !state->closed && state->ring_active && state->ring_log)
    {
        for (CapturedCanFrame& f : state->pending_commit)
        {
            commit_ring_frame_locked(*state, f);
        }
        if (!state->ring_staged.empty())
        {
            std::stable_sort(state->ring_staged.begin(), state->ring_staged.end(), staged_frame_less);
            for (CapturedCanFrame& f : state->ring_staged)
            {
                commit_ring_frame_locked(*state, f);
            }
        }
    }
    state->pending_commit.clear();
    state->ring_staged.clear();
}

void RunCanRecorder::ring_ends() noexcept
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return;
    }
    const std::lock_guard lock(state->mutex);
    state->ring_active = false;
    state->ring_gated = false;
    state->ring_staged.clear();
    state->pending_commit.clear();
}

void RunCanRecorder::scenario_begins(bool gated, std::optional<SimTime> from) noexcept
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return;
    }
    const std::lock_guard lock(state->mutex);
    if (state->closed)
    {
        return;
    }
    state->scenario_active = true;
    state->scenario_gated = gated && (!state->ring_active || state->ring_gated);
    state->scenario_from = from;
    state->scenario_ungated.clear();
    if (!state->ring_active)
    {
        state->ring_staged.clear();
        state->pending_commit.clear();
        state->next_gated_seq = 1;
    }
}

std::vector<CapturedCanFrame> RunCanRecorder::take_scenario_before(SimTime cutoff)
{
    std::vector<CapturedCanFrame> out;
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return out;
    }
    const std::lock_guard lock(state->mutex);
    if (state->closed || !state->scenario_active)
    {
        return out;
    }

    if (state->ring_gated || state->scenario_gated)
    {
        for (const CapturedCanFrame& f : state->ring_staged)
        {
            if (f.at < cutoff)
            {
                out.push_back(f);
            }
        }
        std::stable_sort(out.begin(), out.end(), staged_frame_less);

        const bool defer_to_ring = state->ring_active && state->ring_log != nullptr;
        if (defer_to_ring && !out.empty())
        {
            state->pending_commit.reserve(state->pending_commit.size() + out.size());
        }

        // All allocations succeeded: commit state mutations without risk of partial state.
        std::erase_if(state->ring_staged, [cutoff](const CapturedCanFrame& f) noexcept { return f.at < cutoff; });
        if (!defer_to_ring && state->scenario_from)
        {
            const SimTime from = *state->scenario_from;
            if (state->tp_history_active)
            {
                for (const CapturedCanFrame& f : out)
                {
                    if (f.at < from)
                    {
                        feed_tp_tracker_locked(*state, f);
                    }
                }
            }
            std::erase_if(out, [from](const CapturedCanFrame& f) noexcept { return f.at < from; });
        }
        for (CapturedCanFrame& f : out)
        {
            f.seq = state->next_gated_seq++;
        }
        if (defer_to_ring && !out.empty())
        {
            state->pending_commit.insert(state->pending_commit.end(), out.begin(), out.end());
            if (state->scenario_from)
            {
                const SimTime from = *state->scenario_from;
                std::erase_if(out, [from](const CapturedCanFrame& f) noexcept { return f.at < from; });
            }
        }
        else if (!defer_to_ring && state->tp_history_active)
        {
            for (const CapturedCanFrame& f : out)
            {
                feed_tp_tracker_locked(*state, f);
            }
        }
        return out;
    }

    // Ungated dynamic scenario path (e.g. `serve --allow-scenarios --record-can`):
    // `on_frame()` already appended to `CanRingLog` (populating canonical `f.seq`) and copied
    // into `scenario_ungated`.
    for (const CapturedCanFrame& f : state->scenario_ungated)
    {
        if (f.at < cutoff && (!state->scenario_from || f.at >= *state->scenario_from))
        {
            out.push_back(f);
        }
    }
    std::erase_if(state->scenario_ungated, [cutoff](const CapturedCanFrame& f) noexcept { return f.at < cutoff; });
    std::stable_sort(out.begin(), out.end(), ungated_frame_less);
    return out;
}

void RunCanRecorder::scenario_ends() noexcept
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return;
    }
    const std::lock_guard lock(state->mutex);
    state->scenario_active = false;
    state->scenario_gated = false;
    state->scenario_from.reset();
    state->scenario_ungated.clear();
    if (!state->ring_active || !state->ring_gated)
    {
        state->pending_commit.clear();
    }
    if (!state->ring_active)
    {
        if (state->tp_history_active && !state->ring_staged.empty())
        {
            std::stable_sort(state->ring_staged.begin(), state->ring_staged.end(), staged_frame_less);
            for (const CapturedCanFrame& f : state->ring_staged)
            {
                feed_tp_tracker_locked(*state, f);
            }
        }
        state->ring_staged.clear();
    }
}

void RunCanRecorder::tp_history_begins() noexcept
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return;
    }
    const std::lock_guard lock(state->mutex);
    if (state->closed)
    {
        return;
    }
    try
    {
        std::vector<std::unique_ptr<can_log::J1939SessionTracker>> trackers;
        trackers.reserve(state->net_count);
        for (std::size_t i = 0; i < state->net_count; ++i)
        {
            trackers.push_back(std::make_unique<can_log::J1939SessionTracker>());
        }
        state->tp_buses = std::move(trackers);
        state->tp_history_active = true;
    }
    catch (...)
    {
        state->tp_buses.clear();
        state->tp_history_active = false;
    }
}

void RunCanRecorder::tp_history_ends() noexcept
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return;
    }
    const std::lock_guard lock(state->mutex);
    state->tp_history_active = false;
    state->tp_buses.clear();
}

std::vector<TpBusSnapshot> RunCanRecorder::snapshot_tp_before(SimTime to_exclusive)
{
    std::vector<TpBusSnapshot> out;
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return out;
    }
    const std::lock_guard lock(state->mutex);
    if (state->closed || !state->tp_history_active || state->tp_buses.empty())
    {
        return out;
    }

    if (state->ring_active && state->ring_log != nullptr)
    {
        flush_ring_before_locked(*state, to_exclusive);
    }
    else if ((state->ring_gated || state->scenario_gated) && !state->ring_staged.empty() && state->scenario_from)
    {
        const SimTime perm_cutoff = std::min(to_exclusive, *state->scenario_from);
        const auto split = std::stable_partition(
            state->ring_staged.begin(), state->ring_staged.end(),
            [perm_cutoff](const CapturedCanFrame& f) noexcept { return f.at < perm_cutoff; });
        if (split != state->ring_staged.begin())
        {
            std::stable_sort(state->ring_staged.begin(), split, staged_frame_less);
            for (auto it = state->ring_staged.begin(); it != split; ++it)
            {
                feed_tp_tracker_locked(*state, *it);
            }
            state->ring_staged.erase(state->ring_staged.begin(), split);
        }
    }

    out.reserve(state->tp_buses.size());
    for (const auto& bus : state->tp_buses)
    {
        out.push_back(bus ? bus->snapshot() : TpBusSnapshot{});
    }

    if (!state->ring_active && (state->ring_gated || state->scenario_gated) && !state->ring_staged.empty())
    {
        std::vector<CapturedCanFrame> extra;
        for (const CapturedCanFrame& f : state->ring_staged)
        {
            if (f.at < to_exclusive && is_classic_j1939_tp_frame(f))
            {
                extra.push_back(f);
            }
        }
        if (!extra.empty())
        {
            std::stable_sort(extra.begin(), extra.end(), staged_frame_less);
            std::vector<std::unique_ptr<can_log::J1939SessionTracker>> temp_buses(out.size());
            for (const CapturedCanFrame& f : extra)
            {
                if (f.net_idx >= out.size())
                {
                    continue;
                }
                if (!temp_buses[f.net_idx])
                {
                    temp_buses[f.net_idx] = std::make_unique<can_log::J1939SessionTracker>();
                    temp_buses[f.net_idx]->restore(out[f.net_idx]);
                }
                temp_buses[f.net_idx]->feed_frame(f.at, f.id, std::span<const std::uint8_t>(f.data.data(), f.data_len),
                                                  f.seq);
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
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return 0;
    }
    const std::lock_guard lock(state->mutex);
    if (state->closed || !state->tp_history_active || net_idx >= state->tp_buses.size() || !state->tp_buses[net_idx])
    {
        return 0;
    }
    return state->tp_buses[net_idx]->active_sessions();
}

void RunCanRecorder::live_begins() noexcept
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return;
    }
    const std::lock_guard lock(state->mutex);
    if (state->closed)
    {
        return;
    }
    reset_ring(state->live, true);
}

void RunCanRecorder::live_ends() noexcept
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return;
    }
    const std::lock_guard lock(state->mutex);
    reset_ring(state->live, false);
}

RunCanRecorder::Taken RunCanRecorder::take_live(std::size_t max_frames)
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return {};
    }
    const std::lock_guard lock(state->mutex);
    return drain_ring(state->live, max_frames, false);
}

RunCanRecorder::Taken RunCanRecorder::take_live_and_end()
{
    const std::shared_ptr<State> state = acquire_state();
    if (!state)
    {
        return {};
    }
    const std::lock_guard lock(state->mutex);
    return drain_ring(state->live, std::numeric_limits<std::size_t>::max(), true);
}

void RunCanRecorder::initialize_for_test(std::vector<std::string> networks, TapOptions options)
{
    untap();
    if (networks.empty() || (!options.live && !options.scenario && !options.ring_log))
    {
        networks_.clear();
        return;
    }
    if (networks.size() > std::numeric_limits<std::uint16_t>::max())
    {
        throw std::invalid_argument("RunCanRecorder: too many CAN networks");
    }
    auto state = std::make_shared<State>();
    state->net_count = networks.size();
    state->ring_net_count = options.ring_log ? options.ring_log->summary().can_networks.size() : 0;
    init_ring(state->live, options.live, kLiveRingCapacity, networks.size());
    state->ring_log = options.ring_log;
    state->ring_active = false;
    state->accept_untimed = options.accept_untimed;
    networks_ = std::move(networks);
    {
        const std::lock_guard ptr_lock(lifecycle_mutex_);
        ring_log_ = std::move(options.ring_log);
        state_ = std::move(state);
        tapped_.store(true, std::memory_order_release);
    }
}

void RunCanRecorder::feed_for_test(std::uint16_t net_idx, const sk::CanFrameEvent& event) noexcept
{
    if (const std::shared_ptr<State> state = acquire_state())
    {
        on_frame(*state, net_idx, event);
    }
}

void RunCanRecorder::on_frame(State& state, std::uint16_t net_idx, const sk::CanFrameEvent& event) noexcept
{
    const std::lock_guard lock(state.mutex);
    // Reject out-of-range net_idx before any state mutation so invalid frames cannot enter
    // ring_staged (desyncing next_gated_seq vs CanRingLog::append()), touch per-network drop/TP
    // arrays, or leak into live / scenario_ungated.
    if (state.closed || net_idx >= state.net_count ||
        (state.ring_log != nullptr && net_idx >= state.ring_net_count) ||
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
