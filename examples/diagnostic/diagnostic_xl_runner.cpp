// SPDX-License-Identifier: MIT
#include "diagnostic_xl_runner.hpp"
#include "diagnostic_core.hpp"

#include "vehicle_sil/can/host.hpp"
#include "vehicle_sil/can/raw_channel.hpp"
#include "vehicle_sil/can_bridge/external_port_adapter.hpp"
#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/cli/console.hpp"
#include "vehicle_sil/step/real_time_clock.hpp"
#include "vehicle_sil/step/real_time_driver.hpp"

#include <algorithm>
#include <atomic>
#include <charconv>
#include <chrono>
#include <condition_variable>
#include <csignal>
#include <cstdio>
#include <exception>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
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
#include <fcntl.h>
#include <poll.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace vehicle_sil::diagnostic_example {

#ifndef _WIN32
bool fd_is_dedicated_pipe(int fd) noexcept
{
    if (fd < 0)
    {
        return false;
    }
    struct stat st{};
    if (::fstat(fd, &st) != 0 || !S_ISFIFO(st.st_mode))
    {
        return false;
    }
    const int flags = ::fcntl(fd, F_GETFL);
    if (flags < 0)
    {
        return false;
    }
#ifdef O_PATH
    if ((flags & O_PATH) != 0)
    {
        return false;
    }
#endif
    return (flags & O_ACCMODE) == O_RDONLY;
}

bool poll_fd_pipe_eof(int fd) noexcept
{
    if (!fd_is_dedicated_pipe(fd))
    {
        return false;
    }
    pollfd pfd{};
    pfd.fd = fd;
    pfd.events = POLLIN;
    pfd.revents = 0;
    const int rc = ::poll(&pfd, 1, 0);
    return classify_posix_stdin_poll_eof(rc, (pfd.revents & POLLHUP) != 0, (pfd.revents & POLLERR) != 0,
                                         (pfd.revents & POLLNVAL) != 0);
}
#endif

namespace {

constexpr unsigned kMaxChannelNumber = 64;
constexpr auto kSignalPollInterval = std::chrono::milliseconds(20);
#ifdef _WIN32
constexpr std::size_t kMaxStdinDrainReadsPerPoll = 64;
#endif

bool stdin_is_dedicated_pipe() noexcept
{
#ifdef _WIN32
    const HANDLE handle = ::GetStdHandle(STD_INPUT_HANDLE);
    if (handle == nullptr || handle == INVALID_HANDLE_VALUE || ::GetFileType(handle) != FILE_TYPE_PIPE)
    {
        return false;
    }
    DWORD avail = 0;
    const BOOL ok = ::PeekNamedPipe(handle, nullptr, 0, nullptr, &avail, nullptr);
    const DWORD err = ok != 0 ? 0u : ::GetLastError();
    return classify_windows_stdin_pipe_startup(/*file_type_is_pipe=*/true, ok != 0, static_cast<std::uint32_t>(err));
#else
    return fd_is_dedicated_pipe(STDIN_FILENO);
#endif
}

bool poll_stdin_pipe_eof() noexcept
{
#ifdef _WIN32
    const HANDLE handle = ::GetStdHandle(STD_INPUT_HANDLE);
    if (handle == nullptr || handle == INVALID_HANDLE_VALUE || ::GetFileType(handle) != FILE_TYPE_PIPE)
    {
        return false;
    }
    DWORD available = 0;
    BOOL ok = ::PeekNamedPipe(handle, nullptr, 0, nullptr, &available, nullptr);
    DWORD err = ok != 0 ? 0u : ::GetLastError();
    char discard[4096];
    for (std::size_t reads = 0; ok != 0 && available > 0 && reads < kMaxStdinDrainReadsPerPoll; ++reads)
    {
        DWORD got = 0;
        const DWORD toRead = (std::min)(available, static_cast<DWORD>(sizeof(discard)));
        const BOOL readOk = ::ReadFile(handle, discard, toRead, &got, nullptr);
        ok = ::PeekNamedPipe(handle, nullptr, 0, nullptr, &available, nullptr);
        err = ok != 0 ? 0u : ::GetLastError();
        if (!readOk || got == 0)
        {
            break;
        }
    }
    return classify_windows_stdin_pipe_peek(/*stdin_is_pipe=*/true, ok != 0, static_cast<std::uint32_t>(err));
#else
    return poll_fd_pipe_eof(STDIN_FILENO);
#endif
}

} // namespace

std::string sanitize_monitor_unavailable_reason(std::string_view reason)
{
    std::string out;
    out.reserve(reason.size());
    bool pendingSpace = false;
    for (const char c : reason)
    {
        if (c == '\r' || c == '\n')
        {
            if (!out.empty())
            {
                pendingSpace = true;
            }
            continue;
        }
        if (pendingSpace)
        {
            if (c != ' ' && out.back() != ' ')
            {
                out.push_back(' ');
            }
            pendingSpace = false;
        }
        out.push_back(c);
    }
    while (!out.empty() && out.back() == ' ')
    {
        out.pop_back();
    }
    return out.empty() ? std::string("chip-state query unavailable") : out;
}

namespace {

std::string format_monitor_unavailable_line(std::string_view reason)
{
    std::string line;
    line.reserve(kMonitorUnavailablePrefix.size() + reason.size() + 1);
    line.append(kMonitorUnavailablePrefix);
    line.append(reason);
    line.push_back('\n');
    return line;
}

std::atomic<int> g_stop_requested{0};
static_assert(std::atomic<int>::is_always_lock_free);

extern "C" {
static void on_stop_signal(int)
{
    g_stop_requested.store(1, std::memory_order_relaxed);
}
}

#ifdef _WIN32
HANDLE g_stopped_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
std::atomic<int> g_exit_code{cli::kExitOk};

BOOL WINAPI on_console_close(DWORD event)
{
    if (event != CTRL_CLOSE_EVENT && event != CTRL_LOGOFF_EVENT && event != CTRL_SHUTDOWN_EVENT)
    {
        return FALSE;
    }
    g_stop_requested.store(1, std::memory_order_relaxed);
    if (g_stopped_event != nullptr && WaitForSingleObject(g_stopped_event, 4000) == WAIT_OBJECT_0)
    {
        ExitProcess(static_cast<UINT>(g_exit_code.load(std::memory_order_acquire)));
    }
    return TRUE;
}
#endif

class ScopedStopSignals
{
public:
    explicit ScopedStopSignals(bool enabled) : enabled_(enabled)
    {
        if (!enabled_)
        {
            return;
        }
        g_stop_requested.store(0, std::memory_order_release);
        old_int_ = std::signal(SIGINT, on_stop_signal);
        old_term_ = std::signal(SIGTERM, on_stop_signal);
#ifdef SIGBREAK
        old_break_ = std::signal(SIGBREAK, on_stop_signal);
#endif
#ifndef _WIN32
        old_pipe_ = std::signal(SIGPIPE, SIG_IGN);
#endif
#ifdef _WIN32
        if (g_stopped_event != nullptr)
        {
            (void)ResetEvent(g_stopped_event);
        }
        (void)SetConsoleCtrlHandler(on_console_close, TRUE);
#endif
    }

    ~ScopedStopSignals()
    {
        if (!enabled_)
        {
            return;
        }
#ifdef _WIN32
        (void)SetConsoleCtrlHandler(on_console_close, FALSE);
#endif
#ifndef _WIN32
        if (old_pipe_ != SIG_ERR)
        {
            std::signal(SIGPIPE, old_pipe_);
        }
#endif
        if (old_int_ != SIG_ERR)
        {
            std::signal(SIGINT, old_int_);
        }
        if (old_term_ != SIG_ERR)
        {
            std::signal(SIGTERM, old_term_);
        }
#ifdef SIGBREAK
        if (old_break_ != SIG_ERR)
        {
            std::signal(SIGBREAK, old_break_);
        }
#endif
    }

    ScopedStopSignals(const ScopedStopSignals&) = delete;
    ScopedStopSignals& operator=(const ScopedStopSignals&) = delete;

    [[nodiscard]] bool signal_received() const noexcept
    {
        return enabled_ && g_stop_requested.load(std::memory_order_acquire) != 0;
    }

private:
    using Handler = void (*)(int);
    bool enabled_ = false;
    Handler old_int_ = SIG_DFL;
    Handler old_term_ = SIG_DFL;
#ifdef SIGBREAK
    Handler old_break_ = SIG_DFL;
#endif
#ifndef _WIN32
    Handler old_pipe_ = SIG_DFL;
#endif
};

std::uint32_t parse_decimal_u32(std::string_view text, std::string_view context)
{
    if (text.empty())
    {
        throw DirectXlUsageError(std::string(context) + ": empty value");
    }
    for (const char c : text)
    {
        if (c < '0' || c > '9')
        {
            throw DirectXlUsageError(std::string(context) + ": expected non-negative decimal integer, got '" +
                                     std::string(text) + "'");
        }
    }
    std::uint64_t value = 0;
    const auto* const end = text.data() + text.size();
    const auto [ptr, ec] = std::from_chars(text.data(), end, value, 10);
    if (ec != std::errc{} || ptr != end || value > std::numeric_limits<std::uint32_t>::max())
    {
        throw DirectXlUsageError(std::string(context) + ": value out of uint32 range: '" + std::string(text) + "'");
    }
    return static_cast<std::uint32_t>(value);
}

std::string format_result_line(const DiagnosticResult& r)
{
    char buf[96];
    std::snprintf(buf, sizeof(buf), "[diagnostic] result=%.*s correlation=0x%02X\n",
                  static_cast<int>(to_string(r.outcome).size()), to_string(r.outcome).data(),
                  static_cast<unsigned>(r.correlation));
    return std::string(buf);
}

/// Owner-side notification state. Declared first so it stays alive until every thread join finishes.
struct DirectRunState
{
    std::mutex mutex;
    std::condition_variable cv;
    std::atomic<bool> first_step_reached{false};
    std::optional<std::string> failure_reason;
    std::optional<DiagnosticResult> pending_result;
    std::optional<std::string> pending_monitor_unavailable;
    bool monitor_unavailable_reported = false;

    void notify_first_step() noexcept
    {
        if (first_step_reached.load(std::memory_order_relaxed))
        {
            return;
        }
        {
            const std::lock_guard lock(mutex);
            first_step_reached.store(true, std::memory_order_release);
        }
        cv.notify_one();
    }

    void notify_failure(const std::string& reason) noexcept
    {
        try
        {
            {
                const std::lock_guard lock(mutex);
                if (!failure_reason)
                {
                    failure_reason = reason.empty() ? std::string("external port fault") : reason;
                }
            }
            cv.notify_one();
        }
        catch (...)
        {
        }
    }

    void notify_result(const DiagnosticResult& result) noexcept
    {
        {
            const std::lock_guard lock(mutex);
            pending_result = result;
        }
        cv.notify_one();
    }

    void notify_monitor_unavailable(std::string_view reason) noexcept
    {
        try
        {
            std::string clean = sanitize_monitor_unavailable_reason(reason);
            {
                const std::lock_guard lock(mutex);
                if (monitor_unavailable_reported)
                {
                    return;
                }
                monitor_unavailable_reported = true;
                pending_monitor_unavailable = std::move(clean);
            }
            cv.notify_one();
        }
        catch (...)
        {
        }
    }
};

} // namespace

std::string direct_xl_usage()
{
    return "usage:\n"
           "  vehicle_sil_diagnostic_xl --xl-target <virtual|physical> --xl-channel <n>\n"
           "                            --expect-xl <hw_type,hw_index,serial,hw_channel>\n"
           "                            [--stop-on-stdin-eof]\n"
           "\n"
           "Runs the test-only diagnostic example (0x701 -> 0x709, 1-byte correlation, 30 ms timeout)\n"
           "directly on a Vector XL CAN channel without SIL Kit. Prints 'vector-xl-ready' on stdout\n"
           "once the port is active and the first real-time step has completed.\n"
           "\n"
           "  --xl-target <target>   virtual: Vector Virtual CAN, physical: CAN hardware\n"
           "  --xl-channel <n>       1-based channel number within the target\n"
           "  --expect-xl <4-tuple>  expected hw_type,hw_index,serial,hw_channel from\n"
           "                         vehicle_sil_vector_xl_bridge --list-targets --json (can object)\n"
           "  --stop-on-stdin-eof    stop cleanly when a dedicated standard-input pipe reaches EOF\n"
           "  --help, -h             this text\n";
}

DirectXlOptions parse_direct_xl_options(const std::vector<std::string_view>& args)
{
    DirectXlOptions options;
    bool haveTarget = false;
    bool haveChannel = false;
    bool haveExpected = false;
    bool haveStopOnStdinEof = false;

    for (std::size_t i = 0; i < args.size(); ++i)
    {
        const std::string_view arg = args[i];
        if (arg == "--help" || arg == "-h")
        {
            options.help = true;
            return options;
        }
        if (arg.size() < 3 || arg.substr(0, 2) != "--")
        {
            throw DirectXlUsageError("unexpected argument: " + std::string(arg));
        }
        const std::string_view body = arg.substr(2);
        const std::size_t eq = body.find('=');
        const std::string_view key = eq == std::string_view::npos ? body : body.substr(0, eq);
        if (key == "stop-on-stdin-eof")
        {
            if (eq != std::string_view::npos)
            {
                throw DirectXlUsageError("--stop-on-stdin-eof takes no value");
            }
            if (haveStopOnStdinEof)
            {
                throw DirectXlUsageError("--stop-on-stdin-eof is given twice");
            }
            options.stop_on_stdin_eof = true;
            haveStopOnStdinEof = true;
            continue;
        }
        const bool known = key == "xl-target" || key == "xl-channel" || key == "expect-xl";
        if (!known)
        {
            throw DirectXlUsageError("unknown option: --" + std::string(key));
        }
        std::string_view value;
        if (eq != std::string_view::npos)
        {
            value = body.substr(eq + 1);
        }
        else
        {
            if (i + 1 >= args.size())
            {
                throw DirectXlUsageError("missing value for --" + std::string(key));
            }
            value = args[++i];
        }

        if (key == "xl-target")
        {
            if (haveTarget)
            {
                throw DirectXlUsageError("--xl-target is given twice");
            }
            const auto parsed = vector_xl::parse_xl_target(value);
            if (!parsed)
            {
                throw DirectXlUsageError("--xl-target must be 'virtual' or 'physical', got '" + std::string(value) + "'");
            }
            options.target = *parsed;
            haveTarget = true;
        }
        else if (key == "xl-channel")
        {
            if (haveChannel)
            {
                throw DirectXlUsageError("--xl-channel is given twice");
            }
            const std::uint32_t ch = parse_decimal_u32(value, "--xl-channel");
            if (ch == 0 || ch > kMaxChannelNumber)
            {
                throw DirectXlUsageError("--xl-channel must be between 1 and " + std::to_string(kMaxChannelNumber) +
                                         ", got '" + std::string(value) + "'");
            }
            options.channel = ch;
            haveChannel = true;
        }
        else if (key == "expect-xl")
        {
            if (haveExpected)
            {
                throw DirectXlUsageError("--expect-xl is given twice");
            }
            const auto parsed = vector_xl::parse_expected_xl_channel(value);
            if (!parsed)
            {
                throw DirectXlUsageError("--expect-xl requires 4 comma-separated non-negative decimal integers "
                                         "<hw_type,hw_index,serial,hw_channel>, got '" +
                                         std::string(value) + "'");
            }
            options.expected = *parsed;
            haveExpected = true;
        }
    }

    if (!haveTarget)
    {
        throw DirectXlUsageError("missing required option --xl-target (virtual or physical)");
    }
    if (!haveChannel)
    {
        throw DirectXlUsageError("missing required option --xl-channel (1-based channel number)");
    }
    if (!haveExpected)
    {
        throw DirectXlUsageError("missing required option --expect-xl <hw_type,hw_index,serial,hw_channel>");
    }
    return options;
}

int run_direct_xl(const DirectXlOptions& options, const DirectXlRuntimeConfig& config)
{
    const auto writeOut = [&](std::string_view text) -> bool {
        if (config.write_stdout)
        {
            return config.write_stdout(text);
        }
        return cli::write_text(stdout, text);
    };
    const auto writeErr = [&](std::string_view text) {
        if (config.write_stderr)
        {
            config.write_stderr(text);
            return;
        }
        cli::write_text(stderr, text);
    };
    const auto stdinIsPipe = [&]() -> bool {
        if (config.stdin_is_pipe)
        {
            return config.stdin_is_pipe();
        }
        return stdin_is_dedicated_pipe();
    };
    const auto pollStdinEof = [&]() noexcept -> bool {
        if (config.poll_stdin_eof)
        {
            try
            {
                return config.poll_stdin_eof();
            }
            catch (...)
            {
                return false;
            }
        }
        return poll_stdin_pipe_eof();
    };

    // 1. Notification state, signal guard, clock, and stop predicate declared FIRST so they
    //    outlive all threads and joins on both normal exit and exception unwind.
    DirectRunState state;
    ScopedStopSignals signals(config.handle_stop_signals);
    step::SteadyRealTimeClock clock;
    std::atomic<bool> stdinEofStop{false};

    // Only the owner thread ever inspects standard input; worker threads read lock-free atomics.
    const auto pollOwnerStdinStop = [&]() noexcept -> bool {
        if (!options.stop_on_stdin_eof)
        {
            return false;
        }
        if (stdinEofStop.load(std::memory_order_acquire))
        {
            return true;
        }
        if (pollStdinEof())
        {
            stdinEofStop.store(true, std::memory_order_release);
            return true;
        }
        return false;
    };

    const auto stopRequested = [&]() noexcept {
        return signals.signal_received() || stdinEofStop.load(std::memory_order_acquire) ||
               (config.stop_requested != nullptr && config.stop_requested->load(std::memory_order_acquire));
    };

    if (options.stop_on_stdin_eof)
    {
        if (!stdinIsPipe())
        {
            writeErr("error: --stop-on-stdin-eof requires standard input to be a dedicated pipe\n");
            return cli::kExitSetupFailed;
        }
        if (pollOwnerStdinStop())
        {
            return cli::kExitOk;
        }
    }

    // 2. Resource ownership order (reverse destruction order guarantees ordered cleanup on any unwind):
    //    xl_driver -> xl_port -> adapter -> channel -> diagnostic -> host -> rt_driver.
    std::unique_ptr<vector_xl::XlDriver> xl_driver;
    std::unique_ptr<vector_xl::XlCanPort> xl_port;
    std::unique_ptr<can_bridge::ExternalPortAdapter> adapter;
    std::unique_ptr<can::RawChannel> channel;
    std::unique_ptr<DiagnosticClient> diagnostic;
    std::unique_ptr<can::Host> host;
    std::unique_ptr<step::RealTimeDriver> rt_driver;

    // Ordered owner teardown: driver.stop -> adapter.close -> port destroy -> driver release.
    const auto teardown = [&]() noexcept {
        if (rt_driver)
        {
            rt_driver->stop();
        }
        if (adapter)
        {
            adapter->close();
        }
        rt_driver.reset();
        host.reset();
        diagnostic.reset();
        channel.reset();
        adapter.reset();
        xl_port.reset();
        xl_driver.reset();
    };

    const auto onFailure = [&state](const std::string& reason) { state.notify_failure(reason); };
    const auto flushMonitorNotice = [&](std::unique_lock<std::mutex>& lock) {
        while (state.pending_monitor_unavailable)
        {
            const std::string reason = std::move(*state.pending_monitor_unavailable);
            state.pending_monitor_unavailable.reset();
            lock.unlock();
            writeErr(format_monitor_unavailable_line(reason));
            lock.lock();
        }
    };

    if (stopRequested())
    {
        return cli::kExitOk;
    }

    try
    {
        xl_driver = std::make_unique<vector_xl::XlDriver>();
        // Single enumeration: select, verify all 4 expected fields + uniqueness, then pass directly to open.
        const std::vector<vector_xl::XlChannelInfo> channels = xl_driver->channels();
        const vector_xl::XlChannelInfo selected =
            vector_xl::select_channel(channels, options.target, options.channel, options.expected);

        vector_xl::XlCanPortOptions portOptions = config.port_options;
        auto userOnMonitorUnavailable = std::move(portOptions.on_monitor_unavailable);
        portOptions.on_monitor_unavailable =
            [&state, prev = std::move(userOnMonitorUnavailable)](std::string_view reason) {
                if (prev)
                {
                    try
                    {
                        prev(reason);
                    }
                    catch (...)
                    {
                    }
                }
                state.notify_monitor_unavailable(reason);
            };

        xl_port = std::make_unique<vector_xl::XlCanPort>(*xl_driver, selected, std::move(portOptions));

        // Prepare notification target BEFORE ExternalPortAdapter calls xl_port->start().
        can_bridge::ExternalPortAdapterOptions adapterOptions;
        adapterOptions.on_fault = onFailure;
        adapter = std::make_unique<can_bridge::ExternalPortAdapter>(*xl_port, clock, std::move(adapterOptions));

        channel = std::make_unique<can::RawChannel>();
        diagnostic = std::make_unique<DiagnosticClient>(
            *channel, DiagnosticOptions{.on_result = [&state](const DiagnosticResult& r) { state.notify_result(r); }});

        host = std::make_unique<can::Host>();
        host->add(*channel, *adapter);
        host->set_application([diag = diagnostic.get(), &state, &stopRequested](SimTime now) {
            if (stopRequested())
            {
                return;
            }
            diag->step(now);
            state.notify_first_step();
        });

        step::RealTimeDriverOptions driverOptions;
        driverOptions.on_failure = onFailure;
        rt_driver = std::make_unique<step::RealTimeDriver>(*host, clock, std::move(driverOptions));
        rt_driver->start();
    }
    catch (const std::exception& e)
    {
        teardown();
        writeErr("error: " + std::string(e.what()) + "\n");
        return cli::kExitSetupFailed;
    }

    // 3. Ready gate: emit 'vector-xl-ready' once from the owner thread only after port activation
    //    and the first Host application step completed normally, with no stop or fault winning first.
    //    Cross-thread events (first step, fault, monitor-unavailable, result) wake cv immediately;
    //    bounded wait_for polls OS signals and (when enabled) dedicated-stdin EOF on the owner thread.
    bool readyEmitted = false;
    {
        std::unique_lock lock(state.mutex);
        while (true)
        {
            flushMonitorNotice(lock);
            if (options.stop_on_stdin_eof && !stdinEofStop.load(std::memory_order_acquire))
            {
                lock.unlock();
                (void)pollOwnerStdinStop();
                lock.lock();
                if (state.pending_monitor_unavailable)
                {
                    continue;
                }
            }
            if (state.first_step_reached.load(std::memory_order_acquire) || state.failure_reason.has_value() ||
                stopRequested())
            {
                break;
            }
            state.cv.wait_for(lock, kSignalPollInterval);
        }
        readyEmitted = state.first_step_reached.load(std::memory_order_acquire) && !state.failure_reason &&
                       !stopRequested();
    }

    bool readyWriteFailed = false;
    if (readyEmitted && !writeOut(std::string(kReadyLine) + "\n"))
    {
        writeErr("error: failed to write vector-xl-ready to stdout\n");
        readyWriteFailed = true;
        readyEmitted = false;
    }

    // 4. Running wait: stay active (keeping the port open & monitored even after timeout/send_failed)
    //    until a stop request or a runtime fault/driver failure arrives.
    if (readyEmitted)
    {
        std::unique_lock lock(state.mutex);
        while (true)
        {
            flushMonitorNotice(lock);
            if (state.pending_result)
            {
                const DiagnosticResult snap = *state.pending_result;
                state.pending_result.reset();
                lock.unlock();
                static_cast<void>(writeOut(format_result_line(snap)));
                lock.lock();
                continue;
            }
            if (options.stop_on_stdin_eof && !stdinEofStop.load(std::memory_order_acquire))
            {
                lock.unlock();
                (void)pollOwnerStdinStop();
                lock.lock();
                if (state.pending_monitor_unavailable || state.pending_result)
                {
                    continue;
                }
            }
            if (state.failure_reason || stopRequested())
            {
                break;
            }
            state.cv.wait_for(lock, kSignalPollInterval);
        }
    }

    // 5. Ordered owner teardown; `clock` and `state` stay alive throughout all joins.
    teardown();

    {
        std::unique_lock lock(state.mutex);
        flushMonitorNotice(lock);
    }
    if (readyEmitted && state.pending_result)
    {
        static_cast<void>(writeOut(format_result_line(*state.pending_result)));
    }

    if (readyWriteFailed)
    {
        return cli::kExitSetupFailed;
    }
    if (state.failure_reason)
    {
        writeErr("error: " + *state.failure_reason + "\n");
        return cli::kExitFailed;
    }
    return cli::kExitOk;
}

void finish_direct_xl_console_close([[maybe_unused]] int exit_code) noexcept
{
#ifdef _WIN32
    g_exit_code.store(exit_code, std::memory_order_release);
    if (g_stopped_event != nullptr)
    {
        (void)SetEvent(g_stopped_event);
    }
#endif
}

} // namespace vehicle_sil::diagnostic_example
