// SPDX-License-Identifier: MIT
#include "vehicle_sil/process/process.hpp"
#include "vehicle_sil/trace/trace.hpp"

#ifdef VEHICLE_SIL_ENABLE_PROCESS_TEST_HOOKS
#include "process_test_hooks.hpp"
#endif

#include "spawn.hpp"

#include <algorithm>
#include <atomic>
#include <cstddef>
#include <cstring>
#include <limits>
#include <string>
#include <string_view>
#include <vector>

#ifndef _WIN32
#include <cerrno>
#include <csignal>
#include <fcntl.h>
#include <poll.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

namespace vehicle_sil::process {

namespace {

/// Cuts a stream into lines: "\n" ends a line, a "\r" before it is dropped, a line longer than
/// `max` goes out in pieces.
class LineSplitter
{
public:
    LineSplitter(Stream stream, const ProcessOptions& options) : stream_(stream), options_(options) {}

    void append(const char* data, std::size_t size)
    {
        for (std::size_t i = 0; i < size; ++i)
        {
            if (data[i] == '\n')
            {
                if (!line_.empty() && line_.back() == '\r')
                {
                    line_.pop_back();
                }
                emit();
                continue;
            }
            line_.push_back(data[i]);
            // A "\r" right after the limit waits for the next byte: with "\n" it is the line end
            // and leaves no empty piece behind.
            while (line_.size() > max() && !(line_.size() == max() + 1 && line_.back() == '\r'))
            {
                // Not in the middle of a UTF-8 character (unless a whole piece is one).
                std::size_t cut = max();
                while (cut > 0 && (static_cast<unsigned char>(line_[cut]) & 0xC0) == 0x80)
                {
                    --cut;
                }
                if (cut == 0)
                {
                    cut = max();
                }
                std::string rest = line_.substr(cut);
                line_.resize(cut);
                emit();
                line_ = std::move(rest);
            }
        }
    }

    /// The stream closed: a last line without its end.
    void finish()
    {
        if (!line_.empty())
        {
            emit();
        }
    }

private:
    [[nodiscard]] std::size_t max() const { return options_.max_line > 0 ? options_.max_line : 1; }
    void emit()
    {
        if (options_.on_line)
        {
            options_.on_line(stream_, line_);
        }
        line_.clear();
    }

    Stream stream_;
    const ProcessOptions& options_;
    std::string line_;
};

} // namespace

#ifdef _WIN32

using detail::Handle;

Process::Process(const std::filesystem::path& executable, const std::vector<std::string>& arguments, ProcessOptions options) :
  options_(std::move(options))
{
    Handle outRead;
    Handle outWrite;
    Handle errRead;
    Handle errWrite;
    detail::make_pipe(outRead, outWrite);
    detail::make_pipe(errRead, errWrite);
    Handle in;      // the child's end: the null device or the read end of the input pipe
    Handle inWrite; // ours
    if (options_.input)
    {
        detail::make_input_pipe(in, inWrite);
    }
    else
    {
        in.h = detail::open_null_for_child();
    }
    Handle job(detail::make_kill_on_close_job());
    detail::StartFlags flags;
    flags.working_directory = options_.working_directory;
    flags.new_group = true;
    flags.only_std_handles = true;
    flags.environment = options_.environment;
    Handle process(detail::start(executable, arguments, in.h, outWrite.h, errWrite.h, job.h, flags));
    pid_ = GetProcessId(process.h);
    process_ = process.release();
    job_ = job.release();
    out_ = outRead.release();
    err_ = errRead.release();
    in_ = inWrite.release();
    try
    {
        trace::checkpoint("child.started", static_cast<unsigned>(pid_));
        reader_ = std::thread([this] { read_output(); });
    }
    catch (...)
    {
        // The destructor does not run: end the process and close what it would have.
        kill_tree();
        for (void* handle : {process_, job_, out_, err_, in_})
        {
            if (handle != nullptr)
            {
                CloseHandle(handle);
            }
        }
        throw;
    }
}

Process::~Process()
{
    if (abandon_dtor_wait_)
    {
        // Forced termination or reaping already failed/timed out: never re-enter a blocking wait.
        static_cast<void>(poll());
    }
    else
    {
        kill_tree();
    }
    finish_output(std::chrono::milliseconds(0));
    close_input();
    for (void* handle : {process_, job_})
    {
        if (handle != nullptr)
        {
            CloseHandle(handle);
        }
    }
}

bool Process::has_open_input() const noexcept { return in_ != nullptr; }

bool Process::write_input(std::string_view bytes)
{
    if (in_ == nullptr)
    {
        return false;
    }
    while (!bytes.empty())
    {
        DWORD written = 0;
        if (!WriteFile(in_, bytes.data(), static_cast<DWORD>(bytes.size()), &written, nullptr))
        {
            return false;
        }
        bytes.remove_prefix(written);
    }
    return true;
}

bool Process::close_input() noexcept
{
    if (in_ == nullptr)
    {
        return false;
    }
    CloseHandle(in_);
    in_ = nullptr;
    return true;
}

void Process::read_output()
{
    LineSplitter out(Stream::Output, options_);
    LineSplitter err(Stream::Error, options_);
    HANDLE pipes[2] = {out_, err_};
    LineSplitter* splitters[2] = {&out, &err};
    char buffer[4096];
    bool io_error = false;
    while (pipes[0] != nullptr || pipes[1] != nullptr)
    {
        {
            const std::lock_guard lock(mutex_);
            if (stop_reading_)
            {
                break;
            }
        }
        bool readAny = false;
        for (int i = 0; i < 2; ++i)
        {
            if (pipes[i] == nullptr)
            {
                continue;
            }
            DWORD available = 0;
            if (!PeekNamedPipe(pipes[i], nullptr, 0, nullptr, &available, nullptr))
            {
                if (GetLastError() != ERROR_BROKEN_PIPE)
                {
                    io_error = true;
                }
                splitters[i]->finish();
                CloseHandle(pipes[i]);
                pipes[i] = nullptr;
                continue;
            }
            if (available == 0)
            {
                continue;
            }
            DWORD got = 0;
            if (!ReadFile(pipes[i], buffer, available < sizeof(buffer) ? available : sizeof(buffer), &got, nullptr))
            {
                if (GetLastError() != ERROR_BROKEN_PIPE)
                {
                    io_error = true;
                }
                splitters[i]->finish();
                CloseHandle(pipes[i]);
                pipes[i] = nullptr;
                continue;
            }
            if (got == 0)
            {
                splitters[i]->finish();
                CloseHandle(pipes[i]);
                pipes[i] = nullptr;
                continue;
            }
            splitters[i]->append(buffer, got);
            readAny = true;
        }
        if (!readAny && (pipes[0] != nullptr || pipes[1] != nullptr))
        {
            std::unique_lock lock(mutex_);
            closed_.wait_for(lock, std::chrono::milliseconds(10), [this] { return stop_reading_; });
        }
    }
    const bool clean_eof = !io_error && pipes[0] == nullptr && pipes[1] == nullptr;
    for (int i = 0; i < 2; ++i)
    {
        if (pipes[i] != nullptr)
        {
            splitters[i]->finish();
            CloseHandle(pipes[i]);
        }
    }
    const std::lock_guard lock(mutex_);
    output_eof_clean_ = clean_eof && !stop_reading_;
    reader_done_ = true;
    closed_.notify_all();
}

std::optional<ExitStatus> Process::poll() { return wait_for(std::chrono::milliseconds(0)); }

std::optional<ExitStatus> Process::wait_for(std::chrono::milliseconds timeout)
{
    if (status_ || process_ == nullptr)
    {
        return status_;
    }
    const auto clamped = std::clamp<std::chrono::milliseconds::rep>(
        timeout.count(), 0, static_cast<std::chrono::milliseconds::rep>(INFINITE - 1));
    if (WaitForSingleObject(process_, static_cast<DWORD>(clamped)) != WAIT_OBJECT_0)
    {
        return std::nullopt;
    }
    DWORD code = 0;
    GetExitCodeProcess(process_, &code);
    status_ = ExitStatus{static_cast<int>(code), std::nullopt};
    trace::checkpoint("child.exited", pid_);
    trace::checkpoint("child.exit_code", code);
    return status_;
}

bool Process::request_stop() noexcept
{
    if (process_ == nullptr || poll())
    {
        return false;
    }
    trace::checkpoint("child.stop_requested", pid_);
    return GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, pid_) != 0;
}

ForceStopResult Process::request_force_stop() noexcept
{
    if (auto status = poll())
    {
        return ForceStopResult{ForceStopOutcome::AlreadyExited, status, 0};
    }
    if (process_ == nullptr)
    {
        abandon_dtor_wait_ = true;
        return ForceStopResult{ForceStopOutcome::Failed, std::nullopt, ERROR_INVALID_HANDLE};
    }
    trace::checkpoint("child.force_stop_requested", static_cast<unsigned>(pid_));
    force_stop_attempted_ = true;
    DWORD jobErr = 0;
    bool jobTerminated = false;
    if (job_ != nullptr)
    {
        if (TerminateJobObject(job_, static_cast<UINT>(kWindowsForceStopExitCode)) != 0)
        {
            jobTerminated = true;
        }
        else
        {
            jobErr = GetLastError();
        }
    }
    else
    {
        jobErr = ERROR_INVALID_HANDLE;
    }
    DWORD procErr = 0;
    bool procTerminated = false;
    if (TerminateProcess(process_, static_cast<UINT>(kWindowsForceStopExitCode)) != 0)
    {
        procTerminated = true;
    }
    else
    {
        procErr = GetLastError();
        // TerminateProcess returns ERROR_ACCESS_DENIED if TerminateJobObject already terminated it.
        if (procErr == ERROR_ACCESS_DENIED && jobTerminated)
        {
            procErr = 0;
        }
    }
    if (jobErr != 0)
    {
        abandon_dtor_wait_ = true;
        return ForceStopResult{ForceStopOutcome::Failed, poll(), static_cast<int>(jobErr)};
    }
    if (!jobTerminated && !procTerminated)
    {
        if (auto status = poll())
        {
            return ForceStopResult{ForceStopOutcome::AlreadyExited, status, 0};
        }
        abandon_dtor_wait_ = true;
        return ForceStopResult{ForceStopOutcome::Failed, std::nullopt, static_cast<int>(procErr)};
    }
    if (procErr != 0)
    {
        if (auto status = poll())
        {
            return ForceStopResult{ForceStopOutcome::Sent, status, 0};
        }
        abandon_dtor_wait_ = true;
        return ForceStopResult{ForceStopOutcome::Failed, std::nullopt, static_cast<int>(procErr)};
    }
    return ForceStopResult{ForceStopOutcome::Sent, std::nullopt, 0};
}

ForceStopResult Process::request_force_stop_descendants() noexcept
{
    if (job_ == nullptr)
    {
        abandon_dtor_wait_ = true;
        return ForceStopResult{ForceStopOutcome::Failed, status_, ERROR_INVALID_HANDLE};
    }
    if (check_descendants().state == DescendantsState::None)
    {
        return ForceStopResult{ForceStopOutcome::AlreadyExited, status_, 0};
    }
    trace::checkpoint("child.descendants_stop_requested", static_cast<unsigned>(pid_));
    force_stop_attempted_ = true;
    if (TerminateJobObject(job_, static_cast<UINT>(kWindowsForceStopExitCode)) != 0)
    {
        return ForceStopResult{ForceStopOutcome::Sent, status_, 0};
    }
    const DWORD err = GetLastError();
    abandon_dtor_wait_ = true;
    return ForceStopResult{ForceStopOutcome::Failed, status_, static_cast<int>(err)};
}

void Process::kill_tree() noexcept
{
    const ForceStopResult forced = request_force_stop();
    if (forced.outcome == ForceStopOutcome::AlreadyExited)
    {
        static_cast<void>(request_force_stop_descendants());
        return;
    }
    if (forced.outcome == ForceStopOutcome::Failed)
    {
        static_cast<void>(poll());
        return;
    }
    if (!wait_for(std::chrono::milliseconds(5000)))
    {
        abandon_dtor_wait_ = true;
    }
}

namespace {

/// `<system32>\conhost.exe`, or empty if Windows does not report its system directory.
std::wstring system_conhost_path()
{
    std::wstring directory(MAX_PATH, L'\0');
    for (;;)
    {
        const UINT length = GetSystemDirectoryW(directory.data(), static_cast<UINT>(directory.size()));
        if (length == 0)
        {
            return {};
        }
        if (length < directory.size())
        {
            directory.resize(length);
            if (!directory.empty() && directory.back() != L'\\')
            {
                directory.push_back(L'\\');
            }
            directory.append(L"conhost.exe");
            return directory;
        }
        if (length > 32768 || directory.size() >= 32768)
        {
            return {};
        }
        // GetSystemDirectoryW returns the required length including the terminating null.
        directory.resize(length > directory.size() ? static_cast<std::size_t>(length) : directory.size() * 2);
    }
}

struct ConhostPaths
{
    std::wstring win32;
    std::wstring native;
};

/// Converts a Win32 drive-letter path (`C:\...`) to its NT native device path
/// (`\Device\HarddiskVolumeX\...`), or empty if QueryDosDeviceW() cannot resolve it.
std::wstring native_device_path(std::wstring_view win32Path)
{
    if (win32Path.size() < 3 || win32Path[1] != L':' || win32Path[2] != L'\\')
    {
        return {};
    }
    const wchar_t drive[3] = {win32Path[0], L':', L'\0'};
    std::wstring buffer(MAX_PATH, L'\0');
    for (;;)
    {
        const DWORD length = QueryDosDeviceW(drive, buffer.data(), static_cast<DWORD>(buffer.size()));
        if (length > 0)
        {
            const std::size_t firstEnd = buffer.find(L'\0');
            if (firstEnd == std::wstring::npos || firstEnd == 0)
            {
                return {};
            }
            std::wstring device = buffer.substr(0, firstEnd);
            if (device.back() == L'\\')
            {
                device.pop_back();
            }
            device.append(win32Path.substr(2));
            return device;
        }
        if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || buffer.size() >= 32768)
        {
            return {};
        }
        buffer.resize(buffer.size() * 2);
    }
}

/// `<system32>\conhost.exe` in both Win32 and NT native device forms.
ConhostPaths system_conhost_paths()
{
    ConhostPaths paths;
    paths.win32 = system_conhost_path();
    if (!paths.win32.empty())
    {
        paths.native = native_device_path(paths.win32);
    }
    return paths;
}

/// Full image path of `handle` (Win32 when `flags == 0`, NT native when `flags == PROCESS_NAME_NATIVE`),
/// or empty if it cannot be queried.
std::wstring process_image_path(HANDLE handle, DWORD flags)
{
    std::wstring path(MAX_PATH, L'\0');
    for (;;)
    {
        DWORD size = static_cast<DWORD>(path.size());
        if (QueryFullProcessImageNameW(handle, flags, path.data(), &size) != 0)
        {
            path.resize(size);
            return path;
        }
        if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || path.size() >= 32768)
        {
            return {};
        }
        path.resize(path.size() * 2);
    }
}

bool equal_ignore_case(std::wstring_view a, std::wstring_view b)
{
    return !a.empty() && !b.empty() &&
           CompareStringOrdinal(a.data(), static_cast<int>(a.size()), b.data(), static_cast<int>(b.size()), TRUE) ==
               CSTR_EQUAL;
}

/// True if `handle` is Windows's own `<system32>\conhost.exe`. Falls back to the NT native path
/// when Win32 path lookup fails (e.g. ERROR_ACCESS_DENIED while the process is tearing down).
bool is_system_conhost(HANDLE handle, const ConhostPaths& expected)
{
    if (!expected.win32.empty())
    {
        const std::wstring win32 = process_image_path(handle, 0);
        if (!win32.empty())
        {
            return equal_ignore_case(win32, expected.win32);
        }
    }
    if (!expected.native.empty())
    {
        const std::wstring native = process_image_path(handle, PROCESS_NAME_NATIVE);
        if (!native.empty())
        {
            return equal_ignore_case(native, expected.native);
        }
    }
    return false;
}

/// True if `handle` has already exited. Combines WaitForSingleObject() (handles exit code 259 /
/// STILL_ACTIVE) with GetExitCodeProcess() (Windows updates ExitStatus before signaling EPROCESS
/// during teardown).
bool process_has_exited(HANDLE handle, bool hasSync)
{
    if (hasSync && WaitForSingleObject(handle, 0) == WAIT_OBJECT_0)
    {
        return true;
    }
    DWORD exitCode = 0;
    return GetExitCodeProcess(handle, &exitCode) != 0 && exitCode != STILL_ACTIVE;
}

} // namespace

DescendantsCheck Process::check_descendants() noexcept
{
    if (!poll())
    {
        return DescendantsCheck{DescendantsState::LeaderRunning, 0};
    }
    if (job_ == nullptr)
    {
        return DescendantsCheck{DescendantsState::Error, ERROR_INVALID_HANDLE};
    }
    try
    {
        // The IDs of the processes in the job, without the first one: the count of the job may still
        // hold the first process for a moment after its end, and QueryInformationJobObject() can
        // succeed (TRUE) with NumberOfAssignedProcesses > NumberOfProcessIdsInList while a terminated
        // process is still draining from the job. Only ERROR_MORE_DATA means the buffer was too small.
        static_assert(alignof(ULONG_PTR) >= alignof(JOBOBJECT_BASIC_PROCESS_ID_LIST));
        static_assert(offsetof(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList) % sizeof(ULONG_PTR) == 0);
        static_assert(sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) ==
                      offsetof(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList) + sizeof(ULONG_PTR));
        constexpr std::size_t kHeaderSlots = offsetof(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList) / sizeof(ULONG_PTR);
        constexpr std::size_t kInitialCapacity = 64;
        constexpr std::size_t kMaxCapacity = 4096;
        constexpr int kMaxRetries = 3;

        std::size_t capacity = kInitialCapacity;
        std::vector<ULONG_PTR> storage;
        JOBOBJECT_BASIC_PROCESS_ID_LIST header{};
        for (int attempt = 0;; ++attempt)
        {
            storage.assign(kHeaderSlots + capacity, 0);
            const DWORD bufferBytes = static_cast<DWORD>(storage.size() * sizeof(ULONG_PTR));
            const BOOL ok = QueryInformationJobObject(job_, JobObjectBasicProcessIdList, storage.data(), bufferBytes, nullptr);
            if (ok != 0)
            {
                std::memcpy(&header, storage.data(), sizeof(header));
                break;
            }
            const DWORD err = GetLastError();
            if (err != ERROR_MORE_DATA)
            {
                // Job query failed: never misclassify OS query errors as "no descendants".
                return DescendantsCheck{DescendantsState::Error, static_cast<int>(err)};
            }
            std::memcpy(&header, storage.data(), sizeof(header));
            if (attempt >= kMaxRetries || capacity >= kMaxCapacity)
            {
                // More processes than our cap can enumerate: others are running.
                return DescendantsCheck{DescendantsState::Running, 0};
            }
            const std::size_t assigned = static_cast<std::size_t>(header.NumberOfAssignedProcesses);
            const std::size_t needed = assigned < kMaxCapacity ? assigned + 8 : kMaxCapacity;
            capacity = std::min(std::max(capacity * 2, needed), kMaxCapacity);
        }

        ConhostPaths conhostPaths;
        bool conhostPathsChecked = false;
        const ULONG_PTR* ids = storage.data() + kHeaderSlots;
        const std::size_t count = std::min<std::size_t>(header.NumberOfProcessIdsInList, capacity);
        for (std::size_t i = 0; i < count; ++i)
        {
            if (ids[i] == static_cast<ULONG_PTR>(pid_))
            {
                continue;
            }
            bool hasSync = true;
            Handle other(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, static_cast<DWORD>(ids[i])));
            if (other.h == nullptr)
            {
                DWORD openErr = GetLastError();
                if (openErr == ERROR_ACCESS_DENIED)
                {
                    hasSync = false;
                    HANDLE fallback = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, static_cast<DWORD>(ids[i]));
                    if (fallback != nullptr && fallback != INVALID_HANDLE_VALUE)
                    {
                        other.h = fallback;
                    }
                    else
                    {
                        openErr = GetLastError();
                    }
                }
                if (other.h == nullptr)
                {
                    if (openErr == ERROR_INVALID_PARAMETER)
                    {
                        // Already exited before OpenProcess().
                        continue;
                    }
                    // Cannot inspect (e.g. access denied): report OS error rather than empty.
                    return DescendantsCheck{DescendantsState::Error, static_cast<int>(openErr)};
                }
            }
            // Guard against PID reuse between QueryInformationJobObject() and OpenProcess().
            BOOL inJob = FALSE;
            if (IsProcessInJob(other.h, job_, &inJob) != 0 && inJob == FALSE)
            {
                continue;
            }
            if (process_has_exited(other.h, hasSync))
            {
                continue;
            }
            if (!conhostPathsChecked)
            {
                conhostPaths = system_conhost_paths();
                conhostPathsChecked = true;
            }
            // Headless runs start console programs with CREATE_NO_WINDOW inside this job, causing
            // Windows to spawn <system32>\conhost.exe in the same job. It may outlive the participant
            // briefly during teardown; it is not a child started by the participant.
            if (is_system_conhost(other.h, conhostPaths))
            {
                continue;
            }
            // A process (including conhost.exe) that exits between the check above and
            // QueryFullProcessImageNameW() can fail image-path lookup; re-check whether it has exited
            // before reporting it as still running.
            if (process_has_exited(other.h, hasSync))
            {
                continue;
            }
            return DescendantsCheck{DescendantsState::Running, 0};
        }
        return DescendantsCheck{DescendantsState::None, 0};
    }
    catch (...)
    {
        return DescendantsCheck{DescendantsState::Error, ERROR_OUTOFMEMORY};
    }
}

#else // POSIX

#ifdef VEHICLE_SIL_ENABLE_PROCESS_TEST_HOOKS
namespace detail {

namespace {
std::atomic<PosixKillHook> g_posix_kill_hook{nullptr};
std::atomic<PosixPollHook> g_posix_poll_hook{nullptr};
} // namespace

ScopedPosixKillHook::ScopedPosixKillHook(PosixKillHook hook) noexcept :
  previous_(g_posix_kill_hook.exchange(hook, std::memory_order_acq_rel))
{
}

ScopedPosixKillHook::~ScopedPosixKillHook()
{
    g_posix_kill_hook.store(previous_, std::memory_order_release);
}

ScopedPosixPollHook::ScopedPosixPollHook(PosixPollHook hook) noexcept :
  previous_(g_posix_poll_hook.exchange(hook, std::memory_order_acq_rel))
{
}

ScopedPosixPollHook::~ScopedPosixPollHook()
{
    g_posix_poll_hook.store(previous_, std::memory_order_release);
}

} // namespace detail
#endif

namespace {

int posix_kill(pid_t pid, int sig) noexcept
{
#ifdef VEHICLE_SIL_ENABLE_PROCESS_TEST_HOOKS
    if (const auto hook = detail::g_posix_kill_hook.load(std::memory_order_acquire))
    {
        return hook(pid, sig);
    }
#endif
    return ::kill(pid, sig);
}

int posix_output_poll(pollfd* fds, nfds_t nfds, int timeout) noexcept
{
#ifdef VEHICLE_SIL_ENABLE_PROCESS_TEST_HOOKS
    if (const auto hook = detail::g_posix_poll_hook.load(std::memory_order_acquire))
    {
        return hook(fds, nfds, timeout);
    }
#endif
    return ::poll(fds, nfds, timeout);
}

} // namespace

Process::Process(const std::filesystem::path& executable, const std::vector<std::string>& arguments, ProcessOptions options) :
  options_(std::move(options))
{
    int outWrite = -1;
    int errWrite = -1;
    const auto close_all = [&] {
        for (int* fd : {&out_, &err_, &outWrite, &errWrite, &wake_read_, &wake_write_, &in_, &pidfd_})
        {
            if (*fd >= 0)
            {
                ::close(*fd);
                *fd = -1;
            }
        }
    };
    try
    {
        detail::make_pipe(out_, outWrite);
        detail::make_pipe(err_, errWrite);
        detail::make_pipe(wake_read_, wake_write_);
        int null = -1; // the child's standard input: the null device or the read end of the input pipe
        if (options_.input)
        {
            detail::make_pipe(null, in_);
        }
        else
        {
            null = ::open("/dev/null", O_RDONLY | O_CLOEXEC);
        }
        if (null < 0)
        {
            throw StartError(std::string("cannot open /dev/null: ") + std::strerror(errno), StartError::Cause::System);
        }
        detail::SpawnRequest request;
        request.in = null;
        request.out = outWrite;
        request.err = errWrite;
        request.working_directory = options_.working_directory;
        request.environment = options_.environment;
        request.own_group = true;
        request.end_with_caller = true;
        try
        {
            pid_ = detail::spawn(executable, arguments, request);
            pidfd_ = detail::open_pidfd(pid_);
        }
        catch (...)
        {
            ::close(null);
            throw;
        }
        ::close(null);
    }
    catch (...)
    {
        close_all();
        throw;
    }
    // Only the child holds the write ends now: the pipes close when it (and what it started)
    // has ended.
    ::close(outWrite);
    ::close(errWrite);
    try
    {
        trace::checkpoint("child.started", static_cast<unsigned>(pid_));
        reader_ = std::thread([this] { read_output(); });
    }
    catch (...)
    {
        // The destructor does not run: end the process and close what it would have.
        kill_tree();
        outWrite = -1;
        errWrite = -1;
        close_all();
        throw;
    }
}

Process::~Process()
{
    if (abandon_dtor_wait_)
    {
        // Forced termination or reaping already failed/timed out: never re-enter a blocking wait.
        static_cast<void>(poll());
    }
    else
    {
        kill_tree();
    }
    finish_output(std::chrono::milliseconds(0));
    close_input();
    close_pidfd();
    for (int fd : {wake_read_, wake_write_})
    {
        if (fd >= 0)
        {
            ::close(fd);
        }
    }
}

void Process::close_pidfd() noexcept
{
    if (pidfd_ >= 0)
    {
        ::close(pidfd_);
        pidfd_ = -1;
    }
}

bool Process::has_open_input() const noexcept { return in_ >= 0; }

bool Process::write_input(std::string_view bytes)
{
    if (in_ < 0)
    {
        return false;
    }
    while (!bytes.empty())
    {
        const ssize_t written = ::write(in_, bytes.data(), bytes.size());
        if (written < 0)
        {
            if (errno == EINTR)
            {
                continue;
            }
            return false;
        }
        bytes.remove_prefix(static_cast<std::size_t>(written));
    }
    return true;
}

bool Process::close_input() noexcept
{
    if (in_ < 0)
    {
        return false;
    }
    ::close(in_);
    in_ = -1;
    return true;
}

void Process::read_output()
{
    LineSplitter out(Stream::Output, options_);
    LineSplitter err(Stream::Error, options_);
    int fds[2] = {out_, err_};
    LineSplitter* splitters[2] = {&out, &err};
    char buffer[4096];
    bool io_error = false;
    bool woken = false;
    while (!woken && (fds[0] >= 0 || fds[1] >= 0))
    {
        pollfd waits[3] = {{fds[0], POLLIN, 0}, {fds[1], POLLIN, 0}, {wake_read_, POLLIN, 0}};
        if (posix_output_poll(waits, 3, -1) < 0)
        {
            if (errno == EINTR)
            {
                continue;
            }
            io_error = true;
            break;
        }
        for (int i = 0; i < 2; ++i)
        {
            if (fds[i] < 0 || waits[i].revents == 0)
            {
                continue;
            }
            if ((waits[i].revents & POLLNVAL) != 0)
            {
                io_error = true;
                splitters[i]->finish();
                ::close(fds[i]);
                fds[i] = -1;
                continue;
            }
            const ssize_t got = ::read(fds[i], buffer, sizeof(buffer));
            if (got > 0)
            {
                splitters[i]->append(buffer, static_cast<std::size_t>(got));
            }
            else if (got == 0)
            {
                splitters[i]->finish();
                ::close(fds[i]);
                fds[i] = -1;
            }
            else if (errno != EINTR && errno != EAGAIN)
            {
                io_error = true;
                splitters[i]->finish();
                ::close(fds[i]);
                fds[i] = -1;
            }
        }
        if ((waits[2].revents & (POLLERR | POLLNVAL)) != 0)
        {
            io_error = true;
            break;
        }
        woken = waits[2].revents != 0;
    }
    const bool clean_eof = !io_error && fds[0] < 0 && fds[1] < 0;
    for (int i = 0; i < 2; ++i)
    {
        if (fds[i] >= 0)
        {
            splitters[i]->finish();
            ::close(fds[i]);
        }
    }
    const std::lock_guard lock(mutex_);
    output_eof_clean_ = clean_eof && !stop_reading_;
    reader_done_ = true;
    closed_.notify_all();
}

std::optional<ExitStatus> Process::poll()
{
    if (status_ || pid_ <= 0)
    {
        return status_;
    }
    int status = 0;
    pid_t waited = 0;
    while ((waited = ::waitpid(pid_, &status, WNOHANG)) < 0 && errno == EINTR)
    {
    }
    if (waited == pid_)
    {
        status_ = detail::exit_status_of(status);
        if (status_)
        {
            trace::checkpoint("child.exited", static_cast<unsigned>(pid_));
            trace::checkpoint("child.exit_code", static_cast<unsigned>(status_->code));
            close_pidfd();
        }
    }
    else if (waited < 0)
    {
        status_ = ExitStatus{-1, std::nullopt}; // not our child any more (cannot happen here)
        close_pidfd();
    }
    return status_;
}

std::optional<ExitStatus> Process::wait_for(std::chrono::milliseconds timeout)
{
    const auto deadline = std::chrono::steady_clock::now() + std::max(timeout, std::chrono::milliseconds(0));
    while (true)
    {
        if (auto status = poll())
        {
            return status;
        }
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline)
        {
            return std::nullopt;
        }
        if (pidfd_ >= 0)
        {
            const auto left = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now);
            const int waitMs = static_cast<int>(
                std::clamp<std::chrono::milliseconds::rep>(left.count(), 1, std::numeric_limits<int>::max()));
            pollfd pfd{pidfd_, POLLIN, 0};
            const int rc = ::poll(&pfd, 1, waitMs);
            if ((rc < 0 && errno != EINTR) || (rc > 0 && (pfd.revents & POLLNVAL) != 0))
            {
                close_pidfd();
            }
            continue;
        }
        std::this_thread::sleep_for(
            std::min<std::chrono::steady_clock::duration>(std::chrono::milliseconds(5), deadline - now));
    }
}

bool Process::request_stop() noexcept
{
    if (pid_ <= 0 || poll())
    {
        return false;
    }
    trace::checkpoint("child.stop_requested", static_cast<unsigned>(pid_));
    return posix_kill(-pid_, SIGTERM) == 0;
}

ForceStopResult Process::request_force_stop() noexcept
{
    if (auto status = poll())
    {
        return ForceStopResult{ForceStopOutcome::AlreadyExited, status, 0};
    }
    if (pid_ <= 0)
    {
        abandon_dtor_wait_ = true;
        return ForceStopResult{ForceStopOutcome::Failed, std::nullopt, EINVAL};
    }
    trace::checkpoint("child.force_stop_requested", static_cast<unsigned>(pid_));
    force_stop_attempted_ = true;
    int groupErr = 0;
    bool groupKilled = false;
    // The group outlives its first process while others are in it (and its ID is not reused
    // while it is in use). Once it was seen empty, its ID may belong to another group.
    if (!group_gone_)
    {
        if (posix_kill(-pid_, SIGKILL) == 0)
        {
            groupKilled = true;
        }
        else
        {
            const int err = errno;
            if (err == ESRCH)
            {
                group_gone_ = true;
            }
            else
            {
                groupErr = err;
            }
        }
    }
    int pidErr = 0;
    bool pidKilled = false;
    if (posix_kill(pid_, SIGKILL) == 0)
    {
        pidKilled = true;
    }
    else
    {
        const int err = errno;
        if (err != ESRCH)
        {
            pidErr = err;
        }
    }
    if (pidErr != 0)
    {
        abandon_dtor_wait_ = true;
        return ForceStopResult{ForceStopOutcome::Failed, poll(), pidErr};
    }
    if (groupErr != 0)
    {
        abandon_dtor_wait_ = true;
        return ForceStopResult{ForceStopOutcome::Failed, poll(), groupErr};
    }
    if (pidKilled || groupKilled)
    {
        return ForceStopResult{ForceStopOutcome::Sent, std::nullopt, 0};
    }
    if (auto status = poll())
    {
        return ForceStopResult{ForceStopOutcome::AlreadyExited, status, 0};
    }
    abandon_dtor_wait_ = true;
    return ForceStopResult{ForceStopOutcome::Failed, std::nullopt, ESRCH};
}

ForceStopResult Process::request_force_stop_descendants() noexcept
{
    if (pid_ <= 0)
    {
        abandon_dtor_wait_ = true;
        return ForceStopResult{ForceStopOutcome::Failed, status_, EINVAL};
    }
    if (group_gone_)
    {
        return ForceStopResult{ForceStopOutcome::AlreadyExited, status_, 0};
    }
    trace::checkpoint("child.descendants_stop_requested", static_cast<unsigned>(pid_));
    force_stop_attempted_ = true;
    if (posix_kill(-pid_, SIGKILL) == 0)
    {
        return ForceStopResult{ForceStopOutcome::Sent, status_, 0};
    }
    const int err = errno;
    if (err == ESRCH)
    {
        group_gone_ = true;
        return ForceStopResult{ForceStopOutcome::AlreadyExited, status_, 0};
    }
    abandon_dtor_wait_ = true;
    return ForceStopResult{ForceStopOutcome::Failed, status_, err};
}

void Process::kill_tree() noexcept
{
    if (pid_ <= 0)
    {
        return;
    }
    const ForceStopResult forced = request_force_stop();
    if (forced.outcome == ForceStopOutcome::AlreadyExited)
    {
        static_cast<void>(request_force_stop_descendants());
        return;
    }
    if (forced.outcome == ForceStopOutcome::Failed)
    {
        // OS rejected termination (e.g. EPERM): never enter a blocking waitpid.
        static_cast<void>(poll());
        return;
    }
    // Bounded wait for the leader to be reaped (never indefinite waitpid(..., 0)).
    if (!wait_for(std::chrono::milliseconds(5000)))
    {
        abandon_dtor_wait_ = true;
    }
}

DescendantsCheck Process::check_descendants() noexcept
{
    // Before the first process is reaped, it is a member of its group itself.
    if (!poll())
    {
        return DescendantsCheck{DescendantsState::LeaderRunning, 0};
    }
    if (pid_ <= 0)
    {
        return DescendantsCheck{DescendantsState::Error, EINVAL};
    }
    if (group_gone_)
    {
        return DescendantsCheck{DescendantsState::None, 0};
    }
    int rc = 0;
    int err = 0;
    do
    {
        rc = posix_kill(-pid_, 0);
        err = rc == 0 ? 0 : errno;
    } while (rc < 0 && err == EINTR);
    if (rc == 0)
    {
        return DescendantsCheck{DescendantsState::Running, 0};
    }
    if (err == ESRCH)
    {
        group_gone_ = true;
        return DescendantsCheck{DescendantsState::None, 0};
    }
    // EPERM means the process group still exists (at least one process we lack permission
    // to signal); never misclassify non-ESRCH errors as "no remaining descendants".
    return DescendantsCheck{DescendantsState::Error, err};
}

#endif

bool Process::finish_output(std::chrono::milliseconds timeout)
{
    if (reader_.joinable())
    {
        std::unique_lock lock(mutex_);
        if (!closed_.wait_for(lock, timeout, [this] { return reader_done_; }))
        {
            // Commit cancellation before waking the reader. EOF can be ready in
            // the very same poll as the wake, or arrive during the final callback.
            stop_reading_ = true;
#ifdef _WIN32
            closed_.notify_all();
#else
            const char wake = 1;
            ssize_t ignored = ::write(wake_write_, &wake, 1);
            static_cast<void>(ignored);
#endif
        }
        lock.unlock();
        reader_.join();
    }
    return output_closed();
}

bool Process::output_closed() const noexcept
{
    const std::lock_guard lock(mutex_);
    return output_eof_clean_;
}

bool Process::output_failed() const noexcept
{
    const std::lock_guard lock(mutex_);
    return reader_done_ && !output_eof_clean_;
}

bool Process::others_running()
{
    const DescendantsState state = check_descendants().state;
    return state == DescendantsState::Running || state == DescendantsState::Error;
}

TreeReapResult Process::wait_tree_reaped(std::chrono::milliseconds timeout) noexcept
{
    const auto bounded = std::max(timeout, std::chrono::milliseconds(0));
    const bool positive_wait = bounded > std::chrono::milliseconds(0);
    const auto deadline = std::chrono::steady_clock::now() + bounded;
    const auto status = wait_for(bounded);
    if (!status)
    {
        if (force_stop_attempted_ && positive_wait)
        {
            abandon_dtor_wait_ = true;
        }
        return TreeReapResult{TreeReapStatus::LeaderStillRunning, std::nullopt, 0};
    }
    std::chrono::milliseconds sleepStep{1};
    constexpr std::chrono::milliseconds kMaxSleepStep{5};
    while (true)
    {
        const DescendantsCheck desc = check_descendants();
        switch (desc.state)
        {
        case DescendantsState::None:
            abandon_dtor_wait_ = false;
            return TreeReapResult{TreeReapStatus::Confirmed, status, 0};
        case DescendantsState::Error:
            if (force_stop_attempted_)
            {
                abandon_dtor_wait_ = true;
            }
            return TreeReapResult{TreeReapStatus::Error, status, desc.os_error};
        case DescendantsState::Running:
        {
            const auto now = std::chrono::steady_clock::now();
            if (now >= deadline)
            {
                if (force_stop_attempted_ && positive_wait)
                {
                    abandon_dtor_wait_ = true;
                }
                return TreeReapResult{TreeReapStatus::DescendantsRemaining, status, 0};
            }
            std::this_thread::sleep_for(
                std::min<std::chrono::steady_clock::duration>(sleepStep, deadline - now));
            sleepStep = std::min(sleepStep * 2, kMaxSleepStep);
            break;
        }
        case DescendantsState::LeaderRunning:
            if (force_stop_attempted_ && positive_wait)
            {
                abandon_dtor_wait_ = true;
            }
            return TreeReapResult{TreeReapStatus::LeaderStillRunning, std::nullopt, 0};
        }
    }
}

} // namespace vehicle_sil::process
