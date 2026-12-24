// SPDX-License-Identifier: MIT
#pragma once

#include <chrono>
#include <cstdint>

/// Internal to the library and its tests; not installed, not part of the API.
namespace vehicle_sil::detail {

/// For tests: how long a Simulation without a controller of its own waits, after a failure, for
/// the controller elsewhere to abort (5 s unless set). Applies to the runs of this process that
/// fail afterwards.
void set_abort_wait(std::chrono::milliseconds wait) noexcept;

/// Win32 ERROR_BROKEN_PIPE (109), kept as a portable constant so Windows consoleless pipe EOF
/// classification can be unit-tested on Linux as well as Windows.
inline constexpr std::uint32_t kWindowsErrorBrokenPipe = 109u;

/// Pure Windows dedicated-stdin pipe EOF classifier: true ONLY when stdin is a dedicated pipe,
/// PeekNamedPipe failed (`!peek_ok`), and GetLastError() immediately returned ERROR_BROKEN_PIPE.
/// Never converts an open/empty pipe, invalid handle, or other Win32 error into cooperative stop.
[[nodiscard]] constexpr bool classify_windows_pipe_peek(bool stdin_is_pipe, bool peek_ok,
                                                        std::uint32_t last_error) noexcept
{
    return stdin_is_pipe && !peek_ok && last_error == kWindowsErrorBrokenPipe;
}

/// Pure POSIX poll(0) dedicated-stdin EOF classifier: true ONLY when poll returned > 0 with
/// POLLHUP and without POLLERR or POLLNVAL.
[[nodiscard]] constexpr bool classify_posix_poll_eof(int poll_rc, bool has_hup, bool has_err,
                                                     bool has_nval) noexcept
{
    return poll_rc > 0 && has_hup && !has_err && !has_nval;
}

/// Whether this process's standard input is a dedicated anonymous pipe (POSIX S_ISFIFO, Windows
/// FILE_TYPE_PIPE on a valid STD_INPUT_HANDLE).
[[nodiscard]] bool stdin_is_dedicated_pipe() noexcept;

/// Non-blocking EOF check on standard input when stdin_is_dedicated_pipe() is true.
[[nodiscard]] bool poll_stdin_pipe_eof() noexcept;

#ifndef _WIN32
/// Non-blocking POSIX pipe EOF check on a specific descriptor (used by poll_stdin_pipe_eof() and
/// unit tests).
[[nodiscard]] bool poll_fd_pipe_eof(int fd) noexcept;
#endif

} // namespace vehicle_sil::detail
