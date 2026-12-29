// SPDX-License-Identifier: MIT
//
// vehicle_sil_launch: puts ECU executables made by different people into one simulation.
//   check <file>   compares the simulation configuration with what each ecu_main executable
//                  reports about itself (--describe) and lists every error and warning.
//   run <file>     checks the same way; if the check passes, starts the registry, the controller
//                  and every participant, watches the simulation to its end, ends every
//                  participant and reports how each ended; with --stdin-commands stopped by
//                  commands on stdin.
//   serve <file>   stays for one configuration file and runs one run after the other (with --once:
//                  one run), each when a run command on stdin asks for it, its events between
//                  run_start and its result with its run ID; ends with the end of stdin, a signal,
//                  or a run that left it unclean.
//   test <file>    runs every scenario of a list with the file, once for each of its variants,
//                  one run after the other, and reports all of them as one table.
//   connections <file>  where each network of the file can be connected on this computer: the
//                  lists of the networks' bridges.
//   version        its version (--json: also the formats it writes and what it can do).
// The file format: docs/simulation-config.md; the rules and the output of check: docs/simulation-check.md;
// the run: docs/simulation-run.md; the events: docs/simulation-events.md.
//
// The threads of run: main (the check, the run, the launcher's events, the result); one reader per
// participant (its lines); with --stdin-commands, the reader of stdin (the command events, stop
// requests, the time commands: it hands each to the controller's time gate itself, through
// runner::TimeCommands, waiting only for that object's and the gate's mutexes); under serve /
// serve --once, the writer of the events (the only thread that waits for their reader) and their
// watch (a reader that does not read; says on stderr that the stream closed). SIL Kit's threads
// run the
// controller's steps (the gate holds them). They meet in the event stream (a queue: no thread
// that makes an event waits; events.hpp says what holds), in TimeCommands and in the stop
// requests (atomics, as the signal handler). On normal exit main stops and joins the stdin reader
// (POSIX) and the event stream's threads, detaching only a thread still blocked past its shutdown
// limit. With --control (a build with the control
// server), gRPC's threads serve the clients: their time operations go through the same
// TimeCommands (source "control_server"), a Stop is a stop request like {"command":"stop"}, and
// their writes and reads go to the run's hub; the run (launch::run_file()) makes the server from
// the request and ends it after the simulation, before main writes the result; main lets go of
// what is left of it after the result.
//
// The threads of serve: the same, for the life of the launcher instead of one run: main runs one run
// after the other (launch::Serve::run(): only main ever calls run_file()), the reader of stdin
// installs each run and hands the commands to the current run (launch::Serve::command()), the
// events' two threads write the one stream, whose windows give each run's lines its run ID. The
// signal handler asks the launcher's end and, through a pointer that main takes back after each
// run, the current run's stop requests (launch::LauncherEnd; serve.hpp says why no request is lost).
#include "can_log_cli.hpp"
#include "cli_request.hpp"
#include "cli_spec.hpp"

#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/cli/console.hpp"
#include "vehicle_sil/cli/utf8.hpp"
#include "vehicle_sil/launch/checked.hpp"
#include "vehicle_sil/launch/command_input.hpp"
#include "vehicle_sil/launch/connections.hpp"
#include "vehicle_sil/launch/control_metrics_format.hpp"
#include "vehicle_sil/launch/error_result.hpp"
#include "vehicle_sil/launch/events.hpp"
#include "vehicle_sil/launch/init.hpp"
#include "vehicle_sil/launch/monitor.hpp"
#include "vehicle_sil/launch/probe.hpp"
#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/launch/serve.hpp"
#include "vehicle_sil/launch/test.hpp"
#include "vehicle_sil/process/child_process.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/runner/stop_requests.hpp"
#include "vehicle_sil/trace/trace.hpp"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <shellapi.h>
#include <fcntl.h>
#include <io.h>
#else
#include <fcntl.h>
#include <poll.h>
#include <unistd.h>
#endif

namespace {

using namespace vehicle_sil;
using launch_cli::CommandScan;
using launch_cli::CommandSpec;
using launch_cli::RequestFileError;
using launch_cli::Subcommand;

#ifdef VEHICLE_SIL_LAUNCH_CONTROL_SERVER
constexpr bool kControlServerEnabled = true;
#else
constexpr bool kControlServerEnabled = false;
#endif

/// Writes `text` with "\n" line ends on every system (also on Windows, for the report for people
/// as for the JSON: the same bytes everywhere; a Windows console shows it as UTF-8). false if it
/// could not be written (a closed standard output, a full disk).
bool write_stdout(const std::string& text)
{
#ifdef _WIN32
    std::fflush(stdout);
    if (cli::write_console(GetStdHandle(STD_OUTPUT_HANDLE), text))
    {
        return true;
    }
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    const bool written = std::fwrite(text.data(), 1, text.size(), stdout) == text.size();
    return std::fflush(stdout) == 0 && written;
}

struct StdinReader
{
    std::atomic<bool> started{false};
    std::atomic<bool> stop_requested{false};
    std::mutex mutex;
    std::condition_variable changed;
    bool done = false;
    std::thread thread;
#ifndef _WIN32
    int wake_read_fd = -1;
    int wake_write_fd = -1;
#endif
};

/// What the threads of run share that must outlive main() (on normal exit the threads are stopped
/// and joined, and only left detached if a stalled stream or open Windows stdin blocks past the
/// shutdown limit). Made once, never destroyed.
struct Shared
{
    /// One line at a time on stderr. A thread other than main may hold it for as long as stderr
    /// takes (a reader that reads neither the events nor stderr): main never waits for it
    /// without a limit.
    std::timed_mutex stderr_mutex;
    /// The result has been written: the other threads write nothing more (the events stop by
    /// themselves after their result).
    std::atomic<bool> finished{false};
    launch::EventStream* events = nullptr;
    /// The controls of the run (run), on g_stops: the reader of stdin hands the time commands to
    /// the run through them, a control server its time operations.
    runner::RunControls* controls = nullptr;
    /// For `run` (not `serve`): the lines about refused commands of standard input that are not
    /// written yet (write_stdin_notes()). They are decided under the time commands' mutex, where
    /// nothing may wait for stderr, so they are kept here and written outside it.
    std::mutex stdin_notes_mutex;
    std::vector<std::string> stdin_notes;
    StdinReader stdin_reader;
};

Shared& shared()
{
    static Shared* const instance = new Shared;
    return *instance;
}

/// Writes one line of UTF-8 text to stderr: on a Windows console as UTF-16 (whatever its code
/// page), elsewhere as the bytes with "\n". The caller holds stderr_mutex.
void write_stderr_line_locked(std::string_view line)
{
#ifdef _WIN32
    if (cli::write_console(GetStdHandle(STD_ERROR_HANDLE), std::string(line) + "\n"))
    {
        return;
    }
    std::fflush(stderr);
    _setmode(_fileno(stderr), _O_BINARY);
#endif
    std::fwrite(line.data(), 1, line.size(), stderr);
    std::fputc('\n', stderr);
    std::fflush(stderr);
}

/// How long main waits for stderr when another thread is writing to it.
constexpr std::chrono::seconds kStderrWait{2};

/// One line on stderr from a thread other than main, without the C library's stream: a write
/// that waits (stderr is not read: a full pipe) then holds no lock of the stream, for which
/// exit() on the main thread could wait when it puts the streams in order. The caller holds
/// stderr_mutex.
void write_stderr_line_directly(std::string_view line)
{
    std::string data(line);
    data += '\n';
#ifdef _WIN32
    const HANDLE err = GetStdHandle(STD_ERROR_HANDLE);
    if (cli::write_console(err, data) || err == nullptr || err == INVALID_HANDLE_VALUE)
    {
        return;
    }
    for (std::size_t done = 0; done < data.size();)
    {
        DWORD written = 0;
        if (!WriteFile(err, data.data() + done, static_cast<DWORD>(data.size() - done), &written, nullptr))
        {
            return;
        }
        if (written == 0)
        {
            Sleep(20);
        }
        done += written;
    }
#else
    for (std::size_t done = 0; done < data.size();)
    {
        const ssize_t written = ::write(STDERR_FILENO, data.data() + done, data.size() - done);
        if (written >= 0)
        {
            done += static_cast<std::size_t>(written);
        }
        else if (errno == EAGAIN || errno == EWOULDBLOCK)
        {
            pollfd wait{STDERR_FILENO, POLLOUT, 0};
            static_cast<void>(::poll(&wait, 1, 100));
        }
        else if (errno != EINTR)
        {
            return;
        }
    }
#endif
}

/// write_stderr_line_locked(), one line at a time. From main: the line is left out if another
/// thread has been in a write to stderr for kStderrWait (stderr is not read).
void write_stderr_line(std::string_view line)
{
    const std::unique_lock lock(shared().stderr_mutex, kStderrWait);
    if (lock.owns_lock())
    {
        write_stderr_line_locked(line);
    }
}

/// A line on stderr from a thread other than main(): nothing once the result has been written
/// (main() may be ending the process). May wait for as long as stderr takes; main waits neither
/// for stderr_mutex without a limit nor, when the process ends, for anything this holds.
void note_from_thread(std::string_view line)
{
    const std::lock_guard lock(shared().stderr_mutex);
    if (!shared().finished.load())
    {
        write_stderr_line_directly(line);
    }
}

/// The other threads write nothing more (the result has been written, or the launcher is ending).
/// If the event stream closed before its result, waits up to kStderrWait for on_events_closed() to
/// finish writing its stderr line before suppressing further thread notes; then waits up to
/// kStderrWait for any other thread already writing to stderr.
void finish_threads()
{
    if (shared().finished.load())
    {
        return;
    }
    const bool on_closed_done =
        shared().events == nullptr || shared().events->wait_on_closed(kStderrWait);
    shared().finished.store(true);
    if (on_closed_done)
    {
        const std::unique_lock lock(shared().stderr_mutex, kStderrWait);
    }
}

/// Ends the process with `code` now, when the result has been written: without the destructors of
/// static objects and without unloading SIL Kit, which a thread of the run still uses
/// (OutcomeClose::not_closed_ms). Nothing else is left to flush: the result and every line on
/// stderr are flushed where they are written, the events by their own thread before the result
/// counts as written; only the profiling trace, which waits for the process's end, is written here.
[[noreturn]] void end_process_at_once(int code)
{
    finish_threads();
    // The profiling trace, if one is taken (docs/internals/trace.md): atexit does not run. Silent:
    // nothing may read stderr any more.
    static_cast<void>(vehicle_sil::trace::flush(vehicle_sil::trace::Errors::Silent));
#ifdef _WIN32
    TerminateProcess(GetCurrentProcess(), static_cast<UINT>(code));
#endif
    std::_Exit(code);
}

/// A line on stderr from main() when stderr may not be read any more (the reader of the events
/// has stopped reading, and stderr may go to the same place): written by a thread of its own, for
/// which main waits kStderrWait at most.
void write_stderr_line_without_waiting(std::string line)
{
    struct Done
    {
        std::mutex mutex;
        std::condition_variable changed;
        bool done = false;
    };
    const auto done = std::make_shared<Done>();
    std::thread writer;
    try
    {
        writer = std::thread([done, line = std::move(line)] {
            {
                const std::lock_guard lock(shared().stderr_mutex);
                write_stderr_line_directly(line);
            }
            const std::lock_guard lock(done->mutex);
            done->done = true;
            done->changed.notify_all();
        });
    }
    catch (...)
    {
        return;
    }
    bool finished = false;
    {
        std::unique_lock lock(done->mutex);
        finished = done->changed.wait_for(lock, kStderrWait, [&done] { return done->done; });
    }
    finished ? writer.join() : writer.detach();
}

// --- interrupts and stop requests (run) ---

/// The stop requests of the process (run: those of the run's controls; test:
/// launch::RunLent::stops). The source of a request: a
/// signal (POSIX), a console event + 1 (Windows), or one of runner::stop_source.
constinit runner::StopRequests g_stops;
/// The launcher's end, which the signal/console handlers ask (it passes the request on to the
/// published run's stop requests: g_stops for run and test, active run's stops for serve).
constinit launch::LauncherEnd g_end;
std::atomic<launch::Serve*> g_serve{nullptr};
using runner::stop_source::kEndOfInput;
using runner::stop_source::kOutputClosed;
using runner::stop_source::kStopCommand;

#ifdef _WIN32
std::atomic<HANDLE> g_exiting_event{nullptr};

void signal_exiting() noexcept
{
    if (HANDLE exiting = g_exiting_event.load(std::memory_order_acquire); exiting != nullptr)
    {
        SetEvent(exiting);
    }
}

BOOL WINAPI on_console_event(DWORD event)
{
    if (event != CTRL_C_EVENT && event != CTRL_BREAK_EVENT && event != CTRL_CLOSE_EVENT)
    {
        return FALSE;
    }
    // Closing the console is not followed by a second request: it skips the waits at once.
    const int level = event == CTRL_CLOSE_EVENT ? runner::stop_level::kForce : runner::stop_level::kGraceful;
    g_end.request(static_cast<int>(event) + 1, level);
    if (event == CTRL_CLOSE_EVENT)
    {
        // Windows ends the process when this returns: give the run time to end the participants
        // (the job objects end them anyway when the process is gone), waking as soon as main() exits.
        if (HANDLE exiting = g_exiting_event.load(std::memory_order_acquire); exiting != nullptr)
        {
            WaitForSingleObject(exiting, 4000);
        }
        else
        {
            Sleep(4000);
        }
    }
    return TRUE;
}

/// The name of a stop request's source (a console event's code + 1, or one of runner::stop_source).
std::string source_name(int first)
{
    if (first < 0)
    {
        return runner::stop_source_name(first);
    }
    switch (first - 1)
    {
    case CTRL_C_EVENT: return "Ctrl+C";
    case CTRL_BREAK_EVENT: return "Ctrl+Break";
    case CTRL_CLOSE_EVENT: return "console closed";
    default: return "interrupt";
    }
}

void watch_interrupts()
{
    if (g_exiting_event.load(std::memory_order_acquire) == nullptr)
    {
        HANDLE exiting = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        HANDLE expected = nullptr;
        if (exiting != nullptr && !g_exiting_event.compare_exchange_strong(expected, exiting, std::memory_order_acq_rel))
        {
            CloseHandle(exiting);
        }
    }
    SetConsoleCtrlHandler(on_console_event, TRUE);
}

/// A broken pipe is an error of the write, not a signal, on Windows.
void ignore_broken_pipes() {}
#else
void signal_exiting() noexcept {}
/// Only launch::LauncherEnd::request(): lock-free atomics, nothing else (async-signal-safe).
extern "C" void on_signal(int signal)
{
    g_end.request(signal);
}

/// The name of a stop request's source (a signal's number, or one of runner::stop_source).
std::string source_name(int first)
{
    return first < 0 ? runner::stop_source_name(first) : process::signal_name(first);
}

void watch_interrupts()
{
    struct sigaction action{};
    action.sa_handler = on_signal;
    action.sa_flags = SA_RESTART; // a write of the result is not cut short by a second Ctrl+C
    sigemptyset(&action.sa_mask);
    for (const int sig : {SIGINT, SIGTERM, SIGHUP})
    {
        // A signal ignored by whoever started the launcher (nohup: SIGHUP) stays ignored.
        struct sigaction inherited{};
        if (sigaction(sig, nullptr, &inherited) == 0 && inherited.sa_handler == SIG_IGN)
        {
            continue;
        }
        sigaction(sig, &action, nullptr);
    }
}

/// A reader of stdout or stderr that went away (a pipe into head, a GUI that died) must not end
/// the launcher before it has ended the participants: the write fails instead.
void ignore_broken_pipes()
{
    struct sigaction ignore{};
    ignore.sa_handler = SIG_IGN;
    sigemptyset(&ignore.sa_mask);
    sigaction(SIGPIPE, &ignore, nullptr);
}
#endif

std::string interrupt_name() { return source_name(g_stops.first()); }

// --- the events (serve) ---

#ifdef _WIN32
HANDLE g_events_handle = INVALID_HANDLE_VALUE;
#else
int g_events_fd = -1;
int g_events_wake_read_fd = -1;
int g_events_wake_write_fd = -1;
std::atomic<bool> g_events_stop{false};

/// Creates a non-inheritable self-pipe at descriptors >= 3 so closed 0/1/2 are never reused.
bool make_wake_pipe(int& read_fd, int& write_fd) noexcept
{
    int fds[2] = {-1, -1};
#ifdef __linux__
    if (::pipe2(fds, O_CLOEXEC) != 0)
    {
        return false;
    }
#else
    if (::pipe(fds) != 0)
    {
        return false;
    }
    ::fcntl(fds[0], F_SETFD, FD_CLOEXEC);
    ::fcntl(fds[1], F_SETFD, FD_CLOEXEC);
#endif
    const auto above_std = [](int fd) noexcept {
        if (fd < 0 || fd >= 3)
        {
            return fd;
        }
        const int moved = ::fcntl(fd, F_DUPFD_CLOEXEC, 3);
        ::close(fd);
        return moved;
    };
    fds[0] = above_std(fds[0]);
    fds[1] = above_std(fds[1]);
    if (fds[0] < 0 || fds[1] < 0)
    {
        if (fds[0] >= 0)
        {
            ::close(fds[0]);
        }
        if (fds[1] >= 0)
        {
            ::close(fds[1]);
        }
        return false;
    }
    read_fd = fds[0];
    write_fd = fds[1];
    return true;
}
#endif

void cancel_events_write() noexcept
{
#ifdef _WIN32
    if (g_events_handle != INVALID_HANDLE_VALUE)
    {
        CancelIoEx(g_events_handle, nullptr);
    }
#else
    if (!g_events_stop.exchange(true) && g_events_wake_write_fd >= 0)
    {
        const char wake = 1;
        while (::write(g_events_wake_write_fd, &wake, 1) < 0 && errno == EINTR)
        {
        }
    }
#endif
}

/// Takes the standard output for the events alone: the events go to a copy of it, and the
/// process's standard output becomes its standard error, so that nothing else (a library that
/// prints) can write into the lines of the events. false if there is no standard output.
bool take_stdout_for_events()
{
#ifdef _WIN32
    const HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    if (out == nullptr || out == INVALID_HANDLE_VALUE ||
        !DuplicateHandle(GetCurrentProcess(), out, GetCurrentProcess(), &g_events_handle, 0, FALSE, DUPLICATE_SAME_ACCESS))
    {
        g_events_handle = INVALID_HANDLE_VALUE;
        return false;
    }
    std::fflush(stdout);
    SetStdHandle(STD_OUTPUT_HANDLE, GetStdHandle(STD_ERROR_HANDLE));
    if (_fileno(stdout) >= 0 && _fileno(stderr) >= 0)
    {
        _dup2(_fileno(stderr), _fileno(stdout));
    }
    return true;
#else
    std::fflush(stdout);
    g_events_fd = ::fcntl(STDOUT_FILENO, F_DUPFD_CLOEXEC, 3); // -1 if stdout is closed
    if (g_events_fd < 0)
    {
        return false;
    }
    static_cast<void>(make_wake_pipe(g_events_wake_read_fd, g_events_wake_write_fd));
    if (::dup2(STDERR_FILENO, STDOUT_FILENO) < 0)
    {
        const int null = ::open("/dev/null", O_WRONLY | O_CLOEXEC);
        if (null >= 0)
        {
            ::dup2(null, STDOUT_FILENO);
            ::close(null);
        }
    }
    return true;
#endif
}

/// Writes the beginning of `bytes` to the events' output, for the writer thread of the events
/// (launch::EventStream::Write). It blocks while the reader does not read (the stream's watch
/// sees that); an output that does not block and is full is not a closed one: it waits a moment
/// and writes nothing.
launch::EventWrite write_events(std::string_view bytes)
{
    launch::EventWrite out;
#ifdef _WIN32
    DWORD mode = 0;
    if (GetConsoleMode(g_events_handle, &mode))
    {
        // All of it: a console takes UTF-16, and the pieces end between characters.
        static_cast<void>(cli::write_console(g_events_handle, bytes));
        out.bytes = bytes.size();
        return out;
    }
    DWORD written = 0;
    if (!WriteFile(g_events_handle, bytes.data(), static_cast<DWORD>(bytes.size()), &written, nullptr))
    {
        const DWORD error = GetLastError();
        out.failed = true;
        out.error = error == ERROR_BROKEN_PIPE || error == ERROR_NO_DATA
                        ? "the standard output is closed: has their reader gone?"
                        : error == ERROR_OPERATION_ABORTED ? "the write was stopped"
                                                           : "the standard output cannot be written: Windows error " + std::to_string(error);
        return out;
    }
    if (written == 0)
    {
        Sleep(20); // a pipe in no-wait mode that is full
    }
    out.bytes = written;
    return out;
#else
    if (g_events_stop.load())
    {
        out.failed = true;
        out.error = "the write was stopped";
        return out;
    }
    const int flags = ::fcntl(g_events_fd, F_GETFL);
    if (flags >= 0 && (flags & O_NONBLOCK) == 0 && g_events_wake_read_fd >= 0)
    {
        pollfd waits[2] = {{g_events_fd, POLLOUT, 0}, {g_events_wake_read_fd, POLLIN, 0}};
        const int rc = ::poll(waits, 2, -1);
        if (rc < 0)
        {
            if (errno == EINTR)
            {
                return out;
            }
            out.failed = true;
            out.error = std::string("the standard output cannot be written: ") + std::strerror(errno);
            return out;
        }
        if (waits[1].revents != 0 || g_events_stop.load())
        {
            out.failed = true;
            out.error = "the write was stopped";
            return out;
        }
    }
    const ssize_t written = ::write(g_events_fd, bytes.data(), bytes.size());
    if (written >= 0)
    {
        out.bytes = static_cast<std::size_t>(written);
        return out;
    }
    const int error = errno;
    if (error == EAGAIN || error == EWOULDBLOCK)
    {
        // O_NONBLOCK is set on the output (by whoever shares it): until there is room.
        if (g_events_wake_read_fd >= 0)
        {
            pollfd waits[2] = {{g_events_fd, POLLOUT, 0}, {g_events_wake_read_fd, POLLIN, 0}};
            static_cast<void>(::poll(waits, 2, 100));
        }
        else
        {
            pollfd wait{g_events_fd, POLLOUT, 0};
            static_cast<void>(::poll(&wait, 1, 100));
        }
        if (g_events_stop.load())
        {
            out.failed = true;
            out.error = "the write was stopped";
        }
        return out;
    }
    if (error == EINTR)
    {
        return out;
    }
    out.failed = true;
    out.error = error == EPIPE ? std::string("the standard output is closed: has their reader gone?")
                               : std::string("the standard output cannot be written: ") + std::strerror(error);
    return out;
#endif
}

/// The stream of the events has closed before the result (launch::EventStream::OnClosed, on the
/// stream's watch thread): a stop request (unless one came before), and the one line on stderr
/// that says why.
void on_events_closed(const std::string& reason)
{
    // serve: the launcher ends; the current run, if any, is stopped once.
    if (launch::Serve* const serve = g_serve.load())
    {
        serve->output_closed();
    }
    else
    {
        g_end.mark(kOutputClosed);
    }
    cancel_events_write();
    note_from_thread("vehicle_sil_launch: cannot write the events (" + reason + "): the launcher ends");
}

/// Starts the events: hello with the arguments as given and the launcher's `instance`.
/// Null if there is no standard output.
launch::EventStream* start_events(const std::string& file, const std::vector<std::string>& arguments,
                                  const std::string& instance)
{
    if (!take_stdout_for_events())
    {
        return nullptr;
    }
    launch::EventStreamOptions options;
    options.stall_timeout = launch_cli::events_stall_timeout(arguments);
    shared().events = new launch::EventStream(write_events, on_events_closed, options);
#ifdef _WIN32
    const long pid = static_cast<long>(GetCurrentProcessId());
#else
    const long pid = static_cast<long>(::getpid());
#endif
    // Checking pinned XL channels in a run request is independent of the Control Server.
    if constexpr (kControlServerEnabled)
    {
        constexpr std::string_view features[]{"gui-operator-v1", "expect-xl-v1"};
        shared().events->hello(pid, file, arguments, instance, features);
    }
    else
    {
        constexpr std::string_view features[]{"expect-xl-v1"};
        shared().events->hello(pid, file, arguments, instance, features);
    }
    return shared().events;
}

// --- the commands on standard input (run --stdin-commands) ---

/// At most this many lines wait in Shared::stdin_notes (more are left out: nobody reads stderr).
constexpr std::size_t kMaxStdinNotes = 1024;

std::string stdin_ignored_line(const runner::Command& command)
{
    return "vehicle_sil_launch: a line of the standard input was ignored: " + command.message;
}

/// For `run` (not `serve`): a line of standard input that was not accepted, as a line on stderr.
/// From the thread that reads standard input, outside every mutex of the run.
void note_stdin_ignored(const runner::Command& command)
{
    note_from_thread(stdin_ignored_line(command));
}

/// note_stdin_ignored() for where nothing may wait (under the time commands' mutex): the line is
/// kept for write_stdin_notes().
void keep_stdin_note(const runner::Command& command)
{
    const std::lock_guard lock(shared().stdin_notes_mutex);
    if (shared().stdin_notes.size() < kMaxStdinNotes)
    {
        shared().stdin_notes.push_back(stdin_ignored_line(command));
    }
}

/// Writes the lines keep_stdin_note() kept, outside the time commands' mutex: `from_main` as
/// write_stderr_line() (main does not wait for stderr without a limit), else as
/// note_from_thread(). The lines of one call keep their order.
void write_stdin_notes(bool from_main)
{
    std::vector<std::string> lines;
    {
        const std::lock_guard lock(shared().stdin_notes_mutex);
        lines.swap(shared().stdin_notes);
    }
    for (const std::string& line : lines)
    {
        from_main ? write_stderr_line(line) : note_from_thread(line);
    }
}

/// Reads standard input to EOF into `input` (shared by run --stdin-commands and serve).
/// Returns true when standard input reached EOF (or failed to read), false when stopped by
/// request_stdin_stop() during process shutdown.
bool read_stdin_to_end(launch::CommandInput& input)
{
    StdinReader& reader = shared().stdin_reader;
    char buffer[4096];
    while (!reader.stop_requested.load())
    {
#ifdef _WIN32
        const HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
        DWORD got = 0;
        SetLastError(ERROR_SUCCESS);
        if (in == nullptr || in == INVALID_HANDLE_VALUE)
        {
            input.finish();
            return true;
        }
        const BOOL ok = ReadFile(in, buffer, sizeof(buffer), &got, nullptr);
        if (reader.stop_requested.load())
        {
            return false;
        }
        if (!ok || got == 0)
        {
            // A console's read that Ctrl+C or Ctrl+Break interrupted is no end of input (the
            // console event is the stop request).
            DWORD mode = 0;
            if (GetLastError() == ERROR_OPERATION_ABORTED && GetConsoleMode(in, &mode))
            {
                Sleep(20);
                continue;
            }
            input.finish();
            return true;
        }
#else
        if (reader.wake_read_fd >= 0)
        {
            pollfd fds[2] = {{STDIN_FILENO, POLLIN, 0}, {reader.wake_read_fd, POLLIN, 0}};
            const int rc = ::poll(fds, 2, -1);
            if (rc < 0)
            {
                if (errno == EINTR)
                {
                    continue;
                }
                input.finish();
                return true;
            }
            if (fds[1].revents != 0 || reader.stop_requested.load())
            {
                return false;
            }
        }
        else
        {
            pollfd fd{STDIN_FILENO, POLLIN, 0};
            const int rc = ::poll(&fd, 1, 50);
            if (rc < 0)
            {
                if (errno == EINTR)
                {
                    continue;
                }
                input.finish();
                return true;
            }
            if (reader.stop_requested.load())
            {
                return false;
            }
            if (rc == 0)
            {
                continue;
            }
        }
        const ssize_t got = ::read(STDIN_FILENO, buffer, sizeof(buffer));
        if (got < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK))
        {
            continue;
        }
        if (got <= 0)
        {
            input.finish();
            return true;
        }
#endif
        input.append(std::string_view(buffer, static_cast<std::size_t>(got)));
    }
    return false;
}

template <class Fn>
void start_stdin_thread(Fn fn)
{
    StdinReader& reader = shared().stdin_reader;
    // Once: a second reader would take lines of the same standard input.
    if (reader.started.exchange(true))
    {
        return;
    }
#ifndef _WIN32
    static_cast<void>(make_wake_pipe(reader.wake_read_fd, reader.wake_write_fd));
#endif
    reader.thread = std::thread([fn = std::move(fn)]() mutable {
        struct DoneGuard
        {
            StdinReader& r;
            ~DoneGuard()
            {
                const std::lock_guard lock(r.mutex);
                r.done = true;
                r.changed.notify_all();
            }
        } guard{shared().stdin_reader};
        fn();
    });
}

void request_stdin_stop() noexcept
{
    StdinReader& reader = shared().stdin_reader;
    if (!reader.started.load() || reader.stop_requested.exchange(true))
    {
        return;
    }
#ifndef _WIN32
    if (reader.wake_write_fd >= 0)
    {
        const char wake = 1;
        while (::write(reader.wake_write_fd, &wake, 1) < 0 && errno == EINTR)
        {
        }
    }
#endif
}

void join_stdin_reader()
{
    StdinReader& reader = shared().stdin_reader;
    if (!reader.thread.joinable())
    {
#ifndef _WIN32
        for (int* fd : {&reader.wake_read_fd, &reader.wake_write_fd})
        {
            if (*fd >= 0)
            {
                ::close(*fd);
                *fd = -1;
            }
        }
#endif
        return;
    }
    request_stdin_stop();
    bool finished = false;
    {
        std::unique_lock lock(reader.mutex);
#ifdef _WIN32
        finished = reader.done;
#else
        finished = reader.changed.wait_for(lock, kStderrWait, [&reader] { return reader.done; });
#endif
    }
    if (finished)
    {
        reader.thread.join();
#ifndef _WIN32
        for (int* fd : {&reader.wake_read_fd, &reader.wake_write_fd})
        {
            if (*fd >= 0)
            {
                ::close(*fd);
                *fd = -1;
            }
        }
#endif
    }
    else
    {
        reader.thread.detach();
    }
}

void close_events_output() noexcept
{
#ifdef _WIN32
    if (g_events_handle != INVALID_HANDLE_VALUE)
    {
        CloseHandle(g_events_handle);
        g_events_handle = INVALID_HANDLE_VALUE;
    }
#else
    for (int* fd : {&g_events_fd, &g_events_wake_read_fd, &g_events_wake_write_fd})
    {
        if (*fd >= 0)
        {
            ::close(*fd);
            *fd = -1;
        }
    }
#endif
}

void shutdown_threads()
{
    request_stdin_stop();
    finish_threads();
    join_stdin_reader();
    if (shared().events != nullptr)
    {
        cancel_events_write();
        if (shared().events->shutdown())
        {
            close_events_output();
        }
    }
    g_end.withdraw();
}

/// Reads standard input to its end on a thread of its own (run --stdin-commands): a line on
/// stderr for one that was not accepted (a time command's from the controls' observer, which also
/// has the answer of one that waited for the run to read its configuration); a stop as one Ctrl+C.
/// Its end is a stop unless one was requested before.
void start_reading_commands()
{
    start_stdin_thread([] {
        // Never null: the reader starts from the phase observer of these controls, which are set
        // before the run begins.
        runner::RunControls* controls = shared().controls;
        launch::CommandInput input(launch::CommandInput::SingleRun{}, [controls](const launch::ServeCommand& line) {
            const runner::Command& command = line.command;
            if (command.accepted && command.name == "run_scenario" && line.dynamic_scenario)
            {
                static_cast<void>(controls->submit_dynamic_scenario(*line.dynamic_scenario, "stdin"));
                write_stdin_notes(false);
                return;
            }
            if (command.is_time() || command.is_stop())
            {
                static_cast<void>(command.is_stop()
                                      ? controls->time().apply(command, "stdin", [] { g_stops.request(kStopCommand); })
                                      : controls->time().apply(command, "stdin"));
                write_stdin_notes(false);
                return;
            }
            note_stdin_ignored(command);
        });
        if (read_stdin_to_end(input))
        {
            static_cast<void>(g_stops.request_first(kEndOfInput, [] {}));
            if (controls != nullptr)
            {
                controls->publish();
            }
        }
    });
}

/// serve: reads standard input to its end on a thread of its own and hands every line to `serve`
/// (`serve` outlives the process).
void start_reading_serve_commands(launch::Serve* serve)
{
    start_stdin_thread([serve] {
        launch::CommandInput input(launch::CommandInput::Serve{}, [serve](const launch::ServeCommand& line) { serve->command(line); });
        if (read_stdin_to_end(input))
        {
            serve->end_of_input();
        }
    });
}

/// monitor --stdin-commands: reads standard input on `StdinReader` (joined by `shutdown_threads()`)
/// and triggers `stop` on `{"command":"stop"}` or stdin EOF.
void start_reading_monitor_commands(std::shared_ptr<launch::MonitorStop> stop)
{
    start_stdin_thread([stop = std::move(stop)] {
        launch::CommandInput input([&stop](const runner::Command& command) {
            launch::handle_monitor_stdin_command(command, *stop, note_from_thread);
        });
        if (read_stdin_to_end(input))
        {
            stop->request_stop();
        }
    });
}

// --- output ---

int write_or_fail(const std::string& text, int code)
{
    if (!write_stdout(text))
    {
        std::fputs("error: cannot write the result to the standard output (is it closed, or the disk full?)\n", stderr);
        return cli::kExitSetupFailed;
    }
    return code;
}

/// Writes a startup usage/internal error result event on `serve`'s event stream (`launcher_ends: true`).
int write_serve_error_event(launch::EventStream& events, const launch::RunReport& report, int code)
{
    const int requests = g_end.count();
    const bool written = events.result(
        launch::format_result_event(report, true),
        [requests] { return g_end.count() > std::min(requests, runner::stop_level::kGraceful); });
    finish_threads();
    if (!written && report.result() != launch::RunResult::Interrupted)
    {
        // stderr may go where the events go: not read either.
        write_stderr_line_without_waiting("error: cannot write the result to the standard output (" + events.close_reason() + ")");
        return cli::kExitSetupFailed;
    }
    return code;
}

void write_usage_stderr(const std::vector<config::Finding>& errors, Subcommand subcommand, const std::string& file = {})
{
    for (const std::string& line : launch_cli::format_usage_stderr_lines(errors, subcommand, file))
    {
        write_stderr_line(line);
    }
}

/// A wrong command line: each error and a concise usage hint on stderr; with --json also the JSON
/// (result "usage") on stdout, with serve the result event, so that a program that reads it gets an
/// answer. `file`: the configuration file if the arguments name one, else "" (null in the JSON).
/// `variants`: the variants the file defines, if it was read (the JSON lists what --variant takes).
int usage_error(const std::vector<config::Finding>& errors, bool json, Subcommand subcommand, const std::string& file,
                launch::EventStream* events, const std::vector<std::string>& variants = {})
{
    write_usage_stderr(errors, subcommand, file);
    if (events != nullptr)
    {
        return write_serve_error_event(*events, launch::usage_run_report(file, errors, variants), cli::kExitUsage);
    }
    return json ? write_or_fail(launch::format_usage_json(launch_cli::command_kind(subcommand), file, errors, variants),
                                cli::kExitUsage)
                : cli::kExitUsage;
}

int usage_error(const std::string& message, bool json, Subcommand subcommand, const std::string& file, launch::EventStream* events)
{
    return usage_error({config::Finding{config::Severity::Error, "usage", message, 0, "", ""}}, json, subcommand, file, events);
}

// --- subcommands ---

int check(const cli::Args& args)
{
    const launch_cli::ParsedCheck parsed =
        launch_cli::build_check_request(args, launch_cli::default_request_env(kControlServerEnabled));
    launch::CheckOptions options;
    options.file_only = parsed.file_only;
    options.scenario_only = parsed.scenario_only;
    options.trace_enabled = vehicle_sil::trace::enabled();
    const launch::Checked report = launch::check_file(parsed.request, options);
    if (report.usage)
    {
        write_usage_stderr(report.findings, Subcommand::Check, report.file);
        return parsed.json ? write_or_fail(launch::format_json(report), cli::kExitUsage) : cli::kExitUsage;
    }
    return write_or_fail(parsed.json ? launch::format_json(report) : launch::format_text(report), launch::check_exit_code(report));
}

/// `connections [--json] [--network <name>] [--request <file>] [--connect <network>=<target>]... <file>`.
int connections(const cli::Args& args)
{
    const launch_cli::ParsedConnections parsed =
        launch_cli::build_connections_request(args, launch_cli::default_request_env(kControlServerEnabled));
    const launch::ConnectionsReport report =
        launch::list_connections(process::path_from_utf8(parsed.file), parsed.file, parsed.options);
    if (report.usage)
    {
        return usage_error(report.findings, parsed.json, Subcommand::Connections, parsed.file, nullptr);
    }
    return write_or_fail(parsed.json ? launch::format_connections_json(report) : launch::format_connections_text(report),
                         report.exit_code());
}

int run(const cli::Args& args, std::string& active_control_metrics, std::optional<std::string>& active_variant)
{
    const launch_cli::ParsedRun parsed =
        launch_cli::build_run_request(args, launch_cli::default_request_env(kControlServerEnabled));
    const launch::RunRequest& request = parsed.request;
    const launch::RunHost& host = request.host;
    const bool control = host.control.has_value();

    runner::RunObservers watching;
    launch::RunLent lent;
    g_end.publish(&g_stops);
    watch_interrupts();
    // The answers of commands that waited for the configuration are kept (keep_stdin_note()):
    // they are written before the run's next line, and after the run. Like the line itself,
    // this does not wait for stderr without a limit.
    watching.write_line = [](std::string_view line) {
        write_stdin_notes(true);
        write_stderr_line(line);
    };
    if (host.stdin_commands || control)
    {
        // The controls of this run, on the stop requests of the process. Never destroyed: the
        // reader of stdin may use them until the process ends.
        runner::RunControls::Observers observers;
        // The reader of standard input starts when the run begins its check, the first thing a
        // run tells: before any --describe, so that a command given at once is read while the
        // check runs. A run that is refused before its check (--control with a value that is
        // wrong) reads no command.
        const bool reads_commands = host.stdin_commands;
        observers.on_phase = [reads_commands](runner::Phase phase) {
            if (phase == runner::Phase::Checking && reads_commands)
            {
                start_reading_commands();
            }
        };
        // No event says what became of a command: a refused one of standard input is a line,
        // written once the time commands' mutex is left (this is called under it).
        observers.on_command = [](const runner::Command& command, std::string_view source) {
            if (!command.accepted && source == "stdin")
            {
                keep_stdin_note(command);
            }
        };
        shared().controls = new runner::RunControls(g_stops, request.intent.start_paused, std::move(observers),
                                                    request.intent.scenario.has_value(),
                                                    request.intent.allow_scenarios);
        // The state names the first stop request as the result does.
        shared().controls->set_stop_name(interrupt_name);
        // Without --control nothing can send a write: the state says so.
        shared().controls->set_control_server(control);
        lent.controls = shared().controls;
    }
    else
    {
        lent.stops = &g_stops;
    }
    watching.interrupt_name = interrupt_name;
    // With --control, the run's control server has ended when this returns: every call of a client
    // has ended (a watch, a wait), none comes any more, and its audit log is complete. The report
    // holds what is left of it, which goes after the result is written: when this function
    // returns, or below, before the process is ended at once.
    active_control_metrics = request.host.control_metrics;
    active_variant = request.intent.variant;
    launch::RunReport report = launch::run_file(request, watching, lent);
    active_control_metrics.clear();
    write_stdin_notes(true); // before the result
    if (report.check.usage)
    {
        write_usage_stderr(report.check.findings, Subcommand::Run, report.check.file);
        return parsed.json ? write_or_fail(launch::format_run_json(report), cli::kExitUsage) : cli::kExitUsage;
    }
    int code = write_or_fail(parsed.json ? launch::format_run_json(report) : launch::format_run_text(report),
                             report.exit_code());
    if (!report.control_metrics_error.empty())
    {
        write_stderr_line("error: cannot write control metrics to " + request.host.control_metrics + ": " +
                          report.control_metrics_error);
        if (code == cli::kExitOk)
        {
            code = cli::kExitSetupFailed;
        }
    }
    if (report.run && report.run->close.not_closed_ms)
    {
        report.ended_control_server.reset(); // the hub stays, with the thread that was left closing
        end_process_at_once(code);
    }
    return code;
}

int serve(const cli::Args& args, launch::EventStream* events, const std::string& instance)
{
    const bool once = args.flag("once");
    if (vehicle_sil::trace::enabled() && !once)
    {
        const auto& pos = args.positionals();
        const std::string file = pos.size() == 1 ? pos[0] : std::string{};
        return usage_error({config::Finding{config::Severity::Error,
                                            "trace-enabled",
                                            "serve does not run with VEHICLE_SIL_TRACE set: tracing keeps per-run trace rings in the "
                                            "resident launcher and grows memory with every run; trace one run with `vehicle_sil_launch "
                                            "run` or `vehicle_sil_launch serve --once` instead (unset VEHICLE_SIL_TRACE to use serve)",
                                            0,
                                            "",
                                            ""}},
                           false, Subcommand::Serve, file, events);
    }
    launch_cli::ParsedServe parsed =
        launch_cli::build_serve_request(args, launch_cli::default_request_env(kControlServerEnabled));
    watch_interrupts();
    launch::ServeOptions options;
    options.base = std::move(parsed.base);
    options.instance = instance;
    options.source_name = source_name;
    options.trace_enabled = vehicle_sil::trace::enabled();
    options.single_run = parsed.once;
    // Never destroyed: a fallback-detached thread (stalled stderr or open Windows stdin) may still reference it at exit.
    auto* const server = new launch::Serve(*events, g_end, std::move(options));
    g_serve.store(server);
    start_reading_serve_commands(server);
    const launch::ServeEnd ended = server->run();
    if (parsed.once && ended.code == cli::kExitSetupFailed && events->closed())
    {
        write_stderr_line_without_waiting("error: cannot write the result to the standard output (" + events->close_reason() + ")");
    }
    if (ended.at_once)
    {
        end_process_at_once(ended.code);
    }
    return ended.code;
}

int test(const cli::Args& args)
{
    launch_cli::ParsedTest parsed =
        launch_cli::build_test_options(args, launch_cli::default_request_env(kControlServerEnabled));
    const std::string& file = parsed.options.request.host.config;
    g_end.publish(&g_stops);
    watch_interrupts();
    parsed.options.observers.write_line = write_stderr_line;
    parsed.options.lent.stops = &g_stops;
    parsed.options.observers.interrupt_name = interrupt_name;
    if (vehicle_sil::trace::enabled())
    {
        // One file holds the runs of every scenario, their virtual times from 0 each, and the rings of
        // the threads of every run stay until the end (docs/internals/trace.md).
        write_stderr_line("vehicle-sil trace: test runs every scenario in this one process, so its trace mixes them and "
                          "scripts/trace-report.py refuses it. Trace one scenario with `run --scenario` instead.");
    }
    const launch::TestReport report = launch::test_file(parsed.options);
    if (report.usage)
    {
        return usage_error(report.findings, parsed.json, Subcommand::Test, file, nullptr);
    }
    const int code =
        write_or_fail(parsed.json ? launch::format_test_json(report) : launch::format_test_text(report), report.exit_code());
    if (report.connection_not_closed)
    {
        end_process_at_once(code);
    }
    return code;
}

int monitor(const cli::Args& args, const std::vector<std::string>& arguments)
{
    const launch::MonitorRequest request = launch_cli::build_monitor_request(args);
    bool output_joined = true;
    launch::MonitorHostOptions host;
    host.arguments = arguments;
    host.event_stream_options.stall_timeout = launch_cli::events_stall_timeout(arguments);
    host.err = note_from_thread;
    host.main_err = [](std::string_view line) { write_stderr_line_without_waiting(std::string(line)); };
    host.signal_interrupted = [] { return g_end.requested() && g_end.source() > 0; };
    host.output_joined = &output_joined;

    if (!take_stdout_for_events())
    {
        return usage_error(
            request.json
                ? "monitor --json needs a standard output to write the events to, and there is none (it is "
                  "closed): start vehicle_sil_launch with its standard output as a pipe or a file"
                : "monitor needs a standard output to write its output to, and there is none (it is "
                  "closed): start vehicle_sil_launch with its standard output as a pipe or a file",
            false, Subcommand::Monitor, "", nullptr);
    }
    host.out = write_events;
    host.cancel_write = cancel_events_write;

    watch_interrupts();
    auto stop = std::make_shared<launch::MonitorStop>();
    if (request.stdin_commands)
    {
        start_reading_monitor_commands(stop);
    }
    const int code = launch::run_monitor(request, std::move(stop), std::move(host));
    if (output_joined)
    {
        close_events_output();
    }
    return code;
}

/// `init [--kind simulation|scenario|template|codec|dashboard|project] [--force] [--] [<path>]`.
int init_command(const cli::Args& args)
{
    const launch::InitRequest request = launch_cli::build_init_request(args);
    const launch::InitResult result = launch::run_init(request);
    if (!result.ok())
    {
        write_stderr_line("error: " + result.error);
        if (result.status == launch::InitStatus::InvalidPath)
        {
            return cli::kExitUsage;
        }
        return result.status == launch::InitStatus::WriteFailed ? cli::kExitSetupFailed : cli::kExitFailed;
    }
    return write_or_fail("created " + result.path + " (" + std::string(launch::to_string(request.kind)) + ")\n",
                         cli::kExitOk);
}

/// `can-log <summary|query|buckets|stats|diff> [options] [--] <file> [<file2>]`.
int can_log_command(const cli::Args& args)
{
    const launch_cli::CanLogCliOutput out = launch_cli::run_can_log_cli(args);
    if (!out.stderr_text.empty())
    {
        std::string_view err = out.stderr_text;
        while (!err.empty() && (err.back() == '\n' || err.back() == '\r'))
        {
            err.remove_suffix(1);
        }
        write_stderr_line(err);
    }
    if (!out.stdout_text.empty())
    {
        return write_or_fail(out.stdout_text, out.exit_code);
    }
    return out.exit_code;
}

/// `version [--json[=true|false]]` and `--version [--json[=true|false]]`: nothing else on its command line.
int version(const std::vector<std::string>& rest)
{
    const launch_cli::VersionArgs parsed = launch_cli::parse_version_args(rest);
    if (!parsed.error.empty())
    {
        write_stderr_line("error: " + parsed.error);
        write_stderr_line(launch_cli::usage_hint(Subcommand::Version));
        return cli::kExitUsage;
    }
    return write_stdout(parsed.json ? launch::format_version_json(launch_cli::build_features(kControlServerEnabled))
                                    : launch::format_version_text())
               ? cli::kExitOk
               : cli::kExitSetupFailed;
}

} // namespace

int main(int argc, char** argv)
{
#ifdef _WIN32
    // No message box of Windows for a participant whose DLL is missing: the children inherit the
    // mode, so such a participant ends at once (check reports it) instead of waiting for someone
    // to close the box until its time runs out.
    // (SetErrorMode() returns the mode before, which is kept.)
    SetErrorMode(SetErrorMode(SEM_FAILCRITICALERRORS) | SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX);
#else
    // SIGCHLD ignored by whoever started the launcher (SIG_IGN is inherited) would make the system
    // reap the participants itself, and their exit codes would be lost.
    std::signal(SIGCHLD, SIG_DFL);
#endif
    const std::vector<std::string> arguments = cli::utf8_arguments(argc, argv);
    if (arguments.empty())
    {
        return usage_error(
            "no command: give check <file>, init [<path>], run <file>, serve <file>, test <file>, connections <file>, monitor, can-log <action> or version",
            false, Subcommand::None, "", nullptr);
    }
    const std::string& first = arguments.front();
    if (first == "--help" || first == "-h")
    {
        return write_stdout(launch_cli::help_text(Subcommand::None, kControlServerEnabled)) ? cli::kExitOk
                                                                                            : cli::kExitSetupFailed;
    }
    // Private GUI probe with a fixed positional wire format. No forwarding of CLI options.
    if (first == "--describe-direct-xl-v1" || first == "--verify-direct-xl-v1")
    {
        try
        {
            if (first == "--verify-direct-xl-v1")
            {
                if (arguments.size() != 5)
                {
                    return cli::kExitUsage;
                }
                return launch::matches_direct_xl(arguments[1], arguments[2], arguments[3], arguments[4])
                           ? write_or_fail("verified\n", cli::kExitOk)
                           : cli::kExitSetupFailed;
            }
            if (arguments.size() != 6)
            {
                return cli::kExitUsage;
            }
            const auto result = launch::describe_direct_xl(arguments[1], arguments[2], arguments[3], arguments[4],
                                                           arguments[5]);
            return result ? write_or_fail(*result + "\n", cli::kExitOk) : cli::kExitSetupFailed;
        }
        catch (const std::exception&)
        {
            return cli::kExitSetupFailed;
        }
    }
    if (first == "--version")
    {
        std::vector<std::string> rest(arguments.begin() + 1, arguments.end());
        return version(rest);
    }
    if (!first.empty() && first[0] == '-')
    {
        return usage_error("expected a command first: vehicle_sil_launch <command> [options] (got '" + first +
                               "'; the commands are check, init, run, serve, test, connections, monitor, can-log and version)",
                           false, Subcommand::None, "", nullptr);
    }
    const std::optional<Subcommand> parsed = launch_cli::parse_subcommand(first);
    if (!parsed)
    {
        return usage_error("unknown command '" + first +
                               "': the commands are check, init, run, serve, test, connections, monitor, can-log and version",
                           false, Subcommand::None, "", nullptr);
    }
    const Subcommand subcommand = *parsed;
    std::vector<std::string> rest(arguments.begin() + 1, arguments.end());
    if (subcommand == Subcommand::Version)
    {
        if (launch_cli::scan_version_help(rest))
        {
            return write_stdout(launch_cli::help_text(Subcommand::Version, kControlServerEnabled)) ? cli::kExitOk
                                                                                                   : cli::kExitSetupFailed;
        }
        return version(rest);
    }
    const CommandSpec spec = launch_cli::command_spec(subcommand);
    const CommandScan scan =
        launch_cli::scan_command_args(spec, rest, subcommand == Subcommand::Test || subcommand == Subcommand::CanLog);
    if (scan.help)
    {
        return write_stdout(launch_cli::help_text(subcommand, kControlServerEnabled)) ? cli::kExitOk
                                                                                      : cli::kExitSetupFailed;
    }
    const bool isInit = subcommand == Subcommand::Init;
    const bool isRun = subcommand == Subcommand::Run;
    const bool isServe = subcommand == Subcommand::Serve;
    const bool isTest = subcommand == Subcommand::Test;
    const bool isConnections = subcommand == Subcommand::Connections;
    const bool isMonitor = subcommand == Subcommand::Monitor;
    const bool isCanLog = subcommand == Subcommand::CanLog;
    const bool json = !isInit && !isServe && !isMonitor && !isCanLog && scan.json;
    const std::string& file = scan.file;
    launch::EventStream* stream = nullptr;
    std::string serve_instance;
    if (isRun || isTest || isMonitor)
    {
        ignore_broken_pipes();
    }
    if (isServe)
    {
        ignore_broken_pipes();
        serve_instance = launch::new_launcher_instance();
        stream = start_events(file, arguments, serve_instance);
        if (stream == nullptr)
        {
            return usage_error("serve needs a standard output to write the events to, and there is none (it is "
                               "closed): start vehicle_sil_launch with its standard output as a pipe or a file",
                               false, Subcommand::Serve, file, nullptr);
        }
    }
    int code = cli::kExitSetupFailed;
    std::string active_control_metrics;
    std::optional<std::string> active_variant;
    try
    {
        if (isTest)
        {
            if (const auto err = launch_cli::find_test_run_only_option_error(rest))
            {
                throw cli::UsageError(*err);
            }
        }
        const cli::Args args(rest, spec.value_options, spec.flags, spec.repeatable);
        code = isInit          ? init_command(args)
               : isRun         ? run(args, active_control_metrics, active_variant)
               : isServe       ? serve(args, stream, serve_instance)
               : isTest        ? test(args)
               : isConnections ? connections(args)
               : isMonitor     ? monitor(args, arguments)
               : isCanLog      ? can_log_command(args)
                               : check(args);
    }
    catch (const cli::UsageError& e)
    {
        code = usage_error(e.what(), json, subcommand, file, stream);
    }
    catch (const RequestFileError& e)
    {
        code = usage_error(e.findings, json, subcommand, file, stream);
    }
    catch (const std::exception& e)
    {
        write_stderr_line(std::string("error: ") + e.what());
        if (stream != nullptr)
        {
            static_cast<void>(write_serve_error_event(*stream, launch::internal_error_run_report(e.what()), cli::kExitSetupFailed));
        }
        else if (json)
        {
            static_cast<void>(
                write_or_fail(launch::format_internal_error_json(launch_cli::command_kind(subcommand), file, e.what()),
                              cli::kExitSetupFailed));
        }
        if (isRun && !active_control_metrics.empty())
        {
            try
            {
                const std::string err = launch::write_control_metrics_file(
                    process::path_from_utf8(active_control_metrics),
                    launch::format_control_metrics_internal_error_json(file, active_variant));
                if (!err.empty())
                {
                    write_stderr_line("error: cannot write control metrics to " + active_control_metrics + ": " + err);
                }
            }
            catch (...)
            {
            }
        }
        code = cli::kExitSetupFailed;
    }
    // Stop and join the stdin reader and event stream threads on normal exit.
    shutdown_threads();
    signal_exiting();
    return code;
}
