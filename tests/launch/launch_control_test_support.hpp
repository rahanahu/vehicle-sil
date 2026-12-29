// SPDX-License-Identifier: MIT
//
// Shared helpers for vehicle_sil_launch_control_test sources.
#pragma once

#include "test_timeout_scale.hpp"

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <cerrno>
#include <csignal>
#include <sys/types.h>
#endif

#include <algorithm>
#include <chrono>
#include <stdexcept>
#include <string>
#include <thread>

namespace vehicle_sil::launch::test_control_support {

inline void require(bool condition, const std::string& what)
{
    if (!condition)
    {
        throw std::runtime_error(what);
    }
}

inline std::string yaml_quote(const std::string& text)
{
    std::string out = "'";
    for (const char c : text)
    {
        out += c == '\'' ? std::string("''") : std::string(1, c);
    }
    return out + "'";
}

#ifndef _WIN32
inline bool process_alive_posix(long pid) noexcept
{
    if (pid <= 0)
    {
        return false;
    }
    return ::kill(static_cast<pid_t>(pid), 0) == 0 || errno == EPERM;
}
#endif

inline void wait_pid_gone(long pid, std::chrono::milliseconds timeout = std::chrono::seconds(30))
{
    if (pid <= 0)
    {
        throw std::runtime_error("invalid pid " + std::to_string(pid));
    }
    const auto deadline = std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(timeout);
#ifdef _WIN32
    DWORD last_err = 0;
    while (true)
    {
        HANDLE h = ::OpenProcess(SYNCHRONIZE, FALSE, static_cast<DWORD>(pid));
        if (h != nullptr)
        {
            const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::max(std::chrono::steady_clock::duration::zero(), deadline - std::chrono::steady_clock::now()));
            const DWORD wait_rc = ::WaitForSingleObject(h, static_cast<DWORD>(remaining.count()));
            const DWORD wait_err = wait_rc == WAIT_FAILED ? ::GetLastError() : 0;
            ::CloseHandle(h);
            if (wait_rc == WAIT_OBJECT_0)
            {
                return;
            }
            if (wait_rc == WAIT_FAILED)
            {
                throw std::runtime_error("WaitForSingleObject failed for process " + std::to_string(pid) +
                                         " (Win32 error " + std::to_string(wait_err) + ")");
            }
            throw std::runtime_error("process " + std::to_string(pid) + " still alive after timeout");
        }
        last_err = ::GetLastError();
        if (last_err == ERROR_INVALID_PARAMETER)
        {
            return; // PID no longer exists in the kernel
        }
        if (std::chrono::steady_clock::now() >= deadline)
        {
            throw std::runtime_error("OpenProcess(SYNCHRONIZE) failed for process " + std::to_string(pid) +
                                     " (Win32 error " + std::to_string(last_err) + "; not treating as exited)");
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
#else
    while (std::chrono::steady_clock::now() < deadline)
    {
        if (!process_alive_posix(pid))
        {
            return;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
    throw std::runtime_error("process " + std::to_string(pid) + " still alive after timeout");
#endif
}

} // namespace vehicle_sil::launch::test_control_support
