// SPDX-License-Identifier: MIT
//
// Process-level tests of vehicle_sil_diagnostic_xl_on_fake:
//   bad-usage          invalid arguments -> exit 4, reason on stderr, stdout empty (no vector-xl-ready)
//   channel-mismatch   wrong --expect-xl tuple -> exit 3, re-select reason on stderr, no vector-xl-ready
//   no-driver          VEHICLE_SIL_FAKE_XL_FAIL_OPEN=1 -> exit 3, no vector-xl-ready
//   ready-and-stop     starts on virtual:1, emits vector-xl-ready once, prints diagnostic timeout result,
//                      stops cleanly on SIGTERM (POSIX) with exit 0
//   device-lost        starts on physical:1 with scaled VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_MS (500 ms base),
//                      emits vector-xl-ready once, records timed_out, then exits 1 on its own with Fault reason
//   stdin-eof-stop     verifies --stop-on-stdin-eof non-pipe rejection (exit 3), pre-closed pipe exit 0,
//                      live dedicated-pipe close cooperative stop (exit 0 + re-open with VEHICLE_SIL_FAKE_XL_ECHO=0),
//                      and default CLI ignoring /dev/null and closed-pipe stdin EOF
//   monitor-unavailable verifies VEHICLE_SIL_FAKE_XL_REFUSE_CHIP_STATE=1 emits vector-xl-monitor-unavailable once,
//                      stays running past diagnostic timeout, and stops cleanly with exit 0
#include "launcher_support.hpp"
#include "test_timeout_scale.hpp"

#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/process/child_process.hpp"

#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <iostream>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#else
#include <cerrno>
#include <csignal>
#include <fcntl.h>
#include <poll.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

namespace fs = std::filesystem;
using namespace std::chrono_literals;
using namespace vehicle_sil::test;
namespace cli = vehicle_sil::cli;
namespace proc = vehicle_sil::process;

namespace {

class ScopedEnv
{
public:
    ScopedEnv(std::string name, const std::string& value) : name_(std::move(name))
    {
#ifdef _WIN32
        _putenv_s(name_.c_str(), value.c_str());
#else
        setenv(name_.c_str(), value.c_str(), 1);
#endif
    }
    ~ScopedEnv()
    {
#ifdef _WIN32
        _putenv_s(name_.c_str(), "");
#else
        unsetenv(name_.c_str());
#endif
    }
    ScopedEnv(const ScopedEnv&) = delete;
    ScopedEnv& operator=(const ScopedEnv&) = delete;

private:
    std::string name_;
};

struct Options
{
    fs::path diagnosticXl;
    fs::path workDir;
    std::string scenario;
    std::chrono::milliseconds timeout{60000};
};

Options parse(int argc, char** argv)
{
    const cli::Args args(argc, argv);
    Options o;
    o.diagnosticXl = args.required("diagnostic-xl");
    o.workDir = args.required("work-dir");
    o.scenario = args.required("scenario");
    o.timeout = scaled_timeout(args.millis("timeout-ms", o.timeout));
    return o;
}

std::size_t count_exact_lines(const std::string& text, std::string_view expectedLine)
{
    std::size_t count = 0;
    std::size_t lineStart = 0;
    while (lineStart < text.size())
    {
        const std::size_t newline = text.find('\n', lineStart);
        if (newline == std::string::npos)
        {
            break;
        }
        std::string_view line(text.data() + lineStart, newline - lineStart);
        if (!line.empty() && line.back() == '\r')
        {
            line.remove_suffix(1);
        }
        if (line == expectedLine)
        {
            ++count;
        }
        lineStart = newline + 1;
    }
    return count;
}

bool wait_for_log_line(const fs::path& logPath, std::string_view expectedLine,
                       std::chrono::steady_clock::time_point deadline)
{
    while (std::chrono::steady_clock::now() < deadline)
    {
        if (count_exact_lines(read_file(logPath), expectedLine) > 0)
        {
            return true;
        }
        std::this_thread::sleep_for(20ms);
    }
    return count_exact_lines(read_file(logPath), expectedLine) > 0;
}

bool wait_for_log_text(const fs::path& logPath, const std::string& needle,
                       std::chrono::steady_clock::time_point deadline)
{
    while (std::chrono::steady_clock::now() < deadline)
    {
        if (read_file(logPath).find(needle) != std::string::npos)
        {
            return true;
        }
        std::this_thread::sleep_for(20ms);
    }
    return read_file(logPath).find(needle) != std::string::npos;
}

int run_bad_usage(const Options& o)
{
    bool ok = true;
    for (const auto& args : std::vector<std::vector<std::string>>{
             {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "bad"},
             {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0", "--stop-on-stdin-eof=1"},
             {"--stop-on-stdin-eof", "--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0",
              "--stop-on-stdin-eof"},
         })
    {
        const auto cap = proc::run_captured(o.diagnosticXl, args, proc::CaptureOptions{.timeout = o.timeout});
        ok = expect(cap.exit_code == cli::kExitUsage,
                    "exit code " + exit_code_text(cap.exit_code) + ", expected 4") &&
             ok;
        ok = expect(cap.standard_output.empty(), "stdout empty (no vector-xl-ready)") && ok;
        ok = expect(cap.standard_error.find("error:") != std::string::npos, "stderr has error message") && ok;
    }
    return ok ? 0 : 1;
}

int run_channel_mismatch(const Options& o)
{
    const auto cap = proc::run_captured(
        o.diagnosticXl, {"--xl-target", "physical", "--xl-channel", "1", "--expect-xl", "200,0,99999,0"},
        proc::CaptureOptions{.timeout = o.timeout});
    bool ok = expect(cap.exit_code == cli::kExitSetupFailed,
                     "exit code " + exit_code_text(cap.exit_code) + ", expected 3");
    ok = expect(cap.standard_output.empty(), "stdout empty (no vector-xl-ready)") && ok;
    ok = expect(cap.standard_error.find("re-select") != std::string::npos, "stderr asks to re-select") && ok;
    return ok ? 0 : 1;
}

int run_no_driver(const Options& o)
{
    const ScopedEnv fail("VEHICLE_SIL_FAKE_XL_FAIL_OPEN", "1");
    const auto cap = proc::run_captured(
        o.diagnosticXl, {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0"},
        proc::CaptureOptions{.timeout = o.timeout});
    bool ok = expect(cap.exit_code == cli::kExitSetupFailed,
                     "exit code " + exit_code_text(cap.exit_code) + ", expected 3");
    ok = expect(cap.standard_output.empty(), "stdout empty (no vector-xl-ready)") && ok;
    ok = expect(cap.standard_error.find("error:") != std::string::npos, "stderr has driver error") && ok;
    return ok ? 0 : 1;
}

int run_ready_and_stop(const Options& o)
{
    const fs::path logPath = o.workDir / "ready_and_stop.log";
    const auto deadline = std::chrono::steady_clock::now() + o.timeout;
    ChildProcess child(o.diagnosticXl,
                       {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0"}, logPath);

    bool ok = expect(wait_for_log_line(logPath, "vector-xl-ready", deadline), "vector-xl-ready printed");
    ok = expect(wait_for_log_text(logPath, "[diagnostic] result=timed_out", deadline),
                "diagnostic timeout recorded while running") &&
         ok;

    // POSIX: kill() sends SIGTERM first and waits for graceful shutdown.
    child.kill();
    const auto code = child.poll();
    const std::string text = read_file(logPath);
    ok = expect(count_exact_lines(text, "vector-xl-ready") == 1u, "vector-xl-ready emitted exactly once") && ok;
#ifndef _WIN32
    ok = expect(code == cli::kExitOk, "exit code " + exit_code_text(code) + ", expected 0 after SIGTERM") && ok;
#else
    static_cast<void>(code);
#endif
    if (!ok)
    {
        dump_log(logPath);
    }
    return ok ? 0 : 1;
}

int run_device_lost(const Options& o)
{
    // Scaled delay so startup, first chip-state query, and the 130 ms diagnostic timeout complete
    // before the device disappears even under loaded 4-vCPU CI or TSan.
    const auto loseAfterMs = scaled_timeout(500ms).count();
    const ScopedEnv lose("VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_MS", std::to_string(loseAfterMs));
    const fs::path logPath = o.workDir / "device_lost.log";
    const auto deadline = std::chrono::steady_clock::now() + o.timeout;
    ChildProcess child(o.diagnosticXl,
                       {"--xl-target", "physical", "--xl-channel", "1", "--expect-xl", "200,0,12345,0"}, logPath);

    bool ok = expect(wait_for_log_line(logPath, "vector-xl-ready", deadline), "vector-xl-ready printed");
    const auto code = wait_or_kill(child, deadline);
    const std::string text = read_file(logPath);
    ok = expect(code == cli::kExitFailed, "exit code " + exit_code_text(code) + ", expected 1 on device lost") && ok;
    ok = expect(count_exact_lines(text, "vector-xl-ready") == 1u, "vector-xl-ready emitted exactly once") && ok;
    ok = expect(text.find("[diagnostic] result=timed_out") != std::string::npos,
                "timed_out diagnostic result preserved before Fault exit") &&
         ok;
    ok = expect(text.find("device removed") != std::string::npos, "Fault reason printed to stderr") && ok;
    ok = expect(text.find("vector-xl-monitor-unavailable ") == std::string::npos,
                "no monitor-unavailable notice emitted after answered chip-state queries") &&
         ok;
    if (!ok)
    {
        dump_log(logPath);
    }
    return ok ? 0 : 1;
}

class DedicatedStdinPipe
{
public:
    DedicatedStdinPipe()
    {
#ifdef _WIN32
        HANDLE r = nullptr;
        HANDLE w = nullptr;
        if (!::CreatePipe(&r, &w, nullptr, 0))
        {
            throw std::runtime_error("CreatePipe failed");
        }
        read_ = r;
        write_ = w;
        if (!::SetHandleInformation(read_, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT))
        {
            close_all();
            throw std::runtime_error("SetHandleInformation(HANDLE_FLAG_INHERIT) failed");
        }
#else
        int fds[2] = {-1, -1};
        if (::pipe(fds) != 0)
        {
            throw std::runtime_error("pipe() failed");
        }
        read_ = fds[0];
        write_ = fds[1];
        if (::fcntl(write_, F_SETFD, FD_CLOEXEC) != 0)
        {
            close_all();
            throw std::runtime_error("fcntl(FD_CLOEXEC) failed");
        }
#endif
    }

    ~DedicatedStdinPipe() { close_all(); }

    DedicatedStdinPipe(const DedicatedStdinPipe&) = delete;
    DedicatedStdinPipe& operator=(const DedicatedStdinPipe&) = delete;

    void write_bytes(std::string_view data)
    {
#ifdef _WIN32
        if (write_ == nullptr)
        {
            throw std::runtime_error("DedicatedStdinPipe write handle closed");
        }
        DWORD written = 0;
        if (!::WriteFile(write_, data.data(), static_cast<DWORD>(data.size()), &written, nullptr) ||
            written != data.size())
        {
            throw std::runtime_error("WriteFile(pipe) failed");
        }
#else
        if (write_ < 0)
        {
            throw std::runtime_error("DedicatedStdinPipe write fd closed");
        }
        std::size_t offset = 0;
        while (offset < data.size())
        {
            const ssize_t rc = ::write(write_, data.data() + offset, data.size() - offset);
            if (rc < 0)
            {
                if (errno == EINTR)
                {
                    continue;
                }
                throw std::runtime_error("write(pipe) failed");
            }
            offset += static_cast<std::size_t>(rc);
        }
#endif
    }

    void close_write() noexcept
    {
#ifdef _WIN32
        if (write_ != nullptr)
        {
            ::CloseHandle(write_);
            write_ = nullptr;
        }
#else
        if (write_ >= 0)
        {
            ::close(write_);
            write_ = -1;
        }
#endif
    }

    template <typename SpawnFn>
    auto spawn_with_stdin(SpawnFn&& fn)
    {
#ifdef _WIN32
        const HANDLE saved = ::GetStdHandle(STD_INPUT_HANDLE);
        if (!::SetStdHandle(STD_INPUT_HANDLE, read_))
        {
            throw std::runtime_error("SetStdHandle(pipe) failed");
        }
        const HANDLE childRead = read_;
        read_ = nullptr;
        struct Restore
        {
            HANDLE savedHandle;
            HANDLE inheritedRead;
            ~Restore()
            {
                (void)::SetStdHandle(STD_INPUT_HANDLE, savedHandle);
                if (inheritedRead != nullptr)
                {
                    ::CloseHandle(inheritedRead);
                }
            }
        } restore{saved, childRead};
        return std::forward<SpawnFn>(fn)();
#else
        const int saved = ::fcntl(STDIN_FILENO, F_DUPFD_CLOEXEC, 3);
        if (read_ != STDIN_FILENO)
        {
            if (::dup2(read_, STDIN_FILENO) < 0)
            {
                if (saved >= 0)
                {
                    ::close(saved);
                }
                throw std::runtime_error("dup2(pipe_read, STDIN_FILENO) failed");
            }
            ::close(read_);
        }
        read_ = -1;
        struct Restore
        {
            int savedFd;
            ~Restore()
            {
                if (savedFd >= 0)
                {
                    (void)::dup2(savedFd, STDIN_FILENO);
                    ::close(savedFd);
                }
                else
                {
                    ::close(STDIN_FILENO);
                }
            }
        } restore{saved};
        return std::forward<SpawnFn>(fn)();
#endif
    }

private:
    void close_all() noexcept
    {
#ifdef _WIN32
        if (read_ != nullptr)
        {
            ::CloseHandle(read_);
            read_ = nullptr;
        }
#else
        if (read_ >= 0)
        {
            ::close(read_);
            read_ = -1;
        }
#endif
        close_write();
    }

#ifdef _WIN32
    HANDLE read_ = nullptr;
    HANDLE write_ = nullptr;
#else
    int read_ = -1;
    int write_ = -1;
#endif
};

template <typename SpawnFn>
auto spawn_with_null_stdin(SpawnFn&& fn)
{
#ifdef _WIN32
    SECURITY_ATTRIBUTES inherit{};
    inherit.nLength = sizeof(inherit);
    inherit.bInheritHandle = TRUE;
    HANDLE nul = ::CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit, OPEN_EXISTING,
                               FILE_ATTRIBUTE_NORMAL, nullptr);
    if (nul == INVALID_HANDLE_VALUE)
    {
        throw std::runtime_error("CreateFileW(NUL) failed");
    }
    const HANDLE saved = ::GetStdHandle(STD_INPUT_HANDLE);
    if (!::SetStdHandle(STD_INPUT_HANDLE, nul))
    {
        ::CloseHandle(nul);
        throw std::runtime_error("SetStdHandle(NUL) failed");
    }
    struct Restore
    {
        HANDLE savedHandle;
        HANDLE nulHandle;
        ~Restore()
        {
            (void)::SetStdHandle(STD_INPUT_HANDLE, savedHandle);
            ::CloseHandle(nulHandle);
        }
    } restore{saved, nul};
    return std::forward<SpawnFn>(fn)();
#else
    const int nul = ::open("/dev/null", O_RDONLY);
    if (nul < 0)
    {
        throw std::runtime_error("open(/dev/null) failed");
    }
    const int saved = ::fcntl(STDIN_FILENO, F_DUPFD_CLOEXEC, 3);
    if (nul != STDIN_FILENO)
    {
        if (::dup2(nul, STDIN_FILENO) < 0)
        {
            ::close(nul);
            if (saved >= 0)
            {
                ::close(saved);
            }
            throw std::runtime_error("dup2(/dev/null, STDIN_FILENO) failed");
        }
        ::close(nul);
    }
    struct Restore
    {
        int savedFd;
        ~Restore()
        {
            if (savedFd >= 0)
            {
                (void)::dup2(savedFd, STDIN_FILENO);
                ::close(savedFd);
            }
            else
            {
                ::close(STDIN_FILENO);
            }
        }
    } restore{saved};
    return std::forward<SpawnFn>(fn)();
#endif
}

std::size_t count_prefix_lines(const std::string& text, std::string_view prefix)
{
    std::size_t count = 0;
    std::size_t lineStart = 0;
    while (lineStart < text.size())
    {
        const std::size_t newline = text.find('\n', lineStart);
        if (newline == std::string::npos)
        {
            break;
        }
        std::string_view line(text.data() + lineStart, newline - lineStart);
        if (!line.empty() && line.back() == '\r')
        {
            line.remove_suffix(1);
        }
        if (line.substr(0, prefix.size()) == prefix)
        {
            ++count;
        }
        lineStart = newline + 1;
    }
    return count;
}

#ifndef _WIN32
struct PosixWaitOutcome
{
    bool timed_out = false;
    bool signaled = false;
    int exit_code = -1;
    int term_sig = 0;
};

PosixWaitOutcome wait_posix_pid(pid_t pid, std::chrono::steady_clock::time_point deadline)
{
    int status = 0;
    while (true)
    {
        const pid_t rc = ::waitpid(pid, &status, WNOHANG);
        if (rc == pid)
        {
            PosixWaitOutcome out;
            if (WIFEXITED(status))
            {
                out.exit_code = WEXITSTATUS(status);
            }
            else if (WIFSIGNALED(status))
            {
                out.signaled = true;
                out.term_sig = WTERMSIG(status);
            }
            return out;
        }
        if (rc < 0 && errno != EINTR)
        {
            return PosixWaitOutcome{.timed_out = true};
        }
        if (std::chrono::steady_clock::now() >= deadline)
        {
            (void)::kill(pid, SIGKILL);
            while (::waitpid(pid, &status, 0) < 0 && errno == EINTR)
            {
            }
            return PosixWaitOutcome{.timed_out = true};
        }
        std::this_thread::sleep_for(10ms);
    }
}

std::string drain_fd_bounded(int fd, std::chrono::steady_clock::time_point deadline)
{
    std::string out;
    const int flags = ::fcntl(fd, F_GETFL);
    if (flags >= 0)
    {
        (void)::fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    }
    char buf[512];
    while (std::chrono::steady_clock::now() < deadline)
    {
        const ssize_t n = ::read(fd, buf, sizeof(buf));
        if (n > 0)
        {
            out.append(buf, static_cast<std::size_t>(n));
            continue;
        }
        if (n == 0)
        {
            break;
        }
        if (errno == EINTR)
        {
            continue;
        }
        if (errno != EAGAIN && errno != EWOULDBLOCK)
        {
            break;
        }
        pollfd pfd{fd, POLLIN, 0};
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline)
        {
            break;
        }
        const auto remMs = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count();
        const int waitMs = static_cast<int>(remMs > 50 ? 50 : (remMs > 0 ? remMs : 1));
        (void)::poll(&pfd, 1, waitMs);
    }
    return out;
}

bool wait_fd_contains(int fd, std::string& accumulated, std::string_view needle,
                      std::chrono::steady_clock::time_point deadline)
{
    const int flags = ::fcntl(fd, F_GETFL);
    if (flags >= 0)
    {
        (void)::fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    }
    char buf[512];
    while (std::chrono::steady_clock::now() < deadline)
    {
        const ssize_t n = ::read(fd, buf, sizeof(buf));
        if (n > 0)
        {
            accumulated.append(buf, static_cast<std::size_t>(n));
            if (accumulated.find(needle) != std::string::npos)
            {
                return true;
            }
            continue;
        }
        if (n == 0)
        {
            return accumulated.find(needle) != std::string::npos;
        }
        if (errno == EINTR)
        {
            continue;
        }
        if (errno != EAGAIN && errno != EWOULDBLOCK)
        {
            break;
        }
        pollfd pfd{fd, POLLIN, 0};
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline)
        {
            break;
        }
        const auto remMs = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count();
        const int waitMs = static_cast<int>(remMs > 50 ? 50 : (remMs > 0 ? remMs : 1));
        (void)::poll(&pfd, 1, waitMs);
    }
    return accumulated.find(needle) != std::string::npos;
}

pid_t spawn_posix_sigpipe_dfl(const fs::path& exe, const std::vector<std::string>& args, int childStdinFd,
                              int childStdoutFd, int childStderrFd, const std::vector<int>& extraCloseFds)
{
    const std::string exeStr = exe.string();
    std::vector<char*> argv;
    argv.reserve(args.size() + 2);
    argv.push_back(const_cast<char*>(exeStr.c_str()));
    for (const auto& a : args)
    {
        argv.push_back(const_cast<char*>(a.c_str()));
    }
    argv.push_back(nullptr);

    const pid_t pid = ::fork();
    if (pid < 0)
    {
        throw std::runtime_error("fork() failed");
    }
    if (pid == 0)
    {
        std::signal(SIGPIPE, SIG_DFL);
        if (childStdinFd != STDIN_FILENO)
        {
            if (::dup2(childStdinFd, STDIN_FILENO) < 0)
            {
                _exit(126);
            }
        }
        if (childStdoutFd != STDOUT_FILENO)
        {
            if (::dup2(childStdoutFd, STDOUT_FILENO) < 0)
            {
                _exit(126);
            }
        }
        if (childStderrFd != STDERR_FILENO)
        {
            if (::dup2(childStderrFd, STDERR_FILENO) < 0)
            {
                _exit(126);
            }
        }
        for (const int fd : extraCloseFds)
        {
            if (fd > STDERR_FILENO)
            {
                ::close(fd);
            }
        }
        ::execv(exeStr.c_str(), argv.data());
        _exit(127);
    }
    return pid;
}
#endif

int run_stdin_eof_stop(const Options& o)
{
    bool ok = true;

    // 1. Non-pipe standard input (/dev/null or NUL via run_captured) with --stop-on-stdin-eof -> exit 3, 0 ready.
    {
        const auto cap = proc::run_captured(
            o.diagnosticXl,
            {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0", "--stop-on-stdin-eof"},
            proc::CaptureOptions{.timeout = o.timeout});
        ok = expect(cap.exit_code == cli::kExitSetupFailed,
                    "non-pipe --stop-on-stdin-eof exit code " + exit_code_text(cap.exit_code) + ", expected 3") &&
             ok;
        ok = expect(cap.standard_output.empty(), "non-pipe --stop-on-stdin-eof emitted no stdout") && ok;
        ok = expect(cap.standard_error.find("dedicated pipe") != std::string::npos,
                    "non-pipe --stop-on-stdin-eof explains dedicated-pipe requirement") &&
             ok;
    }

    // 2. Pre-closed dedicated stdin pipe with --stop-on-stdin-eof -> clean exit 0 without opening or emitting ready.
    {
        const fs::path logPath = o.workDir / "preclosed_pipe.log";
        const auto deadline = std::chrono::steady_clock::now() + o.timeout;
        DedicatedStdinPipe pipe;
        pipe.close_write();
        auto child = pipe.spawn_with_stdin([&] {
            return std::make_unique<ChildProcess>(
                o.diagnosticXl,
                std::vector<std::string>{"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0",
                                         "--stop-on-stdin-eof"},
                logPath);
        });
        const auto code = wait_or_kill(*child, deadline);
        const std::string text = read_file(logPath);
        ok = expect(code == cli::kExitOk,
                    "pre-closed pipe exit code " + exit_code_text(code) + ", expected 0") &&
             ok;
        ok = expect(text.empty(), "pre-closed pipe emitted no vector-xl-ready or error") && ok;
        if (!ok)
        {
            dump_log(logPath);
        }
    }

    // 3. Live dedicated stdin pipe with VEHICLE_SIL_FAKE_XL_ECHO=0 and --stop-on-stdin-eof ->
    //    ready once, succeeded result, clean exit 0 on pipe close, and immediate re-open succeeds.
    {
        const ScopedEnv echo("VEHICLE_SIL_FAKE_XL_ECHO", "0");
        for (int attempt = 1; attempt <= 2; ++attempt)
        {
            const fs::path logPath = o.workDir / ("stdin_eof_live_" + std::to_string(attempt) + ".log");
            const auto deadline = std::chrono::steady_clock::now() + o.timeout;
            DedicatedStdinPipe pipe;
            auto child = pipe.spawn_with_stdin([&] {
                return std::make_unique<ChildProcess>(
                    o.diagnosticXl,
                    std::vector<std::string>{"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl",
                                             "100,0,0,0", "--stop-on-stdin-eof"},
                    logPath);
            });

            ok = expect(wait_for_log_line(logPath, "vector-xl-ready", deadline),
                        "live pipe attempt " + std::to_string(attempt) + " printed vector-xl-ready") &&
                 ok;
            ok = expect(wait_for_log_text(logPath, "[diagnostic] result=succeeded correlation=0x01", deadline),
                        "live pipe attempt " + std::to_string(attempt) + " recorded succeeded result") &&
                 ok;
            ok = expect(!child->poll().has_value(),
                        "live pipe attempt " + std::to_string(attempt) + " stays running while pipe is open") &&
                 ok;

            pipe.close_write();
            const auto code = wait_or_kill(*child, deadline);
            const std::string text = read_file(logPath);
            ok = expect(code == cli::kExitOk,
                        "live pipe attempt " + std::to_string(attempt) + " exit code " + exit_code_text(code) +
                            ", expected 0") &&
                 ok;
            ok = expect(count_exact_lines(text, "vector-xl-ready") == 1u,
                        "live pipe attempt " + std::to_string(attempt) + " emitted vector-xl-ready once") &&
                 ok;
            if (!ok)
            {
                dump_log(logPath);
            }
        }
    }

    // 4. Default CLI (without --stop-on-stdin-eof) ignores both /dev/null EOF and closed pipe EOF.
    {
        const fs::path nullLog = o.workDir / "default_cli_null_stdin.log";
        const auto deadline = std::chrono::steady_clock::now() + o.timeout;
        auto childNull = spawn_with_null_stdin([&] {
            return std::make_unique<ChildProcess>(
                o.diagnosticXl,
                std::vector<std::string>{"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0"},
                nullLog);
        });
        ok = expect(wait_for_log_line(nullLog, "vector-xl-ready", deadline),
                    "default CLI with /dev/null stdin printed vector-xl-ready") &&
             ok;
        ok = expect(wait_for_log_text(nullLog, "[diagnostic] result=timed_out", deadline),
                    "default CLI with /dev/null stdin stayed alive through diagnostic timeout") &&
             ok;
        ok = expect(!childNull->wait_for(80ms).has_value(),
                    "default CLI with /dev/null stdin stays running despite EOF") &&
             ok;
        childNull->kill();
        if (!ok)
        {
            dump_log(nullLog);
        }

        const fs::path pipeLog = o.workDir / "default_cli_closed_pipe.log";
        DedicatedStdinPipe pipe;
        auto childPipe = pipe.spawn_with_stdin([&] {
            return std::make_unique<ChildProcess>(
                o.diagnosticXl,
                std::vector<std::string>{"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0"},
                pipeLog);
        });
        ok = expect(wait_for_log_line(pipeLog, "vector-xl-ready", deadline),
                    "default CLI with pipe stdin printed vector-xl-ready") &&
             ok;
        pipe.close_write();
        ok = expect(wait_for_log_text(pipeLog, "[diagnostic] result=timed_out", deadline),
                    "default CLI kept running after pipe write-end closed") &&
             ok;
        ok = expect(!childPipe->wait_for(80ms).has_value(),
                    "default CLI did not exit after pipe EOF without --stop-on-stdin-eof") &&
             ok;
        childPipe->kill();
        if (!ok)
        {
            dump_log(pipeLog);
        }
    }

    // 5. Buffered unread stdin bytes written before closing the dedicated pipe write-end (both pre-startup
    //    and post-ready): Windows PeekNamedPipe drain loop and POSIX poll(0) must still detect EOF and exit 0.
    {
        const fs::path preLog = o.workDir / "preclosed_buffered_pipe.log";
        const auto deadline = std::chrono::steady_clock::now() + o.timeout;
        DedicatedStdinPipe prePipe;
        prePipe.write_bytes("pre-close-unread-bytes\n");
        prePipe.close_write();
        auto preChild = prePipe.spawn_with_stdin([&] {
            return std::make_unique<ChildProcess>(
                o.diagnosticXl,
                std::vector<std::string>{"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0",
                                         "--stop-on-stdin-eof"},
                preLog);
        });
        const auto preCode = wait_or_kill(*preChild, deadline);
        const std::string preText = read_file(preLog);
        ok = expect(preCode == cli::kExitOk,
                    "pre-closed buffered pipe exit code " + exit_code_text(preCode) + ", expected 0") &&
             ok;
        ok = expect(preText.empty(), "pre-closed buffered pipe emitted no vector-xl-ready or error") && ok;
        if (!ok)
        {
            dump_log(preLog);
        }

        const ScopedEnv echo("VEHICLE_SIL_FAKE_XL_ECHO", "0");
        const fs::path liveBufferedLog = o.workDir / "stdin_eof_buffered_live.log";
        DedicatedStdinPipe livePipe;
        auto liveChild = livePipe.spawn_with_stdin([&] {
            return std::make_unique<ChildProcess>(
                o.diagnosticXl,
                std::vector<std::string>{"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0",
                                         "--stop-on-stdin-eof"},
                liveBufferedLog);
        });
        ok = expect(wait_for_log_line(liveBufferedLog, "vector-xl-ready", deadline),
                    "buffered live pipe printed vector-xl-ready") &&
             ok;
        ok = expect(wait_for_log_text(liveBufferedLog, "[diagnostic] result=succeeded correlation=0x01", deadline),
                    "buffered live pipe recorded succeeded result") &&
             ok;
        livePipe.write_bytes("unread-bytes-with-open-writer\n");
        ok = expect(!liveChild->wait_for(60ms).has_value(),
                    "unread bytes while writer remains open do not trigger false EOF") &&
             ok;
        livePipe.close_write();
        const auto liveCode = wait_or_kill(*liveChild, deadline);
        ok = expect(liveCode == cli::kExitOk,
                    "buffered live pipe exit code " + exit_code_text(liveCode) + ", expected 0") &&
             ok;
        if (!ok)
        {
            dump_log(liveBufferedLog);
        }
    }

#ifndef _WIN32
    // 6. POSIX non-readable / non-EOF-capable FIFO descriptors (O_WRONLY pipe end and O_RDWR self-writer FIFO)
    //    must be rejected at startup with exit 3 and 0 stdout before opening Vector XL.
    {
        const auto deadline = std::chrono::steady_clock::now() + o.timeout;
        const std::vector<std::string> eofArgs{"--xl-target", "virtual",   "--xl-channel",       "1",
                                               "--expect-xl", "100,0,0,0", "--stop-on-stdin-eof"};

        int wrPipe[2] = {-1, -1};
        int outPipe[2] = {-1, -1};
        int errPipe[2] = {-1, -1};
        if (::pipe(wrPipe) != 0 || ::pipe(outPipe) != 0 || ::pipe(errPipe) != 0)
        {
            throw std::runtime_error("pipe() failed for O_WRONLY stdin test");
        }
        const pid_t wrPid = spawn_posix_sigpipe_dfl(
            o.diagnosticXl, eofArgs, wrPipe[1], outPipe[1], errPipe[1],
            {wrPipe[0], wrPipe[1], outPipe[0], outPipe[1], errPipe[0], errPipe[1]});
        ::close(wrPipe[1]);
        ::close(outPipe[1]);
        ::close(errPipe[1]);
        const std::string wrOut = drain_fd_bounded(outPipe[0], deadline);
        const std::string wrErr = drain_fd_bounded(errPipe[0], deadline);
        const PosixWaitOutcome wrWait = wait_posix_pid(wrPid, deadline);
        ::close(wrPipe[0]);
        ::close(outPipe[0]);
        ::close(errPipe[0]);
        ok = expect(!wrWait.timed_out && !wrWait.signaled && wrWait.exit_code == cli::kExitSetupFailed,
                    "O_WRONLY pipe stdin rejected with exit 3") &&
             ok;
        ok = expect(wrOut.empty(), "O_WRONLY pipe stdin emitted no vector-xl-ready") && ok;
        ok = expect(wrErr.find("dedicated pipe") != std::string::npos,
                    "O_WRONLY pipe stdin wrote dedicated-pipe error to stderr") &&
             ok;

        const fs::path fifoPath = o.workDir / "rdwr.fifo";
        std::error_code ec;
        fs::remove(fifoPath, ec);
        if (::mkfifo(fifoPath.c_str(), 0600) != 0)
        {
            throw std::runtime_error("mkfifo() failed for O_RDWR FIFO stdin test");
        }
        struct CleanupFifo
        {
            fs::path path;
            ~CleanupFifo()
            {
                std::error_code rmEc;
                fs::remove(path, rmEc);
            }
        } cleanupFifo{fifoPath};

        const int rdwrFd = ::open(fifoPath.c_str(), O_RDWR | O_NONBLOCK);
        if (rdwrFd < 0)
        {
            throw std::runtime_error("open(O_RDWR) failed for FIFO stdin test");
        }
        int fifoOut[2] = {-1, -1};
        int fifoErr[2] = {-1, -1};
        if (::pipe(fifoOut) != 0 || ::pipe(fifoErr) != 0)
        {
            ::close(rdwrFd);
            throw std::runtime_error("pipe() failed for O_RDWR FIFO stdin test");
        }
        const pid_t fifoPid =
            spawn_posix_sigpipe_dfl(o.diagnosticXl, eofArgs, rdwrFd, fifoOut[1], fifoErr[1],
                                    {rdwrFd, fifoOut[0], fifoOut[1], fifoErr[0], fifoErr[1]});
        ::close(rdwrFd);
        ::close(fifoOut[1]);
        ::close(fifoErr[1]);
        const std::string fifoOutText = drain_fd_bounded(fifoOut[0], deadline);
        const std::string fifoErrText = drain_fd_bounded(fifoErr[0], deadline);
        const PosixWaitOutcome fifoWait = wait_posix_pid(fifoPid, deadline);
        ::close(fifoOut[0]);
        ::close(fifoErr[0]);
        ok = expect(!fifoWait.timed_out && !fifoWait.signaled && fifoWait.exit_code == cli::kExitSetupFailed,
                    "O_RDWR FIFO stdin rejected with exit 3") &&
             ok;
        ok = expect(fifoOutText.empty(), "O_RDWR FIFO stdin emitted no vector-xl-ready") && ok;
        ok = expect(fifoErrText.find("dedicated pipe") != std::string::npos,
                    "O_RDWR FIFO stdin wrote dedicated-pipe error to stderr") &&
             ok;

#ifdef O_PATH
        // Linux O_PATH FIFO descriptor: rejected with exit 3 and 0 stdout when --stop-on-stdin-eof is set,
        // ignored when --stop-on-stdin-eof is omitted, while O_RDONLY FIFOs (pre-closed and live recovery
        // on the same channel) continue to exit 0 cleanly.
        {
            const std::vector<std::string> defaultArgs{"--xl-target", "virtual", "--xl-channel", "1",
                                                       "--expect-xl", "100,0,0,0"};
            const int rdFd = ::open(fifoPath.c_str(), O_RDONLY | O_NONBLOCK);
            const int wrFd = ::open(fifoPath.c_str(), O_WRONLY);
            const int pathFd = ::open(fifoPath.c_str(), O_PATH);
            if (rdFd < 0 || wrFd < 0 || pathFd < 0)
            {
                if (rdFd >= 0)
                {
                    ::close(rdFd);
                }
                if (wrFd >= 0)
                {
                    ::close(wrFd);
                }
                if (pathFd >= 0)
                {
                    ::close(pathFd);
                }
                throw std::runtime_error("open() failed for O_PATH FIFO stdin test");
            }
            ::close(wrFd);

            // (a) O_PATH FIFO with --stop-on-stdin-eof -> exit 3, empty stdout, dedicated-pipe error on stderr.
            {
                int outP[2] = {-1, -1};
                int errP[2] = {-1, -1};
                if (::pipe(outP) != 0 || ::pipe(errP) != 0)
                {
                    ::close(rdFd);
                    ::close(pathFd);
                    throw std::runtime_error("pipe() failed for O_PATH --stop-on-stdin-eof test");
                }
                const pid_t pid =
                    spawn_posix_sigpipe_dfl(o.diagnosticXl, eofArgs, pathFd, outP[1], errP[1],
                                            {rdFd, pathFd, outP[0], outP[1], errP[0], errP[1]});
                ::close(outP[1]);
                ::close(errP[1]);
                const std::string outText = drain_fd_bounded(outP[0], deadline);
                const std::string errText = drain_fd_bounded(errP[0], deadline);
                const PosixWaitOutcome waitRes = wait_posix_pid(pid, deadline);
                ::close(outP[0]);
                ::close(errP[0]);
                ok = expect(!waitRes.timed_out && !waitRes.signaled && waitRes.exit_code == cli::kExitSetupFailed,
                            "O_PATH FIFO stdin with --stop-on-stdin-eof rejected with exit 3") &&
                     ok;
                ok = expect(outText.empty(), "O_PATH FIFO stdin with --stop-on-stdin-eof emitted no stdout") && ok;
                ok = expect(errText.find("dedicated pipe") != std::string::npos,
                            "O_PATH FIFO stdin with --stop-on-stdin-eof wrote dedicated-pipe error to stderr") &&
                     ok;
            }

            // (b) Pre-closed O_RDONLY FIFO on the same FIFO node with --stop-on-stdin-eof -> exit 0, empty output.
            {
                int outP[2] = {-1, -1};
                int errP[2] = {-1, -1};
                if (::pipe(outP) != 0 || ::pipe(errP) != 0)
                {
                    ::close(rdFd);
                    ::close(pathFd);
                    throw std::runtime_error("pipe() failed for pre-closed O_RDONLY FIFO test");
                }
                const pid_t pid =
                    spawn_posix_sigpipe_dfl(o.diagnosticXl, eofArgs, rdFd, outP[1], errP[1],
                                            {rdFd, pathFd, outP[0], outP[1], errP[0], errP[1]});
                ::close(rdFd);
                ::close(outP[1]);
                ::close(errP[1]);
                const std::string outText = drain_fd_bounded(outP[0], deadline);
                const std::string errText = drain_fd_bounded(errP[0], deadline);
                const PosixWaitOutcome waitRes = wait_posix_pid(pid, deadline);
                ::close(outP[0]);
                ::close(errP[0]);
                ok = expect(!waitRes.timed_out && !waitRes.signaled && waitRes.exit_code == cli::kExitOk,
                            "pre-closed O_RDONLY FIFO stdin with --stop-on-stdin-eof exited 0") &&
                     ok;
                ok = expect(outText.empty(), "pre-closed O_RDONLY FIFO stdin emitted no stdout") && ok;
                ok = expect(errText.empty(), "pre-closed O_RDONLY FIFO stdin emitted no stderr") && ok;
            }

            // (c) O_PATH FIFO without --stop-on-stdin-eof -> runs normally and stops cleanly on SIGTERM.
            {
                const ScopedEnv echo("VEHICLE_SIL_FAKE_XL_ECHO", "0");
                int outP[2] = {-1, -1};
                int errP[2] = {-1, -1};
                if (::pipe(outP) != 0 || ::pipe(errP) != 0)
                {
                    ::close(pathFd);
                    throw std::runtime_error("pipe() failed for O_PATH default CLI test");
                }
                const pid_t pid =
                    spawn_posix_sigpipe_dfl(o.diagnosticXl, defaultArgs, pathFd, outP[1], errP[1],
                                            {pathFd, outP[0], outP[1], errP[0], errP[1]});
                ::close(pathFd);
                ::close(outP[1]);
                ::close(errP[1]);

                std::string seenOut;
                const bool gotResult = wait_fd_contains(
                    outP[0], seenOut, "[diagnostic] result=succeeded correlation=0x01\n", deadline);
                int midStatus = 0;
                const pid_t midRc = ::waitpid(pid, &midStatus, WNOHANG);
                (void)::kill(pid, SIGTERM);
                seenOut += drain_fd_bounded(outP[0], deadline);
                const std::string errText = drain_fd_bounded(errP[0], deadline);
                const PosixWaitOutcome waitRes = wait_posix_pid(pid, deadline);
                ::close(outP[0]);
                ::close(errP[0]);
                ok = expect(gotResult, "O_PATH FIFO without --stop-on-stdin-eof recorded succeeded result") && ok;
                ok = expect(count_exact_lines(seenOut, "vector-xl-ready") == 1u,
                            "O_PATH FIFO without --stop-on-stdin-eof emitted vector-xl-ready once") &&
                     ok;
                ok = expect(midRc == 0, "O_PATH FIFO without --stop-on-stdin-eof stayed running before SIGTERM") && ok;
                ok = expect(!waitRes.timed_out && !waitRes.signaled && waitRes.exit_code == cli::kExitOk,
                            "O_PATH FIFO without --stop-on-stdin-eof exited 0 on SIGTERM") &&
                     ok;
                ok = expect(errText.empty(), "O_PATH FIFO without --stop-on-stdin-eof emitted no stderr") && ok;
            }

            // (d) Clean next-run recovery on the same channel with a live O_RDONLY FIFO and --stop-on-stdin-eof.
            {
                const ScopedEnv echo("VEHICLE_SIL_FAKE_XL_ECHO", "0");
                const int liveRd = ::open(fifoPath.c_str(), O_RDONLY | O_NONBLOCK);
                const int liveWr = ::open(fifoPath.c_str(), O_WRONLY);
                if (liveRd < 0 || liveWr < 0)
                {
                    if (liveRd >= 0)
                    {
                        ::close(liveRd);
                    }
                    if (liveWr >= 0)
                    {
                        ::close(liveWr);
                    }
                    throw std::runtime_error("open() failed for live O_RDONLY FIFO recovery test");
                }
                int outP[2] = {-1, -1};
                int errP[2] = {-1, -1};
                if (::pipe(outP) != 0 || ::pipe(errP) != 0)
                {
                    ::close(liveRd);
                    ::close(liveWr);
                    throw std::runtime_error("pipe() failed for live O_RDONLY FIFO recovery test");
                }
                const pid_t pid =
                    spawn_posix_sigpipe_dfl(o.diagnosticXl, eofArgs, liveRd, outP[1], errP[1],
                                            {liveRd, liveWr, outP[0], outP[1], errP[0], errP[1]});
                ::close(liveRd);
                ::close(outP[1]);
                ::close(errP[1]);

                std::string seenOut;
                const bool gotResult = wait_fd_contains(
                    outP[0], seenOut, "[diagnostic] result=succeeded correlation=0x01\n", deadline);
                int midStatus = 0;
                const pid_t midRc = ::waitpid(pid, &midStatus, WNOHANG);
                ::close(liveWr);
                seenOut += drain_fd_bounded(outP[0], deadline);
                const std::string errText = drain_fd_bounded(errP[0], deadline);
                const PosixWaitOutcome waitRes = wait_posix_pid(pid, deadline);
                ::close(outP[0]);
                ::close(errP[0]);
                ok = expect(gotResult, "live O_RDONLY FIFO recovery recorded succeeded result") && ok;
                ok = expect(count_exact_lines(seenOut, "vector-xl-ready") == 1u,
                            "live O_RDONLY FIFO recovery emitted vector-xl-ready once") &&
                     ok;
                ok = expect(midRc == 0, "live O_RDONLY FIFO recovery stayed running while writer stayed open") && ok;
                ok = expect(!waitRes.timed_out && !waitRes.signaled && waitRes.exit_code == cli::kExitOk,
                            "live O_RDONLY FIFO recovery exited 0 when writer closed") &&
                     ok;
                ok = expect(errText.empty(), "live O_RDONLY FIFO recovery emitted no stderr") && ok;
            }
        }
#endif
    }

    // 7. POSIX SIGPIPE == SIG_DFL broken-pipe resilience:
    //    (a) Pre-ready closed stdout -> exit 3 (not signal 13), error written to stderr.
    //    (b) Post-ready simultaneous stdout/stderr/stdin close and post-ready broken stdout write
    //        before stdin EOF -> ordered teardown and exit 0 (not signal 13).
    {
        const auto deadline = std::chrono::steady_clock::now() + o.timeout;
        const std::vector<std::string> eofArgs{"--xl-target", "virtual",   "--xl-channel",       "1",
                                               "--expect-xl", "100,0,0,0", "--stop-on-stdin-eof"};

        // (a) Pre-ready closed stdout reader under SIGPIPE == SIG_DFL -> exit 3, error on stderr.
        {
            int inP[2] = {-1, -1};
            int outP[2] = {-1, -1};
            int errP[2] = {-1, -1};
            if (::pipe(inP) != 0 || ::pipe(outP) != 0 || ::pipe(errP) != 0)
            {
                throw std::runtime_error("pipe() failed for pre-ready broken stdout test");
            }
            ::close(outP[0]); // close stdout read-end before child writes vector-xl-ready
            const pid_t pid = spawn_posix_sigpipe_dfl(o.diagnosticXl, eofArgs, inP[0], outP[1], errP[1],
                                                      {inP[0], inP[1], outP[1], errP[0], errP[1]});
            ::close(inP[0]);
            ::close(outP[1]);
            ::close(errP[1]);
            const std::string errText = drain_fd_bounded(errP[0], deadline);
            const PosixWaitOutcome res = wait_posix_pid(pid, deadline);
            ::close(inP[1]);
            ::close(errP[0]);
            ok = expect(!res.timed_out && !res.signaled && res.exit_code == cli::kExitSetupFailed,
                        "pre-ready closed stdout under SIGPIPE=SIG_DFL returned exit 3 (signaled=" +
                            std::to_string(res.signaled ? res.term_sig : 0) + ")") &&
                 ok;
            ok = expect(errText.find("failed to write vector-xl-ready to stdout") != std::string::npos,
                        "pre-ready closed stdout wrote failure message to stderr") &&
                 ok;
        }

        // (b1) Post-ready simultaneous stdout/stderr/stdin close under SIGPIPE == SIG_DFL -> exit 0.
        {
            const ScopedEnv echo("VEHICLE_SIL_FAKE_XL_ECHO", "0");
            int inP[2] = {-1, -1};
            int outP[2] = {-1, -1};
            int errP[2] = {-1, -1};
            if (::pipe(inP) != 0 || ::pipe(outP) != 0 || ::pipe(errP) != 0)
            {
                throw std::runtime_error("pipe() failed for post-ready simultaneous close test");
            }
            const pid_t pid =
                spawn_posix_sigpipe_dfl(o.diagnosticXl, eofArgs, inP[0], outP[1], errP[1],
                                        {inP[0], inP[1], outP[0], outP[1], errP[0], errP[1]});
            ::close(inP[0]);
            ::close(outP[1]);
            ::close(errP[1]);

            std::string seenOut;
            const bool gotReady = wait_fd_contains(outP[0], seenOut, "vector-xl-ready\n", deadline);
            ::close(outP[0]);
            ::close(errP[0]);
            ::close(inP[1]);
            const PosixWaitOutcome res = wait_posix_pid(pid, deadline);
            ok = expect(gotReady, "post-ready simultaneous close observed vector-xl-ready") && ok;
            ok = expect(!res.timed_out && !res.signaled && res.exit_code == cli::kExitOk,
                        "post-ready simultaneous stdout/stderr/stdin close under SIGPIPE=SIG_DFL returned exit 0 "
                        "(signaled=" +
                            std::to_string(res.signaled ? res.term_sig : 0) + ")") &&
                 ok;
        }

        // (b2) Post-ready broken stdout + stderr while diagnostic result is emitted, followed by stdin close -> exit 0.
        {
            const ScopedEnv echo("VEHICLE_SIL_FAKE_XL_ECHO", "0");
            int inP[2] = {-1, -1};
            int outP[2] = {-1, -1};
            int errP[2] = {-1, -1};
            if (::pipe(inP) != 0 || ::pipe(outP) != 0 || ::pipe(errP) != 0)
            {
                throw std::runtime_error("pipe() failed for post-ready broken result write test");
            }
            const pid_t pid =
                spawn_posix_sigpipe_dfl(o.diagnosticXl, eofArgs, inP[0], outP[1], errP[1],
                                        {inP[0], inP[1], outP[0], outP[1], errP[0], errP[1]});
            ::close(inP[0]);
            ::close(outP[1]);
            ::close(errP[1]);

            std::string seenOut;
            const bool gotReady = wait_fd_contains(outP[0], seenOut, "vector-xl-ready\n", deadline);
            ::close(outP[0]);
            ::close(errP[0]);
            // Hold stdin open across the 100 ms request delay (scaled for loaded CI / TSan) so
            // '[diagnostic] result=succeeded' writes to closed stdout before stdin closes.
            std::this_thread::sleep_for(scaled_timeout(200ms));
            int midStatus = 0;
            const pid_t midRc = ::waitpid(pid, &midStatus, WNOHANG);
            ::close(inP[1]);
            const PosixWaitOutcome res = wait_posix_pid(pid, deadline);
            ok = expect(gotReady, "post-ready broken result write observed vector-xl-ready") && ok;
            ok = expect(midRc == 0, "process survived post-ready broken stdout write without SIGPIPE") && ok;
            ok = expect(!res.timed_out && !res.signaled && res.exit_code == cli::kExitOk,
                        "post-ready broken stdout write followed by stdin EOF returned exit 0 (signaled=" +
                            std::to_string(res.signaled ? res.term_sig : 0) + ")") &&
                 ok;
        }
    }
#endif

    return ok ? 0 : 1;
}

int run_monitor_unavailable(const Options& o)
{
    const ScopedEnv refuse("VEHICLE_SIL_FAKE_XL_REFUSE_CHIP_STATE", "1");
    const fs::path logPath = o.workDir / "monitor_unavailable.log";
    const auto deadline = std::chrono::steady_clock::now() + o.timeout;
    DedicatedStdinPipe pipe;
    auto child = pipe.spawn_with_stdin([&] {
        return std::make_unique<ChildProcess>(
            o.diagnosticXl,
            std::vector<std::string>{"--xl-target", "physical", "--xl-channel", "1", "--expect-xl", "200,0,12345,0",
                                     "--stop-on-stdin-eof"},
            logPath);
    });

    const std::string expectedNotice =
        "vector-xl-monitor-unavailable xlCanRequestChipState failed: no access (fake) (XL status 4)";
    bool ok = expect(wait_for_log_line(logPath, "vector-xl-ready", deadline), "vector-xl-ready printed");
    ok = expect(wait_for_log_line(logPath, expectedNotice, deadline),
                "vector-xl-monitor-unavailable printed with XL status reason") &&
         ok;
    ok = expect(wait_for_log_text(logPath, "[diagnostic] result=timed_out correlation=0x01", deadline),
                "session continued running through diagnostic timeout without Fault") &&
         ok;
    ok = expect(!child->poll().has_value(), "session stays alive after initial monitor-unavailable notice") && ok;

    pipe.close_write();
    const auto code = wait_or_kill(*child, deadline);
    const std::string text = read_file(logPath);
    ok = expect(code == cli::kExitOk, "exit code " + exit_code_text(code) + ", expected 0 on cooperative stop") && ok;
    ok = expect(count_exact_lines(text, "vector-xl-ready") == 1u, "vector-xl-ready emitted once") && ok;
    ok = expect(count_prefix_lines(text, "vector-xl-monitor-unavailable ") == 1u,
                "vector-xl-monitor-unavailable emitted exactly once") &&
         ok;
    ok = expect(text.find("error:") == std::string::npos, "no Fault error emitted on stderr") && ok;
    if (!ok)
    {
        dump_log(logPath);
    }
    return ok ? 0 : 1;
}

} // namespace

int main(int argc, char** argv)
{
    try
    {
        check_timeout_scale();
        const Options o = parse(argc, argv);
        fs::create_directories(o.workDir);
        if (o.scenario == "bad-usage")
        {
            return run_bad_usage(o);
        }
        if (o.scenario == "channel-mismatch")
        {
            return run_channel_mismatch(o);
        }
        if (o.scenario == "no-driver")
        {
            return run_no_driver(o);
        }
        if (o.scenario == "ready-and-stop")
        {
            return run_ready_and_stop(o);
        }
        if (o.scenario == "device-lost")
        {
            return run_device_lost(o);
        }
        if (o.scenario == "stdin-eof-stop")
        {
            return run_stdin_eof_stop(o);
        }
        if (o.scenario == "monitor-unavailable")
        {
            return run_monitor_unavailable(o);
        }
        std::cerr << "unknown scenario: " << o.scenario << "\n";
        return cli::kExitUsage;
    }
    catch (const std::exception& e)
    {
        std::cerr << "error: " << e.what() << "\n";
        return 1;
    }
}
