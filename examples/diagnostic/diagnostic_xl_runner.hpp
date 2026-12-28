// SPDX-License-Identifier: MIT
//
// Direct Vector XL runner for the diagnostic example (vehicle_sil_diagnostic_xl).
// Connects DiagnosticClient directly to a Vector XL CAN channel via XlDriver, XlCanPort,
// ExternalPortAdapter, RawChannel, can::Host, SteadyRealTimeClock, and RealTimeDriver without
// creating any SIL Kit participant, Registry, or virtual clock.
#pragma once

#include "vehicle_sil/vector_xl/channel_selection.hpp"
#include "vehicle_sil/vector_xl/xl_driver.hpp"

#include <atomic>
#include <cstdint>
#include <functional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::diagnostic_example {

inline constexpr std::string_view kReadyLine = "vector-xl-ready";
inline constexpr std::string_view kMonitorUnavailablePrefix = "vector-xl-monitor-unavailable ";
inline constexpr std::uint32_t kWindowsErrorBrokenPipe = 109u;

/// Pure Windows `--stop-on-stdin-eof` startup classifier: true only when standard input has
/// `FILE_TYPE_PIPE` and `PeekNamedPipe` either succeeded (`peek_ok`, readable live pipe) or failed
/// with `ERROR_BROKEN_PIPE` (109, readable pipe whose writer already closed before startup).
[[nodiscard]] constexpr bool classify_windows_stdin_pipe_startup(bool file_type_is_pipe, bool peek_ok,
                                                                 std::uint32_t last_error) noexcept
{
    return file_type_is_pipe && (peek_ok || last_error == kWindowsErrorBrokenPipe);
}

/// Pure Windows dedicated-stdin pipe EOF classifier: true only when standard input is a dedicated
/// pipe, PeekNamedPipe failed (`!peek_ok`), and GetLastError() returned ERROR_BROKEN_PIPE (109).
[[nodiscard]] constexpr bool classify_windows_stdin_pipe_peek(bool stdin_is_pipe, bool peek_ok,
                                                              std::uint32_t last_error) noexcept
{
    return stdin_is_pipe && !peek_ok && last_error == kWindowsErrorBrokenPipe;
}

/// Pure POSIX poll(0) dedicated-stdin pipe EOF classifier: true only when poll returned > 0 with
/// POLLHUP and without POLLERR or POLLNVAL.
[[nodiscard]] constexpr bool classify_posix_stdin_poll_eof(int poll_rc, bool has_hup, bool has_err,
                                                           bool has_nval) noexcept
{
    return poll_rc > 0 && has_hup && !has_err && !has_nval;
}

/// Normalizes an XL monitor-unavailable reason into a non-empty single line (collapsing CR/LF).
[[nodiscard]] std::string sanitize_monitor_unavailable_reason(std::string_view reason);

#ifndef _WIN32
[[nodiscard]] bool fd_is_dedicated_pipe(int fd) noexcept;
[[nodiscard]] bool poll_fd_pipe_eof(int fd) noexcept;
#endif

struct DirectXlOptions
{
    bool help = false;
    bool stop_on_stdin_eof = false;
    vector_xl::XlTarget target = vector_xl::XlTarget::Virtual;
    unsigned channel = 0; ///< 1-based channel number within `target`.
    vector_xl::ExpectedXlChannel expected{};
};

class DirectXlUsageError : public std::runtime_error
{
public:
    using std::runtime_error::runtime_error;
};

/// Parses CLI arguments (without argv[0]). Accepts only --xl-target, --xl-channel, --expect-xl,
/// --stop-on-stdin-eof, and --help/-h. Throws DirectXlUsageError on invalid arguments.
[[nodiscard]] DirectXlOptions parse_direct_xl_options(const std::vector<std::string_view>& args);

[[nodiscard]] std::string direct_xl_usage();

struct DirectXlRuntimeConfig
{
    vector_xl::XlCanPortOptions port_options{};
    /// Install SIGINT/SIGTERM (and Windows Ctrl+Break/console close) handlers.
    bool handle_stop_signals = true;
    /// Optional external stop flag for in-process callers/tests (checked alongside OS signals).
    const std::atomic<bool>* stop_requested = nullptr;
    /// Optional dedicated-stdin pipe and non-blocking EOF probes (defaults inspect standard input).
    /// Invoked only on the owner thread when DirectXlOptions::stop_on_stdin_eof is true.
    std::function<bool()> stdin_is_pipe{};
    std::function<bool()> poll_stdin_eof{};
    /// Optional output sinks (defaults write and flush to stdout / stderr).
    std::function<bool(std::string_view)> write_stdout{};
    std::function<void(std::string_view)> write_stderr{};
};

/// Runs the direct Vector XL diagnostic session until stop or runtime fault.
/// Guarantees ordered owner teardown: driver.stop -> adapter.close -> port destroy -> driver release,
/// keeping the clock and notification state alive until all thread joins complete.
///
/// Start-failure / no-auto-retry contract:
///   Port activation and real-time stepping start BEFORE `vector-xl-ready` is flushed to stdout and
///   observed by a parent process. Consequently, if startup fails (e.g., `vector-xl-ready` stdout
///   write failure, pre-ready fault, or parent startup timeout), CAN frames (0x701) may already have
///   been transmitted onto the bus. DiagnosticClient never retries automatically, and callers MUST
///   NOT unconditionally retry a failed start.
///
/// Returns the process exit code (0 normal stop, 1 runtime fault, 3 setup failure).
[[nodiscard]] int run_direct_xl(const DirectXlOptions& options, const DirectXlRuntimeConfig& config = {});

/// Completes a pending Windows console close wait with `exit_code`. No-op on non-Windows.
void finish_direct_xl_console_close(int exit_code) noexcept;

} // namespace vehicle_sil::diagnostic_example
