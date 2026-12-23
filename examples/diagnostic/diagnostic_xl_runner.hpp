// SPDX-License-Identifier: MIT
//
// Direct Vector XL runner for the diagnostic example (vehicle_sil_diagnostic_xl).
// Connects DiagnosticClient directly to a Vector XL CAN channel via XlDriver, XlCanPort,
// ExternalPortAdapter, RawChannel, can::Host, SteadyRealTimeClock, and RealTimeDriver without
// creating any SIL Kit participant, Registry, or virtual clock.
#pragma once

#include "diagnostic_core.hpp"

#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/step/real_time_driver.hpp"
#include "vehicle_sil/vector_xl/channel_selection.hpp"
#include "vehicle_sil/vector_xl/xl_driver.hpp"

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::diagnostic_example {

inline constexpr std::string_view kReadyLine = "vector-xl-ready";

/// Expected 4-tuple from `channels_json` (`can` object): hw_type, hw_index, serial, hw_channel.
struct ExpectedXlChannel
{
    std::uint32_t hw_type = 0;
    std::uint32_t hw_index = 0;
    std::uint32_t serial = 0;
    std::uint32_t hw_channel = 0;

    [[nodiscard]] friend bool operator==(const ExpectedXlChannel&, const ExpectedXlChannel&) noexcept = default;
};

struct DirectXlOptions
{
    bool help = false;
    vector_xl::XlTarget target = vector_xl::XlTarget::Virtual;
    unsigned channel = 0; ///< 1-based channel number within `target`.
    ExpectedXlChannel expected{};
};

class DirectXlUsageError : public std::runtime_error
{
public:
    using std::runtime_error::runtime_error;
};

/// Parses CLI arguments (without argv[0]). Accepts only --xl-target, --xl-channel, --expect-xl,
/// and --help/-h. Throws DirectXlUsageError on invalid arguments.
[[nodiscard]] DirectXlOptions parse_direct_xl_options(const std::vector<std::string_view>& args);

[[nodiscard]] std::string direct_xl_usage();

/// Thread-safe external stop handle for programmatic callers/tests.
class DirectXlStopHandle
{
public:
    void request_stop() noexcept;
    [[nodiscard]] bool stop_requested() const noexcept;

    /// Internal: binds a waiter cv/mutex for immediate wakeup (used by run_direct_xl).
    void attach_waiter(std::mutex* mutex, std::condition_variable* cv) noexcept;
    void detach_waiter() noexcept;

private:
    std::atomic<bool> stop_{false};
    mutable std::mutex waiter_mutex_;
    std::mutex* target_mutex_ = nullptr;
    std::condition_variable* target_cv_ = nullptr;
};

struct DirectXlRuntimeConfig
{
    vector_xl::XlCanPortOptions port_options{};
    DiagnosticOptions diagnostic_options{};
    step::RealTimeDriverOptions driver_options{};
    /// Install SIGINT/SIGTERM (and Windows Ctrl+Break/console close) handlers.
    bool handle_stop_signals = true;
    /// Optional output sinks (defaults write and flush to stdout / stderr).
    std::function<bool(std::string_view)> write_stdout{};
    std::function<void(std::string_view)> write_stderr{};
};

struct DirectXlRunResult
{
    int exit_code = cli::kExitSetupFailed;
    bool ready_emitted = false;
    std::optional<DiagnosticResult> diagnostic_result;
    DiagnosticStatistics diagnostic_stats{};
    std::optional<std::string> fault_reason;
};

/// Runs the direct Vector XL diagnostic session until stop or runtime fault.
/// Guarantees ordered owner teardown: driver.stop -> adapter.close -> port destroy -> driver release,
/// keeping the clock and notification state alive until all thread joins complete.
[[nodiscard]] DirectXlRunResult run_direct_xl(const DirectXlOptions& options,
                                              const DirectXlRuntimeConfig& config = {},
                                              DirectXlStopHandle* stop_handle = nullptr);

/// Completes a pending Windows console close wait with `exit_code`. No-op on non-Windows.
void finish_direct_xl_console_close(int exit_code) noexcept;

} // namespace vehicle_sil::diagnostic_example
