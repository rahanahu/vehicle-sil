// SPDX-License-Identifier: MIT
//
// Private helpers to attach a SimulationController to TimeCommands and coordinate single-snapshot
// time/state publication without exposing SimulationController in public headers (libs/runner internal).
#pragma once

#include "vehicle_sil/runner/run_controls.hpp"
#include "vehicle_sil/runner/time_commands.hpp"

#include <atomic>
#include <chrono>
#include <cstdint>
#include <exception>
#include <functional>
#include <optional>

namespace vehicle_sil {
class SimulationController;
struct TimeState;
} // namespace vehicle_sil

namespace vehicle_sil::runner {
class RunControls;
class StopRequests;
namespace detail {
class RunSamples;
} // namespace detail
} // namespace vehicle_sil::runner

namespace vehicle_sil::runner::detail {

struct DynamicStateSnapshot
{
    bool detached = false;
    bool stop_requested = false;
    bool holding = false;
    std::string end{};
    std::int64_t step_ms = 1;
    std::optional<std::int64_t> current_sim_ms{};
};

struct TimeCommandsAccess
{
    /// Whether control command acceptance must treat `controller` as stopping (T + 1 ns stop-sync
    /// active and published virtual time >= stop_at). Internal access to SimulationController only.
    [[nodiscard]] static bool controller_stopping(const SimulationController& controller) noexcept;
    [[nodiscard]] static bool uses_stop_sync(const SimulationController& controller) noexcept;
    /// False when F already committed stop_at, even if Shutdown is still pending.
    static bool cancel_stop_sync(SimulationController& controller) noexcept;
    static bool shutdown_by(const SimulationController& controller, std::chrono::steady_clock::time_point deadline);
    /// Associates the enclosing RunControls' StopRequests (must outlive TimeCommands; read lock-free).
    static void set_stops(TimeCommands& commands, const StopRequests& stops);
    static void attach(TimeCommands& commands, SimulationController& controller, std::int64_t step_ms,
                       std::optional<double> speed);
    /// Reads `controller.time_state()` once under TimeCommands' mutex and passes both that snapshot
    /// and the `TimeFacts` derived from it to `f` under the same mutex.
    static void look_with_gate(TimeCommands& commands, SimulationController& controller,
                               const std::function<void(const TimeState& gate, const TimeFacts& facts)>& f);
    /// Atomically transitions a running scenario (whose guard holds `controller` at `at`) to a
    /// paused manual handover state under TimeCommands' mutex. Returns false if a concurrent stop,
    /// quit, detach, or failure raced with handover (leaving writes refused and state unchanged).
    static bool handover_from_scenario(TimeCommands& commands, SimulationController& controller,
                                       const StopRequests& stops, SimTime at, const std::atomic<bool>& quit,
                                       RunSamples& samples,
                                       const std::function<void()>& before_state = {});
    /// Reads state needed to validate and prepare a dynamic `run_scenario` request.
    static DynamicStateSnapshot inspect_for_dynamic(const TimeCommands& commands);
    /// Emits a refused command event under TimeCommands' mutex without mutating state.
    static void record_refused_command(TimeCommands& commands, Command& command, std::string_view source);
    /// Atomically verifies `!detached`, no stop request, and (when provided) `!peer_op_busy()`,
    /// emits `accepted_cmd`, sets `dynamic_scenario_running = true`, publishes `state`, and invokes
    /// `on_accepted()` under TimeCommands' mutex. Refuses with `kNotRunning` or `kScenarioBusy`,
    /// stores it in `out_refused`, and returns false otherwise.
    static bool begin_dynamic_scenario(TimeCommands& commands, Command& accepted_cmd, std::string_view source,
                                       const std::function<void()>& on_accepted, Command& out_refused,
                                       const std::function<bool()>& peer_op_busy = {});
    /// Invokes `on_result()` (e.g. emitting `scenario_result`), clears `dynamic_scenario_running`,
    /// and publishes `state` under TimeCommands' mutex.
    static void end_dynamic_scenario(TimeCommands& commands, const std::function<void()>& on_result);
    /// Monotonic sequence incremented on every gate/pause WaitSignal notification (lock-free acquire).
    [[nodiscard]] static std::uint64_t gate_wake_seq(const TimeCommands& commands) noexcept;
    /// Waits until every gate observer notification scheduled on the attached controller at or
    /// before this call has finished updating `gate_wake_seq` (returns true when detached).
    [[nodiscard]] static bool wait_gate_observer_settled(const TimeCommands& commands,
                                                         std::chrono::milliseconds timeout);
    /// True while a dynamic scenario is executing under TimeCommands' state (lock-free acquire).
    [[nodiscard]] static bool dynamic_scenario_running(const TimeCommands& commands) noexcept;
    /// Atomically detaches `commands` under TimeCommands' mutex when `!detached`, no dynamic
    /// scenario is running, and no stop request has been claimed; returns false otherwise.
    [[nodiscard]] static bool try_detach_for_no_virtual_ecus(TimeCommands& commands,
                                                             std::exception_ptr& error);
    /// Pauses an unpaused (or future-targeted) attached controller when no virtual ECUs remain
    /// running, without emitting a command event or recording `first_time_change()`. Returns false
    /// with no side effects when already paused/pausing (without a future target), detached,
    /// time-locked, holding, or stopping.
    [[nodiscard]] static bool pause_for_zero_ecus(TimeCommands& commands, SimulationController& controller);
    /// True once an accepted "stop" command has been recorded on `commands` (lock-free acquire).
    [[nodiscard]] static bool stop_requested(const TimeCommands& commands) noexcept;
    /// Registers or clears a leaf-lock wake callback invoked on every WaitSignal notification.
    /// Never acquires TimeCommands::State::mutex; clearing waits for any in-flight callback.
    static void set_gate_wake(TimeCommands& commands, std::function<void()> wake);
    /// Sets whether the run is still in Phase::Waiting awaiting Phase::Running.
    /// Caller MUST already hold `TimeCommands::State::mutex` (via `TimeCommands::look()`);
    /// MUST NOT re-lock `State::mutex`. Returns true on a `true -> false` transition.
    [[nodiscard]] static bool set_awaiting_running_locked(TimeCommands& commands, bool awaiting) noexcept;
    /// Notifies `TimeCommands::State::wait_signal`. Caller MUST NOT hold `TimeCommands::State::mutex`.
    static void notify_wait_signal(TimeCommands& commands) noexcept;
};

struct DroppedPeerOp
{
    std::optional<PeerStopRequest> stop{};
    std::optional<PeerStartRequest> start{};
};

struct RunControlsAccess
{
    /// Runs `emit_time` with one `controller.time_state()` snapshot under TimeCommands' mutex, then
    /// (when `publish_state` is true) publishes the state derived from that exact same snapshot
    /// before releasing the mutex. Keeps a look's `time` event and its `state` atomic against
    /// concurrent commands and gate transitions.
    static void look_time(RunControls& controls, SimulationController& controller, bool publish_state,
                          const std::function<void(const TimeState& gate)>& emit_time);
    static void open_peer_op_intake(RunControls& controls);
    static void set_peer_op_disabled_reason(RunControls& controls, std::string reason);
    static DroppedPeerOp close_peer_op_intake(RunControls& controls);
    [[nodiscard]] static bool has_pending_peer_op(const RunControls& controls) noexcept;
    [[nodiscard]] static bool has_pending_peer_stop(const RunControls& controls) noexcept;
    [[nodiscard]] static bool has_pending_peer_start(const RunControls& controls) noexcept;
    static std::optional<PeerStopRequest> take_pending_peer_stop(RunControls& controls);
    static std::optional<PeerStartRequest> take_pending_peer_start(RunControls& controls);
    static void finish_peer_op(RunControls& controls);
};

/// Invokes a rejected PeerStopRequest's `on_decision` and `on_complete` callbacks outside any
/// lock, each at most once. If `on_decision` throws, `on_complete` is still attempted once before
/// rethrowing the first exception so neither callback nor cleanup is lost.
void notify_peer_stop_rejected(PeerStopRequest&& req, PeerStopRejection code, std::string detail);

/// Invokes a rejected PeerStartRequest's `on_decision` and `on_complete` callbacks outside any
/// lock, each at most once. If `on_decision` throws, `on_complete` is still attempted once before
/// rethrowing the first exception so neither callback nor cleanup is lost.
void notify_peer_start_rejected(PeerStartRequest&& req, PeerStartRejection code, std::string detail,
                                std::vector<config::Finding> findings = {});

inline void attach_controller(TimeCommands& commands, SimulationController& controller, std::int64_t step_ms,
                              std::optional<double> speed)
{
    TimeCommandsAccess::attach(commands, controller, step_ms, speed);
}

} // namespace vehicle_sil::runner::detail
