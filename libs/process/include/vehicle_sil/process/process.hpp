// SPDX-License-Identifier: MIT
//
// A child process that a launcher runs and watches (vehicle_sil_launch run): its output line by
// line while it runs, a stop request and the end of everything it started. Internal; not part of
// the library API.
#pragma once

#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <filesystem>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

namespace vehicle_sil::process {

/// How a process ended.
struct ExitStatus
{
    /// The exit code (POSIX: 128 + the signal if a signal ended it; Windows: the exit code as an
    /// int, so NTSTATUS values such as 0xC000013A are negative).
    int code = 0;
    /// POSIX: the signal that ended it; empty otherwise.
    std::optional<int> signal{};

    friend bool operator==(const ExitStatus&, const ExitStatus&) = default;
};

/// The name of a POSIX signal ("SIGTERM"), or "signal <n>" for one without a name here.
[[nodiscard]] std::string signal_name(int signal);

/// Which stream a line came from.
enum class Stream
{
    Output, ///< standard output
    Error,  ///< standard error
};

struct ProcessOptions
{
    /// The directory the process starts in; empty: the caller's.
    std::filesystem::path working_directory{};
    /// Called with each line the process writes to its standard output or standard error, without
    /// its line end ("\n" or "\r\n"), on the process's reader thread (one call at a time per
    /// process; the calls of different processes may overlap). A line longer than `max_line`
    /// bytes is passed in pieces of at most `max_line` bytes, cut between UTF-8 characters; a last line without a line end is passed
    /// when the stream closes. Must not throw.
    std::function<void(Stream, std::string_view line)> on_line{};
    std::size_t max_line = 4096;
    /// true: its standard input is a pipe that write_input() writes to and close_input() closes
    /// (else the null device).
    bool input = false;
    /// Variables (name, value) set in its environment, over the caller's; the rest of its
    /// environment is the caller's. A name must not be empty or have '='.
    std::vector<std::pair<std::string, std::string>> environment{};
};

/// What Process::check_descendants() observed for the process's group (POSIX) or job (Windows).
enum class DescendantsState
{
    LeaderRunning, ///< Leader has not exited / been reaped yet.
    None,          ///< Leader reaped and OS confirmed no remaining descendants (POSIX ESRCH / Windows job empty).
    Running,       ///< Leader reaped and at least one descendant is still running in its group/job.
    Error,         ///< OS refused or failed to query descendants (e.g. POSIX EPERM, Win32 job/process query error).
};

struct DescendantsCheck
{
    DescendantsState state = DescendantsState::LeaderRunning;
    /// Non-zero errno (POSIX) or Win32 error code (Windows) when state == Error.
    int os_error = 0;
};

/// Outcome of Process::request_force_stop() or Process::request_force_stop_descendants().
enum class ForceStopOutcome
{
    Sent,          ///< Target was still running and OS accepted forced termination.
    AlreadyExited, ///< Target had already exited before forced termination was sent.
    Failed,        ///< OS rejected forced termination (see os_error); ~Process() will not block-wait.
};

struct ForceStopResult
{
    ForceStopOutcome outcome = ForceStopOutcome::Failed;
    /// Populated when outcome == AlreadyExited (or if leader was already reaped on Failed).
    std::optional<ExitStatus> exit{};
    /// Non-zero errno (POSIX) or Win32 error code (Windows) when outcome == Failed.
    int os_error = 0;
};

/// Outcome of Process::wait_tree_reaped().
enum class TreeReapStatus
{
    Confirmed,            ///< Leader reaped and OS confirmed no descendants remain.
    LeaderStillRunning,   ///< Timeout expired before leader exited / could be reaped.
    DescendantsRemaining, ///< Leader reaped, but descendants still run in its group/job at deadline.
    Error,                ///< Leader reaped, but OS query for descendants failed (see os_error).
};

struct TreeReapResult
{
    TreeReapStatus status = TreeReapStatus::LeaderStillRunning;
    /// Populated whenever leader has exited (all statuses except LeaderStillRunning).
    std::optional<ExitStatus> exit{};
    /// Non-zero errno (POSIX) or Win32 error code (Windows) when status == Error.
    int os_error = 0;
};

/// A process with its standard input from the null device (or a pipe: ProcessOptions::input) and its standard output and standard
/// error read line by line (ProcessOptions::on_line). It inherits no other handle or descriptor of
/// the caller. It and every process it starts belong together, so that they can be asked to stop
/// and ended as one:
///
/// - POSIX: a process group of its own, whose ID is the process ID. The terminal's Ctrl+C does
///   not reach it (the caller decides when it stops). On Linux it receives SIGKILL when the
///   thread that started it ends (also when the caller dies): start it from a thread that lives
///   as long as the process may (the main thread). A process it started that leaves the group
///   (setsid(), setpgid()) is not ended with it; one that outlives it is not ended when the
///   caller dies.
/// - Windows: a new process group (CTRL_BREAK_EVENT reaches it, the console's Ctrl+C does not)
///   and a job object that ends every process in it when its last handle closes, also when the
///   caller dies.
///
/// The executable is a path (PATH is not searched). Not thread safe: one thread uses it.
class Process
{
public:
    /// Dedicated Win32 termination code passed to TerminateJobObject()/TerminateProcess() by
    /// request_force_stop() / request_force_stop_descendants() (DBG_TERMINATE_PROCESS, positive
    /// 31-bit int). Never collides with ordinary application exit codes (0..255, ecu_main 1/130).
    static constexpr int kWindowsForceStopExitCode = 0x40010004;

    /// Starts `executable arguments`. Throws StartError if it cannot be started.
    Process(const std::filesystem::path& executable, const std::vector<std::string>& arguments, ProcessOptions options);
    /// kill_tree() if it runs, then stops reading (finish_output() without waiting).
    ~Process();
    Process(const Process&) = delete;
    Process& operator=(const Process&) = delete;
    Process(Process&&) = delete;
    Process& operator=(Process&&) = delete;

    /// How it ended, or empty while it runs. Does not wait.
    std::optional<ExitStatus> poll();
    /// Waits up to `timeout` for its end.
    std::optional<ExitStatus> wait_for(std::chrono::milliseconds timeout);

    /// Asks it and the processes it started to stop: POSIX SIGTERM to its process group,
    /// Windows CTRL_BREAK_EVENT to its process group (only if the caller has a console the
    /// process shares). false if the request could not be sent (it has ended, or no console).
    bool request_stop() noexcept;

    /// Ends it and every process of its group (POSIX: SIGKILL to the process group) or job
    /// (Windows), and waits bounded for its end (never indefinitely, and never waiting after an OS
    /// termination error). Also when it has ended already (for what it left).
    void kill_tree() noexcept;

    /// Checks whether descendants remain in its group (POSIX) or job (Windows), distinguishing
    /// confirmed empty (None) from surviving descendants (Running) and OS query errors (Error,
    /// such as POSIX EPERM or Win32 job query failure).
    [[nodiscard]] DescendantsCheck check_descendants() noexcept;

    /// After its end: true if processes it started still run in its group or job, or if the OS
    /// refused/failed to query them (never misclassifies EPERM or job query failure as empty).
    [[nodiscard]] bool others_running();

    /// Re-polls leader exit first. If the leader already exited, returns AlreadyExited with its
    /// ExitStatus without sending forced termination. Otherwise requests forced termination of the
    /// leader and its group/job (POSIX SIGKILL; Windows TerminateJobObject + TerminateProcess)
    /// without waiting for reaping. On OS failure, marks the destructor non-blocking.
    [[nodiscard]] ForceStopResult request_force_stop() noexcept;

    /// Requests forced termination of any remaining descendants in the group (POSIX) or job
    /// (Windows) without assuming the leader is still running.
    [[nodiscard]] ForceStopResult request_force_stop_descendants() noexcept;

    /// Waits up to `timeout` for both leader reaping and OS confirmation that no descendants
    /// remain. If forced termination was previously attempted and reaping is not confirmed within
    /// `timeout` (or fails), marks the destructor non-blocking so teardown never hangs.
    [[nodiscard]] TreeReapResult wait_tree_reaped(std::chrono::milliseconds timeout) noexcept;

    /// True once the output reader thread has seen both stdout and stderr reach clean EOF and has
    /// delivered all lines (zero poll/read OS errors and no early finish_output cancellation).
    /// Non-blocking; unlike finish_output(0ms), does not cancel reading early.
    [[nodiscard]] bool output_closed() const noexcept;

    /// True once the output reader thread exited without clean EOF on both streams (OS poll/read
    /// error or early finish_output cancellation). Non-blocking.
    [[nodiscard]] bool output_failed() const noexcept;

    /// Waits up to `timeout` until the output reader thread exits (clean EOF or OS error), or stops
    /// reading early at `timeout`; then joins the reader thread. Returns true iff both streams
    /// reached clean EOF with all lines delivered before cancellation and zero OS read/poll errors. Idempotent.
    bool finish_output(std::chrono::milliseconds timeout);

    /// The process ID.
    [[nodiscard]] long id() const noexcept { return static_cast<long>(pid_); }
    /// true if ProcessOptions::input was enabled and the parent write-end is still open.
    [[nodiscard]] bool has_open_input() const noexcept;
    /// ProcessOptions::input: writes `bytes` to its standard input (blocks while the pipe is full).
    /// false if it cannot (no input, closed, the process has closed its end). POSIX: the caller
    /// ignores SIGPIPE, or a write after the process has closed its end ends the caller.
    bool write_input(std::string_view bytes);
    /// Closes its standard input write-end once (the process reads EOF). Idempotent. Returns true
    /// iff the dedicated stdin write-end was open and closed by this call.
    bool close_input() noexcept;

private:
    void read_output();

    ProcessOptions options_;
    std::optional<ExitStatus> status_;
    bool force_stop_attempted_ = false;
    bool abandon_dtor_wait_ = false;
    mutable std::mutex mutex_;
    std::condition_variable closed_;
    bool stop_reading_ = false;    ///< guarded by mutex_: finish_output timed out before delivery
    bool reader_done_ = false;      ///< guarded by mutex_: reader thread exited (EOF, error, or wake)
    bool output_eof_clean_ = false; ///< guarded by mutex_: both stdout/stderr reached clean EOF
    std::thread reader_;
#ifdef _WIN32
    void* process_ = nullptr; // HANDLE
    void* job_ = nullptr;     // HANDLE
    void* out_ = nullptr;     // HANDLE, the read end of standard output
    void* err_ = nullptr;     // HANDLE, the read end of standard error
    void* in_ = nullptr;      // HANDLE, the write end of standard input (ProcessOptions::input)
    unsigned long pid_ = 0;
#else
    void close_pidfd() noexcept;
    int pid_ = -1;
    int pidfd_ = -1; ///< Linux pidfd for event-driven wait_for(); -1 when unavailable or reaped
    bool group_gone_ = false; ///< the process group was seen empty: its ID is not ours any more
    int out_ = -1;
    int err_ = -1;
    int in_ = -1; ///< the write end of standard input (ProcessOptions::input)
    int wake_read_ = -1;  ///< the reader waits on it too: a byte ends the reading
    int wake_write_ = -1;
#endif
};

} // namespace vehicle_sil::process
