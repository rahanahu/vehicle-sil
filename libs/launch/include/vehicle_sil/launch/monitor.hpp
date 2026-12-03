// SPDX-License-Identifier: MIT
//
// Standalone Run-independent passive CAN monitor (`vehicle_sil_launch monitor`): attaches to an
// external loopback SIL Kit registry in Autonomous mode without virtual time synchronisation,
// captures both virtual-timestamped and untimed CAN / CAN FD frames passively, and streams Events
// v4 NDJSON (`--json`) or human-readable frame lines (`text`). Internal.
#pragma once

#include "vehicle_sil/launch/events.hpp"
#include "vehicle_sil/runner/command.hpp"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace vehicle_sil::launch {

inline constexpr std::size_t kMaxMonitorNetworks = 32;
inline constexpr std::int64_t kMaxMonitorTimeoutMs = 86'400'000;

struct MonitorRequest
{
    std::string registry_uri{};
    std::vector<std::string> networks{};
    std::string participant_name{};
    bool json = false;
    bool stdin_commands = false;
    std::optional<std::chrono::milliseconds> timeout_ms{};

    /// Accessors used inside libs/launch and tools/launch so VehicleSilCheckDescribedNetworks.cmake
    /// is not triggered outside config.
    [[nodiscard]] const std::vector<std::string>& can_networks() const noexcept { return networks; }
    [[nodiscard]] std::vector<std::string>& mutable_can_networks() noexcept { return networks; }
};

/// Validates `request` (`registry_uri` loopback check, 1..32 unique non-empty control-char-free
/// CAN network names, optional participant name without control chars, and `timeout_ms` in
/// `1..86400000`). Empty when valid, else a diagnostic message.
[[nodiscard]] std::optional<std::string> validate_monitor_request(const MonitorRequest& request);

/// Thread-safe and signal-aware stop coordinator for `run_monitor()`, held via `std::shared_ptr`
/// so stdin reader threads, EventStream watch callbacks, and signal checks never race with stack
/// frame teardown.
class MonitorStop
{
public:
    MonitorStop() = default;
    MonitorStop(const MonitorStop&) = delete;
    MonitorStop& operator=(const MonitorStop&) = delete;

    void request_stop() noexcept
    {
        {
            const std::lock_guard lock(mutex_);
            stop_requested_.store(true, std::memory_order_release);
        }
        cv_.notify_all();
    }

    void request_signal_stop() noexcept
    {
        {
            const std::lock_guard lock(mutex_);
            signal_interrupted_.store(true, std::memory_order_release);
            stop_requested_.store(true, std::memory_order_release);
        }
        cv_.notify_all();
    }

    /// Async-signal-safe: lock-free atomic stores only (safe inside POSIX signal handlers).
    void request_signal_stop_async_safe() noexcept
    {
        signal_interrupted_.store(true, std::memory_order_release);
        stop_requested_.store(true, std::memory_order_release);
    }

    [[nodiscard]] bool stop_requested() const noexcept
    {
        return stop_requested_.load(std::memory_order_acquire);
    }

    [[nodiscard]] bool signal_interrupted() const noexcept
    {
        return signal_interrupted_.load(std::memory_order_acquire);
    }

    /// Waits up to `duration` or until `stop_requested()` becomes true. Returns `stop_requested()`.
    bool wait_for(std::chrono::milliseconds duration) noexcept
    {
        if (stop_requested())
        {
            return true;
        }
        std::unique_lock lock(mutex_);
        return cv_.wait_for(lock, duration, [this] { return stop_requested_.load(std::memory_order_acquire); });
    }

private:
    std::atomic<bool> stop_requested_{false};
    std::atomic<bool> signal_interrupted_{false};
    std::mutex mutex_;
    std::condition_variable cv_;
};

/// Handles one parsed stdin command for `monitor --stdin-commands`: `{"command":"stop"}` triggers
/// `stop.request_stop()`; invalid lines or unsupported commands emit a warning to `err` without
/// crashing or stopping the monitor.
void handle_monitor_stdin_command(const runner::Command& command, MonitorStop& stop,
                                  const std::function<void(std::string_view)>& err = {});

/// Formats a single captured CAN frame as a human-readable text line (with trailing '\n'):
/// `<time_ms or ->  <bus>  <STD|EXT>[ FD][ RTR]  <0xID>  [<dlc>][  <hex>]`.
[[nodiscard]] std::string format_monitor_frame_line(const std::vector<std::string>& can_networks,
                                                    const runner::CapturedCanFrame& frame);

struct MonitorHostOptions
{
    long pid = 0; ///< 0: resolve current OS PID
    std::vector<std::string> arguments{};
    std::string launcher_instance{};
    EventStreamOptions event_stream_options{};
    std::chrono::milliseconds start_timeout{8000};
    std::chrono::milliseconds poll_interval{15};
    std::chrono::milliseconds flush_timeout{5000};
    EventStream::Write out{};
    /// Optional hook invoked to unblock a stalled `out` write during shutdown (e.g. `cancel_events_write`).
    std::function<void()> cancel_write{};
    /// Worker-thread error callback (e.g. EventStream watch thread / MonitorTextWriter worker).
    std::function<void(std::string_view line)> err{};
    /// Bounded main-thread error callback (never blocks unboundedly on a full stderr pipe; falls
    /// back to `err` when unset).
    std::function<void(std::string_view line)> main_err{};
    std::function<bool()> signal_interrupted{};
    /// Optional out-flag set to true when all output threads finished and were joined cleanly.
    bool* output_joined = nullptr;
};

namespace detail {

class MonitorTextWriter
{
public:
    static constexpr std::size_t kMaxChunks = 64;
    static constexpr std::size_t kMaxBytes = 512u * 1024u;

    MonitorTextWriter(EventStream::Write out, std::function<void(std::string_view)> err,
                      std::function<void(std::string_view)> main_err, std::shared_ptr<MonitorStop> stop);
    ~MonitorTextWriter();
    MonitorTextWriter(const MonitorTextWriter&) = delete;
    MonitorTextWriter& operator=(const MonitorTextWriter&) = delete;

    void enqueue(std::string chunk);
    bool finish(std::chrono::milliseconds flush_budget, const std::function<void()>& cancel_write);

private:
    struct State;
    static void write_loop(const std::shared_ptr<State>& s);

    std::shared_ptr<State> state_;
    std::thread worker_;
    bool finished_ = false;
    bool joined_ = true;
};

[[nodiscard]] std::unique_ptr<EventStream> make_monitor_event_stream(
    const MonitorHostOptions& host, std::shared_ptr<MonitorStop> stop,
    std::shared_ptr<std::atomic<bool>> shutting_down);

[[nodiscard]] bool shutdown_monitor_event_stream(EventStream& stream, std::chrono::milliseconds budget,
                                                 const std::shared_ptr<std::atomic<bool>>& shutting_down,
                                                 const std::function<void()>& cancel_write);

} // namespace detail

/// Runs standalone passive CAN monitor until stopped via `stop`, `timeout_ms`, or OS signal.
/// Returns `0` on normal stop/timeout, `3` on registry connect/runtime startup error, `4` on
/// invalid `MonitorRequest`, or `130` when interrupted by an OS signal.
[[nodiscard]] int run_monitor(const MonitorRequest& request, std::shared_ptr<MonitorStop> stop = {},
                              MonitorHostOptions host = {});

} // namespace vehicle_sil::launch
