// SPDX-License-Identifier: MIT
#include "run_can_recorder.hpp"

#include <silkit/services/can/ICanController.hpp>

#include <algorithm>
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

} // namespace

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
        auto& oldest = ring.queue_dropped_from[evicted.net_idx];
        oldest = oldest ? std::min(*oldest, evicted.at) : evicted.at;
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
    if (networks.empty() || (!options.timeline && !options.live && !options.ring_log))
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
    init_ring(state->timeline, options.timeline, kTimelineRingCapacity, networks.size());
    init_ring(state->live, options.live, kLiveRingCapacity, networks.size());
    state->ring_log = options.ring_log;
    state->ring_active = false;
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
        reset_ring(state_->timeline, false);
        reset_ring(state_->live, false);
    }
    state_.reset();
    ring_log_.reset();
    tapped_ = false;
}

bool RunCanRecorder::timeline_recording() const noexcept
{
    if (!state_)
    {
        return false;
    }
    const std::lock_guard lock(state_->mutex);
    return !state_->closed && state_->timeline.active;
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

bool RunCanRecorder::recording() const noexcept
{
    if (!state_)
    {
        return false;
    }
    const std::lock_guard lock(state_->mutex);
    return !state_->closed && (state_->timeline.active || state_->live.active || state_->ring_active);
}

std::string_view RunCanRecorder::network_name(std::uint16_t net_idx) const noexcept
{
    return net_idx < networks_.size() ? std::string_view(networks_[net_idx]) : std::string_view{};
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
}

void RunCanRecorder::flush_ring_before(std::optional<SimTime> before) noexcept
{
    if (!state_)
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    if (state_->closed || !state_->ring_active || !state_->ring_log || state_->ring_staged.empty())
    {
        return;
    }
    std::size_t keep = 0;
    for (std::size_t i = 0; i < state_->ring_staged.size(); ++i)
    {
        CapturedCanFrame& f = state_->ring_staged[i];
        if (!before || f.at < *before)
        {
            f.seq = state_->ring_log->append(f.at, f.net_idx, f.id, f.extended(), f.rtr(), f.fd(), f.dlc,
                                             std::span<const std::uint8_t>(f.data.data(), f.data_len));
            if (state_->live.active)
            {
                push_ring(state_->live, f);
            }
        }
        else
        {
            if (keep != i)
            {
                state_->ring_staged[keep] = f;
            }
            ++keep;
        }
    }
    state_->ring_staged.resize(keep);
}

void RunCanRecorder::release_ring_gating(bool flush_staged) noexcept
{
    if (!state_)
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    state_->ring_gated = false;
    if (flush_staged && !state_->closed && state_->ring_active && state_->ring_log)
    {
        for (CapturedCanFrame& f : state_->ring_staged)
        {
            f.seq = state_->ring_log->append(f.at, f.net_idx, f.id, f.extended(), f.rtr(), f.fd(), f.dlc,
                                             std::span<const std::uint8_t>(f.data.data(), f.data_len));
            if (state_->live.active)
            {
                push_ring(state_->live, f);
            }
        }
    }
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
}

void RunCanRecorder::timeline_begins() noexcept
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
    reset_ring(state_->timeline, true);
}

void RunCanRecorder::timeline_ends() noexcept
{
    if (!state_)
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    reset_ring(state_->timeline, false);
}

RunCanRecorder::Taken RunCanRecorder::take_timeline()
{
    if (!state_)
    {
        return {};
    }
    const std::lock_guard lock(state_->mutex);
    return drain_ring(state_->timeline, std::numeric_limits<std::size_t>::max(), false);
}

RunCanRecorder::Taken RunCanRecorder::take_timeline_and_end()
{
    if (!state_)
    {
        return {};
    }
    const std::lock_guard lock(state_->mutex);
    return drain_ring(state_->timeline, std::numeric_limits<std::size_t>::max(), true);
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
    if (networks.empty() || (!options.timeline && !options.live && !options.ring_log))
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
    init_ring(state->timeline, options.timeline, kTimelineRingCapacity, networks.size());
    init_ring(state->live, options.live, kLiveRingCapacity, networks.size());
    state->ring_log = options.ring_log;
    state->ring_active = false;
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
    if (state.closed || (!state.timeline.active && !state.live.active && !state.ring_active))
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
    // Reject untimed frames (event.timestamp < 0, e.g. before the controller's first step) rather
    // than fabricating a virtual timestamp.
    if (event.timestamp.count() < 0)
    {
        if (state.ring_active && state.ring_log)
        {
            state.ring_log->note_untimed_dropped(net_idx);
        }
        if (state.timeline.active && net_idx < state.timeline.untimed_dropped.size())
        {
            ++state.timeline.untimed_dropped[net_idx];
        }
        if (state.live.active && net_idx < state.live.untimed_dropped.size())
        {
            ++state.live.untimed_dropped[net_idx];
        }
        return;
    }
    CapturedCanFrame f{};
    f.at = from_silkit_time(event.timestamp);
    f.net_idx = net_idx;
    const sk::CanFrame& in = event.frame;
    const bool extended = (in.flags & can_flag(sk::CanFrameFlag::Ide)) != 0;
    const bool rtr = (in.flags & can_flag(sk::CanFrameFlag::Rtr)) != 0;
    const bool fd = (in.flags & can_flag(sk::CanFrameFlag::Fdf)) != 0;
    f.id = in.canId & (extended ? 0x1FFFFFFFu : 0x7FFu);
    f.flags = static_cast<std::uint8_t>((extended ? CapturedCanFrame::kFlagExtended : 0u) |
                                        (rtr ? CapturedCanFrame::kFlagRtr : 0u) |
                                        (fd ? CapturedCanFrame::kFlagFd : 0u));
    f.dlc = static_cast<std::uint8_t>(std::min<std::uint16_t>(in.dlc, 15u));
    const std::size_t max_len = fd ? std::size_t{64} : std::size_t{8};
    const std::size_t len = rtr ? std::size_t{0} : std::min<std::size_t>(in.dataField.size(), max_len);
    f.data_len = static_cast<std::uint8_t>(len);
    if (len > 0)
    {
        std::copy_n(in.dataField.data(), len, f.data.begin());
    }
    if (state.ring_active && state.ring_log)
    {
        if (state.ring_gated)
        {
            try
            {
                state.ring_staged.push_back(f);
            }
            catch (...)
            {
            }
            if (state.timeline.active)
            {
                push_ring(state.timeline, f);
            }
            return;
        }
        f.seq = state.ring_log->append(f.at, f.net_idx, f.id, extended, rtr, fd, f.dlc,
                                       std::span<const std::uint8_t>(f.data.data(), f.data_len));
    }
    if (state.timeline.active)
    {
        push_ring(state.timeline, f);
    }
    if (state.live.active)
    {
        push_ring(state.live, f);
    }
}

} // namespace vehicle_sil::runner::detail
