// SPDX-License-Identifier: MIT
#include "vehicle_sil/launch/monitor.hpp"

#include "format/exit_codes.hpp"

#include "vehicle_sil/core/registry_uri.hpp"
#include "vehicle_sil/core/sim_time.hpp"
#include "vehicle_sil/launch/execution_runtime.hpp"
#include "vehicle_sil/runner/detail/can_monitor_session.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <condition_variable>
#include <cstdio>
#include <deque>
#include <exception>
#include <memory>
#include <mutex>
#include <span>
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
#include <unistd.h>
#endif

namespace vehicle_sil::launch {

namespace {

constexpr int kExitOk = 0;
constexpr int kExitSetupFailed = 3;
constexpr int kExitUsage = 4;
constexpr std::size_t kTextWriteChunk = 4096;

long current_pid() noexcept
{
#ifdef _WIN32
    return static_cast<long>(GetCurrentProcessId());
#else
    return static_cast<long>(::getpid());
#endif
}

bool has_control_char(std::string_view s) noexcept
{
    return std::any_of(s.begin(), s.end(), [](char c) {
        const auto u = static_cast<unsigned char>(c);
        return u < 0x20u || u == 0x7Fu;
    });
}

bool is_blank(std::string_view s) noexcept
{
    return s.find_first_not_of(" \t") == std::string_view::npos;
}

std::string rewrite_registry_flag(std::string err)
{
    constexpr std::string_view kExternalFlag = "--external-registry";
    if (err.rfind(kExternalFlag, 0) == 0)
    {
        err.replace(0, kExternalFlag.size(), "--registry");
    }
    return err;
}

} // namespace

namespace detail {

struct MonitorTextWriter::State
{
    State(EventStream::Write out_cb, std::function<void(std::string_view)> err_cb,
          std::function<void(std::string_view)> main_err_cb, std::shared_ptr<MonitorStop> stop_sig) :
      out(std::move(out_cb)), err(std::move(err_cb)), main_err(std::move(main_err_cb)), stop(std::move(stop_sig))
    {
    }

    EventStream::Write out;
    std::function<void(std::string_view)> err;
    std::function<void(std::string_view)> main_err;
    std::shared_ptr<MonitorStop> stop;
    std::mutex mutex;
    std::condition_variable work;
    std::condition_variable done;
    std::deque<std::string> queue;
    std::size_t queued_bytes = 0;
    std::uint64_t overflow_dropped = 0;
    bool ending = false;
    bool abort_now = false;
    bool closed = false;
    bool writer_done = false;
};

MonitorTextWriter::MonitorTextWriter(EventStream::Write out, std::function<void(std::string_view)> err,
                                     std::function<void(std::string_view)> main_err,
                                     std::shared_ptr<MonitorStop> stop) :
  state_(std::make_shared<State>(std::move(out), std::move(err), std::move(main_err), std::move(stop))),
  worker_([state = state_] { write_loop(state); })
{
}

MonitorTextWriter::~MonitorTextWriter()
{
    static_cast<void>(finish(std::chrono::milliseconds{5}, {}));
}

void MonitorTextWriter::enqueue(std::string chunk)
{
    if (chunk.empty())
    {
        return;
    }
    const std::lock_guard lock(state_->mutex);
    if (state_->closed || state_->ending || state_->abort_now || !state_->out)
    {
        return;
    }
    while (!state_->queue.empty() &&
           (state_->queue.size() >= kMaxChunks || state_->queued_bytes + chunk.size() > kMaxBytes))
    {
        state_->queued_bytes -= state_->queue.front().size();
        state_->queue.pop_front();
        ++state_->overflow_dropped;
    }
    state_->queued_bytes += chunk.size();
    state_->queue.push_back(std::move(chunk));
    state_->work.notify_one();
}

bool MonitorTextWriter::finish(std::chrono::milliseconds flush_budget, const std::function<void()>& cancel_write)
{
    if (finished_)
    {
        return joined_;
    }
    finished_ = true;

    std::uint64_t dropped = 0;
    bool aborted = false;
    {
        std::unique_lock lock(state_->mutex);
        state_->ending = true;
        state_->work.notify_all();
        const auto initial_wait =
            flush_budget > std::chrono::milliseconds::zero() ? flush_budget : std::chrono::milliseconds{5};
        static_cast<void>(
            state_->done.wait_for(lock, initial_wait, [this] { return state_->writer_done || state_->closed; }));
        if (!state_->writer_done)
        {
            state_->abort_now = true;
            aborted = true;
            state_->queue.clear();
            state_->queued_bytes = 0;
            state_->work.notify_all();
            lock.unlock();
            if (cancel_write)
            {
                cancel_write();
            }
            lock.lock();
            const auto cancel_wait =
                cancel_write ? std::chrono::milliseconds{2000} : std::chrono::milliseconds{250};
            static_cast<void>(state_->done.wait_for(lock, cancel_wait, [this] { return state_->writer_done; }));
        }
        dropped = state_->overflow_dropped;
        state_->overflow_dropped = 0;
        joined_ = state_->writer_done;
    }
    const auto& main_err = state_->main_err ? state_->main_err : state_->err;
    if (dropped > 0 && !aborted && main_err)
    {
        main_err("warning: CAN monitor omitted " + std::to_string(dropped) +
                 " text output chunk(s) because stdout fell behind");
    }
    if (worker_.joinable())
    {
        if (joined_)
        {
            worker_.join();
        }
        else
        {
            worker_.detach();
        }
    }
    return joined_;
}

void MonitorTextWriter::write_loop(const std::shared_ptr<State>& s)
{
    // Declared before `lock` so writer_done is only published AFTER `lock` releases and AFTER any
    // blocking `err_cb` call has returned; if `err_cb` stalls on a full stderr pipe, finish() hits
    // its bounded wait and detaches instead of blocking forever in worker_.join().
    struct MarkDone
    {
        std::shared_ptr<State> state;
        ~MarkDone() noexcept
        {
            {
                const std::lock_guard lock(state->mutex);
                state->writer_done = true;
            }
            state->done.notify_all();
        }
    } mark_done{s};

    std::unique_lock lock(s->mutex);
    while (true)
    {
        s->work.wait(lock, [&s] { return !s->queue.empty() || s->ending || s->abort_now || s->closed; });
        if (s->closed || s->abort_now || (s->ending && s->queue.empty()))
        {
            return;
        }
        std::string chunk = std::move(s->queue.front());
        s->queued_bytes -= chunk.size();
        s->queue.pop_front();
        auto out_cb = s->out;
        auto err_cb = s->err;
        auto stop_sig = s->stop;

        for (std::size_t done = 0; done < chunk.size();)
        {
            std::size_t size = std::min(kTextWriteChunk, chunk.size() - done);
            while (size > 1 && done + size < chunk.size() &&
                   (static_cast<unsigned char>(chunk[done + size]) & 0xC0u) == 0x80u)
            {
                --size;
            }
            lock.unlock();
            const EventWrite wrote =
                out_cb ? out_cb(std::string_view(chunk).substr(done, size)) : EventWrite{size, false, {}};
            lock.lock();
            if (s->abort_now || s->closed)
            {
                return;
            }
            if (wrote.failed)
            {
                s->closed = true;
                s->queue.clear();
                s->queued_bytes = 0;
                s->done.notify_all();
                const std::string write_err =
                    wrote.error.empty() ? std::string("the standard output cannot be written") : wrote.error;
                lock.unlock();
                if (stop_sig)
                {
                    stop_sig->request_stop();
                }
                if (err_cb)
                {
                    err_cb("vehicle_sil_launch: cannot write CAN monitor output (" + write_err + "): monitor ends");
                }
                return;
            }
            if (wrote.bytes > 0)
            {
                done += std::min(wrote.bytes, chunk.size() - done);
            }
        }
    }
}

std::unique_ptr<EventStream> make_monitor_event_stream(const MonitorHostOptions& host,
                                                       std::shared_ptr<MonitorStop> stop,
                                                       std::shared_ptr<std::atomic<bool>> shutting_down)
{
    EventStream::Write out_cb =
        host.out ? host.out : EventStream::Write([](std::string_view b) { return EventWrite{b.size(), false, {}}; });
    auto err_cb = host.err;
    auto cancel_write = host.cancel_write;
    return std::make_unique<EventStream>(
        std::move(out_cb),
        [stop = std::move(stop), err_cb = std::move(err_cb), cancel_write = std::move(cancel_write),
         shutting_down = std::move(shutting_down)](const std::string& reason) {
            if (shutting_down->load(std::memory_order_acquire))
            {
                return;
            }
            if (stop)
            {
                stop->request_stop();
            }
            if (cancel_write)
            {
                cancel_write();
            }
            if (err_cb)
            {
                err_cb("vehicle_sil_launch: cannot write the events (" + reason + "): monitor ends");
            }
        },
        host.event_stream_options);
}

bool shutdown_monitor_event_stream(EventStream& s, std::chrono::milliseconds budget,
                                   const std::shared_ptr<std::atomic<bool>>& shutting_down,
                                   const std::function<void()>& cancel_write)
{
    if (s.closed())
    {
        static_cast<void>(s.wait_on_closed(std::chrono::seconds{2}));
        shutting_down->store(true, std::memory_order_release);
        if (cancel_write)
        {
            cancel_write();
        }
        return s.shutdown();
    }
    static_cast<void>(s.wait_written(budget));
    if (s.closed())
    {
        static_cast<void>(s.wait_on_closed(std::chrono::seconds{2}));
    }
    shutting_down->store(true, std::memory_order_release);
    if (cancel_write)
    {
        cancel_write();
    }
    return s.shutdown();
}

} // namespace detail

std::optional<std::string> validate_monitor_request(const MonitorRequest& request)
{
    if (request.registry_uri.empty())
    {
        return "monitor requires --registry <silkit://loopback-host:port> (e.g. --registry silkit://127.0.0.1:8500)";
    }
    const std::string normalized_uri = normalize_loopback_registry_uri(request.registry_uri);
    if (std::string err = external_registry_uri_error(normalized_uri); !err.empty())
    {
        return rewrite_registry_flag(std::move(err));
    }

    const auto& nets = request.can_networks();
    if (nets.empty())
    {
        return "monitor requires at least one --network <name>";
    }
    if (nets.size() > kMaxMonitorNetworks)
    {
        return "monitor accepts at most " + std::to_string(kMaxMonitorNetworks) + " --network names (got " +
               std::to_string(nets.size()) + ")";
    }
    for (std::size_t i = 0; i < nets.size(); ++i)
    {
        const std::string& net = nets[i];
        if (net.empty() || is_blank(net))
        {
            return "--network must not be empty";
        }
        if (has_control_char(net))
        {
            return "--network must not contain control characters";
        }
        for (std::size_t j = 0; j < i; ++j)
        {
            if (nets[j] == net)
            {
                return "--network " + net + " is given twice: specify each network once";
            }
        }
    }

    if (!request.participant_name.empty())
    {
        if (is_blank(request.participant_name))
        {
            return "--name must not be empty";
        }
        if (has_control_char(request.participant_name))
        {
            return "--name must not contain control characters";
        }
    }

    if (request.timeout_ms)
    {
        const auto ms = request.timeout_ms->count();
        if (ms < 1 || ms > kMaxMonitorTimeoutMs)
        {
            return "--timeout-ms must be between 1 and " + std::to_string(kMaxMonitorTimeoutMs);
        }
    }
    return std::nullopt;
}

void handle_monitor_stdin_command(const runner::Command& command, MonitorStop& stop,
                                  const std::function<void(std::string_view)>& err)
{
    if (command.accepted && command.is_stop())
    {
        stop.request_stop();
        return;
    }
    if (!err)
    {
        return;
    }
    if (!command.accepted)
    {
        err("vehicle_sil_launch: a line of the standard input was ignored: " + command.message);
        return;
    }
    err("vehicle_sil_launch: a line of the standard input was ignored: monitor accepts only {\"command\":\"stop\"} "
        "(got '" +
        command.name.value_or("") + "')");
}

std::string format_monitor_frame_line(const std::vector<std::string>& can_networks,
                                      const runner::CapturedCanFrame& f)
{
    std::string line;
    line.reserve(96);

    if (f.untimed())
    {
        line += '-';
    }
    else
    {
        std::array<char, 32> ts_buf{};
        const double ms = static_cast<double>(to_ns(f.at)) / 1'000'000.0;
        const int n = std::snprintf(ts_buf.data(), ts_buf.size(), "%.3f", ms);
        if (n > 0)
        {
            line.append(ts_buf.data(), static_cast<std::size_t>(n));
        }
        else
        {
            line += '-';
        }
    }

    line += "  ";
    if (f.net_idx < can_networks.size())
    {
        line += can_networks[f.net_idx];
    }
    else
    {
        line += '#';
        line += std::to_string(f.net_idx);
    }

    line += "  ";
    line += f.extended() ? "EXT" : "STD";
    if (f.fd())
    {
        line += " FD";
    }
    if (f.rtr())
    {
        line += " RTR";
    }

    std::array<char, 16> id_buf{};
    const std::uint32_t masked_id = f.id & (f.extended() ? 0x1FFFFFFFu : 0x7FFu);
    const int id_len =
        std::snprintf(id_buf.data(), id_buf.size(), f.extended() ? "  0x%08X" : "  0x%03X", masked_id);
    if (id_len > 0)
    {
        line.append(id_buf.data(), static_cast<std::size_t>(id_len));
    }

    line += "  [";
    line += std::to_string(std::min<unsigned>(f.dlc, 15u));
    line += ']';

    const std::size_t max_len = f.fd() ? std::size_t{64} : std::size_t{8};
    const std::size_t len = f.rtr() ? std::size_t{0} : std::min<std::size_t>(f.data_len, max_len);
    if (len > 0)
    {
        static constexpr char kHex[] = "0123456789ABCDEF";
        line += "  ";
        for (std::size_t i = 0; i < len; ++i)
        {
            line += kHex[(f.data[i] >> 4) & 0x0Fu];
            line += kHex[f.data[i] & 0x0Fu];
        }
    }
    line += '\n';
    return line;
}

int run_monitor(const MonitorRequest& request, std::shared_ptr<MonitorStop> stop, MonitorHostOptions host)
{
    if (host.output_joined != nullptr)
    {
        *host.output_joined = true;
    }
    if (!stop)
    {
        stop = std::make_shared<MonitorStop>();
    }
    const auto& main_err = host.main_err ? host.main_err : host.err;
    if (const auto bad = validate_monitor_request(request))
    {
        if (main_err)
        {
            main_err("error: " + *bad);
        }
        return kExitUsage;
    }

    const long pid = host.pid > 0 ? host.pid : current_pid();
    const std::string participant_name =
        request.participant_name.empty() ? ("vehicle_sil_can_monitor_" + std::to_string(pid)) : request.participant_name;
    const std::string instance =
        host.launcher_instance.empty() ? new_launcher_instance() : host.launcher_instance;
    const auto& nets = request.can_networks();

    const auto is_stopped = [&stop, &host]() noexcept {
        if (host.signal_interrupted && host.signal_interrupted())
        {
            stop->request_signal_stop_async_safe();
        }
        return stop->stop_requested();
    };

    const auto shutting_down = std::make_shared<std::atomic<bool>>(false);
    const auto make_event_stream = [&]() {
        return detail::make_monitor_event_stream(host, stop, shutting_down);
    };
    const auto shutdown_event_stream = [&](EventStream& s, std::chrono::milliseconds budget) -> bool {
        return detail::shutdown_monitor_event_stream(s, budget, shutting_down, host.cancel_write);
    };

    const std::string normalized_registry_uri = normalize_loopback_registry_uri(request.registry_uri);

    runner::detail::CanMonitorSession session;
    runner::detail::CanMonitorSessionOptions session_opts;
    session_opts.participant_name = participant_name;
    session_opts.registry_uri = normalized_registry_uri;
    session_opts.can_networks = nets;
    session_opts.start_timeout = host.start_timeout;

    try
    {
        session.start(session_opts, is_stopped);
    }
    catch (const std::exception& e)
    {
        const bool was_connected = session.connected();
        session.stop("CAN monitor failed to start");
        if (stop->signal_interrupted() || (host.signal_interrupted && host.signal_interrupted()))
        {
            return kExitInterrupted;
        }
        if (was_connected && is_stopped())
        {
            if (request.json)
            {
                auto stream = make_event_stream();
                stream->hello(pid, "", host.arguments, instance);
                stream->can_status("recording", nets);
                stream->can_status("ended", nets);
                const auto flush_budget = std::min(host.flush_timeout, std::chrono::milliseconds{500});
                const bool joined = shutdown_event_stream(*stream, flush_budget);
                if (host.output_joined != nullptr)
                {
                    *host.output_joined = joined;
                }
            }
            return kExitOk;
        }
        if (main_err)
        {
            main_err("error: cannot connect CAN monitor to the external registry at " + normalized_registry_uri + ": " +
                     e.what() + " (check that sil-kit-registry --listen-uri " + normalized_registry_uri +
                     " is running)");
        }
        return kExitSetupFailed;
    }

    const auto monitor_deadline =
        request.timeout_ms ? std::optional(std::chrono::steady_clock::now() + *request.timeout_ms) : std::nullopt;

    std::unique_ptr<EventStream> stream;
    std::unique_ptr<detail::MonitorTextWriter> text_writer;
    if (request.json)
    {
        stream = make_event_stream();
        stream->hello(pid, "", host.arguments, instance);
        stream->can_status("recording", nets);
    }
    else if (host.out)
    {
        text_writer = std::make_unique<detail::MonitorTextWriter>(host.out, host.err, main_err, stop);
    }

    const auto emit_batch = [&](const runner::detail::CanMonitorBatch& batch) {
        if (batch.empty())
        {
            return;
        }
        if (stream)
        {
            if (batch.has_drops())
            {
                std::vector<std::pair<std::string, std::uint64_t>> queue_dropped;
                std::vector<std::pair<std::string, std::uint64_t>> untimed_dropped;
                for (std::size_t i = 0; i < batch.queue_dropped.size() && i < nets.size(); ++i)
                {
                    if (batch.queue_dropped[i] > 0)
                    {
                        queue_dropped.emplace_back(nets[i], batch.queue_dropped[i]);
                    }
                }
                for (std::size_t i = 0; i < batch.untimed_dropped.size() && i < nets.size(); ++i)
                {
                    if (batch.untimed_dropped[i] > 0)
                    {
                        untimed_dropped.emplace_back(nets[i], batch.untimed_dropped[i]);
                    }
                }
                if (!queue_dropped.empty() || !untimed_dropped.empty())
                {
                    stream->can_dropped(queue_dropped, untimed_dropped);
                }
            }
            const std::span<const runner::CapturedCanFrame> all(batch.frames);
            constexpr std::size_t kChunk = runner::detail::CanMonitorSession::kDefaultBatchFrames;
            for (std::size_t offset = 0; offset < all.size(); offset += kChunk)
            {
                const std::size_t count = std::min(kChunk, all.size() - offset);
                stream->can_batch(nets, all.subspan(offset, count));
            }
            return;
        }

        if (batch.has_drops() && main_err)
        {
            std::uint64_t dropped_total = 0;
            for (const std::uint64_t n : batch.queue_dropped)
            {
                dropped_total += n;
            }
            for (const std::uint64_t n : batch.untimed_dropped)
            {
                dropped_total += n;
            }
            if (dropped_total > 0)
            {
                main_err("warning: CAN monitor dropped " + std::to_string(dropped_total) + " frame(s)");
            }
        }
        if (!batch.frames.empty() && text_writer)
        {
            std::string text;
            text.reserve(batch.frames.size() * 48);
            for (const runner::CapturedCanFrame& f : batch.frames)
            {
                text += format_monitor_frame_line(nets, f);
            }
            text_writer->enqueue(std::move(text));
        }
    };

    constexpr std::size_t kBatchFrames = runner::detail::CanMonitorSession::kDefaultBatchFrames;
    constexpr std::size_t kMaxBatchesPerPoll = 8;
    const auto drain_available = [&]() {
        for (std::size_t i = 0; i < kMaxBatchesPerPoll; ++i)
        {
            const runner::detail::CanMonitorBatch taken = session.take_live(kBatchFrames);
            if (taken.empty())
            {
                break;
            }
            emit_batch(taken);
            if (taken.frames.size() < kBatchFrames)
            {
                break;
            }
        }
    };

    const auto poll_interval =
        host.poll_interval > std::chrono::milliseconds::zero() ? host.poll_interval : std::chrono::milliseconds{15};
    while (!is_stopped())
    {
        drain_available();
        if (is_stopped())
        {
            break;
        }
        std::chrono::milliseconds wait_ms = poll_interval;
        if (monitor_deadline)
        {
            const auto now = std::chrono::steady_clock::now();
            if (now >= *monitor_deadline)
            {
                stop->request_stop();
                break;
            }
            const auto rem = std::chrono::ceil<std::chrono::milliseconds>(*monitor_deadline - now);
            if (rem < wait_ms)
            {
                wait_ms = rem;
            }
        }
        static_cast<void>(stop->wait_for(wait_ms));
    }

    // Strict TSan-clean shutdown order:
    // 1. Drain tail frames/drops via take_live_and_end() and emit final can_batch / can_dropped.
    // 2. Call untap() BEFORE stopping ParticipantRuntime so no late SIL Kit callback touches closed state.
    // 3. Stop ParticipantRuntime.
    // 4. Emit can_status("ended", ...) in --json mode, unblock any stalled write, and join output threads.
    const runner::detail::CanMonitorBatch tail = session.take_live_and_end();
    if (!tail.empty())
    {
        emit_batch(tail);
    }
    session.untap();
    session.stop("CAN monitor stopped");

    bool joined_all = true;
    if (stream)
    {
        stream->can_status("ended", nets);
        const auto flush_budget = stop->signal_interrupted()
                                      ? std::chrono::milliseconds{250}
                                      : std::min(host.flush_timeout, std::chrono::milliseconds{500});
        joined_all = shutdown_event_stream(*stream, flush_budget);
        stream.reset();
    }
    if (text_writer)
    {
        const auto flush_budget = stop->signal_interrupted()
                                      ? std::chrono::milliseconds{50}
                                      : std::min(host.flush_timeout, std::chrono::milliseconds{500});
        joined_all = text_writer->finish(flush_budget, host.cancel_write);
        text_writer.reset();
    }
    if (host.output_joined != nullptr)
    {
        *host.output_joined = joined_all;
    }

    static_cast<void>(is_stopped());
    return stop->signal_interrupted() ? kExitInterrupted : kExitOk;
}

} // namespace vehicle_sil::launch
