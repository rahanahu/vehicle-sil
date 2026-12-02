// SPDX-License-Identifier: MIT
//
// Passive SIL Kit CAN frame observer attached to the launcher's SimulationController for opt-in
// virtual-time CAN recording (--record-can --timeline <file>) and live CAN streaming (serve /
// serve --once with record_can). Internal.
#pragma once

#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/sim_time.hpp"
#include "vehicle_sil/runner/run_events.hpp"
#include "vehicle_sil/scenario/can_log.hpp"

#include <silkit/services/can/CanDatatypes.hpp>

#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::runner::detail {

using runner::CapturedCanFrame;

struct CanTapOptions
{
    bool timeline = true;
    bool live = false;
    /// Optional binary chunked CAN ring buffer (single source of truth when non-null).
    std::shared_ptr<scenario::CanRingLog> ring_log{};
};

/// Passive CAN observer on the launcher's SimulationController participant.
///
/// Threads and locks:
/// - Constructed and torn down on the main thread (RunnerImpl).
/// - tap() runs on the main thread before SimulationController::start(): creates at most one
///   passive ICanController per CAN network ("vehicle_sil_can_tap_<network>"), registers an
///   RX-only frame handler, and schedules can->Start() in
///   ParticipantRuntime::add_communication_ready_handler(). NEVER calls SetBaudRate() or
///   SendFrame(), so CanBusSimulator bitrate conflict checks and bus arbitration timing are
///   completely unaffected.
/// - Callback state lives in std::shared_ptr<State> guarded by a leaf std::mutex (no other lock
///   is ever taken while holding it, and callbacks never touch RunCanRecorder, RunnerImpl,
///   RunEvents, RunOutput, or TimeCommands). Fixed-capacity rings are pre-allocated once in
///   tap() so on_frame() performs zero heap allocations; when a ring is full, the oldest slot is
///   overwritten and counted in per-network queue_dropped.
/// - untap() marks closed = true under state->mutex before close_connection(), so any late SIL Kit
///   callback on a detached closing thread returns safely without dangling references.
/// - Timeline and live consumers have independent lifecycles:
///   - Timeline: timeline_begins() on the start window thread; take_timeline() on the scenario
///     thread (RunScenario) or main thread (RunRecorder); timeline_ends() / take_timeline_and_end()
///     at scenario completion / handover or RunRecorder::finish().
///   - Live: live_begins() on the start window thread; take_live() on the main thread
///     (RunWatch::watch(), continuing across after_scenario: pause handover); take_live_and_end() /
///     live_ends() on the main thread (RunWatch::settle()).
class RunCanRecorder
{
public:
    static constexpr std::size_t kTimelineRingCapacity = 16384;
    static constexpr std::size_t kLiveRingCapacity = 4096;
    static constexpr std::size_t kDefaultLiveBatchFrames = 512;

    using TapOptions = CanTapOptions;

    /// Batch drained from one consumer: captured timed frames, per-network count of oldest frames
    /// overwritten when that consumer's fixed ring filled, oldest virtual timestamp overwritten per
    /// network (if any), and per-network delta of untimed frames rejected because SIL Kit
    /// CanFrameEvent::timestamp < 0.
    struct Taken
    {
        std::vector<CapturedCanFrame> frames{};
        std::vector<std::uint64_t> queue_dropped{};
        std::vector<std::optional<SimTime>> queue_dropped_from{};
        std::vector<std::uint64_t> untimed_dropped{};

        [[nodiscard]] bool has_drops() const noexcept
        {
            for (const std::uint64_t n : queue_dropped)
            {
                if (n > 0)
                {
                    return true;
                }
            }
            for (const std::uint64_t n : untimed_dropped)
            {
                if (n > 0)
                {
                    return true;
                }
            }
            return false;
        }

        [[nodiscard]] bool empty() const noexcept { return frames.empty() && !has_drops(); }
    };

    RunCanRecorder() = default;
    ~RunCanRecorder();
    RunCanRecorder(const RunCanRecorder&) = delete;
    RunCanRecorder& operator=(const RunCanRecorder&) = delete;

    /// Attaches passive RX-only CAN controllers for `networks` on `runtime` and pre-allocates the
    /// requested consumer ring buffers. No-op if `networks` is empty or neither consumer is enabled.
    /// Main thread, before controller->start().
    void tap(ParticipantRuntime& runtime, std::vector<std::string> networks, TapOptions options = {});

    /// Marks the shared callback state closed and clears queued frames. Safe to call even if tap()
    /// was never called or called already. Main thread, before close_connection().
    void untap() noexcept;

    [[nodiscard]] bool tapped() const noexcept { return tapped_; }
    [[nodiscard]] bool timeline_recording() const noexcept;
    [[nodiscard]] bool live_recording() const noexcept;
    [[nodiscard]] bool ring_recording() const noexcept;
    [[nodiscard]] bool recording() const noexcept;

    /// Authoritative binary chunked CAN ring buffer passed to tap() (null if not attached).
    [[nodiscard]] std::shared_ptr<scenario::CanRingLog> ring_log() const noexcept { return ring_log_; }

    /// Networks registered by tap(), indexed by CapturedCanFrame::net_idx.
    [[nodiscard]] const std::vector<std::string>& can_networks() const noexcept { return networks_; }
    [[nodiscard]] std::string_view network_name(std::uint16_t net_idx) const noexcept;

    // --- Ring buffer consumer (single source of truth) ---
    /// Activates recording into `ring_log`. When `gated` is true (static scenario before handover),
    /// timed frames are buffered until `flush_ring_before(p)` confirms virtual time `< p`, so
    /// concurrent `at >= over_at_ms` frames cannot enter `CanRingLog` or trigger eviction before
    /// the scenario completes.
    void ring_begins(bool gated = false) noexcept;
    /// Commits staged frames with `at < *before` (or all staged frames when `before` is empty)
    /// into `ring_log` (assigning canonical `seq` and forwarding to `live` if active).
    void flush_ring_before(std::optional<SimTime> before) noexcept;
    /// Disables scenario boundary gating (used on `after_scenario: pause` handover): optionally
    /// flushes remaining staged frames into `ring_log` (and `live`), then resumes direct appends.
    void release_ring_gating(bool flush_staged) noexcept;
    /// Stops recording into `ring_log` and discards any uncommitted gated frames.
    void ring_ends() noexcept;

    // --- Timeline consumer ---
    void timeline_begins() noexcept;
    void timeline_ends() noexcept;
    [[nodiscard]] Taken take_timeline();
    [[nodiscard]] Taken take_timeline_and_end();

    // --- Live consumer ---
    void live_begins() noexcept;
    void live_ends() noexcept;
    [[nodiscard]] Taken take_live(std::size_t max_frames = kDefaultLiveBatchFrames);
    [[nodiscard]] Taken take_live_and_end();

    /// Test helper: feeds a SIL Kit CanFrameEvent directly into the frame handler logic without
    /// needing a SIL Kit transport.
    void initialize_for_test(std::vector<std::string> networks, TapOptions options = {});
    void feed_for_test(std::uint16_t net_idx, const SilKit::Services::Can::CanFrameEvent& event) noexcept;

private:
    struct ConsumerRing
    {
        bool enabled = false;
        bool active = false;
        std::vector<CapturedCanFrame> storage{};
        std::size_t head = 0;
        std::size_t size = 0;
        std::vector<std::uint64_t> queue_dropped{};
        std::vector<std::optional<SimTime>> queue_dropped_from{};
        std::vector<std::uint64_t> untimed_dropped{};
    };

    struct State
    {
        std::mutex mutex;
        bool closed = false;
        ConsumerRing timeline{};
        ConsumerRing live{};
        std::shared_ptr<scenario::CanRingLog> ring_log{};
        bool ring_active = false;
        bool ring_gated = false;
        std::vector<CapturedCanFrame> ring_staged{};
    };

    static void init_ring(ConsumerRing& ring, bool enabled, std::size_t capacity, std::size_t net_count);
    static void reset_ring(ConsumerRing& ring, bool active) noexcept;
    static void push_ring(ConsumerRing& ring, const CapturedCanFrame& frame) noexcept;
    static Taken drain_ring(ConsumerRing& ring, std::size_t max_frames, bool end_after);
    static void on_frame(State& state, std::uint16_t net_idx,
                         const SilKit::Services::Can::CanFrameEvent& event) noexcept;

    std::vector<std::string> networks_{};
    std::shared_ptr<scenario::CanRingLog> ring_log_{};
    std::shared_ptr<State> state_{};
    bool tapped_ = false;
};

} // namespace vehicle_sil::runner::detail
