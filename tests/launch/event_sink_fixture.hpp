// SPDX-License-Identifier: MIT
//
// In-memory EventStream test sink and line-shape helpers shared by event-stream and runtime
// command tests.
#pragma once

#include "test_harness.hpp"

#include "vehicle_sil/launch/events.hpp"

#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

namespace vehicle_sil::launch::test {

/// The output of a stream and its reader: what was written; a reader that does not read (block),
/// an output that does not block and is full (busy), a reader that has gone (broken).
class Sink
{
public:
    ~Sink()
    {
        unblock(); // the writer of the stream is not left in a write
        stream_.reset();
    }

    /// Without heartbeats, and "t_ms" 7.
    static EventStreamOptions quiet()
    {
        EventStreamOptions options;
        options.heartbeat = std::chrono::milliseconds{0};
        options.now_ms = [] { return std::int64_t{7}; };
        return options;
    }

    EventStream& start(EventStreamOptions options = quiet())
    {
        stream_ = std::make_unique<EventStream>(
            [s = state_](std::string_view bytes) {
                std::unique_lock lock(s->mutex);
                s->inside = true;
                s->changed.notify_all();
                s->changed.wait(lock, [&s] { return !s->blocked || s->allowed > 0; });
                s->allowed -= s->blocked ? 1 : 0;
                s->inside = false;
                EventWrite out;
                if (s->broken)
                {
                    out.failed = true;
                    out.error = "the test's output is closed";
                }
                else if (s->busy)
                {
                    lock.unlock();
                    std::this_thread::sleep_for(std::chrono::milliseconds{1});
                }
                else
                {
                    if (s->slow)
                    {
                        lock.unlock();
                        std::this_thread::sleep_for(std::chrono::milliseconds{50});
                        lock.lock();
                    }
                    s->bytes.append(bytes);
                    out.bytes = bytes.size();
                    ++s->writes;
                }
                s->changed.notify_all();
                return out;
            },
            [s = state_](const std::string& reason) {
                const std::lock_guard lock(s->mutex);
                s->closed.push_back(reason);
                s->closed_on = std::this_thread::get_id();
                s->changed.notify_all();
            },
            std::move(options));
        return *stream_;
    }

    void block() { set(&State::blocked, true); }
    /// While blocked: lets `n` more writes through, and waits until they are done and the writer
    /// is in the next one.
    bool allow(int n)
    {
        std::unique_lock lock(state_->mutex);
        const int target = state_->writes + n;
        state_->allowed = n;
        state_->changed.notify_all();
        return state_->changed.wait_for(lock, vehicle_sil::test::scaled_timeout(std::chrono::seconds{10}),
                                        [&] { return state_->writes == target && state_->inside; });
    }
    void unblock() { set(&State::blocked, false); }
    /// Destroys the stream and waits for its writer and watch threads to exit.
    void stop() { stream_.reset(); }
    void set_busy(bool busy) { set(&State::busy, busy); }
    void break_it() { set(&State::broken, true); }
    /// Every write takes 50 ms.
    void set_slow(bool slow) { set(&State::slow, slow); }

    /// Waits until the writer is in a write that does not return (block()).
    bool wait_inside()
    {
        std::unique_lock lock(state_->mutex);
        return state_->changed.wait_for(lock, vehicle_sil::test::scaled_timeout(std::chrono::seconds{10}),
                                        [this] { return state_->inside; });
    }

    /// Waits until the caller has been told that the stream closed (scaled); the reasons.
    std::vector<std::string> wait_closed(std::chrono::milliseconds timeout = std::chrono::seconds{10})
    {
        std::unique_lock lock(state_->mutex);
        state_->changed.wait_for(lock, vehicle_sil::test::scaled_timeout(timeout),
                                 [this] { return !state_->closed.empty(); });
        return state_->closed;
    }

    std::vector<std::string> closed()
    {
        const std::lock_guard lock(state_->mutex);
        return state_->closed;
    }

    std::thread::id closed_on()
    {
        const std::lock_guard lock(state_->mutex);
        return state_->closed_on;
    }

    std::string text()
    {
        const std::lock_guard lock(state_->mutex);
        return state_->bytes;
    }

    std::vector<std::string> lines()
    {
        const std::string all = text();
        std::vector<std::string> out;
        std::size_t from = 0;
        for (auto end = all.find('\n'); end != std::string::npos; end = all.find('\n', from))
        {
            out.push_back(all.substr(from, end - from));
            from = end + 1;
        }
        CHECK(from == all.size()); // every line is whole
        return out;
    }

    int writes()
    {
        const std::lock_guard lock(state_->mutex);
        return state_->writes;
    }

private:
    struct State
    {
        std::mutex mutex;
        std::condition_variable changed;
        std::string bytes;
        int writes = 0;
        bool blocked = false;
        int allowed = 0; ///< writes that pass although it is blocked
        bool busy = false;
        bool broken = false;
        bool slow = false;
        bool inside = false;
        std::vector<std::string> closed;
        std::thread::id closed_on;
    };

    void set(bool State::* what, bool value)
    {
        const std::lock_guard lock(state_->mutex);
        (*state_).*what = value;
        state_->changed.notify_all();
    }

    // Shared with the stream's threads: one that is still in a write keeps it.
    std::shared_ptr<State> state_ = std::make_shared<State>();
    std::unique_ptr<EventStream> stream_;
};

/// The value of "seq" in an event line.
inline std::int64_t seq_of(const std::string& line)
{
    const auto at = line.find("\"seq\":");
    return at == std::string::npos ? -1 : std::stoll(line.substr(at + 6));
}

/// The lines without the head every line has, "<event> <members>" each: what is written, apart
/// from "seq" (checked to count from 0 without a gap) and "t_ms".
inline std::string shape(const std::vector<std::string>& lines)
{
    std::string out;
    for (std::size_t i = 0; i < lines.size(); ++i)
    {
        const std::string& line = lines[i];
        CHECK_EQ(seq_of(line), static_cast<std::int64_t>(i));
        const auto name = line.find("\"event\":\"") + 9;
        const auto members = line.find_first_of(",}", line.find("\"t_ms\":"));
        out += line.substr(name, line.find('"', name) - name) + " " + line.substr(members + 1) + "\n";
    }
    return out;
}

} // namespace vehicle_sil::launch::test
