// SPDX-License-Identifier: MIT
//
// In-process detailed CAN bus simulator participant owned by Runner (inside RunConnection).
// Self-contained by value: holds no references to RunnerImpl, RunContext, RunPlan, RunOutput, or
// RunOutcome, so a detached close_connection_within() thread can safely destroy it even after
// RunnerImpl has gone. Internal.
#pragma once

#include "vehicle_sil/can_netsim/can_bus_simulator.hpp"
#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/runner/run_outcome.hpp"

#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <span>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace vehicle_sil::runner::detail {

struct RunCanSimulatorOptions
{
    std::string participant_name{kFaultSimulatorName};
    std::string registry_uri{};
    bool listen_on_network = false;
    std::int64_t time_step_ms = config::kDefaultTimeStepMs;
    std::vector<std::string> can_networks{};
    std::uint32_t default_bitrate = 500'000;
    std::size_t transmit_queue_capacity = 64;
    bool autonomous_batch_start = false;
    std::string controller_name{config::kControllerName};
    std::chrono::milliseconds shutdown_timeout{5000};
};

/// Validates pre-start preconditions for the in-process detailed CAN bus simulator.
/// Returns true if valid; otherwise writes a descriptive message to `error` and returns false.
[[nodiscard]] bool validate_in_process_can_simulator(const config::SimulationConfig& config,
                                                     std::span<const config::FaultEntry> faults,
                                                     std::span<const std::string> can_networks,
                                                     bool autonomous_batch_start, std::string& error);

/// Hosts an in-process vehicle_sil::can::CanBusSimulator on a dedicated ParticipantRuntime.
///
/// Lifecycle & lifetime contract:
/// - Constructor creates ParticipantRuntime first, then CanBusSimulator (calling
///   INetworkSimulator::Start() synchronously so simulated CAN networks are announced before any
///   ECU child process starts), and registers the step handler.
/// - start_async() runs ParticipantRuntime::start() on a dedicated thread (with give_up
///   cancellation). Any startup exception is captured in start_error() rather than terminating.
/// - stop() and ~RunCanSimulator() are idempotent: they clear the optional log callback, signal
///   cancellation, wake and join start_thread_, stop and destroy runtime_ BEFORE destroying
///   simulator_.
/// - Holds zero references to RunnerImpl, RunContext, RunPlan, RunOutput, or RunOutcome.
class RunCanSimulator
{
public:
    using Log = can::CanBusSimulator::Log;

    explicit RunCanSimulator(RunCanSimulatorOptions options, Log log = {});
    ~RunCanSimulator() noexcept;

    RunCanSimulator(const RunCanSimulator&) = delete;
    RunCanSimulator& operator=(const RunCanSimulator&) = delete;

    /// Begins ParticipantRuntime::start() asynchronously on a background thread.
    /// Must be called at most once before stop().
    void start_async();

    /// Detaches any external log callback under lock before handing ownership to a closing thread.
    void detach_log() noexcept;

    /// Cancels startup if still pending, stops stepping, and destroys runtime_ before simulator_.
    /// Safe to call multiple times.
    void stop() noexcept;

    [[nodiscard]] std::string start_error() const;
    [[nodiscard]] std::string step_error() const;
    [[nodiscard]] can::CanBusSimulator* simulator() noexcept { return simulator_.get(); }
    [[nodiscard]] const can::CanBusSimulator* simulator() const noexcept { return simulator_.get(); }
    [[nodiscard]] ParticipantRuntime* runtime() noexcept { return runtime_.get(); }
    [[nodiscard]] const ParticipantRuntime* runtime() const noexcept { return runtime_.get(); }

private:
    mutable std::mutex error_mutex_{};
    std::string start_error_{};
    std::string cached_step_error_{};

    mutable std::mutex log_mutex_{};
    Log log_{};

    std::atomic<bool> cancel_{false};
    bool started_ = false;
    bool stopped_ = false;

    // simulator_ is declared before runtime_ so runtime_ is always destroyed first,
    // stopping all step callbacks before CanBusSimulator is destroyed.
    std::unique_ptr<can::CanBusSimulator> simulator_{};
    std::unique_ptr<ParticipantRuntime> runtime_{};
    std::thread start_thread_{};
};

} // namespace vehicle_sil::runner::detail
