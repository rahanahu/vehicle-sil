// SPDX-License-Identifier: MIT
//
// Passive SIL Kit CAN frame observer attached to the launcher's SimulationController for opt-in
// virtual-time CAN recording (--record-can --timeline <file>) and live CAN streaming (serve /
// serve --once with record_can). Internal.
#pragma once

#include "vehicle_sil/can_log/can_log.hpp"
#include "vehicle_sil/can_log/j1939_messages.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/sim_time.hpp"
#include "vehicle_sil/runner/run_events.hpp"

#include <silkit/services/can/CanDatatypes.hpp>

#include <atomic>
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
using TpBusSnapshot = can_log::J1939SessionSnapshot;

struct CanTapOptions
{
    bool live = false;
    bool scenario = false;
    /// Optional binary chunked CAN ring buffer (single source of truth when non-null).
    std::shared_ptr<can_log::CanRingLog> ring_log{};
    bool accept_untimed = false;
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
/// - Lock hierarchy:
///   - lifecycle_mutex_ is a standalone leaf mutex guarding state_ and ring_log_ handle
///     publication/acquisition (tap(), untap(), initialize_for_test(), acquire_state(),
///     ring_log(), has_ring_log()); it is never nested with State::mutex or CanRingLog::mutex_,
///     and untap() releases lifecycle_mutex_ before dropping the last shared_ptr references.
///   - Callback state lives in std::shared_ptr<State> guarded by State::mutex. The only other lock
///     ever acquired while holding State::mutex is CanRingLog::mutex_ (via CanRingLog::append(),
///     note_untimed_dropped(), and summary()), which is strictly a leaf lock, giving the acyclic
///     order RunCanRecorder::State::mutex -> CanRingLog::mutex_. Callbacks never touch
///     RunCanRecorder, lifecycle_mutex_, RunnerImpl, RunEvents, RunOutput, or TimeCommands.
///   - The live consumer's fixed-capacity ring is pre-allocated once in tap() so live pushes in
///     on_frame() perform zero heap allocations; when the ring is full, the oldest slot is
///     overwritten and counted in per-network queue_dropped.
/// - untap() marks closed = true under state->mutex before close_connection(), so any late SIL Kit
///   callback on a detached closing thread returns safely without dangling references.
/// - Ring log, scenario, and live consumers have independent lifecycles:
///   - Ring log (`CanRingLog`): ring_begins() on the start window thread; optional scenario
///     boundary gating via flush_ring_before() / release_ring_gating() on the scenario thread;
///     ring_ends() at scenario completion or run teardown.
///   - Scenario observation: scenario_begins() on the start window or dynamic-scenario start
///     thread; take_scenario_before() on the scenario thread before ScenarioEngine::tick(p);
///     scenario_ends() at scenario completion or run teardown (alongside ring_ends() for static
///     scenarios so post-ring_ends() shutdown frames never bypass the C10 guard).
///   - Live: live_begins() on the start window thread; take_live() on the main thread
///     (RunWatch::watch(), continuing across after_scenario: pause handover); take_live_and_end() /
///     live_ends() on the main thread (RunWatch::settle()).
class RunCanRecorder
{
public:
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

    [[nodiscard]] bool tapped() const noexcept { return tapped_.load(std::memory_order_acquire); }
    [[nodiscard]] bool live_recording() const noexcept;
    [[nodiscard]] bool ring_recording() const noexcept;
    [[nodiscard]] bool scenario_recording() const noexcept;
    [[nodiscard]] bool recording() const noexcept;

    /// Authoritative binary chunked CAN ring buffer passed to tap() (null if not attached).
    [[nodiscard]] std::shared_ptr<can_log::CanRingLog> ring_log() const noexcept;
    [[nodiscard]] bool has_ring_log() const noexcept;

    /// Networks registered by tap(), indexed by CapturedCanFrame::net_idx.
    [[nodiscard]] const std::vector<std::string>& can_networks() const noexcept { return networks_; }
    [[nodiscard]] std::string_view network_name(std::uint16_t net_idx) const noexcept;

    // --- Ring buffer consumer (single source of truth) ---
    /// Activates recording into `ring_log`. When `gated` is true (static scenario before handover),
    /// timed frames are buffered until `flush_ring_before(p)` confirms virtual time `< p`, so
    /// concurrent `at >= over_at_ms` frames cannot enter `CanRingLog` or trigger eviction before
    /// the scenario completes.
    void ring_begins(bool gated = false) noexcept;
    /// Enables scenario boundary gating on an active `CanRingLog` (e.g. during a guarded dynamic
    /// scenario), synchronizing `next_gated_seq` with committed frames so staged frames receive
    /// exact canonical `CanRingLog` sequence numbers in deterministic arbitration order.
    void enable_ring_gating() noexcept;
    /// Commits staged frames with `at < *before` (or all staged frames when `before` is empty)
    /// into `ring_log` (assigning canonical `seq` and forwarding to `live` if active).
    void flush_ring_before(std::optional<SimTime> before) noexcept;
    /// Disables scenario boundary gating (used on `after_scenario: pause` handover): optionally
    /// flushes remaining staged frames into `ring_log` (and `live`), then resumes direct appends.
    void release_ring_gating(bool flush_staged) noexcept;
    /// Stops recording into `ring_log` and discards any uncommitted gated frames.
    void ring_ends() noexcept;

    // --- Scenario observation consumer ---
    /// Activates CAN frame observation for a static or dynamic scenario.
    /// When `gated` is true (or `ring_begins(true)` is active), timed frames are staged and
    /// drained deterministically via `take_scenario_before(p)` (stable-sorted by
    /// `(at, net_idx, arbitration_key)` so equal CAN IDs preserve FIFO arrival order while
    /// concurrent ECUs on the same bus follow canonical CAN arbitration order, with 1-based `seq`
    /// matching `CanRingLog` when `ring_log` is attached). When `gated` is false on an ungated
    /// `CanRingLog` (e.g. `serve --allow-scenarios --record-can`), frames carry their canonical
    /// `CanRingLog` `seq` directly and are drained in the same `(at, net_idx, arbitration_key)`
    /// order. Optional `from` filters frames to `at >= *from`.
    void scenario_begins(bool gated, std::optional<SimTime> from = std::nullopt) noexcept;
    /// Extracts timed frames with `at < cutoff` (and `>= *from` when set) in deterministic order
    /// for delivery to `ScenarioEngine` before `tick(cutoff)`. In gated mode with `ring_log`
    /// active, copies are deferred in `pending_commit` until `flush_ring_before()` or
    /// `release_ring_gating()` commits them into `CanRingLog`.
    [[nodiscard]] std::vector<CapturedCanFrame> take_scenario_before(SimTime cutoff);
    /// Stops scenario observation and clears scenario-owned buffers. Must be called alongside
    /// `ring_ends()` on static scenario teardown (or before/after `release_ring_gating()` on
    /// `after_scenario: pause` handover, preserving `pending_commit` while `ring_gated` is active).
    void scenario_ends() noexcept;

    // --- Bounded per-session J1939 TP state for dynamic scenarios (`allow_scenarios`) ---
    /// Begins tracking active in-progress classic J1939 TP sessions per bus across the run so
    /// dynamically started scenarios can seed `RunScenarioCanBridge` with pre-`origin` transfers of
    /// any legal J1939 duration or bus traffic volume while immediately retiring completed, aborted,
    /// replaced, and timed-out sessions (works identically with `--record-can` ON and OFF).
    void tp_history_begins() noexcept;
    /// Stops tracking J1939 TP sessions and releases per-bus sniffer state.
    void tp_history_ends() noexcept;
    /// Flushes any staged pre-`to_exclusive` frames into `CanRingLog` (when active) and per-bus TP
    /// sniffers in deterministic `(at, net_idx, arbitration_key)` order, then returns per-bus
    /// active TP session snapshots as of `< to_exclusive`.
    [[nodiscard]] std::vector<TpBusSnapshot> snapshot_tp_before(SimTime to_exclusive);
    /// Introspection for tests: count of currently active in-progress J1939 TP sessions on `net_idx`.
    [[nodiscard]] std::size_t active_tp_sessions(std::uint16_t net_idx) const noexcept;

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
        std::size_t net_count = 0;
        std::size_t ring_net_count = 0;
        ConsumerRing live{};
        std::shared_ptr<can_log::CanRingLog> ring_log{};
        bool ring_active = false;
        bool ring_gated = false;
        std::vector<CapturedCanFrame> ring_staged{};
        bool scenario_active = false;
        bool scenario_gated = false;
        std::optional<SimTime> scenario_from{};
        std::uint64_t next_gated_seq = 1;
        std::vector<CapturedCanFrame> pending_commit{};
        std::vector<CapturedCanFrame> scenario_ungated{};
        bool tp_history_active = false;
        std::vector<std::unique_ptr<can_log::J1939SessionTracker>> tp_buses{};
        bool accept_untimed = false;
    };

    [[nodiscard]] std::shared_ptr<State> acquire_state() const noexcept;
    static void init_ring(ConsumerRing& ring, bool enabled, std::size_t capacity, std::size_t net_count);
    static void reset_ring(ConsumerRing& ring, bool active) noexcept;
    static void push_ring(ConsumerRing& ring, const CapturedCanFrame& frame) noexcept;
    static Taken drain_ring(ConsumerRing& ring, std::size_t max_frames, bool end_after);
    static void flush_ring_before_locked(State& state, std::optional<SimTime> before) noexcept;
    static void commit_ring_frame_locked(State& state, CapturedCanFrame& frame) noexcept;
    static void feed_tp_tracker_locked(State& state, const CapturedCanFrame& frame) noexcept;
    static void on_frame(State& state, std::uint16_t net_idx,
                         const SilKit::Services::Can::CanFrameEvent& event) noexcept;

    mutable std::mutex lifecycle_mutex_{};
    std::vector<std::string> networks_{};
    std::shared_ptr<can_log::CanRingLog> ring_log_{};
    std::shared_ptr<State> state_{};
    std::atomic<bool> tapped_{false};
};

} // namespace vehicle_sil::runner::detail
