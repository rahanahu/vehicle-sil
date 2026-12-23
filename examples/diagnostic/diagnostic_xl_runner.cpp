// SPDX-License-Identifier: MIT
#include "diagnostic_xl_runner.hpp"

#include "vehicle_sil/can/host.hpp"
#include "vehicle_sil/can/raw_channel.hpp"
#include "vehicle_sil/can_bridge/external_port_adapter.hpp"
#include "vehicle_sil/cli/console.hpp"
#include "vehicle_sil/step/real_time_clock.hpp"
#include "vehicle_sil/step/real_time_driver.hpp"

#include <atomic>
#include <charconv>
#include <chrono>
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
#endif

namespace vehicle_sil::diagnostic_example {
namespace {

constexpr unsigned kMaxChannelNumber = 64;
constexpr auto kSignalPollInterval = std::chrono::milliseconds(20);

std::atomic<int> g_stop_requested{0};
static_assert(std::atomic<int>::is_always_lock_free);

extern "C" void on_stop_signal(int)
{
    g_stop_requested.store(1, std::memory_order_relaxed);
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
#ifdef _WIN32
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
        std::signal(SIGINT, old_int_);
        std::signal(SIGTERM, old_term_);
#ifdef SIGBREAK
        std::signal(SIGBREAK, old_break_);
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

std::string format_tuple(std::uint32_t hw_type, std::uint32_t hw_index, std::uint32_t serial, std::uint32_t hw_channel)
{
    return std::to_string(hw_type) + "," + std::to_string(hw_index) + "," + std::to_string(serial) + "," +
           std::to_string(hw_channel);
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
    bool first_app_step_reached = false;
    std::optional<std::string> failure_reason;
    std::optional<DiagnosticResult> recorded_result;

    void notify_first_step() noexcept
    {
        {
            const std::lock_guard lock(mutex);
            if (first_app_step_reached)
            {
                return;
            }
            first_app_step_reached = true;
        }
        cv.notify_all();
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
            cv.notify_all();
        }
        catch (...)
        {
        }
    }

    void notify_result(const DiagnosticResult& result) noexcept
    {
        try
        {
            {
                const std::lock_guard lock(mutex);
                recorded_result = result;
            }
            cv.notify_all();
        }
        catch (...)
        {
        }
    }
};

struct ScopedStopHandleBinding
{
    DirectXlStopHandle* handle = nullptr;
    ScopedStopHandleBinding(DirectXlStopHandle* h, std::mutex* m, std::condition_variable* cv) : handle(h)
    {
        if (handle != nullptr)
        {
            handle->attach_waiter(m, cv);
        }
    }
    ~ScopedStopHandleBinding()
    {
        if (handle != nullptr)
        {
            handle->detach_waiter();
        }
    }
    ScopedStopHandleBinding(const ScopedStopHandleBinding&) = delete;
    ScopedStopHandleBinding& operator=(const ScopedStopHandleBinding&) = delete;
};

} // namespace

void DirectXlStopHandle::request_stop() noexcept
{
    stop_.store(true, std::memory_order_release);
    // Keep waiter_mutex_ held across notify_all() so detach_waiter() (and destruction of the
    // waiter's DirectRunState) cannot run concurrently with notify_all(). Lock order is strictly
    // waiter_mutex_ -> state.mutex; detach_waiter/attach_waiter never hold state.mutex.
    const std::lock_guard lock(waiter_mutex_);
    if (target_mutex_ != nullptr && target_cv_ != nullptr)
    {
        {
            const std::lock_guard stateLock(*target_mutex_);
        }
        target_cv_->notify_all();
    }
}

bool DirectXlStopHandle::stop_requested() const noexcept
{
    return stop_.load(std::memory_order_acquire);
}

void DirectXlStopHandle::attach_waiter(std::mutex* mutex, std::condition_variable* cv) noexcept
{
    const std::lock_guard lock(waiter_mutex_);
    target_mutex_ = mutex;
    target_cv_ = cv;
}

void DirectXlStopHandle::detach_waiter() noexcept
{
    const std::lock_guard lock(waiter_mutex_);
    target_mutex_ = nullptr;
    target_cv_ = nullptr;
}

ExpectedXlChannel parse_expected_xl(std::string_view text)
{
    std::vector<std::string_view> parts;
    std::size_t start = 0;
    while (true)
    {
        const std::size_t comma = text.find(',', start);
        if (comma == std::string_view::npos)
        {
            parts.push_back(text.substr(start));
            break;
        }
        parts.push_back(text.substr(start, comma - start));
        start = comma + 1;
    }
    if (parts.size() != 4)
    {
        throw DirectXlUsageError("--expect-xl requires 4 comma-separated non-negative decimal integers "
                                 "<hw_type,hw_index,serial,hw_channel>, got '" +
                                 std::string(text) + "'");
    }
    ExpectedXlChannel out;
    out.hw_type = parse_decimal_u32(parts[0], "--expect-xl hw_type");
    out.hw_index = parse_decimal_u32(parts[1], "--expect-xl hw_index");
    out.serial = parse_decimal_u32(parts[2], "--expect-xl serial");
    out.hw_channel = parse_decimal_u32(parts[3], "--expect-xl hw_channel");
    return out;
}

std::string direct_xl_usage()
{
    return "usage:\n"
           "  vehicle_sil_diagnostic_xl --xl-target <virtual|physical> --xl-channel <n>\n"
           "                            --expect-xl <hw_type,hw_index,serial,hw_channel>\n"
           "\n"
           "Runs the test-only diagnostic example (0x701 -> 0x709, 1-byte correlation, 30 ms timeout)\n"
           "directly on a Vector XL CAN channel without SIL Kit. Prints 'vector-xl-ready' on stdout\n"
           "once the port is active and the first real-time step has completed.\n"
           "\n"
           "  --xl-target <target>   virtual: Vector Virtual CAN, physical: CAN hardware\n"
           "  --xl-channel <n>       1-based channel number within the target\n"
           "  --expect-xl <4-tuple>  expected hw_type,hw_index,serial,hw_channel from\n"
           "                         vehicle_sil_vector_xl_bridge --list-targets --json (can object)\n"
           "  --help, -h             this text\n";
}

DirectXlOptions parse_direct_xl_options(const std::vector<std::string_view>& args)
{
    DirectXlOptions options;
    bool haveTarget = false;
    bool haveChannel = false;
    bool haveExpected = false;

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
            options.expected = parse_expected_xl(value);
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

vector_xl::XlChannelInfo select_verified_channel(const std::vector<vector_xl::XlChannelInfo>& channels,
                                                 vector_xl::XlTarget target, unsigned channel,
                                                 const ExpectedXlChannel& expected)
{
    vector_xl::XlChannelInfo selected;
    try
    {
        selected = vector_xl::select_channel(channels, target, channel);
    }
    catch (const vector_xl::ChannelSelectionError& e)
    {
        throw DirectXlSetupError(std::string(e.what()) + "; re-select the target channel before starting");
    }

    const bool matched = selected.hw_type == expected.hw_type && selected.hw_index == expected.hw_index &&
                         selected.serial_number == expected.serial && selected.hw_channel == expected.hw_channel;
    if (!matched)
    {
        throw DirectXlSetupError(
            "selected " + std::string(vector_xl::to_string(target)) + " channel " + std::to_string(channel) + " (\"" +
            selected.name + "\") has hw_type,hw_index,serial,hw_channel=" +
            format_tuple(selected.hw_type, selected.hw_index, selected.serial_number, selected.hw_channel) +
            ", expected " + format_tuple(expected.hw_type, expected.hw_index, expected.serial, expected.hw_channel) +
            "; channel order changed — re-select the target channel");
    }

    // Reject indistinguishable channels in the same enumeration that share the exact same 4-tuple.
    std::size_t matchingCount = 0;
    for (const auto& candidate : vector_xl::selectable_channels(channels, target))
    {
        const auto& info = candidate.info;
        if (info.hw_type == expected.hw_type && info.hw_index == expected.hw_index &&
            info.serial_number == expected.serial && info.hw_channel == expected.hw_channel)
        {
            ++matchingCount;
        }
    }
    if (matchingCount != 1)
    {
        throw DirectXlSetupError(
            "selected " + std::string(vector_xl::to_string(target)) + " channel " + std::to_string(channel) +
            " is indistinguishable (" + std::to_string(matchingCount) +
            " channels share hw_type,hw_index,serial,hw_channel=" +
            format_tuple(expected.hw_type, expected.hw_index, expected.serial, expected.hw_channel) +
            "); re-select a uniquely identifiable channel");
    }
    return selected;
}

DirectXlRunResult run_direct_xl(const DirectXlOptions& options, const DirectXlRuntimeConfig& config,
                                DirectXlStopHandle* stop_handle)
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

    DirectXlRunResult result;

    // 1. Notification state and signal guard declared FIRST so they outlive all threads and joins.
    DirectRunState state;
    ScopedStopSignals signals(config.handle_stop_signals);
    ScopedStopHandleBinding handleBinding(stop_handle, &state.mutex, &state.cv);

    const auto stopRequested = [&]() noexcept {
        return signals.signal_received() || (stop_handle != nullptr && stop_handle->stop_requested());
    };

    // 2. Resource ownership order (reverse destruction order guarantees ordered cleanup on throw too):
    //    xl_driver -> xl_port -> adapter -> channel -> diagnostic -> host -> rt_driver.
    std::unique_ptr<vector_xl::XlDriver> xl_driver;
    std::unique_ptr<vector_xl::XlCanPort> xl_port;
    std::unique_ptr<can_bridge::ExternalPortAdapter> adapter;
    std::unique_ptr<can::RawChannel> channel;
    std::unique_ptr<DiagnosticClient> diagnostic;
    std::unique_ptr<can::Host> host;
    std::unique_ptr<step::RealTimeDriver> rt_driver;
    std::optional<step::SteadyRealTimeClock> owned_clock;

    const auto onFailure = [&state](const std::string& reason) { state.notify_failure(reason); };

    try
    {
        xl_driver = std::make_unique<vector_xl::XlDriver>();
        // Single enumeration: select, verify all 4 expected fields + distinguishability, then pass directly to open.
        const std::vector<vector_xl::XlChannelInfo> channels = xl_driver->channels();
        const vector_xl::XlChannelInfo selected =
            select_verified_channel(channels, options.target, options.channel, options.expected);

        xl_port = std::make_unique<vector_xl::XlCanPort>(*xl_driver, selected, config.port_options);

        step::RealTimeClock* clock = config.clock;
        if (clock == nullptr)
        {
            owned_clock.emplace();
            clock = &*owned_clock;
        }

        // Prepare notification target BEFORE ExternalPortAdapter calls xl_port->start().
        can_bridge::ExternalPortAdapterOptions adapterOptions;
        adapterOptions.on_fault = onFailure;
        adapter = std::make_unique<can_bridge::ExternalPortAdapter>(*xl_port, *clock, std::move(adapterOptions));

        channel = std::make_unique<can::RawChannel>();
        DiagnosticOptions diagOptions = config.diagnostic_options;
        auto userOnResult = std::move(diagOptions.on_result);
        diagOptions.on_result = [&state, userOnResult = std::move(userOnResult)](const DiagnosticResult& r) {
            state.notify_result(r);
            if (userOnResult)
            {
                userOnResult(r);
            }
        };
        diagnostic = std::make_unique<DiagnosticClient>(*channel, std::move(diagOptions));

        host = std::make_unique<can::Host>();
        host->add(*channel, *adapter);
        bool firstStepSignalled = false;
        host->set_application([&](SimTime now) {
            diagnostic->step(now);
            if (!firstStepSignalled)
            {
                firstStepSignalled = true;
                state.notify_first_step();
            }
        });

        step::RealTimeDriverOptions driverOptions = config.driver_options;
        driverOptions.on_failure = onFailure;
        rt_driver = std::make_unique<step::RealTimeDriver>(*host, *clock, std::move(driverOptions));
        rt_driver->start();
    }
    catch (const std::exception& e)
    {
        writeErr("error: " + std::string(e.what()) + "\n");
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
        result.exit_code = cli::kExitSetupFailed;
        return result;
    }

    // 3. Ready gate: emit 'vector-xl-ready' once from the owner thread only after port activation
    //    and the first Host application step completed normally, with no stop or fault winning first.
    bool shouldEmitReady = false;
    {
        std::unique_lock lock(state.mutex);
        while (!state.first_app_step_reached && !state.failure_reason && !stopRequested())
        {
            state.cv.wait_for(lock, kSignalPollInterval);
        }
        shouldEmitReady = state.first_app_step_reached && !state.failure_reason && !stopRequested() && adapter->is_open();
    }

    bool readyWriteFailed = false;
    if (shouldEmitReady)
    {
        if (!writeOut(std::string(kReadyLine) + "\n"))
        {
            writeErr("error: failed to write vector-xl-ready to stdout\n");
            readyWriteFailed = true;
        }
        else
        {
            result.ready_emitted = true;
        }
    }

    // 4. Running wait: stay active (keeping the port open & monitored even after timeout/send_failed)
    //    until a stop request or a runtime fault/driver failure arrives.
    bool resultPrinted = false;
    if (result.ready_emitted)
    {
        std::unique_lock lock(state.mutex);
        while (true)
        {
            if (state.recorded_result && !resultPrinted)
            {
                const DiagnosticResult snap = *state.recorded_result;
                resultPrinted = true;
                lock.unlock();
                static_cast<void>(writeOut(format_result_line(snap)));
                lock.lock();
            }
            if (state.failure_reason || stopRequested())
            {
                break;
            }
            state.cv.wait_for(lock, kSignalPollInterval);
        }
    }

    // 5. Ordered owner teardown: driver.stop -> adapter.close -> port destroy -> driver release.
    //    `state` stays alive throughout all joins.
    rt_driver->stop();
    adapter->close();

    // Snapshot diagnostic outcome after driver.stop() joined the driver thread (never overwritten by Fault).
    result.diagnostic_result = diagnostic->last_result();
    result.diagnostic_stats = diagnostic->statistics();
    {
        const std::lock_guard lock(state.mutex);
        result.fault_reason = state.failure_reason;
    }

    if (result.ready_emitted && !resultPrinted && result.diagnostic_result)
    {
        static_cast<void>(writeOut(format_result_line(*result.diagnostic_result)));
    }

    rt_driver.reset();
    host.reset();
    diagnostic.reset();
    channel.reset();
    adapter.reset();
    xl_port.reset();
    xl_driver.reset();

    if (readyWriteFailed)
    {
        result.exit_code = cli::kExitSetupFailed;
    }
    else if (result.fault_reason)
    {
        writeErr("error: " + *result.fault_reason + "\n");
        result.exit_code = cli::kExitFailed;
    }
    else
    {
        result.stopped = true;
        result.exit_code = cli::kExitOk;
    }
    return result;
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
