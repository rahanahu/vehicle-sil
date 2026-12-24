// SPDX-License-Identifier: MIT
//
// Scoped OS-error injection hooks for testing Process failure paths without requiring elevated
// privileges or unkillable kernel states. Internal to vehicle_sil::process and not installed;
// compiled only when VEHICLE_SIL_BUILD_TESTS=ON.
#pragma once

#ifndef _WIN32
#include <sys/types.h>
#endif

namespace vehicle_sil::process::detail {

#ifndef _WIN32
/// Replacement for POSIX ::kill(pid, sig) while active. Return 0 on success, or -1 with errno set.
using PosixKillHook = int (*)(pid_t pid, int sig) noexcept;

/// Installs `hook` for Process POSIX kill() calls in the current process and restores the previous
/// hook on destruction. Pass nullptr to call ::kill() directly.
class ScopedPosixKillHook
{
public:
    explicit ScopedPosixKillHook(PosixKillHook hook) noexcept;
    ~ScopedPosixKillHook();
    ScopedPosixKillHook(const ScopedPosixKillHook&) = delete;
    ScopedPosixKillHook& operator=(const ScopedPosixKillHook&) = delete;

private:
    PosixKillHook previous_ = nullptr;
};
#endif

} // namespace vehicle_sil::process::detail
