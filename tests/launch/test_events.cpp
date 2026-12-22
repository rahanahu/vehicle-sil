// SPDX-License-Identifier: MIT
//
// The machine interface of vehicle_sil_launch (events.hpp): the event lines, their order and
// sequence numbers under several threads, nothing after the result; a reader that has gone, that
// does not read (no maker of events waits; "log" events are dropped and counted, nothing else;
// the stream closes after its limit) or reads late; the heartbeat; the commands on standard
// input; version --json.
#include "launch_test_util.hpp"
#include "silkit_test_util.hpp"
#include "time_commands_internal.hpp"

#include "vehicle_sil/ecu/describe.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/launch/command_input.hpp"
#include "vehicle_sil/launch/events.hpp"
#include "vehicle_sil/launch/execution_runtime.hpp"
#include "vehicle_sil/launch/run.hpp"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::launch;
using namespace vehicle_sil::runner;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::check_text;

namespace {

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
        options.heartbeat = 0ms;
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
                    std::this_thread::sleep_for(1ms);
                }
                else
                {
                    if (s->slow)
                    {
                        lock.unlock();
                        std::this_thread::sleep_for(50ms);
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
        return state_->changed.wait_for(lock, vehicle_sil::test::scaled_timeout(10s), [&] { return state_->writes == target && state_->inside; });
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
        return state_->changed.wait_for(lock, vehicle_sil::test::scaled_timeout(10s), [this] { return state_->inside; });
    }

    /// Waits until the caller has been told that the stream closed (scaled); the reasons.
    std::vector<std::string> wait_closed(std::chrono::milliseconds timeout = 10s)
    {
        std::unique_lock lock(state_->mutex);
        state_->changed.wait_for(lock, vehicle_sil::test::scaled_timeout(timeout), [this] { return !state_->closed.empty(); });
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
std::int64_t seq_of(const std::string& line)
{
    const auto at = line.find("\"seq\":");
    return at == std::string::npos ? -1 : std::stoll(line.substr(at + 6));
}

/// The lines without the head every line has, "<event> <members>" each: what is written, apart
/// from "seq" (checked to count from 0 without a gap) and "t_ms".
std::string shape(const std::vector<std::string>& lines)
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

Command stop_command()
{
    Command c;
    c.name = "stop";
    c.accepted = true;
    return c;
}

template <class Call>
std::chrono::milliseconds time_of(Call call)
{
    const auto from = std::chrono::steady_clock::now();
    call();
    return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - from);
}

} // namespace

TEST_CASE(each_event_is_one_line_with_event_seq_and_t_ms_first)
{
    Sink sink;
    EventStream& e = sink.start();
    e.hello(42, "dir/sim.yaml", {"serve", "dir/sim.yaml"}, "0123456789abcdef");
    e.phase(Phase::Checking);
    e.registry("silkit://127.0.0.1:8500");
    e.participant("Logger", ParticipantState::Disabled);
    e.participant_not_started("Bad", "cannot start ./bad: No such file");
    e.participant_started("Engine", 99, {"/x/engine", "--name", "Engine"}, "");
    e.participant_started("Logged", 98, {"/x/l"}, "logs/Logged.log");
    e.participant("Engine", ParticipantState::Joined);
    e.participant_failed("Engine", "left_simulation", "");
    e.participant_failed("Crash", "process_ended", "participant 'Crash': ...");
    e.time(TimeEvent{.sim_ms = 1000});
    e.time(TimeEvent{.sim_ms = 1010, .actual_speed = 0.48, .late_steps = 3, .max_late_ms = 12,
                     .slipped_ms = 30, .late_ms = 4});
    // A participant's line may hold anything: quotes, a backslash, a tab, a line end.
    e.log("Engine", "say \"hi\"\\\tthen\nmore");
    e.outside("ETH_EXT", 152, 0);
    e.participant_ended("Engine", process::ExitStatus{0, std::nullopt});
    e.participant_ended("Crash", process::ExitStatus{139, 11});
    e.participant("Deaf", ParticipantState::StopRequested);
    e.participant("Deaf", ParticipantState::Killed);
    e.finding("sim.yaml", Finding{Severity::Note, "interrupted", "interrupted (stop command): ...", 0, "", ""});
    e.finding("sim.yaml", Finding{Severity::Error, "exit-code", "participant 'A': ...", 5, "A", "", "more"});
    Command bad;
    bad.message = "the line is not a JSON object";
    e.command(bad, "stdin");
    e.command(stop_command(), "eof");
    e.phase(Phase::Ended);
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    const std::string v = version();
    check_text(sink.text(),
               R"({"event":"hello","seq":0,"t_ms":7,"vehicle_sil_events":4,"vehicle_sil":")" + v +
                   R"(","pid":42,"file":"dir/sim.yaml","arguments":["serve","dir/sim.yaml"],"launcher":"0123456789abcdef"}
{"event":"phase","seq":1,"t_ms":7,"phase":"checking"}
{"event":"registry","seq":2,"t_ms":7,"uri":"silkit://127.0.0.1:8500"}
{"event":"participant","seq":3,"t_ms":7,"name":"Logger","state":"disabled"}
{"event":"participant","seq":4,"t_ms":7,"name":"Bad","state":"not_started","message":"cannot start ./bad: No such file"}
{"event":"participant","seq":5,"t_ms":7,"name":"Engine","state":"started","pid":99,"command":["/x/engine","--name","Engine"],"log":null}
{"event":"participant","seq":6,"t_ms":7,"name":"Logged","state":"started","pid":98,"command":["/x/l"],"log":"logs/Logged.log"}
{"event":"participant","seq":7,"t_ms":7,"name":"Engine","state":"joined"}
{"event":"participant","seq":8,"t_ms":7,"name":"Engine","state":"failed","reason":"left_simulation"}
{"event":"participant","seq":9,"t_ms":7,"name":"Crash","state":"failed","reason":"process_ended","message":"participant 'Crash': ..."}
{"event":"time","seq":10,"t_ms":7,"sim_ms":1000,"actual_speed":null,"late_steps":0,"max_late_ms":0,"slipped_ms":0,"late_ms":0}
{"event":"time","seq":11,"t_ms":7,"sim_ms":1010,"actual_speed":0.48,"late_steps":3,"max_late_ms":12,"slipped_ms":30,"late_ms":4}
{"event":"log","seq":12,"t_ms":7,"source":"Engine","line":"say \"hi\"\\\tthen\nmore"}
{"event":"outside","seq":13,"t_ms":7,"network":"ETH_EXT","to_outside":152,"from_outside":0}
{"event":"participant","seq":14,"t_ms":7,"name":"Engine","state":"ended","exit_code":0,"signal":null}
{"event":"participant","seq":15,"t_ms":7,"name":"Crash","state":"ended","exit_code":null,"signal":")" +
                   process::signal_name(11) + R"("}
{"event":"participant","seq":16,"t_ms":7,"name":"Deaf","state":"stop_requested"}
{"event":"participant","seq":17,"t_ms":7,"name":"Deaf","state":"killed"}
{"event":"finding","seq":18,"t_ms":7,"severity":"note","code":"interrupted","file":"sim.yaml","line":null,"participant":null,"network":null,"message":"interrupted (stop command): ...","detail":null}
{"event":"finding","seq":19,"t_ms":7,"severity":"error","code":"exit-code","file":"sim.yaml","line":5,"participant":"A","network":null,"message":"participant 'A': ...","detail":"more"}
{"event":"command","seq":20,"t_ms":7,"command":null,"source":"stdin","accepted":false,"message":"the line is not a JSON object","reason":null,"id":null}
{"event":"command","seq":21,"t_ms":7,"command":"stop","source":"eof","accepted":true,"message":null,"reason":null,"id":null}
{"event":"phase","seq":22,"t_ms":7,"phase":"ended"}
)");
    CHECK(sink.closed().empty() && !e.closed());
}

TEST_CASE(the_check_and_the_result_are_their_json_on_one_line_and_nothing_follows_the_result)
{
    Sink sink;
    EventStreamOptions options = Sink::quiet();
    options.heartbeat = 10ms; // nor a heartbeat
    EventStream& e = sink.start(options);
    Checked check;
    check.file = "x.yaml";
    check.findings.push_back(Finding{Severity::Error, "file", "the file does not exist: check the path", 0, "", ""});
    check.scenario.emplace();
    check.scenario->file = "drive.yaml";
    e.check(check);
    RunReport report;
    report.check = check;
    // The result is written when result() returns.
    CHECK(e.result(format_result_event(report, true)));
    CHECK(sink.lines().size() >= 2 && sink.lines().back().find("\"event\":\"result\"") != std::string::npos);
    // The scenario of the check is in the event "check".
    const std::vector<std::string> written = sink.lines(); // a copy: begin() and end() of one vector
    CHECK(std::any_of(written.begin(), written.end(), [](const std::string& line) {
        return line.find("\"event\":\"check\"") != std::string::npos && line.find("\"scenario\":{\"file\":\"drive.yaml\"") != std::string::npos;
    }));
    const std::size_t count = sink.lines().size();
    e.log("late", "after the result");
    e.phase(Phase::Ended);
    CHECK(!e.result(format_result_event(report, true))); // only one result
    sink.stop();
    CHECK(sink.lines().size() == count);
    CHECK(sink.closed().empty());
    // The same JSON as check --json and run --json, without its line ends and spaces.
    const auto compact = [](const std::string& pretty) {
        std::string out;
        bool inString = false;
        for (std::size_t i = 0; i < pretty.size(); ++i)
        {
            const char c = pretty[i];
            if (inString)
            {
                out += c;
                if (c == '\\')
                {
                    out += pretty[++i];
                }
                else if (c == '"')
                {
                    inString = false;
                }
            }
            else if (c == '"')
            {
                inString = true;
                out += c;
            }
            else if (c != ' ' && c != '\n')
            {
                out += c;
            }
        }
        return out;
    };
    const auto lines = sink.lines();
    check_text(lines.front(), R"({"event":"check","seq":0,"t_ms":7,"check":)" + compact(format_json(check)) + "}");
    check_text(lines.back(), R"({"event":"result","seq":)" + std::to_string(count - 1) +
                                 R"(,"t_ms":7,"launcher_ends":true,"result":)" + compact(format_run_json(report)) + "}");
}

TEST_CASE(seq_follows_the_order_of_the_lines_whatever_thread_writes)
{
    Sink sink;
    EventStream& e = sink.start();
    std::vector<std::thread> threads;
    for (int t = 0; t < 4; ++t)
    {
        threads.emplace_back([&e, t] {
            for (int i = 0; i < 500; ++i)
            {
                // No "log": every one of these is written, however far the writer is behind.
                e.participant("P" + std::to_string(t) + " " + std::to_string(i), ParticipantState::Joined);
            }
        });
    }
    for (auto& thread : threads)
    {
        thread.join();
    }
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(30s)));
    const auto lines = sink.lines();
    CHECK(lines.size() == 2000);
    std::vector<int> next(4, 0);
    for (std::size_t i = 0; i < lines.size(); ++i)
    {
        CHECK_EQ(seq_of(lines[i]), static_cast<std::int64_t>(i));
        // Each thread's events in the order of its calls.
        const auto at = lines[i].find("\"name\":\"P") + 9;
        const int thread = lines[i][at] - '0';
        CHECK_EQ(std::stoi(lines[i].substr(at + 2)), next[static_cast<std::size_t>(thread)]++);
    }
}

TEST_CASE(a_reader_that_went_away_closes_the_stream_and_the_caller_is_told_once_by_the_watch)
{
    Sink sink;
    EventStream& e = sink.start();
    e.phase(Phase::Running);
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    sink.break_it();
    e.log("Engine", "lost");
    const auto closed = sink.wait_closed();
    CHECK(closed.size() == 1 && e.closed());
    check_text(closed.at(0), "the test's output is closed");
    check_text(e.close_reason(), "the test's output is closed");
    // Not on the thread that made the event: what the caller does then (a line on stderr) may wait.
    CHECK(sink.closed_on() != std::this_thread::get_id());
    e.log("Engine", "not written");
    e.phase(Phase::Stopping);
    CHECK(!e.wait_written(0ms));
    CHECK(!e.result(format_result_event(RunReport{}, true)));
    sink.stop();
    CHECK(sink.closed().size() == 1);
    check_text(shape(sink.lines()), "phase \"phase\":\"running\"}\n");
}

TEST_CASE(wait_on_closed_waits_for_on_closed_callback_with_a_timeout)
{
    // 1. Open stream: returns true immediately.
    {
        Sink sink;
        EventStream& e = sink.start();
        CHECK(e.wait_on_closed(0ms));
    }
    // 2. Closed before result(): waits until on_closed returns (or timeout expires).
    {
        struct Shared
        {
            std::mutex mu;
            std::condition_variable cv;
            bool entered = false;
            bool release = false;
            std::atomic<bool> note_written{false};
            std::atomic<bool> fail_write{false};
        };
        auto st = std::make_shared<Shared>();

        EventStreamOptions options = Sink::quiet();
        EventStream e(
            [st](std::string_view bytes) {
                EventWrite out;
                if (st->fail_write.load())
                {
                    out.failed = true;
                    out.error = "broken pipe";
                }
                else
                {
                    out.bytes = bytes.size();
                }
                return out;
            },
            [st](const std::string&) {
                {
                    const std::lock_guard lock(st->mu);
                    st->entered = true;
                }
                st->cv.notify_all();
                std::unique_lock lock(st->mu);
                st->cv.wait(lock, [&] { return st->release; });
                st->note_written.store(true);
            },
            options);

        e.phase(Phase::Running);
        CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
        st->fail_write.store(true);
        e.log("Engine", "triggers close");
        {
            std::unique_lock lock(st->mu);
            CHECK(st->cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s), [&] { return st->entered; }));
        }
        CHECK(e.closed());
        // While on_closed is still running, wait_on_closed respects the timeout.
        CHECK(!e.wait_on_closed(30ms));
        CHECK(!st->note_written.load());
        // Once on_closed is allowed to finish, wait_on_closed observes its completion.
        std::thread releaser([st] {
            std::this_thread::sleep_for(20ms);
            {
                const std::lock_guard lock(st->mu);
                st->release = true;
            }
            st->cv.notify_all();
        });
        CHECK(e.wait_on_closed(vehicle_sil::test::scaled_timeout(10s)));
        CHECK(st->note_written.load());
        releaser.join();
    }
    // 3. Closed after result() sealed the stream (on_closed not called): returns true immediately.
    {
        Sink sink;
        EventStreamOptions options = Sink::quiet();
        options.stall_timeout = 100ms;
        EventStream& e = sink.start(options);
        sink.block();
        CHECK(!e.result(format_result_event(RunReport{}, true)));
        CHECK(e.closed());
        CHECK(e.wait_on_closed(0ms));
        CHECK(sink.closed().empty());
    }
}

TEST_CASE(no_maker_of_events_waits_for_a_reader_that_does_not_read_and_only_log_events_are_dropped)
{
    Sink sink;
    EventStreamOptions options = Sink::quiet();
    options.max_log_lines = 3;
    EventStream& e = sink.start(options);
    sink.block();
    e.phase(Phase::Running); // the writer is in this line
    CHECK(sink.wait_inside());
    const auto took = time_of([&e] {
        e.log("A", "1");
        e.log("B", "2");
        e.log("A", "3"); // the queue's limit
        e.log("A", "4");
        e.log("B", "5");
        e.log("A", "6");
        // Not a "log": never dropped, and it does not wait either.
        e.participant("A", ParticipantState::Joined);
        e.log("A", "7");
        e.time(TimeEvent{.sim_ms = 5});
    });
    CHECK(took < vehicle_sil::test::scaled_timeout(1000ms));
    CHECK(!e.closed() && sink.text().empty());
    sink.unblock();
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    // There is room again: lines are taken, and what is dropped later is counted at its own place.
    e.log("B", "8");
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    sink.block();
    e.phase(Phase::Stopping);
    CHECK(sink.wait_inside());
    for (int i = 9; i < 14; ++i)
    {
        e.log("C", std::to_string(i));
    }
    sink.unblock();
    CHECK(e.result(format_result_event(RunReport{}, true)));
    std::string all = shape(sink.lines());
    all.erase(all.rfind("result ")); // the result's JSON: another test
    check_text(all, R"(phase "phase":"running"}
log "source":"A","line":"1"}
log "source":"B","line":"2"}
log "source":"A","line":"3"}
log_dropped "count":4,"sources":{"A":3,"B":1}}
participant "name":"A","state":"joined"}
time "sim_ms":5,"actual_speed":null,"late_steps":0,"max_late_ms":0,"slipped_ms":0,"late_ms":0}
log "source":"B","line":"8"}
phase "phase":"stopping"}
log "source":"C","line":"9"}
log "source":"C","line":"10"}
log "source":"C","line":"11"}
log_dropped "count":2,"sources":{"C":2}}
)");
    CHECK(sink.closed().empty());
}

TEST_CASE(lines_dropped_after_a_line_that_was_taken_are_counted_at_a_place_of_their_own)
{
    Sink sink;
    EventStreamOptions options = Sink::quiet();
    options.max_log_lines = 3;
    EventStream& e = sink.start(options);
    sink.block();
    e.phase(Phase::Running);
    CHECK(sink.wait_inside());
    e.log("A", "1");
    e.log("A", "2");
    e.log("A", "3");
    e.log("A", "4"); // dropped: the first place, still waiting to be written
    // The reader takes two lines (the phase, 1) and is in the third (2): 3 waits, so there is
    // room for two "log" behind that place.
    CHECK(sink.allow(2));
    e.log("A", "5");
    e.log("A", "6");
    e.log("B", "7"); // dropped behind 6: a second place
    sink.unblock();
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    check_text(shape(sink.lines()), R"(phase "phase":"running"}
log "source":"A","line":"1"}
log "source":"A","line":"2"}
log "source":"A","line":"3"}
log_dropped "count":1,"sources":{"A":1}}
log "source":"A","line":"5"}
log "source":"A","line":"6"}
log_dropped "count":1,"sources":{"B":1}}
)");
}

TEST_CASE(a_log_event_as_large_as_the_limit_is_taken_when_none_waits)
{
    Sink sink;
    EventStreamOptions options = Sink::quiet();
    options.max_log_bytes = 64;
    EventStream& e = sink.start(options);
    sink.block();
    e.phase(Phase::Running);
    CHECK(sink.wait_inside());
    e.log("A", std::string(200, 'x')); // alone: taken
    e.log("A", "short");               // the bytes are over the limit
    sink.unblock();
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    const auto lines = sink.lines();
    CHECK(lines.size() == 3);
    CHECK(lines.at(1).find(std::string(200, 'x')) != std::string::npos);
    CHECK(lines.at(2).find("\"event\":\"log_dropped\"") != std::string::npos && lines.at(2).find("\"count\":1,") != std::string::npos);
}

TEST_CASE(the_stream_closes_when_too_many_events_that_cannot_be_dropped_wait)
{
    Sink sink;
    EventStreamOptions options = Sink::quiet();
    options.max_other_events = 5;
    EventStream& e = sink.start(options);
    sink.block();
    e.phase(Phase::Running);
    CHECK(sink.wait_inside());
    for (int i = 0; i < 5; ++i)
    {
        e.command(stop_command(), "stdin");
    }
    CHECK(!e.closed());
    e.command(stop_command(), "stdin");
    CHECK(e.closed());
    // The caller is told although the writer is still in its write.
    const auto closed = sink.wait_closed();
    CHECK(closed.size() == 1);
    check_text(closed.at(0), "more than 5 events wait to be written");
    sink.unblock();
    sink.stop();
    // The write that was waiting may end; nothing follows it.
    CHECK(sink.text().empty() || sink.text() == "{\"event\":\"phase\",\"seq\":0,\"t_ms\":7,\"phase\":\"running\"}\n");
}

namespace {

/// A state with `rev`, otherwise as a run that is being set up.
RunState state_of(std::uint64_t rev)
{
    RunState s;
    s.rev = rev;
    s.allowed.step = Allowed{false, "not-set-up", "the simulation has not been set up yet", std::nullopt,
                             ArgumentRange{1, static_cast<double>(kMaxMillis)}};
    s.allowed.speed.range = ArgumentRange{kMinSpeed, kMaxSpeed};
    return s;
}

} // namespace

TEST_CASE(a_state_event_has_the_state_and_what_is_allowed_with_the_ranges)
{
    Sink sink;
    EventStream& e = sink.start();
    // Each is written before the next is made: one that waits would be replaced.
    e.state(state_of(1));
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    RunState s = state_of(2);
    s.phase = Phase::Running;
    s.paused = true;
    s.paused_at_ms = 120;
    s.paused_at_ns = 120'000'000;
    s.time_epoch = 4;
    s.holding = true;
    s.speed = std::optional<double>(0.5);
    s.pacing = Pacing::Late;
    s.stop_requests = 2;
    s.stopped_by = "SIGINT";
    s.scenario = true;
    s.allowed.step = Allowed{true, "", "", std::nullopt, ArgumentRange{1, static_cast<double>(kMaxMillis)}};
    s.allowed.speed.range = ArgumentRange{1, 1};
    s.allowed.pause.caution = Caution{"some-code", "a caution"};
    s.allowed.write = Allowed{false, "scenario-running", "why \"not\"", std::nullopt, std::nullopt};
    e.state(s);
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    s.rev = 3;
    s.speed = std::optional<double>();
    s.pacing = Pacing::OnTime;
    e.state(s);
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    const std::vector<std::string> lines = sink.lines();
    CHECK_EQ(lines.size(), std::size_t{3});
    check_text(lines.at(0),
               R"({"event":"state","seq":0,"t_ms":7,"rev":1,"phase":"checking","paused":false,"paused_at_ms":null,"paused_at_ns":null,"time_epoch":0,"holding":false,"speed":null,"pacing":"not-paced","stop":{"requests":0,"by":null},"scenario":false,"handed_over":false,"scenario_over_at_ms":null,"allowed":{"pause":{"ok":true,"reason":null,"message":null,"caution":null},"resume":{"ok":true,"reason":null,"message":null,"caution":null},"step":{"ok":false,"reason":"not-set-up","message":"the simulation has not been set up yet","caution":null,"min_ms":1,"max_ms":1000000000000},"speed":{"ok":true,"reason":null,"message":null,"caution":null,"min":1e-06,"max":1e+06},"run_until":{"ok":true,"reason":null,"message":null,"caution":null},"stop":{"ok":true,"reason":null,"message":null,"caution":null},"write":{"ok":true,"reason":null,"message":null,"caution":null}},"outside":[]})");
    check_text(lines.at(1),
               R"({"event":"state","seq":1,"t_ms":7,"rev":2,"phase":"running","paused":true,"paused_at_ms":120,"paused_at_ns":120000000,"time_epoch":4,"holding":true,"speed":0.5,"pacing":"late","stop":{"requests":2,"by":"SIGINT"},"scenario":true,"handed_over":false,"scenario_over_at_ms":null,"allowed":{"pause":{"ok":true,"reason":null,"message":null,"caution":{"code":"some-code","message":"a caution"}},"resume":{"ok":true,"reason":null,"message":null,"caution":null},"step":{"ok":true,"reason":null,"message":null,"caution":null,"min_ms":1,"max_ms":1000000000000},"speed":{"ok":true,"reason":null,"message":null,"caution":null,"min":1,"max":1},"run_until":{"ok":true,"reason":null,"message":null,"caution":null},"stop":{"ok":true,"reason":null,"message":null,"caution":null},"write":{"ok":false,"reason":"scenario-running","message":"why \"not\"","caution":null}},"outside":[]})");
    CHECK(lines.at(2).find(R"("rev":3,"phase":"running","paused":true,"paused_at_ms":120,"paused_at_ns":120000000,"time_epoch":4,"holding":true,"speed":"max","pacing":"on-time",)") !=
          std::string::npos);
}

TEST_CASE(a_state_event_has_an_element_for_each_bridge_with_its_condition_and_reasons)
{
    Sink sink;
    EventStream& e = sink.start();
    RunState s = state_of(1);
    RunState::Outside eth;
    eth.network = "ETH_EXT";
    eth.target = "enp3s0";
    eth.participant = "bridge.ETH_EXT";
    eth.link = "up";
    eth.nothing_received = true;
    eth.condition = "degraded";
    eth.reasons = {"frames-dropped", "device-shared"};
    RunState::Outside can;
    can.network = "CAN";
    can.target = "can0";
    can.participant = "bridge.CAN";
    can.link = "down";
    can.bus = "bus-off";
    can.condition = "interrupted";
    can.reasons = {"link-down", "bus-off"};
    s.outside = {eth, can};
    CHECK(s != state_of(1));
    e.state(s);
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    const std::vector<std::string> lines = sink.lines();
    CHECK_EQ(lines.size(), std::size_t{1});
    CHECK(lines.at(0).find(R"("outside":[{"network":"ETH_EXT","target":"enp3s0","participant":"bridge.ETH_EXT","link":"up","bus":null,"nothing_received":true,"condition":"degraded","reasons":["frames-dropped","device-shared"]},{"network":"CAN","target":"can0","participant":"bridge.CAN","link":"down","bus":"bus-off","nothing_received":false,"condition":"interrupted","reasons":["link-down","bus-off"]}]})") !=
          std::string::npos);
}

TEST_CASE(only_the_latest_state_waits_and_states_never_close_the_stream)
{
    Sink sink;
    EventStreamOptions options = Sink::quiet();
    options.max_other_events = 5;
    EventStream& e = sink.start(options);
    sink.block();
    e.phase(Phase::Running); // the writer is in this line
    CHECK(sink.wait_inside());
    // Far more states than the events that would close the stream: none of them counts.
    e.participant("A", ParticipantState::Joined);
    for (std::uint64_t rev = 1; rev <= 10000; ++rev)
    {
        e.state(state_of(rev));
    }
    CHECK(!e.closed());
    CHECK_EQ(e.waiting_events(), std::size_t{1});
    // History made after a state goes after it; the next state takes the waiting one's place and
    // goes to the end, after that history.
    e.participant("B", ParticipantState::Joined);
    e.state(state_of(10001));
    e.participant("C", ParticipantState::Joined);
    CHECK_EQ(e.waiting_events(), std::size_t{3});
    // The other events still close it at their limit, states or not.
    CHECK(!e.closed());
    sink.unblock();
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    std::string all;
    for (const std::string& line : sink.lines())
    {
        const auto name = line.find("\"event\":\"") + 9;
        all += line.substr(name, line.find('"', name) - name);
        if (const auto rev = line.find("\"rev\":"); rev != std::string::npos)
        {
            all += " " + line.substr(rev + 6, line.find(',', rev) - rev - 6);
        }
        else if (const auto who = line.find("\"name\":\""); who != std::string::npos)
        {
            all += " " + line.substr(who + 8, 1);
        }
        all += "\n";
    }
    // One state, the last, with the seq of its place: after everything made before it.
    check_text(all, "phase\nparticipant A\nparticipant B\nstate 10001\nparticipant C\n");
    CHECK_EQ(seq_of(sink.lines().at(3)), std::int64_t{3});
    // A state that is being written is written; the next one follows it.
    sink.block();
    e.state(state_of(10002));
    CHECK(sink.wait_inside());
    e.state(state_of(10003));
    e.state(state_of(10004));
    sink.unblock();
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    CHECK_EQ(sink.lines().size(), std::size_t{7});
    CHECK(sink.lines().at(5).find("\"rev\":10002,") != std::string::npos);
    CHECK(sink.lines().at(6).find("\"rev\":10004,") != std::string::npos);
    // Nothing follows the result, a state neither.
    CHECK(e.result(format_result_event(RunReport{}, true)));
    e.state(state_of(10005));
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    CHECK_EQ(sink.lines().size(), std::size_t{8});
    CHECK(sink.lines().back().find("\"event\":\"result\"") != std::string::npos);
    CHECK(sink.closed().empty());
}

TEST_CASE(a_state_that_waits_leaves_room_for_exactly_as_many_other_events_as_without_it)
{
    Sink sink;
    EventStreamOptions options = Sink::quiet();
    options.max_other_events = 3;
    EventStream& e = sink.start(options);
    sink.block();
    e.phase(Phase::Running);
    CHECK(sink.wait_inside());
    e.state(state_of(1));
    for (int i = 0; i < 3; ++i)
    {
        e.command(stop_command(), "stdin");
        e.state(state_of(static_cast<std::uint64_t>(i + 2)));
    }
    CHECK(!e.closed());
    e.command(stop_command(), "stdin");
    CHECK(e.closed());
    check_text(sink.wait_closed().at(0), "more than 3 events wait to be written");
    // A closed stream takes no state.
    e.state(state_of(9));
    CHECK_EQ(e.waiting_events(), std::size_t{0});
}

TEST_CASE(a_reader_that_does_not_read_is_given_up_after_the_limit)
{
    for (const bool busy : {false, true})
    {
        Sink sink;
        EventStreamOptions options = Sink::quiet();
        options.stall_timeout = 50ms;
        EventStream& e = sink.start(options);
        e.phase(Phase::Checking);
        CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
        // Nothing waits: no limit runs.
        std::this_thread::sleep_for(120ms);
        CHECK(!e.closed());
        // A write that does not return, or an output that takes nothing.
        busy ? sink.set_busy(true) : sink.block();
        const auto from = std::chrono::steady_clock::now();
        e.phase(Phase::Running);
        const auto closed = sink.wait_closed();
        const auto after = std::chrono::steady_clock::now() - from;
        CHECK(closed.size() == 1 && e.closed());
        check_text(closed.at(0), "their reader has not read for 50 ms");
        CHECK(after >= 50ms && after < vehicle_sil::test::scaled_timeout(5s));
        CHECK(time_of([&e] { e.log("A", "x"); }) < vehicle_sil::test::scaled_timeout(1000ms));
        CHECK(!e.result(format_result_event(RunReport{}, true)));
    }
    // A reader that reads slowly is not given up: every write that is taken starts the limit anew.
    Sink sink;
    EventStreamOptions options = Sink::quiet();
    const auto stall = vehicle_sil::test::scaled_timeout(120ms);
    options.stall_timeout = stall;
    EventStream& e = sink.start(options);
    for (int i = 0; i < 4; ++i)
    {
        sink.block();
        e.registry("silkit://" + std::to_string(i));
        CHECK(sink.wait_inside());
        std::this_thread::sleep_for(stall / 3);
        sink.unblock();
        CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    }
    CHECK(!e.closed() && sink.lines().size() == 4);
}

TEST_CASE(a_heartbeat_is_written_when_nothing_else_is_from_the_first_line_to_the_result)
{
    Sink sink;
    EventStreamOptions options;
    options.heartbeat = 20ms;
    EventStream& e = sink.start(options);
    std::this_thread::sleep_for(60ms);
    check_text(sink.text(), ""); // hello is the first line
    e.hello(1, "", {}, "0123456789abcdef");
    CHECK(vehicle_sil::unit::eventually([&] { return sink.lines().size() >= 3; }, std::chrono::seconds(5)));
    e.phase(Phase::Checking);
    CHECK(e.result(format_result_event(RunReport{}, true)));
    const auto lines = sink.lines();
    std::this_thread::sleep_for(60ms);
    CHECK(sink.lines().size() == lines.size()); // nothing after the result
    int beats = 0;
    std::int64_t before = 0;
    for (std::size_t i = 0; i < lines.size(); ++i)
    {
        CHECK_EQ(seq_of(lines[i]), static_cast<std::int64_t>(i));
        const auto at = lines[i].find("\"t_ms\":");
        const std::int64_t t = std::stoll(lines[i].substr(at + 7));
        CHECK(t >= before); // the time never goes back
        before = t;
        if (lines[i].rfind("{\"event\":\"heartbeat\",", 0) == 0)
        {
            ++beats;
            // Nothing but the head.
            check_text(lines[i], "{\"event\":\"heartbeat\",\"seq\":" + std::to_string(i) + ",\"t_ms\":" + std::to_string(t) + "}");
        }
    }
    CHECK(lines.front().find("\"event\":\"hello\"") != std::string::npos);
    CHECK(lines.back().find("\"event\":\"result\"") != std::string::npos);
    CHECK(beats >= 1);
}

TEST_CASE(the_result_waits_to_be_written_but_not_for_a_reader_that_does_not_read)
{
    // Up to the limit.
    {
        Sink sink;
        EventStreamOptions options = Sink::quiet();
        options.stall_timeout = 80ms;
        EventStream& e = sink.start(options);
        sink.block();
        bool written = true;
        const auto took = time_of([&] { written = e.result(format_result_event(RunReport{}, true)); });
        CHECK(!written && took >= 80ms && took < vehicle_sil::test::scaled_timeout(5s));
        CHECK(e.closed());
        CHECK(e.close_reason() == "the result could not be written within 80 ms" ||
              e.close_reason() == "their reader has not read for 80 ms");
        // The run is over: there is nothing to stop, so the caller is not told through on_closed.
        std::this_thread::sleep_for(30ms);
        CHECK(sink.closed().empty());
    }
    // A reader that reads, but too slowly for what waits: the same limit.
    {
        Sink sink;
        EventStreamOptions options = Sink::quiet();
        options.stall_timeout = 120ms;
        EventStream& e = sink.start(options);
        sink.set_slow(true);
        for (int i = 0; i < 40; ++i)
        {
            e.registry("silkit://" + std::to_string(i));
        }
        bool written = true;
        const auto took = time_of([&] { written = e.result(format_result_event(RunReport{}, true)); });
        CHECK(!written && took >= 120ms && took < vehicle_sil::test::scaled_timeout(1500ms));
        check_text(e.close_reason(), "the result could not be written within 120 ms");
        const auto count = sink.lines().size();
        CHECK(count >= 1 && count < 40);
        std::this_thread::sleep_for(60ms);
        CHECK(sink.lines().size() <= count + 1); // at most the line that was being written
    }
    // Until the caller gives up.
    {
        Sink sink;
        EventStream& e = sink.start();
        sink.block();
        std::atomic<int> asked{0};
        bool written = true;
        const auto took = time_of(
            [&] { written = e.result(format_result_event(RunReport{}, true), [&asked] { return ++asked >= 3; }); });
        // Asked only once the reader has not read for a moment: a reader that reads gets the result.
        CHECK(!written && took >= 500ms && took < vehicle_sil::test::scaled_timeout(5s) && asked.load() == 3);
        check_text(e.close_reason(), "the result was not read, and the wait for its reader was stopped");
        CHECK(sink.closed().empty());
    }
    // A reader that reads gets the result, whatever the caller would answer.
    {
        Sink sink;
        EventStream& e = sink.start();
        for (int i = 0; i < 1000; ++i)
        {
            e.registry("silkit://" + std::to_string(i));
        }
        CHECK(e.result(format_result_event(RunReport{}, true), [] { return true; }));
        CHECK(sink.lines().size() == 1001 && !e.closed());
    }
    // A reader that reads in time gets it, however late it started.
    {
        Sink sink;
        EventStreamOptions options = Sink::quiet();
        options.stall_timeout = 5000ms;
        EventStream& e = sink.start(options);
        sink.block();
        e.phase(Phase::Ended);
        CHECK(sink.wait_inside());
        bool written = false;
        std::thread caller([&] { written = e.result(format_result_event(RunReport{}, true)); });
        // Let "phase" finish and wait until the writer blocks inside writing "result" itself.
        CHECK(sink.allow(1));
        sink.unblock();
        caller.join();
        CHECK(written && !e.closed());
        CHECK(sink.lines().size() == 2);
    }
}

TEST_CASE(a_command_is_a_json_object_with_the_command_stop)
{
    const auto read = [](std::string_view line) {
        const auto c = parse_command(line);
        if (!c)
        {
            return std::string("(skipped)");
        }
        return std::string(c->accepted ? "accepted " : "refused ") + (c->name ? "'" + *c->name + "'" : "-") + ": " +
               c->message;
    };
    check_text(read(R"({"command":"stop"})"), "accepted 'stop': ");
    check_text(read(R"(  { "command" : "stop" }  )" "\r"), "accepted 'stop': ");
    check_text(read(R"({"command":"stop","later":[1,{"x":null}]})"),
               "refused 'stop': stop: unknown key \"later\": allowed keys are \"command\", \"id\"");
    check_text(read(R"({"command":"stop","run":"r-1"})"),
               "refused 'stop': stop: unknown key \"run\": allowed keys are \"command\", \"id\"");
    check_text(read(R"({"command":"stop","force":true})"),
               "refused 'stop': stop: unknown key \"force\": allowed keys are \"command\", \"id\"");
    CHECK(parse_command(R"({"command":"stop"})")->is_stop());
    check_text(read(""), "(skipped)");
    check_text(read(" \t\r"), "(skipped)");
    check_text(read("stop"), "refused -: the line is not a JSON object: write one JSON object per line, such as "
                             "{\"command\":\"stop\"}");
    check_text(read(R"(["stop"])"), "refused -: the line is not a JSON object: write one JSON object per line, such as "
                                    "{\"command\":\"stop\"}");
    check_text(read(R"({"command":"stop")"), "refused -: the line is not valid JSON: write one JSON object per line, "
                                             "such as {\"command\":\"stop\"}");
    check_text(read(R"({"cmd":"stop"})"), "refused -: the object has no \"command\": write one JSON object per line, "
                                          "such as {\"command\":\"stop\"}");
    check_text(read(R"({"command":1})"), "refused -: \"command\" is not a string: write one JSON object per line, such "
                                         "as {\"command\":\"stop\"}");
    check_text(read(R"({"command":{"name":"stop"}})"), "refused -: \"command\" is not a string: write one JSON object "
                                                       "per line, such as {\"command\":\"stop\"}");
    check_text(read(R"({"command":"jump"})"),
               "refused 'jump': unknown command 'jump': the commands are stop, pause, resume, step, run_until, speed and run_scenario");
    CHECK(!parse_command(R"({"command":"jump"})")->is_stop());
    // Each refusal has its code; an accepted line has none.
    const auto reason = [](std::string_view line) { return parse_command(line)->reason; };
    check_text(reason(R"({"command":"stop"})"), "");
    check_text(reason("stop"), "invalid-command");
    check_text(reason(R"(["stop"])"), "invalid-command");
    check_text(reason(R"({"command":"stop")"), "invalid-command");
    check_text(reason(R"({"cmd":"stop"})"), "invalid-command");
    check_text(reason(R"({"command":1})"), "invalid-command");
    check_text(reason(R"({"command":"jump"})"), "unknown-command");
    check_text(reason(R"({"command":"step"})"), "invalid-argument");
    check_text(reason(R"({"command":"speed","value":0})"), "invalid-argument");
    check_text(reason(R"({"command":"pause","at_ms":50})"), "invalid-argument");
    check_text(reason(R"({"command":"stop","run":"r-1"})"), "invalid-argument");
    check_text(reason(R"({"command":"stop","force":true})"), "invalid-argument");
}

TEST_CASE(a_command_may_carry_the_senders_number_which_comes_back_in_its_event)
{
    // Every command takes an "id"; without one there is none.
    CHECK(!parse_command(R"({"command":"pause"})")->id);
    for (const char* line : {R"({"command":"pause","id":0})", R"({"id":0,"command":"stop"})",
                             R"({"command":"step","ms":10,"id":0})", R"({"command":"speed","value":"max","id":0})"})
    {
        const Command c = *parse_command(line);
        CHECK(c.accepted);
        CHECK(c.id == std::optional<std::int64_t>(0));
    }
    CHECK(parse_command(R"({"command":"resume","id":9007199254740992})")->id ==
          std::optional<std::int64_t>(std::int64_t{9007199254740992}));
    // An "id" that is no such number: the command is refused, so that its sender is told.
    for (const char* line :
         {R"({"command":"pause","id":-1})", R"({"command":"pause","id":9007199254740993})", R"({"command":"pause","id":"1"})",
          R"({"command":"pause","id":1.5})", R"({"command":"pause","id":null})", R"({"command":"pause","id":[1]})",
          R"({"command":"pause","id":{"n":1}})", R"({"command":"pause","id":true})"})
    {
        const Command c = *parse_command(line);
        CHECK(!c.accepted);
        CHECK(!c.id);
        check_text(c.reason, "invalid-argument");
        check_text(c.message, "\"id\" must be a whole number from 0 to 9007199254740992 (the sender's number for the "
                              "command, written back in its command event), such as {\"command\":\"pause\",\"id\":1}; "
                              "leave it out if no answer is looked for");
    }
    // A command refused for something else keeps its number: the sender finds that answer too.
    Command c = *parse_command(R"({"command":"jump","id":7})");
    CHECK(!c.accepted && c.id == std::optional<std::int64_t>(7));
    c = *parse_command(R"({"command":"step","id":8})");
    CHECK(!c.accepted && c.id == std::optional<std::int64_t>(8));

    // The event: "reason" after "message" of a refusal, "id" last; the time commands keep both.
    Sink sink;
    EventStream& e = sink.start();
    TimeCommands commands(false, [&e](const Command& done, std::string_view source) { e.command(done, source); });
    commands.set_time_lock({});
    static_cast<void>(commands.apply(*parse_command(R"({"command":"pause","id":41})"), "stdin"));
    static_cast<void>(commands.apply(*parse_command(R"({"command":"step","ms":10,"id":42})"), "stdin"));
    e.command(*parse_command(R"({"command":"jump","id":43})"), "stdin");
    e.command(*parse_command("x"), "stdin");
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    check_text(shape(sink.lines()), R"(command "command":"pause","source":"stdin","accepted":true,"message":null,"reason":null,"id":41,"time_epoch":1}
command "command":"step","source":"stdin","accepted":false,"message":"the simulation has not been set up yet: step works once the simulation stands still","reason":"not-set-up","id":42,"time_epoch":1}
command "command":"jump","source":"stdin","accepted":false,"message":"unknown command 'jump': the commands are stop, pause, resume, step, run_until, speed and run_scenario","reason":"unknown-command","id":43}
command "command":null,"source":"stdin","accepted":false,"message":"the line is not a JSON object: write one JSON object per line, such as {\"command\":\"stop\"}","reason":"invalid-command","id":null}
)");
}

TEST_CASE(the_time_commands_are_read_with_their_values)
{
    const auto read = [](std::string_view line) {
        const auto c = parse_command(line);
        return std::string(c->accepted ? "accepted " : "refused ") + (c->name ? *c->name : "-") +
               (c->ms ? " ms " + std::to_string(*c->ms) : "") + (c->at_ms ? " at_ms " + std::to_string(*c->at_ms) : "") + (c->speed ? " value " + speed_text(c->speed) : "") + ": " +
               c->message;
    };
    check_text(read(R"({"command":"pause"})"), "accepted pause: ");
    check_text(read(R"({"command":"pause","at_ms":50})"),
               "refused pause: pause: unknown key \"at_ms\": allowed keys are \"command\", \"id\"");
    {
        const Command c = *parse_command(R"({"command":"pause","id":5,"at_ms":50})");
        CHECK(!c.accepted && c.id == std::optional<std::int64_t>(5));
        check_text(c.reason, "invalid-argument");
    }
    check_text(read(R"({"command":"resume","ms":5})"),
               "refused resume: resume: unknown key \"ms\": allowed keys are \"command\", \"id\"");
    check_text(read(R"({"command":"step","ms":100})"), "accepted step ms 100: ");
    check_text(read(R"({"command":"step","ms":1000000000000})"), "accepted step ms 1000000000000: ");
    check_text(read(R"({"command":"run_until","at_ms":5000})"), "accepted run_until at_ms 5000: ");
    check_text(read(R"({"command":"run_until","at_ms":0})"), "accepted run_until at_ms 0: ");
    const std::string until = "refused run_until: run_until needs \"at_ms\", the virtual time to stand still at, a whole "
                              "number of milliseconds from 0 to 1000000000000, such as "
                              "{\"command\":\"run_until\",\"at_ms\":5000}";
    for (const char* bad : {R"({"command":"run_until"})", R"({"command":"run_until","at_ms":-1})",
                            R"({"command":"run_until","at_ms":1.5})", R"({"command":"run_until","at_ms":"5"})",
                            R"({"command":"run_until","at_ms":1000000000001})"})
    {
        check_text(read(bad), until);
        check_text(parse_command(bad)->reason, "invalid-argument");
    }
    check_text(read(R"({"command":"speed","value":1})"), "accepted speed value 1: ");
    check_text(read(R"({"command":"speed","value":0.25})"), "accepted speed value 0.25: ");
    check_text(read(R"({"command":"speed","value":"max"})"), "accepted speed: ");
    CHECK(parse_command(R"({"command":"speed","value":"max"})")->is_time());
    CHECK(!parse_command(R"({"command":"stop"})")->is_time());
    const std::string step = "refused step: step needs \"ms\", a whole number of milliseconds of virtual time from 1 to "
                             "1000000000000, such as {\"command\":\"step\",\"ms\":100}";
    for (const char* bad : {R"({"command":"step"})", R"({"command":"step","ms":0})", R"({"command":"step","ms":-5})",
                            R"({"command":"step","ms":1.5})", R"({"command":"step","ms":"100"})",
                            R"({"command":"step","ms":1000000000001})", R"({"command":"step","ms":[1]})"})
    {
        check_text(read(bad), step);
    }
    const std::string speed = "refused speed: speed needs \"value\", a number of simulation seconds per wall-clock second "
                              "from 0.000001 to 1000000 or \"max\", such as {\"command\":\"speed\",\"value\":1}";
    for (const char* bad : {R"({"command":"speed"})", R"({"command":"speed","value":0})", R"({"command":"speed","value":"1"})",
                            R"({"command":"speed","value":max})", R"({"command":"speed","value":-1})",
                            R"({"command":"speed","value":"fast"})", R"({"command":"speed","value":null})"})
    {
        check_text(read(bad), speed);
    }
}

TEST_CASE(time_commands_before_the_simulation_are_kept_and_after_it_refused)
{
    Sink sink;
    EventStream& e = sink.start(Sink::quiet());
    TimeCommands commands(false, [&e](const Command& command, std::string_view source) { e.command(command, source); });
    commands.set_time_lock({});
    const auto command = [](const std::string& line) { return *parse_command(line); };
    // Before the run has its controller: pause, resume and speed are kept; a step cannot be told
    // how far it goes yet.
    CHECK(commands.apply(command(R"({"command":"speed","value":2})"), "stdin").accepted);
    CHECK(commands.apply(command(R"({"command":"pause"})"), "stdin").accepted);
    const Command early = commands.apply(command(R"({"command":"step","ms":10})"), "stdin");
    CHECK(!early.accepted);
    check_text(early.message, "the simulation has not been set up yet: step works once the simulation stands still");
    CHECK(commands.apply(command(R"({"command":"resume"})"), "stdin").accepted);
    commands.detach();
    const Command late = commands.apply(command(R"({"command":"pause"})"), "stdin");
    CHECK(!late.accepted);
    check_text(late.message, "the simulation is not running (it is over, or it did not start): pause works from the start "
                             "of the run until the simulation ends");
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    check_text(shape(sink.lines()),
               R"(command "command":"speed","source":"stdin","accepted":true,"message":null,"reason":null,"id":null,"time_epoch":0}
command "command":"pause","source":"stdin","accepted":true,"message":null,"reason":null,"id":null,"time_epoch":1}
command "command":"step","source":"stdin","accepted":false,"message":"the simulation has not been set up yet: step works once the simulation stands still","reason":"not-set-up","id":null,"time_epoch":1}
command "command":"resume","source":"stdin","accepted":true,"message":null,"reason":null,"id":null,"time_epoch":2}
command "command":"pause","source":"stdin","accepted":false,"message":"the simulation is not running (it is over, or it did not start): pause works from the start of the run until the simulation ends","reason":"not-running","id":null,"time_epoch":3}
)");
    // Without events: only the answer.
    TimeCommands quiet(true);
    quiet.set_time_lock({});
    CHECK(quiet.apply(command(R"({"command":"speed","value":"max"})"), "stdin").accepted);
}

TEST_CASE(time_commands_between_the_controller_and_the_start_take_effect_at_the_start)
{
    // The run has made its controller (attach()), the participants have not joined yet: a step
    // is accepted now (how far it goes is known) and waits in the gate for the start.
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    const auto command = [](const std::string& line) { return *parse_command(line); };
    TimeCommands commands(true);
    commands.set_time_lock({});
    CHECK(commands.apply(command(R"({"command":"speed","value":0.5})"), "stdin").accepted);
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::optional<double>(2.0));
    // The speed command before attach() wins over the configuration's speed; the run starts paused.
    TimeState s = controller.time_state();
    CHECK(s.speed == std::optional<double>(0.5));
    CHECK(s.pause_target == std::optional<SimTime>(SimTime{}));
    // Before the first step (neither holding nor actually paused): step is refused with not-paused
    // and leaves pause_target(0) untouched; explicit run_until works and rounds to whole steps.
    Command step = commands.apply(command(R"({"command":"step","ms":25})"), "stdin");
    CHECK(!step.accepted);
    CHECK(step.reason == "not-paused");
    CHECK(!step.at_ms.has_value());
    CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{}));
    Command until = commands.apply(command(R"({"command":"run_until","at_ms":25})"), "stdin");
    CHECK(until.accepted);
    CHECK(until.at_ms == std::optional<std::int64_t>(30));
    CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(30)));
    CHECK(commands.apply(command(R"({"command":"speed","value":"max"})"), "stdin").accepted);
    CHECK(!controller.time_state().speed);
    // Nothing ran: nothing is counted.
    s = controller.time_state();
    CHECK(s.paced_steps == 0 && s.running_for.count() == 0 && s.paused_for.count() == 0 && !s.paused);
    commands.detach();
    CHECK(!commands.apply(command(R"({"command":"resume"})"), "stdin").accepted);
}

TEST_CASE(an_accepted_step_says_where_it_ends_in_its_command_event)
{
    // The command event of a step has "at_ms": the virtual time at which the simulation stands
    // still after it, known when the step is accepted, and the gate is sent to that same time.
    // Steps are accepted only when actually paused (or in the initial hold) with no future pause target.
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Peer"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10), .start_paused = true};
    SimulationController controller(options);
    ParticipantRuntime peer(
        vehicle_sil::unit::coordinated_options("Peer", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
    peer.set_step_handler([](SimTime, SimDuration) {});
    const auto command = [](const std::string& line) { return *parse_command(line); };
    const auto at = [](std::int64_t ms) { return std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(ms)); };
    Sink sink;
    EventStream& events = sink.start();
    TimeCommands commands(true, [&events](const Command& c, std::string_view source) { events.command(c, source); });
    commands.set_time_lock({});
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    // Attached before start (not holding, not actually paused): step is refused (not-paused), no "at_ms".
    Command step = commands.apply(command(R"({"command":"step","ms":10,"id":1})"), "stdin");
    CHECK(!step.accepted && !step.at_ms && step.reason == "not-paused");
    vehicle_sil::unit::start_together(controller, {&peer}, vehicle_sil::test::scaled_timeout(30s));
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == at(0));
    // Actually paused at 0 ms: step rounds to 20 ms and reports at_ms=20.
    step = commands.apply(command(R"({"command":"step","ms":15,"id":2})"), "stdin");
    CHECK(step.accepted && step.ms == std::optional<std::int64_t>(20) && step.at_ms == std::optional<std::int64_t>(20));
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == at(20));
    // Paused at 20 ms: control_server step by 30 ms reports at_ms=50.
    step = commands.apply(command(R"({"command":"step","ms":30,"id":3})"), "control_server");
    CHECK(step.accepted && step.at_ms == std::optional<std::int64_t>(50));
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == at(50));
    // After run_until arrives at 200 ms: step by 10 ms reports at_ms=210.
    CHECK(commands.apply(command(R"({"command":"run_until","at_ms":195})"), "stdin").at_ms == std::optional<std::int64_t>(200));
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == at(200));
    step = commands.apply(command(R"({"command":"step","ms":10})"), "stdin");
    CHECK(step.accepted && step.at_ms == std::optional<std::int64_t>(210));
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == at(210));
    // A resume ends the pause: the next step is refused and has no "at_ms".
    CHECK(commands.apply(command(R"({"command":"resume"})"), "stdin").accepted);
    CHECK(!commands.apply(command(R"({"command":"step","ms":10})"), "stdin").at_ms);
    commands.detach();
    controller.stop("test done");
    peer.stop("test done");
    CHECK(events.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    const std::string refused = R"x(,"accepted":false,"message":"step works while the simulation is paused: pause it first","reason":"not-paused")x";
    check_text(shape(sink.lines()), R"(command "command":"step","source":"stdin")" + refused + R"(,"id":1,"time_epoch":0}
command "command":"step","source":"stdin","accepted":true,"message":null,"reason":null,"ms":20,"at_ms":20,"id":2,"time_epoch":1}
command "command":"step","source":"control_server","accepted":true,"message":null,"reason":null,"ms":30,"at_ms":50,"id":3,"time_epoch":2}
command "command":"run_until","source":"stdin","accepted":true,"message":null,"reason":null,"at_ms":200,"id":null,"time_epoch":3}
command "command":"step","source":"stdin","accepted":true,"message":null,"reason":null,"ms":10,"at_ms":210,"id":null,"time_epoch":4}
command "command":"resume","source":"stdin","accepted":true,"message":null,"reason":null,"id":null,"time_epoch":5}
command "command":"step","source":"stdin")" + refused + R"(,"id":null,"time_epoch":5}
)");
}

TEST_CASE(a_step_after_a_pause_counts_from_the_pause_and_not_from_the_run_until_it_ended)
{
    // A run_until is in progress, a pause is accepted before the simulation has actually paused:
    // the pause clears the run_until target, and a step before the simulation actually pauses is
    // refused with not-paused (leaving target cleared and pause_next intact).
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    const auto command = [](const std::string& line) { return *parse_command(line); };
    const auto target = [&controller] { return controller.time_state().pause_target; };
    const auto at = [](std::int64_t ms) { return std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(ms)); };
    TimeCommands commands(false);
    commands.set_time_lock({});
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    CHECK(commands.apply(command(R"({"command":"run_until","at_ms":100000})"), "stdin").accepted);
    CHECK(target() == at(100000));
    CHECK(commands.apply(command(R"({"command":"pause"})"), "stdin").accepted);
    CHECK(!controller.time_state().paused);
    CHECK(!target());
    Command step = commands.apply(command(R"({"command":"step","ms":10})"), "stdin");
    CHECK(!step.accepted && step.reason == "not-paused" && !step.at_ms.has_value());
    CHECK(!target());
    CHECK(controller.time_state().pause_next);
    commands.detach();
}

TEST_CASE(a_step_after_a_pause_counts_from_where_the_simulation_stands_and_not_from_a_pause_time_ahead)
{
    // A simulation that runs (the controller and one participant) and stands still at 50 ms. A pause with a
    // time ahead leaves it standing there; a pause gives that time up; the step then counts from
    // 50 ms (not from 0, and not from the time ahead), and the simulation arrives where it said.
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Peer"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10), .start_paused = true};
    SimulationController controller(options);
    ParticipantRuntime peer(vehicle_sil::unit::coordinated_options("Peer", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
    peer.set_step_handler([](SimTime, SimDuration) {});
    const auto command = [](const std::string& line) { return *parse_command(line); };
    const auto at = [](std::int64_t ms) { return std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(ms)); };
    TimeCommands commands(true);
    commands.set_time_lock({});
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    vehicle_sil::unit::start_together(controller, {&peer}, vehicle_sil::test::scaled_timeout(30s));
    CHECK(commands.apply(command(R"({"command":"run_until","at_ms":50})"), "stdin").accepted);
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == at(50));
    Command ahead;
    ahead.name = "pause";
    ahead.accepted = true; // as the control server hands it over
    ahead.at_ms = 100000;
    CHECK(commands.apply(ahead, "control_server").accepted);
    CHECK(controller.time_state().paused);
    CHECK(controller.time_state().pause_target == at(100000));
    CHECK(commands.apply(command(R"({"command":"pause"})"), "stdin").accepted);
    CHECK(!controller.time_state().pause_target);
    const Command step = commands.apply(command(R"({"command":"step","ms":10})"), "stdin");
    CHECK(step.accepted && step.at_ms == std::optional<std::int64_t>(60));
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == at(60));
    commands.detach();
    controller.stop("test done");
    peer.stop("test done");
}

TEST_CASE(time_commands_from_another_thread_never_reach_a_controller_that_is_gone)
{
    // The thread that reads the commands applies them while the run attaches its controller,
    // detaches it and destroys it (under ThreadSanitizer and AddressSanitizer this is the test).
    const auto command = [](const std::string& line) { return *parse_command(line); };
    const std::vector<Command> lines{command(R"({"command":"pause"})"), command(R"({"command":"step","ms":10})"),
                                     command(R"({"command":"speed","value":2})"), command(R"({"command":"resume"})"),
                                     command(R"({"command":"speed","value":"max"})")};
    for (int round = 0; round < 3; ++round)
    {
        vehicle_sil::unit::InProcessRegistry registry;
        TimeCommands commands(round % 2 == 0);
        commands.set_time_lock({});
        std::atomic<bool> done{false};
        std::atomic<int> refused_after_detach{0};
        std::atomic<bool> detached{false};
        std::mutex sync_mutex;
        std::condition_variable sync_cv;
        std::atomic<int> calls{0};
        std::atomic<int> notify_at{0};
        const auto wait_calls = [&](int n) {
            const int target = calls.load(std::memory_order_acquire) + n;
            std::unique_lock lock(sync_mutex);
            notify_at.store(target, std::memory_order_release);
            CHECK(sync_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s), [&] {
                return calls.load(std::memory_order_acquire) >= target;
            }));
        };
        std::thread reader([&] {
            std::size_t i = 0;
            while (!done.load())
            {
                const bool after = detached.load();
                const Command out = commands.apply(lines[i++ % lines.size()], "stdin");
                const int c = calls.fetch_add(1, std::memory_order_acq_rel) + 1;
                if (const int target = notify_at.load(std::memory_order_acquire); target > 0 && c >= target)
                {
                    const std::lock_guard lock(sync_mutex);
                    notify_at.store(0, std::memory_order_relaxed);
                    sync_cv.notify_all();
                }
                if (after && !out.accepted)
                {
                    ++refused_after_detach;
                }
                else if (after)
                {
                    refused_after_detach = -1000000; // accepted after the end
                }
            }
        });
        {
            SimulationControllerOptions options;
            options.registry_uri = registry.uri;
            options.required_participants = {"NeverJoins"};
            options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
            SimulationController controller(options);
            wait_calls(20);
            vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
            wait_calls(20);
            commands.detach();
            detached = true;
        } // the controller goes while the reader still applies commands
        wait_calls(20);
        done = true;
        reader.join();
        CHECK(refused_after_detach.load() > 0);
    }
}

TEST_CASE(time_commands_of_a_control_server_run_until_and_pause_at_a_time_and_are_checked)
{
    // What a control server sends (run_until, pause with at_ms, numbers that no line of standard
    // input could carry) goes the same way, with the same event.
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    Sink sink;
    EventStream& e = sink.start(Sink::quiet());
    TimeCommands commands(false, [&e](const Command& command, std::string_view source) { e.command(command, source); });
    commands.set_time_lock({});
    const auto command = [](const char* name) {
        Command c;
        c.name = name;
        c.accepted = true;
        return c;
    };
    Command until = command("run_until");
    until.at_ms = 25;
    CHECK(!commands.apply(until, "control_server").accepted); // no controller yet
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    until = commands.apply(until, "control_server");
    CHECK(until.accepted && until.at_ms == std::optional<std::int64_t>(30));
    CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(30)));
    // Not yet actually paused (run_until is in progress before start): step is refused with not-paused,
    // leaving pause_target(30 ms) and time_epoch untouched.
    Command step = command("step");
    step.ms = 1;
    const Command step_refused = commands.apply(step, "control_server");
    CHECK(!step_refused.accepted && step_refused.reason == "not-paused");
    CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(30)));
    Command at = command("pause");
    at.at_ms = 101;
    CHECK(commands.apply(at, "control_server").at_ms == std::optional<std::int64_t>(110));
    CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(110)));
    Command speed = command("speed");
    speed.speed = 0.0;
    check_text(commands.apply(speed, "control_server").message,
               "the speed must be from 0.000001 to 1000000 simulation seconds per wall-clock second, or max");
    step.ms = 0;
    check_text(commands.apply(step, "control_server").message, "step needs a time from 1 to 1000000000000 ms");
    at.at_ms = -1;
    check_text(commands.apply(at, "control_server").message, "pause at a time needs a time from 0 to 1000000000000 ms");
    commands.detach();
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    check_text(shape(sink.lines()),
               R"(command "command":"run_until","source":"control_server","accepted":false,"message":"the simulation has not been set up yet: run_until at a time works once the participants have been started","reason":"not-set-up","id":null,"time_epoch":0}
command "command":"run_until","source":"control_server","accepted":true,"message":null,"reason":null,"at_ms":30,"id":null,"time_epoch":1}
command "command":"step","source":"control_server","accepted":false,"message":"step works while the simulation is paused: pause it first","reason":"not-paused","id":null,"time_epoch":1}
command "command":"pause","source":"control_server","accepted":true,"message":null,"reason":null,"at_ms":110,"id":null,"time_epoch":2}
command "command":"speed","source":"control_server","accepted":false,"message":"the speed must be from 0.000001 to 1000000 simulation seconds per wall-clock second, or max","reason":"out-of-range","id":null,"time_epoch":2}
command "command":"step","source":"control_server","accepted":false,"message":"step needs a time from 1 to 1000000000000 ms","reason":"out-of-range","id":null,"time_epoch":2}
command "command":"pause","source":"control_server","accepted":false,"message":"pause at a time needs a time from 0 to 1000000000000 ms","reason":"out-of-range","id":null,"time_epoch":2}
)");
}

TEST_CASE(time_commands_note_the_first_that_changed_how_the_time_goes)
{
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    const auto command = [](const std::string& line) { return *parse_command(line); };
    // Starting paused, a resume, a speed of 1, a stop and a refused command change nothing.
    {
        TimeCommands stopped(true);
        stopped.set_time_lock({});
        CHECK(stopped.apply(command(R"({"command":"stop"})"), "stdin").accepted);
        CHECK(!stopped.first_time_change());
    }
    TimeCommands commands(true);
    commands.set_time_lock({});
    CHECK(commands.apply(command(R"({"command":"resume"})"), "stdin").accepted);
    CHECK(commands.apply(command(R"({"command":"speed","value":1})"), "stdin").accepted);
    CHECK(!commands.apply(command(R"({"command":"step","ms":10})"), "stdin").accepted);
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    CHECK(!commands.apply(command(R"({"command":"step","ms":10})"), "stdin").accepted); // not paused
    CHECK(!commands.first_time_change());
    // The first that does is kept, with where it was to stand still.
    Command at;
    at.name = "pause";
    at.accepted = true;
    at.at_ms = 25;
    CHECK(commands.apply(at, "control_server").accepted);
    CHECK(commands.apply(command(R"({"command":"speed","value":2})"), "stdin").accepted);
    commands.detach();
    const std::optional<TimeChange> first = commands.first_time_change();
    CHECK(first && first->command == "pause" && first->source == "control_server" && first->sim_ms == 0);
    CHECK(first->at_ms == std::optional<std::int64_t>(30) && !first->ms && !first->speed);
    // A step (while in the initial hold), with how far it goes in whole steps and where it was to stand after it.
    TimeCommands stepped(true);
    stepped.set_time_lock({});
    vehicle_sil::runner::detail::attach_controller(stepped, controller, 10, std::nullopt);
    std::atomic<bool> holding{false};
    std::thread hold_thread([&] {
        static_cast<void>(stepped.hold_before_start([] { return false; }, std::chrono::milliseconds(5),
                                                    [&] { holding.store(true, std::memory_order_release); }));
    });
    while (!holding.load(std::memory_order_acquire))
    {
        std::this_thread::yield();
    }
    CHECK(stepped.apply(command(R"({"command":"step","ms":25})"), "stdin").accepted);
    hold_thread.join();
    stepped.detach();
    const std::optional<TimeChange> step = stepped.first_time_change();
    CHECK(step && step->command == "step" && step->ms == std::optional<std::int64_t>(30) &&
          step->at_ms == std::optional<std::int64_t>(30));
    // A speed before the controller: max, and any other than 1.
    TimeCommands fastest(false);
    fastest.set_time_lock({});
    CHECK(fastest.apply(command(R"({"command":"speed","value":"max"})"), "stdin").accepted);
    const std::optional<TimeChange> max = fastest.first_time_change();
    CHECK(max && max->command == "speed" && !max->speed && max->sim_ms == 0 && max->source == "stdin");
    TimeCommands slower(false);
    slower.set_time_lock({});
    CHECK(slower.apply(command(R"({"command":"speed","value":0.5})"), "stdin").accepted);
    CHECK(slower.first_time_change() && slower.first_time_change()->speed == std::optional<double>(0.5));
}

TEST_CASE(the_hold_before_the_start_ends_with_resume_step_or_run_until_a_give_up_or_the_detach)
{
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    const auto command = [](const std::string& line) { return *parse_command(line); };
    using Hold = TimeCommands::Hold;
    for (const char* release : {R"({"command":"resume"})", R"({"command":"step","ms":10})", "run_until", "pause_at"})
    {
        TimeCommands commands(true);
        commands.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
        std::atomic<int> result{-1};
        std::atomic<int> began{0};
        std::thread window([&] {
            result = static_cast<int>(commands.hold_before_start([] { return false; }, std::chrono::milliseconds(5), [&] { ++began; }));
        });
        // In the hold: it stands still at 0, and neither a pause nor a speed lets it go.
        CHECK(commands.wait_paused(std::chrono::seconds(10)) == std::optional<SimTime>(SimTime{}));
        TimeView view;
        CHECK(commands.inspect_time([&view](const TimeView& current) { view = current; }) == TimeCommands::Stage::Attached);
        CHECK(view.available && view.paused && !view.running && !view.ended && view.now == SimTime{});
        bool held = false;
        commands.look([&held](const TimeFacts& facts) { held = facts.holding; });
        CHECK(held);
        std::vector<std::pair<std::string, std::string>> participants;
        CHECK(commands.inspect_participants([&participants](const std::vector<std::pair<std::string, std::string>>& current) {
                  participants = current;
              }) == TimeCommands::Stage::Attached);
        CHECK(participants.size() == 1 && participants[0].first == "NeverJoins");
        bool saw_left_callback = false;
        std::optional<LeftParticipant> left;
        CHECK(commands.inspect_left_participant([&](const std::optional<LeftParticipant>& current) {
                  saw_left_callback = true;
                  left = current;
              }) == TimeCommands::Stage::Attached);
        CHECK(saw_left_callback && !left.has_value());
        CHECK(commands.apply(command(R"({"command":"pause"})"), "stdin").accepted);
        CHECK(commands.apply(command(R"({"command":"speed","value":2})"), "stdin").accepted);
        std::this_thread::sleep_for(std::chrono::milliseconds(30));
        CHECK(result.load() == -1);
        Command go;
        if (std::string(release) == "run_until" || std::string(release) == "pause_at")
        {
            go.name = std::string(release) == "run_until" ? "run_until" : "pause";
            go.accepted = true;
            go.at_ms = 50;
        }
        else
        {
            go = command(release);
        }
        CHECK(commands.apply(go, "control_server").accepted);
        window.join();
        CHECK(result.load() == static_cast<int>(Hold::Released));
        CHECK(began.load() == 1);
        commands.detach();
    }
    // A give-up ends it, and so does the end of the run.
    TimeCommands commands(true);
    commands.set_time_lock({});
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    std::atomic<bool> give_up{false};
    std::atomic<int> result{-1};
    std::thread window([&] { result = static_cast<int>(commands.hold_before_start([&] { return give_up.load(); }, std::chrono::milliseconds(5))); });
    give_up = true;
    window.join();
    CHECK(result.load() == static_cast<int>(Hold::GaveUp));
    bool held = true;
    commands.look([&held](const TimeFacts& facts) { held = facts.holding; });
    CHECK(!held); // not left holding
    TimeView after_hold;
    CHECK(commands.inspect_time([&after_hold](const TimeView& current) { after_hold = current; }) ==
          TimeCommands::Stage::Attached);
    CHECK(after_hold.available && !after_hold.paused && !after_hold.ended);
    std::thread again([&] { result = static_cast<int>(commands.hold_before_start([] { return false; }, std::chrono::milliseconds(5))); });
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
    int detached = 0;
    ControllerSnapshot detached_snapshot;
    commands.set_on_detach([&](const ControllerSnapshot& snapshot) {
        ++detached;
        detached_snapshot = snapshot;
    });
    commands.detach();
    again.join();
    CHECK(result.load() == static_cast<int>(Hold::GaveUp));
    commands.detach();
    CHECK(detached == 1); // the last look, once, while the controller is there
    CHECK(detached_snapshot.time.available && detached_snapshot.time.ended && !detached_snapshot.time.paused &&
          !detached_snapshot.time.running && !detached_snapshot.time.pause_target.has_value());
    CHECK(detached_snapshot.participants.size() == 1 && detached_snapshot.participants[0].first == "NeverJoins");
    CHECK(!detached_snapshot.left_participant.has_value());
    CHECK(!commands.wait_paused(std::chrono::seconds(10)));
    CHECK(commands.inspect_time([](const TimeView&) {}) == TimeCommands::Stage::Detached);
    CHECK(commands.inspect_participants([](const std::vector<std::pair<std::string, std::string>>&) {}) ==
          TimeCommands::Stage::Detached);
    CHECK(commands.inspect_left_participant([](const std::optional<LeftParticipant>&) {}) ==
          TimeCommands::Stage::Detached);
    CHECK(commands.hold_before_start([] { return false; }, std::chrono::milliseconds(5)) == Hold::GaveUp);
    // A stop of a control server is refused once the run is over (its result stays).
    Command stop;
    stop.name = "stop";
    stop.accepted = true;
    CHECK(!commands.apply(stop, "control_server").accepted);
}

TEST_CASE(wait_paused_waits_for_detach_after_controller_abort_and_respects_timeout)
{
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Member"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    auto peer = std::make_unique<ParticipantRuntime>(
        vehicle_sil::unit::coordinated_options("Member", registry.uri, VirtualTimeOptions{std::chrono::milliseconds(10), std::nullopt}));
    peer->set_step_handler([](SimTime, SimDuration) {});

    TimeCommands commands(false);
    commands.set_time_lock({});
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    vehicle_sil::unit::start_together(controller, {peer.get()}, std::chrono::seconds(30));

    std::atomic<bool> waiter_done{false};
    std::optional<SimTime> waiter_result;
    std::optional<Decision> waiter_refusal;
    std::thread waiter([&] {
        waiter_result = commands.wait_paused(std::chrono::seconds(10));
        waiter_refusal = commands.ended_refusal("wait_paused");
        waiter_done.store(true);
    });
    // Abort the controller BEFORE detach(): wait_paused() must not wake early without ended_refusal().
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
    controller.abort();
    std::this_thread::sleep_for(std::chrono::milliseconds(40));
    CHECK(!waiter_done.load());
    // A short wait_paused() without detach() still respects its timeout (never deadlocks).
    CHECK(!commands.wait_paused(std::chrono::milliseconds(20)).has_value());
    CHECK(!commands.ended_refusal("wait_paused").has_value());

    const std::string cause = "it was aborted because participant 'Bms' failed: its process exited with code 1";
    commands.detach(cause);
    waiter.join();
    CHECK(waiter_done.load());
    CHECK(!waiter_result.has_value());
    CHECK(waiter_refusal.has_value());
    if (waiter_refusal)
    {
        CHECK(!waiter_refusal->ok);
        CHECK(waiter_refusal->reason == "not-running");
        CHECK(waiter_refusal->message ==
              "the simulation is not running: " + cause + "; wait_paused works from the start of the run until the simulation ends");
    }
    static_cast<void>(peer->wait_until_finished(vehicle_sil::test::scaled_timeout(std::chrono::seconds(10))));
    peer.reset();
}

TEST_CASE(the_commands_before_the_window_decide_whether_the_run_holds)
{
    // Started paused, the run holds only if, when the window opens, it is to stand still at 0:
    // a resume, step or run_until (or pause at a later time) before it lets it go on without a
    // hold; a pause after them asks for the hold again. The same for every source.
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    const auto command = [](const std::string& line) { return *parse_command(line); };
    using Hold = TimeCommands::Hold;
    const auto hold = [](TimeCommands& commands) {
        // Gives up at once if it holds (the window would wait for a command).
        return commands.hold_before_start([] { return true; }, std::chrono::milliseconds(1));
    };
    {
        // A resume before attach() and one after it.
        TimeCommands before(true);
        before.set_time_lock({});
        CHECK(before.apply(command(R"({"command":"resume"})"), "control_server").accepted);
        vehicle_sil::runner::detail::attach_controller(before, controller, 10, std::nullopt);
        CHECK(hold(before) == Hold::None);
        CHECK(!controller.time_state().pause_target); // it goes on from 0
        before.detach();
        TimeCommands after(true);
        after.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(after, controller, 10, std::nullopt);
        CHECK(after.apply(command(R"({"command":"resume"})"), "stdin").accepted);
        CHECK(hold(after) == Hold::None);
        after.detach();
    }
    {
        // A step before the hold begins is refused (not yet holding or paused), so the run still holds;
        // an explicit run_until before the window goes on (stands still at 20), without a hold.
        TimeCommands commands(true);
        commands.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
        const Command early_step = commands.apply(command(R"({"command":"step","ms":15})"), "stdin");
        CHECK(!early_step.accepted && early_step.reason == "not-paused");
        CHECK(hold(commands) == Hold::GaveUp);
        CHECK(commands.apply(command(R"({"command":"run_until","at_ms":15})"), "stdin").accepted);
        CHECK(hold(commands) == Hold::None);
        CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(20)));
        commands.detach();
    }
    {
        // A resume and then a pause: it holds again.
        TimeCommands commands(true);
        commands.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
        CHECK(commands.apply(command(R"({"command":"resume"})"), "stdin").accepted);
        CHECK(commands.apply(command(R"({"command":"pause"})"), "control_server").accepted);
        CHECK(hold(commands) == Hold::GaveUp);
        commands.detach();
    }
    {
        // Not started paused, a pause before the window: it holds.
        TimeCommands commands(false);
        commands.set_time_lock({});
        CHECK(commands.apply(command(R"({"command":"pause"})"), "stdin").accepted);
        vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
        CHECK(hold(commands) == Hold::GaveUp);
        commands.detach();
    }
    {
        // Not started paused, nothing asked: no hold.
        TimeCommands commands(false);
        commands.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
        CHECK(hold(commands) == Hold::None);
        commands.detach();
    }
}

TEST_CASE(the_input_is_cut_into_lines_and_an_overlong_line_is_one_refused_command)
{
    std::vector<Command> got;
    CommandInput input([&got](const Command& c) { got.push_back(c); });
    input.append("{\"comm");
    input.append("and\":\"stop\"}\n\nnot json\r\n{\"command\":");
    CHECK(got.size() == 2);
    input.append("\"stop\"}");
    CHECK(got.size() == 2); // no line end yet
    input.finish();
    CHECK(got.size() == 3);
    CHECK(got[0].is_stop() && !got[1].accepted && got[2].is_stop());

    got.clear();
    CommandInput longer([&got](const Command& c) { got.push_back(c); });
    const std::string chunk(4096, 'x');
    for (std::size_t n = 0; n <= kMaxCommandLine / chunk.size(); ++n)
    {
        longer.append(chunk);
    }
    CHECK(got.size() == 1 && !got[0].accepted);
    check_text(got[0].message, "the line is longer than 65536 bytes");
    longer.append(chunk + "\n{\"command\":\"stop\"}\n");
    longer.finish();
    CHECK(got.size() == 2 && got[1].is_stop());
}

TEST_CASE(version_names_the_formats_and_the_features)
{
    const std::string v = version();
    check_text(format_version_text(), "vehicle_sil_launch " + v + "\n");
    check_text(format_version_json(), R"({
  "vehicle_sil_launch": 1,
  "vehicle_sil": ")" + v + R"(",
  "formats": {
    "check": 2,
    "run": 3,
    "events": 4,
    "describe": 1,
    "test": 2,
    "timeline": 3,
    "connections": 1,
    "control_metrics": 1
  },
  "features": [
    "events",
    "stdin-commands",
    "check-variables",
    "speed",
    "start-paused",
    "time-commands",
    "control-links",
    "scenario",
    "manual-participants",
    "scenario-wave",
    "scenario-motion-expect",
    "scenario-points-file",
    "timeline",
    "timeline-lines",
    "scenario-inputs",
    "network-names",
    "run-traffic",
    "j1939-nodes",
    "connect",
    "connections",
    "connect-counts",
    "state",
    "time-policy",
    "stdin-run-until",
    "request",
    "scenario-samples",
    "run-stop-at",
    "serve",
    "check-file-only",
    "serve-prepare",
    "control-metrics",
    "scenario-end-ms",
    "scenario-handover",
    "scenario-cases",
    "scenario-templates",
    "scenario-variable-compare",
    "external-registry",
    "record-signals",
    "record-after-fail",
    "manual-timeline",
    "record-events",
    "record-can",
    "dynamic-scenarios",
    "can-live",
    "faults",
    "can-ring-log",
    "can-monitor",
    "can-log-cli",
    "check-scenario-only",
    "scenario-availability"
  ]
}
)");
    // A build with the control server adds its features last.
    const std::string with = format_version_json(
        {kControlServerFeature, kScenarioControlFeature, kScenarioTimeFeature, kInitialControlV1Feature});
    CHECK(with.find("    \"connect-counts\",\n    \"state\",\n    \"time-policy\",\n    \"stdin-run-until\",\n    \"request\",\n    \"scenario-samples\",\n    \"run-stop-at\",\n    \"serve\",\n    \"check-file-only\",\n    \"serve-prepare\",\n    \"control-metrics\",\n    \"scenario-end-ms\",\n    \"scenario-handover\",\n    \"scenario-cases\",\n    \"scenario-templates\",\n    \"scenario-variable-compare\",\n    \"external-registry\",\n    \"record-signals\",\n    \"record-after-fail\",\n    \"manual-timeline\",\n    \"record-events\",\n    \"record-can\",\n    \"dynamic-scenarios\",\n    \"can-live\",\n    \"faults\",\n    \"can-ring-log\",\n    \"can-monitor\",\n    \"can-log-cli\",\n    \"check-scenario-only\",\n    \"scenario-availability\",\n    \"control-server\",\n    \"scenario-control\",\n    \"scenario-time\",\n    \"initial-control-v1\"\n  ]") != std::string::npos);
}

TEST_CASE(event_stream_formats_prepare_and_status_replies)
{
    std::string written;
    std::mutex mu;
    std::condition_variable cv;
    auto count_lines = [&] {
        return static_cast<std::size_t>(std::count(written.begin(), written.end(), '\n'));
    };
    EventStreamOptions opts;
    opts.heartbeat = 0ms;
    opts.now_ms = [n = std::make_shared<std::atomic<std::int64_t>>(0)]() { return n->fetch_add(1); };
    {
        EventStream stream(
            [&](std::string_view bytes) {
                EventWrite w;
                const std::lock_guard lock(mu);
                written.append(bytes);
                cv.notify_all();
                w.bytes = bytes.size();
                return w;
            },
            [](const std::string&) {}, opts);

        PrepareResult prep_ok;
        prep_ok.accepted = true;
        prep_ok.status.instance = "0123456789abcdef";
        prep_ok.status.status_rev = 2;
        prep_ok.status.launcher_state = LauncherState::Ready;
        prep_ok.status.config = "sim.yaml";
        prep_ok.status.eligibility = HotEligibility{true, "", ""};
        prep_ok.metadata.participant_names = {"Engine", "Dash"};
        prep_ok.metadata.network_names = {"CAN1"};
        prep_ok.metadata.variants = {"fast"};
        prep_ok.metadata.file_sha256 = std::string(64, 'a');
        stream.prepare(prep_ok, 11);

        PrepareResult prep_busy;
        prep_busy.accepted = false;
        prep_busy.reason = serve_reason::kBusy;
        prep_busy.message = "busy";
        prep_busy.status = prep_ok.status;
        prep_busy.status.launcher_state = LauncherState::Running;
        prep_busy.status.active_run_id = "0123456789abcdef-1";
        prep_busy.status.run_state.emplace();
        prep_busy.status.run_state->rev = 3;
        prep_busy.status.run_state->phase = runner::Phase::Running;
        stream.prepare(prep_busy, std::nullopt);

        stream.status(prep_busy.status, 12);

        std::unique_lock lock(mu);
        CHECK(cv.wait_for(lock, vehicle_sil::test::scaled_timeout(5000ms), [&] { return count_lines() >= 3; }));
    }
    std::vector<std::string> lines;
    std::size_t pos = 0;
    while (pos < written.size())
    {
        const auto nl = written.find('\n', pos);
        lines.push_back(written.substr(pos, nl - pos));
        pos = nl + 1;
    }
    CHECK_EQ(lines.size(), std::size_t{3});
    CHECK(lines[0].find(R"("event":"prepare")") != std::string::npos);
    CHECK(lines[0].find(R"("id":11)") != std::string::npos);
    CHECK(lines[0].find(R"("accepted":true)") != std::string::npos);
    CHECK(lines[0].find(R"("participants":["Engine","Dash"])") != std::string::npos);
    CHECK(lines[0].find(R"("networks":["CAN1"])") != std::string::npos);
    CHECK(lines[0].find(R"("variants":["fast"])") != std::string::npos);
    CHECK(lines[0].find(std::string(64, 'a')) != std::string::npos);
    CHECK(lines[0].find(R"("run":")") == std::string::npos);

    CHECK(lines[1].find(R"("event":"prepare")") != std::string::npos);
    CHECK(lines[1].find(R"("id":null)") != std::string::npos);
    CHECK(lines[1].find(R"("accepted":false)") != std::string::npos);
    CHECK(lines[1].find(R"("reason":"busy")") != std::string::npos);
    CHECK(lines[1].find(R"("metadata":null)") != std::string::npos);
    CHECK(lines[1].find(R"("findings":[])") != std::string::npos);

    CHECK(lines[2].find(R"("event":"status")") != std::string::npos);
    CHECK(lines[2].find(R"("id":12)") != std::string::npos);
    CHECK(lines[2].find(R"("launcher_state":"running")") != std::string::npos);
    CHECK(lines[2].find(R"("active_run_id":"0123456789abcdef-1")") != std::string::npos);
    CHECK(lines[2].find(R"("run_state":{"rev":3,"phase":"running")") != std::string::npos);
}

TEST_CASE(an_accepted_stop_is_asked_for_before_the_detach_and_a_refused_one_not_at_all)
{
    TimeCommands commands(false);
    commands.set_time_lock({});
    Command stop;
    stop.name = "stop";
    stop.accepted = true;
    std::atomic<bool> detached{false};
    std::thread detacher;
    int asked = 0;
    // The run detaches the commands while the stop is being asked for: it waits until it is.
    const Command done = commands.apply(stop, "control_server", [&] {
        ++asked;
        std::promise<void> started;
        auto startedFuture = started.get_future();
        detacher = std::thread([&] {
            started.set_value();
            commands.detach();
            detached = true;
        });
        CHECK(startedFuture.wait_for(vehicle_sil::test::scaled_timeout(5s)) == std::future_status::ready);
        std::this_thread::sleep_for(10ms);
        CHECK(!detached.load());
    });
    detacher.join();
    CHECK(done.accepted && asked == 1 && detached.load());
    // Once detached, a stop is refused and not asked for.
    const Command late = commands.apply(stop, "control_server", [&] { ++asked; });
    CHECK(!late.accepted && asked == 1);
}

TEST_CASE(stdin_command_rejects_integers_that_overflow_before_range_checks)
{
    for (const char* line : {R"({"command":"stop","id":18446744073709551616})",
                             R"({"command":"run_until","at_ms":18446744073709551616})",
                             R"({"command":"step","ms":18446744073709551616})"})
    {
        const auto parsed = parse_command(line);
        CHECK(parsed.has_value());
        CHECK(!parsed->accepted);
        CHECK(parsed->reason == "invalid-argument");
    }
}

TEST_CASE(events_v4_scenario_step_and_result_preserve_optional_step_name)
{
    Sink sink;
    EventStream& stream = sink.start();

    scenario::ScenarioStepRun named;
    named.index = 1;
    named.line = 4;
    named.kind = scenario::StepKind::Set;
    named.name = "apply throttle";
    named.text = "set Engine.engine.throttle = 50";
    named.status = scenario::StepStatus::Passed;
    named.start = SimTime{0ms};
    named.at = SimTime{0ms};
    named.end = SimTime{0ms};

    scenario::ScenarioStepRun unnamed = named;
    unnamed.index = 2;
    unnamed.line = 6;
    unnamed.name.clear();

    stream.scenario_step(named);
    stream.scenario_step(unnamed);

    RunReport report;
    report.run.emplace();
    report.run->scenario.result.emplace();
    report.run->scenario.result->file = "scenarios/s.yaml";
    report.run->scenario.result->status = scenario::ScenarioStatus::Passed;
    report.run->scenario.result->steps = {named, unnamed};

    CHECK(stream.result(format_result_event(report, true)));
    const auto out = sink.lines();
    CHECK_EQ(out.size(), std::size_t{3});
    CHECK(out[0].find(R"("event":"scenario_step")") != std::string::npos);
    CHECK(out[0].find(R"("name":"apply throttle")") != std::string::npos);
    CHECK(out[1].find(R"("event":"scenario_step")") != std::string::npos);
    CHECK(out[1].find(R"("name":)") == std::string::npos);
    CHECK(out[2].find(R"("event":"result")") != std::string::npos);
    CHECK(out[2].find(R"("name":"apply throttle")") != std::string::npos);

    // Events v4 scenario_step contract must not emit "failure" even when StepFailure is populated.
    Sink failSink;
    EventStream& failStream = failSink.start();
    scenario::ScenarioStepRun failed = named;
    failed.status = scenario::StepStatus::Failed;
    failed.code = "scenario-failed";
    failed.message = "mismatch";
    failed.failure.emplace();
    failed.failure->conditions.push_back(scenario::StepFailedCondition{
        "Engine.engine.speed",
        {scenario::StepExpectedComparison{scenario::Compare::Ge, 1700.0, "", std::nullopt}},
        1050.0,
        SimTime{200ms},
        {},
    });
    failStream.scenario_step(failed);
    RunReport failReport;
    failReport.run.emplace();
    failReport.run->scenario.result.emplace();
    failReport.run->scenario.result->file = "scenarios/s.yaml";
    failReport.run->scenario.result->status = scenario::ScenarioStatus::Failed;
    failReport.run->scenario.result->steps = {failed};
    CHECK(failStream.result(format_result_event(failReport, true)));
    const auto failOut = failSink.lines();
    CHECK_EQ(failOut.size(), std::size_t{2});
    CHECK(failOut[0].find(R"("event":"scenario_step")") != std::string::npos);
    CHECK(failOut[0].find(R"("failure":)") == std::string::npos);
    CHECK(failOut[1].find(R"("event":"result")") != std::string::npos);
    CHECK(failOut[1].find(R"("failure":{)") != std::string::npos);
}

TEST_CASE(events_participant_manual_emits_null_for_omitted_command_or_directory)
{
    Sink sink;
    EventStream& stream = sink.start();
    stream.participant_manual("Omitted", {}, "", "", {});
    stream.participant_manual("Remote", {"remote_peer", "--uri", "silkit://127.0.0.1:8500"}, "",
                              "remote_peer --uri silkit://127.0.0.1:8500", {});
    stream.participant_manual("Local", {"/dir/ecu", "--name", "Local"}, "/dir", "/dir/ecu --name Local",
                              {{"VEHICLE_SIL_LISTEN_ON_NETWORK", "1"}});
    RunReport report;
    CHECK(stream.result(format_result_event(report, true)));
    const auto out = sink.lines();
    CHECK_EQ(out.size(), std::size_t{4});
    CHECK(out[0].find(R"("name":"Omitted","state":"manual","command":[],"working_directory":null,"command_line":null)") !=
          std::string::npos);
    CHECK(out[1].find(R"("name":"Remote","state":"manual","command":["remote_peer","--uri","silkit://127.0.0.1:8500"],"working_directory":null,"command_line":"remote_peer --uri silkit://127.0.0.1:8500")") !=
          std::string::npos);
    CHECK(out[2].find(R"("name":"Local","state":"manual","command":["/dir/ecu","--name","Local"],"working_directory":"/dir","command_line":"/dir/ecu --name Local","environment":{"VEHICLE_SIL_LISTEN_ON_NETWORK":"1"})") !=
          std::string::npos);
}

TEST_CASE(command_input_parses_run_scenario_and_rejects_invalid_forms)
{
    // Single-run: file path, params + cli_params precedence, case, files_beside.
    {
        std::vector<ServeCommand> received;
        CommandInput input(CommandInput::SingleRun{}, [&](const ServeCommand& c) { received.push_back(c); });
        input.append(
            "{\"command\":\"run_scenario\",\"id\":7,\"scenario\":\"scenarios/a.yaml\",\"case\":\"fast\","
            "\"params\":{\"rpm\":1500,\"mode\":\"auto\"},\"cli_params\":{\"rpm\":\"2000\"},"
            "\"files_beside\":\"data\"}\n");
        input.finish();
        CHECK_EQ(received.size(), std::size_t{1});
        CHECK(received[0].command.accepted);
        CHECK(!received[0].command.is_time());
        CHECK(received[0].command.name == "run_scenario");
        CHECK(received[0].command.id == std::optional<std::int64_t>(7));
        CHECK(received[0].dynamic_scenario.has_value());
        const auto& req = *received[0].dynamic_scenario;
        CHECK(req.scenario == "scenarios/a.yaml");
        CHECK(req.yaml.empty());
        CHECK(req.scenario_case == "fast");
        CHECK(req.files_beside == "data");
        CHECK_EQ(req.params.size(), std::size_t{2});
        // cli_params ("rpm": "2000") wins over params ("rpm": 1500).
        CHECK(req.params[0].name == "rpm" && req.params[0].text == "2000" && req.params[0].from_cli);
        CHECK(req.params[1].name == "mode" && req.params[1].text == "auto" && !req.params[1].from_cli);
    }

    // Serve mode: inline yaml + run id.
    {
        const auto parsed = parse_serve_command(
            R"({"command":"run_scenario","id":9,"run":"abc-1","yaml":"vehicle_sil_scenario: 2\nsteps: []\n"})");
        CHECK(parsed.has_value() && parsed->command.accepted);
        CHECK(parsed->run == std::optional<std::string>("abc-1"));
        CHECK(parsed->dynamic_scenario && parsed->dynamic_scenario->yaml.find("vehicle_sil_scenario: 2") != std::string::npos);
    }

    // Refusals: neither scenario nor yaml, both scenario and yaml, unknown key, single-run "run" key, non-string cli_params.
    for (const char* bad : {
             R"({"command":"run_scenario"})",
             R"({"command":"run_scenario","scenario":"a.yaml","yaml":"vehicle_sil_scenario: 2\nsteps: []\n"})",
             R"({"command":"run_scenario","scenario":""})",
             R"({"command":"run_scenario","yaml":"x","extra":1})",
             R"({"command":"run_scenario","scenario":"a.yaml","run":"abc-1"})",
             R"({"command":"run_scenario","scenario":"a.yaml","cli_params":{"x":123}})",
         })
    {
        const auto c = parse_command(bad);
        CHECK(c.has_value() && !c->accepted);
        check_text(c->reason, "invalid-argument", bad);
    }
}

TEST_CASE(dynamic_scenario_events_result_json_and_report_rollup)
{
    using namespace vehicle_sil::scenario;
    using namespace vehicle_sil::runner;

    Sink sink;
    EventStream& stream = sink.start();

    DynamicScenarioStart start;
    start.command_id = 42;
    start.scenario_id = 1;
    start.file = "<inline>";
    start.name = "probe";
    start.case_name = "fast";
    start.steps = 1;
    start.end_ms = 50;
    start.findings.push_back(config::Finding{
        config::Severity::Warning, "scenario-mixed-absent", "mixed step skipped", 3, "", ""});
    stream.dynamic_scenario_start(start);

    // Refused command with findings emits "findings"; refused command without findings omits it.
    Command refusedWithFindings = Command::refused("scenario-check-failed", "mixed step skipped", "run_scenario", 43);
    refusedWithFindings.findings_file = "mixed.yaml";
    refusedWithFindings.findings.push_back(config::Finding{
        config::Severity::Warning, "scenario-mixed-absent", "mixed step skipped", 3, "", ""});
    stream.command(refusedWithFindings, "stdin");

    Command refusedPlain = Command::refused("scenario-busy", "busy", "run_scenario", 44);
    stream.command(refusedPlain, "stdin");

    ScenarioStepRun step;
    step.index = 0;
    step.line = 4;
    step.kind = StepKind::Set;
    step.text = "set Body.level = 10";
    step.status = StepStatus::Passed;
    step.start = SimTime{100ms};
    step.at = SimTime{100ms};
    step.end = SimTime{100ms};
    stream.dynamic_scenario_step(1, step);

    ScenarioRun passed_run;
    passed_run.file = "<inline>";
    passed_run.name = "probe";
    passed_run.case_name = "fast";
    passed_run.status = ScenarioStatus::Passed;
    passed_run.start_at = SimTime{100ms};
    passed_run.over_at = SimTime{150ms};
    passed_run.end_ms = 50;
    passed_run.steps = {step};
    stream.dynamic_scenario_result(1, passed_run);

    // Build a report with allow_scenarios == true: 1 passed + 1 failed -> RunResult::Failed.
    ScenarioStepRun failed_step = step;
    failed_step.status = StepStatus::Failed;
    failed_step.code = "scenario-failed";
    failed_step.message = "expected 99";
    ScenarioRun failed_run = passed_run;
    failed_run.file = "fail.yaml";
    failed_run.status = ScenarioStatus::Failed;
    failed_run.steps = {failed_step};

    RunReport report;
    report.check.config.emplace();
    report.run.emplace();
    report.run->end.simulation = SimulationEnd::Interrupted;
    report.run->end.interrupted_by = "stop command";
    report.run->end.interrupted_kind = StopKind::Operator;
    report.run->scenario.allow_scenarios = true;
    report.run->scenario.dynamic_results.push_back(DynamicScenarioResult{1, passed_run, {}, {}});
    report.run->scenario.dynamic_results.push_back(DynamicScenarioResult{2, failed_run, {}, {}});
    report.findings = assess_run(*report.run);
    CHECK(report.result() == RunResult::Failed);
    CHECK(!report.ok());
    CHECK(std::any_of(report.findings.begin(), report.findings.end(), [](const config::Finding& f) {
        return f.code == "scenario-failed" && f.message.rfind("[scenario #2] ", 0) == 0;
    }));

    CHECK(stream.result(format_result_event(report, true)));
    const auto out = sink.lines();
    CHECK_EQ(out.size(), std::size_t{6});
    CHECK(out[0].find(R"("event":"scenario_start")") != std::string::npos);
    CHECK(out[0].find(R"("id":42,"scenario_id":1,"file":"<inline>","name":"probe","case":"fast","steps":1,"end_ms":50,"findings":[{"severity":"warning","code":"scenario-mixed-absent","file":"<inline>","line":3)") !=
          std::string::npos);
    CHECK(out[1].find(R"("event":"command")") != std::string::npos);
    CHECK(out[1].find(R"("reason":"scenario-check-failed")") != std::string::npos);
    CHECK(out[1].find(R"("findings":[{"severity":"warning","code":"scenario-mixed-absent","file":"mixed.yaml","line":3)") !=
          std::string::npos);
    CHECK(out[2].find(R"("event":"command")") != std::string::npos);
    CHECK(out[2].find(R"("reason":"scenario-busy")") != std::string::npos);
    CHECK(out[2].find(R"("findings")") == std::string::npos);
    CHECK(out[3].find(R"("event":"scenario_step")") != std::string::npos);
    CHECK(out[3].find(R"("scenario_id":1,"index":0)") != std::string::npos);
    CHECK(out[4].find(R"("event":"scenario_result")") != std::string::npos);
    CHECK(out[4].find(R"("scenario_id":1,"scenario":{"file":"<inline>","name":"probe","status":"passed","start_ms":100,"over_at_ms":150)") !=
          std::string::npos);
    CHECK(out[5].find(R"("scenarios":[{"scenario_id":1,"scenario":{"file":"<inline>","name":"probe","status":"passed","start_ms":100,"over_at_ms":150)") !=
          std::string::npos);

    // Incomplete dynamic scenario on Stopped rolls up to RunResult::Incomplete.
    RunReport incReport;
    incReport.check.config.emplace();
    incReport.run.emplace();
    incReport.run->end.simulation = SimulationEnd::Interrupted;
    incReport.run->end.interrupted_by = "stop command";
    incReport.run->end.interrupted_kind = StopKind::Operator;
    incReport.run->scenario.allow_scenarios = true;
    ScenarioRun incRun = passed_run;
    incRun.status = ScenarioStatus::Incomplete;
    incReport.run->scenario.dynamic_results.push_back(DynamicScenarioResult{1, incRun, {}, {}});
    incReport.findings = assess_run(*incReport.run);
    CHECK(incReport.result() == RunResult::Incomplete);

    // Free-run without allow_scenarios omits "scenarios" key in JSON.
    RunReport plainReport;
    plainReport.check.config.emplace();
    plainReport.run.emplace();
    plainReport.run->end.simulation = SimulationEnd::ReachedStopAt;
    CHECK(format_run_json(plainReport).find("\"scenarios\"") == std::string::npos);
}

TEST_CASE(event_stream_can_live_wire_format_and_slow_reader_drop_coalescing)
{
    using vehicle_sil::runner::CapturedCanFrame;

    // 1. Exact Events v4 JSON wire format inside an open_run() window.
    {
        Sink sink;
        EventStream& stream = sink.start();
        auto win = stream.open_run("run-42", 7);

        win->can_status("recording", {"CAN_A", "CAN_B"});

        CapturedCanFrame stdFrame{};
        stdFrame.at = SimTime{0ms};
        stdFrame.net_idx = 0;
        stdFrame.id = 0x123u;
        stdFrame.dlc = 2;
        stdFrame.data_len = 2;
        stdFrame.data[0] = 0x0Au;
        stdFrame.data[1] = 0xBCu;

        CapturedCanFrame extFdFrame{};
        extFdFrame.at = SimTime{} + std::chrono::microseconds(12'500);
        extFdFrame.net_idx = 1;
        extFdFrame.id = 0x18FEF100u;
        extFdFrame.flags = CapturedCanFrame::kFlagExtended | CapturedCanFrame::kFlagFd;
        extFdFrame.dlc = 9;
        extFdFrame.data_len = 12;
        for (std::size_t i = 0; i < 12; ++i)
        {
            extFdFrame.data[i] = static_cast<std::uint8_t>(0x10u + i);
        }

        CapturedCanFrame rtrFrame{};
        rtrFrame.at = SimTime{25ms};
        rtrFrame.net_idx = 0;
        rtrFrame.id = 0x321u;
        rtrFrame.flags = CapturedCanFrame::kFlagRtr;
        rtrFrame.dlc = 4;
        rtrFrame.data_len = 4; // must still format as "" because rtr() is true

        const std::vector<CapturedCanFrame> batch{stdFrame, extFdFrame, rtrFrame};
        win->can_batch({"CAN_A", "CAN_B"}, batch);
        win->can_dropped({{"CAN_A", 10}}, {{"CAN_B", 2}});
        win->can_status("ended", {"CAN_A", "CAN_B"});
        CHECK(win->result(format_result_event(RunReport{}, true), {}, true));

        const auto lines = sink.lines();
        CHECK_EQ(lines.size(), std::size_t{6});
        check_text(shape(lines).substr(0, shape(lines).rfind("result ")),
                   R"(run_start "run":"run-42","id":7,"start_paused":false}
can_status "run":"run-42","state":"recording","networks":["CAN_A","CAN_B"]}
can_batch "run":"run-42","networks":["CAN_A","CAN_B"],"frames":[[0,0,291,0,2,"0ABC"],[12.5,1,419361024,5,9,"101112131415161718191A1B"],[25,0,801,2,4,""]]}
can_dropped "run":"run-42","count":12,"queue":{"CAN_A":10},"stream":{},"untimed":{"CAN_B":2}}
can_status "run":"run-42","state":"ended","networks":["CAN_A","CAN_B"]}
)");
    }

    // 1b. Additive can_status "max_bytes" and can_batch "seqs" when ring-log sequence numbers are present.
    {
        Sink sink;
        EventStream& stream = sink.start();
        auto win = stream.open_run("run-43", 8);

        win->can_status_with_budget("recording", {"CAN_A"}, std::uint64_t{67108864});
        CapturedCanFrame f1{};
        f1.at = SimTime{10ms};
        f1.net_idx = 0;
        f1.id = 0x100u;
        f1.dlc = 1;
        f1.data_len = 1;
        f1.data[0] = 0x42u;
        f1.seq = 101;
        CapturedCanFrame f2 = f1;
        f2.at = SimTime{20ms};
        f2.seq = 102;
        const std::vector<CapturedCanFrame> batch{f1, f2};
        win->can_batch({"CAN_A"}, batch);
        CHECK(win->result(format_result_event(RunReport{}, true), {}, true));

        const auto lines = sink.lines();
        CHECK_EQ(lines.size(), std::size_t{4});
        check_text(shape(lines).substr(0, shape(lines).rfind("result ")),
                   R"(run_start "run":"run-43","id":8,"start_paused":false}
can_status "run":"run-43","state":"recording","networks":["CAN_A"],"max_bytes":67108864}
can_batch "run":"run-43","networks":["CAN_A"],"frames":[[10,0,256,0,1,"42"],[20,0,256,0,1,"42"]],"seqs":[101,102]}
)");
    }

    // 2. Slow-reader flood isolation: Kind::Can respects max_can_batches, coalesces stream + queue +
    //    untimed drops per network in-place, NEVER increments waiting_events(), and NEVER triggers
    //    max_other_events stream closure while state / command / result still pass cleanly!
    {
        Sink sink;
        EventStreamOptions options = Sink::quiet();
        options.max_can_batches = 2;
        options.max_other_events = 4;
        EventStream& stream = sink.start(options);
        auto win = stream.open_run("flood-1", 1);
        CHECK(stream.wait_written(vehicle_sil::test::scaled_timeout(10s)));

        sink.block();
        win->phase(Phase::Running); // writer blocks inside this line
        CHECK(sink.wait_inside());
        CHECK_EQ(win->waiting_events(), std::size_t{0});

        CapturedCanFrame fA{};
        fA.at = SimTime{10ms};
        fA.net_idx = 0;
        fA.id = 0x100u;
        fA.dlc = 1;
        fA.data_len = 1;
        fA.data[0] = 0xFFu;

        CapturedCanFrame fB = fA;
        fB.net_idx = 1;
        fB.id = 0x200u;

        const std::vector<std::string> nets{"CAN_A", "CAN_B"};
        const std::vector<CapturedCanFrame> twoFrames{fA, fB};

        // Flood 100 batches (200 frames): first 2 batches (4 frames) wait in queue, remaining 98
        // batches (196 frames: 98 CAN_A, 98 CAN_B) drop and coalesce into one can_dropped line!
        for (int i = 0; i < 100; ++i)
        {
            win->can_batch(nets, twoFrames);
            if (i == 10 || i == 50)
            {
                win->can_dropped({{"CAN_A", 5}}, {{"CAN_B", 3}});
            }
        }
        // State and command events during the CAN flood must not close the stream (waiting_events < 4).
        CHECK_EQ(win->waiting_events(), std::size_t{0});
        RunState st{};
        st.rev = 1;
        st.phase = Phase::Running;
        win->state(st);
        st.rev = 2;
        win->state(st); // replaces rev 1 in place
        win->command(stop_command(), "stdin");
        CHECK_EQ(win->waiting_events(), std::size_t{1});
        CHECK(!stream.closed());

        sink.unblock();
        CHECK(stream.wait_written(vehicle_sil::test::scaled_timeout(10s)));

        // After reader catches up, new batches flow again and any later flood gets its own can_dropped place.
        win->can_batch(nets, std::span<const CapturedCanFrame>(&fA, 1));
        win->can_status("ended", nets);
        CHECK(win->result(format_result_event(RunReport{}, true), {}, true));
        CHECK(sink.closed().empty());

        const auto lines = sink.lines();
        std::size_t batchCount = 0;
        std::size_t droppedCount = 0;
        std::string droppedLine;
        bool sawRev2 = false;
        bool sawStopCmd = false;
        for (const std::string& line : lines)
        {
            if (line.find(R"("event":"can_batch")") != std::string::npos)
            {
                ++batchCount;
            }
            if (line.find(R"("event":"can_dropped")") != std::string::npos)
            {
                ++droppedCount;
                droppedLine = line;
            }
            if (line.find(R"("event":"state")") != std::string::npos && line.find(R"("rev":2)") != std::string::npos)
            {
                sawRev2 = true;
            }
            if (line.find(R"("event":"command")") != std::string::npos &&
                line.find(R"("command":"stop")") != std::string::npos)
            {
                sawStopCmd = true;
            }
        }
        CHECK_EQ(batchCount, std::size_t{3});   // 2 before overflow + 1 after catch-up
        CHECK_EQ(droppedCount, std::size_t{1}); // 98 dropped batches + 2 upstream can_dropped coalesced into 1!
        // Total dropped = 98*2 (stream: 98 CAN_A, 98 CAN_B) + 2*5 (queue: 10 CAN_A) + 2*3 (untimed: 6 CAN_B) = 212.
        CHECK(droppedLine.find(
                  R"("run":"flood-1","count":212,"queue":{"CAN_A":10},"stream":{"CAN_A":98,"CAN_B":98},"untimed":{"CAN_B":6}})") !=
              std::string::npos);
        CHECK(sawRev2);
        CHECK(sawStopCmd);
    }

    // 3. Top-level standalone monitor stream (no open_run() window): untimed frames emit at_ms: null
    //    while masking wire flags to 0..7 (extended | rtr | fd, never leaking kFlagUntimed).
    {
        Sink sink;
        EventStream& stream = sink.start();
        stream.hello(1234, "", {"monitor", "--registry", "silkit://127.0.0.1:8500", "--network", "CAN1", "--json"},
                     "0123456789abcdef");
        stream.can_status("recording", {"CAN1"});

        CapturedCanFrame untimedFd{};
        untimedFd.at = SimTime{99ms}; // must be ignored because kFlagUntimed is set
        untimedFd.net_idx = 0;
        untimedFd.id = 0x18FEF100u;
        untimedFd.flags =
            CapturedCanFrame::kFlagExtended | CapturedCanFrame::kFlagFd | CapturedCanFrame::kFlagUntimed;
        untimedFd.dlc = 8;
        untimedFd.data_len = 8;
        for (std::size_t i = 0; i < 8; ++i)
        {
            untimedFd.data[i] = static_cast<std::uint8_t>(0xA0u + i);
        }

        CapturedCanFrame timedStd{};
        timedStd.at = SimTime{} + std::chrono::microseconds(7'500);
        timedStd.net_idx = 0;
        timedStd.id = 0x003u;
        timedStd.flags = CapturedCanFrame::kFlagFd;
        timedStd.dlc = 5;
        timedStd.data_len = 5;
        const std::array<std::uint8_t, 5> canStr{'C', 'A', 'N', ' ', '1'};
        std::copy(canStr.begin(), canStr.end(), timedStd.data.begin());

        const std::vector<CapturedCanFrame> batch{untimedFd, timedStd};
        stream.can_batch({"CAN1"}, batch);
        stream.can_status("ended", {"CAN1"});
        CHECK(stream.wait_written(vehicle_sil::test::scaled_timeout(10s)));
        sink.stop();

        const auto lines = sink.lines();
        CHECK_EQ(lines.size(), std::size_t{4});
        CHECK(lines[0].find(R"("event":"hello")") != std::string::npos);
        CHECK(lines[0].find(R"("file":null)") != std::string::npos);
        CHECK(lines[1].find(R"("run":)") == std::string::npos);
        CHECK(lines[1].find(R"("event":"can_status")") != std::string::npos);
        CHECK(lines[1].find(R"("state":"recording","networks":["CAN1"]})") != std::string::npos);
        CHECK(lines[2].find(R"("run":)") == std::string::npos);
        CHECK(lines[2].find(
                  R"("networks":["CAN1"],"frames":[[null,0,419361024,5,8,"A0A1A2A3A4A5A6A7"],[7.5,0,3,4,5,"43414E2031"]]})") !=
              std::string::npos);
        CHECK(lines[3].find(R"("state":"ended","networks":["CAN1"]})") != std::string::npos);
    }
}

TEST_CASE(event_stream_formats_fault_events_within_run_window)
{
    Sink sink;
    EventStreamOptions opts = Sink::quiet();
    EventStream& stream = sink.start(opts);
    auto win = stream.open_run("fault-run-1", 7);

    FaultRun scheduled;
    scheduled.index = 0;
    scheduled.placement = "can_bus_simulator";
    scheduled.network = "J1939_CAN";
    scheduled.participant = "Engine";
    scheduled.controller = "J1939_CAN";
    scheduled.direction = config::CanFaultDirection::Tx;
    scheduled.requested_start_ms = 300;
    scheduled.requested_end_ms = 700;
    scheduled.effective_start_ms = 300.0;
    scheduled.effective_end_ms = 700.0;
    scheduled.end_reason = FaultEndReason::ScheduledEnd;
    scheduled.drop_counts = FaultDropCounts{4, 0};
    scheduled.matched_controllers = 1;
    win->fault(scheduled);

    FaultRun openEnded;
    openEnded.index = 1;
    openEnded.placement = "can_bus_simulator";
    openEnded.network = "J1939_CAN";
    openEnded.participant = "Dashboard";
    openEnded.direction = config::CanFaultDirection::Both;
    openEnded.requested_start_ms = 500;
    openEnded.requested_end_ms = std::nullopt;
    openEnded.effective_start_ms = std::nullopt;
    openEnded.effective_end_ms = std::nullopt;
    openEnded.end_reason = FaultEndReason::RunEnded;
    openEnded.drop_counts = FaultDropCounts{0, 0};
    openEnded.matched_controllers = 0;
    win->fault(openEnded);

    FaultRun fallback;
    fallback.index = 2;
    fallback.placement = "can_bus_simulator";
    fallback.network = "J1939_CAN";
    fallback.participant = "Brake";
    fallback.direction = config::CanFaultDirection::Rx;
    fallback.requested_start_ms = 600;
    fallback.requested_end_ms = 900;
    fallback.effective_start_ms = std::nullopt;
    fallback.effective_end_ms = std::nullopt;
    fallback.end_reason = FaultEndReason::Aborted;
    fallback.drop_counts = FaultDropCounts{std::nullopt, std::nullopt};
    fallback.matched_controllers = 0;
    win->fault(fallback);

    RunReport reportWithFallback;
    reportWithFallback.run.emplace();
    reportWithFallback.run->faults = {scheduled, fallback};
    const std::string runJson = format_run_json(reportWithFallback);
    CHECK(runJson.find("\"tx_canceled\": 4,\n        \"rx_suppressed\": 0\n      },") != std::string::npos);
    CHECK(runJson.find("\"tx_canceled\": 0,\n        \"rx_suppressed\": 0,\n        \"measured\": false\n      },") !=
          std::string::npos);

    CHECK(win->result(format_result_event(RunReport{}, true), {}, true));
    // Emitting after result() closes the window must be silently dropped.
    win->fault(scheduled);

    const auto lines = sink.lines();
    std::vector<std::string> faultLines;
    for (const std::string& line : lines)
    {
        if (line.find(R"("event":"fault")") != std::string::npos)
        {
            faultLines.push_back(line);
        }
    }
    CHECK_EQ(faultLines.size(), std::size_t{3});
    CHECK(faultLines[0].find(
              R"("run":"fault-run-1","index":0,"placement":"can_bus_simulator","network":"J1939_CAN","participant":"Engine","controller":"J1939_CAN","direction":"tx","requested_start_ms":300,"requested_end_ms":700,"effective_start_ms":300,"effective_end_ms":700,"end_reason":"scheduled_end","drop_counts":{"tx_canceled":4,"rx_suppressed":0},"matched_controllers":1})") !=
          std::string::npos);
    CHECK(faultLines[1].find(
              R"("run":"fault-run-1","index":1,"placement":"can_bus_simulator","network":"J1939_CAN","participant":"Dashboard","direction":"both","requested_start_ms":500,"requested_end_ms":null,"effective_start_ms":null,"effective_end_ms":null,"end_reason":"run_ended","drop_counts":{"tx_canceled":0,"rx_suppressed":0},"matched_controllers":0})") !=
          std::string::npos);
    CHECK(faultLines[2].find(
              R"("run":"fault-run-1","index":2,"placement":"can_bus_simulator","network":"J1939_CAN","participant":"Brake","direction":"rx","requested_start_ms":600,"requested_end_ms":900,"effective_start_ms":null,"effective_end_ms":null,"end_reason":"aborted","drop_counts":{"tx_canceled":0,"rx_suppressed":0,"measured":false},"matched_controllers":0})") !=
          std::string::npos);
}

TEST_CASE(event_stream_shutdown_joins_cleanly_and_detaches_when_write_remains_stalled)
{
    // 1. Healthy stream and open window: shutdown() joins both threads cleanly and is idempotent.
    {
        Sink sink;
        EventStream& stream = sink.start();
        stream.hello(1, "sim.yaml", {"serve", "sim.yaml"}, "0123456789abcdef");
        auto win = stream.open_run("0123456789abcdef-1", 1);
        win->phase(Phase::Running);
        CHECK(stream.wait_written(vehicle_sil::test::scaled_timeout(10s)));
        CHECK(win->shutdown());
        CHECK(stream.shutdown());
        CHECK(stream.shutdown());
        // Late emissions after shutdown() are safely ignored without blocking or throwing.
        win->phase(Phase::Ended);
        stream.phase(Phase::Ended);
        win.reset();
        CHECK_EQ(sink.lines().size(), std::size_t{3});
    }

    // 2. Broken output pipe: writer and watch finish and join cleanly on shutdown().
    {
        Sink sink;
        EventStream& stream = sink.start();
        sink.break_it();
        stream.phase(Phase::Checking);
        CHECK_EQ(sink.wait_closed().size(), std::size_t{1});
        CHECK(stream.shutdown());
    }

    // 3. Permanently stalled Write callback: shutdown() bounds the wait to kThreadsEnd (5 s),
    //    detaches the blocked writer without hanging or calling std::terminate(), ~EventStream()
    //    does not wait a second time, and the detached writer exits safely once released later.
    {
        struct StalledState
        {
            std::mutex mu;
            std::condition_variable cv;
            bool entered = false;
            bool release = false;
            bool returned = false;
        };
        auto st = std::make_shared<StalledState>();
        EventStreamOptions options = Sink::quiet();
        options.stall_timeout = 60s;
        auto stream = std::make_unique<EventStream>(
            [st](std::string_view bytes) {
                std::unique_lock lock(st->mu);
                st->entered = true;
                st->cv.notify_all();
                st->cv.wait(lock, [&st] { return st->release; });
                st->returned = true;
                st->cv.notify_all();
                EventWrite out;
                out.bytes = bytes.size();
                return out;
            },
            [](const std::string&) {}, options);

        stream->phase(Phase::Running);
        {
            std::unique_lock lock(st->mu);
            CHECK(st->cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s), [&st] { return st->entered; }));
        }

        bool joined_all = true;
        const auto shutdown_took = time_of([&] { joined_all = stream->shutdown(); });
        CHECK(!joined_all);
        CHECK(shutdown_took >= 4800ms && shutdown_took < vehicle_sil::test::scaled_timeout(15s));

        // Destroying EventStream after shutdown() already timed out returns immediately.
        const auto dtor_took = time_of([&] { stream.reset(); });
        CHECK(dtor_took < vehicle_sil::test::scaled_timeout(1s));

        // Release the blocked write after EventStream is gone: shared State keeps it safe.
        {
            const std::lock_guard lock(st->mu);
            st->release = true;
        }
        st->cv.notify_all();
        {
            std::unique_lock lock(st->mu);
            CHECK(st->cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s), [&st] { return st->returned; }));
        }
        std::this_thread::sleep_for(20ms);
    }
}

TEST_CASE(construction_waits_for_writer_and_watch_threads_to_start)
{
    // Rapid construct -> immediate shutdown without emitting any events: both threads are already
    // inside their loops before the constructor returns, and shutdown() joins both cleanly.
    for (int i = 0; i < 50; ++i)
    {
        Sink sink;
        EventStream& stream = sink.start();
        CHECK(!stream.closed());
        CHECK(stream.shutdown());
    }

    // Immediate broken write right after construction: watch thread is already active and delivers
    // on_closed once before shutdown() joins both threads cleanly.
    for (int i = 0; i < 10; ++i)
    {
        Sink sink;
        sink.break_it();
        EventStream& stream = sink.start();
        stream.phase(Phase::Checking);
        CHECK_EQ(sink.wait_closed().size(), std::size_t{1});
        CHECK(stream.shutdown());
    }
}

TEST_CASE(if_time_epoch_is_parsed_for_step_and_run_until_and_command_time_epoch_omits_outside_run)
{
    // 1. Valid non-negative integers in both single_run (parse_command) and serve (parse_serve_command).
    for (const bool serve : {false, true})
    {
        const auto parse_any = [serve](std::string_view line) -> Command {
            if (serve)
            {
                return parse_serve_command(line)->command;
            }
            return *parse_command(line);
        };
        const Command s0 = parse_any(R"({"command":"step","ms":10,"if_time_epoch":0,"id":1})");
        CHECK(s0.accepted);
        CHECK(s0.ms == std::optional<std::int64_t>(10));
        CHECK(s0.if_time_epoch == std::optional<std::uint64_t>(0));
        CHECK(s0.id == std::optional<std::int64_t>(1));

        const Command s42 = parse_any(R"({"command":"step","ms":25,"if_time_epoch":42})");
        CHECK(s42.accepted);
        CHECK(s42.if_time_epoch == std::optional<std::uint64_t>(42));

        const Command ru0 = parse_any(R"({"command":"run_until","at_ms":100,"if_time_epoch":0})");
        CHECK(ru0.accepted);
        CHECK(ru0.at_ms == std::optional<std::int64_t>(100));
        CHECK(ru0.if_time_epoch == std::optional<std::uint64_t>(0));

        const Command ru9 = parse_any(R"({"command":"run_until","at_ms":200,"if_time_epoch":9,"id":2})");
        CHECK(ru9.accepted);
        CHECK(ru9.if_time_epoch == std::optional<std::uint64_t>(9));

        const Command omitted = parse_any(R"({"command":"step","ms":10})");
        CHECK(omitted.accepted);
        CHECK(!omitted.if_time_epoch.has_value());

        // Invalid if_time_epoch values on step / run_until are refused with invalid-argument.
        for (const char* bad : {
                 R"({"command":"step","ms":10,"if_time_epoch":-1})",
                 R"({"command":"step","ms":10,"if_time_epoch":1.5})",
                 R"({"command":"step","ms":10,"if_time_epoch":"3"})",
                 R"({"command":"step","ms":10,"if_time_epoch":true})",
                 R"({"command":"step","ms":10,"if_time_epoch":null})",
                 R"({"command":"step","ms":10,"if_time_epoch":[1]})",
                 R"({"command":"run_until","at_ms":10,"if_time_epoch":-1})",
                 R"({"command":"run_until","at_ms":10,"if_time_epoch":2.5})",
                 R"({"command":"run_until","at_ms":10,"if_time_epoch":"0"})",
                 R"({"command":"run_until","at_ms":10,"if_time_epoch":false})",
                 R"({"command":"run_until","at_ms":10,"if_time_epoch":null})",
             })
        {
            const Command c = parse_any(bad);
            CHECK(!c.accepted);
            check_text(c.reason, "invalid-argument");
        }

        // Other commands reject if_time_epoch as an unknown key (invalid-argument).
        for (const char* other : {
                 R"({"command":"pause","if_time_epoch":1})",
                 R"({"command":"resume","if_time_epoch":1})",
                 R"({"command":"speed","value":1,"if_time_epoch":1})",
                 R"({"command":"stop","if_time_epoch":1})",
             })
        {
            const Command c = parse_any(other);
            CHECK(!c.accepted);
            check_text(c.reason, "invalid-argument");
        }
    }

    // serve mode also accepts "run" alongside "if_time_epoch".
    const auto srv_step = parse_serve_command(R"({"command":"step","run":"r-1","ms":10,"if_time_epoch":7})");
    CHECK(srv_step && srv_step->command.accepted);
    CHECK(srv_step->run == std::optional<std::string>("r-1"));
    CHECK(srv_step->command.if_time_epoch == std::optional<std::uint64_t>(7));

    // 2. EventStream::status() run_state includes paused_at_ns and time_epoch;
    //    EventStream::refused() omits "time_epoch" key completely (OmitOnly compatibility).
    Sink sink;
    EventStream& e = sink.start();
    ExecutionStatus st;
    st.instance = "inst-1";
    st.status_rev = 2;
    st.launcher_state = LauncherState::Running;
    RunState rs;
    rs.rev = 5;
    rs.phase = Phase::Running;
    rs.paused = true;
    rs.paused_at_ms = 25;
    rs.paused_at_ns = 25'000'000;
    rs.time_epoch = 6;
    st.run_state = rs;
    e.status(st, 10);

    Command out_of_run = Command::refused("run-changed", "wrong run", "step", 11);
    CHECK(!out_of_run.time_epoch.has_value());
    e.refused(out_of_run, "stdin", std::string("old-run"));

    Command in_run = Command::make("step", 12);
    in_run.ms = 10;
    in_run.at_ms = 35;
    in_run.time_epoch = 7;
    e.command(in_run, "stdin");

    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    const std::vector<std::string> lines = sink.lines();
    CHECK_EQ(lines.size(), std::size_t{3});
    CHECK(lines[0].find(R"("paused_at_ms":25,"paused_at_ns":25000000,"time_epoch":6,)") != std::string::npos);
    CHECK(lines[1].find(R"("reason":"run-changed","id":11,"asked_run":"old-run")") != std::string::npos);
    CHECK(lines[1].find("time_epoch") == std::string::npos);
    CHECK(lines[2].find(R"("ms":10,"at_ms":35,"id":12,"time_epoch":7})") != std::string::npos);
}

TEST_CASE(event_stream_open_run_emits_start_paused_boolean)
{
    Sink sink;
    EventStream& stream = sink.start();

    {
        auto win = stream.open_run("inst-1", 1, true);
        CHECK(win->result(format_result_event(RunReport{}, false), {}, false));
    }
    {
        auto win = stream.open_run("inst-2", std::nullopt, false);
        CHECK(win->result(format_result_event(RunReport{}, false), {}, false));
    }
    {
        auto win = stream.open_run("inst-3", 3);
        CHECK(win->result(format_result_event(RunReport{}, true), {}, true));
    }

    const auto lines = sink.lines();
    CHECK_EQ(lines.size(), std::size_t{6});
    CHECK(lines[0] == R"({"event":"run_start","seq":0,"t_ms":7,"run":"inst-1","id":1,"start_paused":true})");
    CHECK(lines[2] == R"({"event":"run_start","seq":2,"t_ms":7,"run":"inst-2","id":null,"start_paused":false})");
    CHECK(lines[4] == R"({"event":"run_start","seq":4,"t_ms":7,"run":"inst-3","id":3,"start_paused":false})");
}

TEST_CASE(command_parser_rejects_duplicate_keys_and_preserves_siblings)
{
    // 1. Duplicate "command" (both orders, identical value, JSON escape collision, mixed scalar type):
    //    always rejected with invalid-command and empty command name so no ambiguous command executes.
    for (const char* line : {
             R"({"command":"stop","command":"pause","id":11})",
             R"({"command":"pause","command":"stop","id":11})",
             R"({"command":"stop","command":"stop","id":11})",
             R"({"com\u006dand":"stop","command":"pause","id":11})",
             R"({"command":"stop","com\u006dand":"pause","id":11})",
             R"({"command":"stop","command":123,"id":11})",
             R"({"command":123,"command":"stop","id":11})",
         })
    {
        const auto single = parse_command(line);
        CHECK(single.has_value());
        CHECK(!single->accepted);
        CHECK(!single->is_stop());
        CHECK(!single->is_time());
        CHECK(!single->name.has_value());
        CHECK(single->id == std::optional<std::int64_t>(11));
        CHECK(single->reason == runner::reason::kInvalidCommand);
        CHECK(single->message.find("duplicate key \"command\"") != std::string::npos);

        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value());
        CHECK(!srv->command.accepted);
        CHECK(!srv->command.name.has_value());
        CHECK(srv->command.id == std::optional<std::int64_t>(11));
        CHECK(srv->command.reason == runner::reason::kInvalidCommand);
    }

    // Correlation when "command" is duplicated alongside unique vs duplicated "run" / "id".
    {
        const auto unique_meta =
            parse_serve_command(R"({"command":"stop","command":"pause","run":"r-1","id":12})");
        CHECK(unique_meta.has_value() && !unique_meta->command.accepted);
        CHECK(!unique_meta->command.name.has_value());
        CHECK(unique_meta->run == std::optional<std::string>("r-1"));
        CHECK(unique_meta->command.id == std::optional<std::int64_t>(12));
        CHECK(unique_meta->command.reason == runner::reason::kInvalidCommand);

        const auto dup_run =
            parse_serve_command(R"({"command":"stop","command":"pause","run":"r-1","run":"r-2","id":13})");
        CHECK(dup_run.has_value() && !dup_run->command.accepted);
        CHECK(!dup_run->command.name.has_value());
        CHECK(!dup_run->run.has_value());
        CHECK(dup_run->command.id == std::optional<std::int64_t>(13));

        const auto dup_id =
            parse_serve_command(R"({"command":"stop","command":"pause","run":"r-1","id":14,"id":15})");
        CHECK(dup_id.has_value() && !dup_id->command.accepted);
        CHECK(!dup_id->command.name.has_value());
        CHECK(dup_id->run == std::optional<std::string>("r-1"));
        CHECK(!dup_id->command.id.has_value());
    }

    // 2. Duplicate force, run, ms, id (both orders, identical values, JSON escape collisions).
    for (const char* line : {
             R"({"command":"stop","run":"r-1","force":true,"force":false,"id":20})",
             R"({"command":"stop","run":"r-1","force":false,"force":true,"id":20})",
             R"({"command":"stop","run":"r-1","force":false,"force":false,"id":20})",
             R"({"command":"stop","run":"r-1","\u0066orce":true,"force":false,"id":20})",
             R"({"command":"stop","run":"r-1","force":false,"\u0066orce":true,"id":20})",
         })
    {
        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value() && !srv->command.accepted && !srv->command.is_stop());
        CHECK(srv->command.name == std::optional<std::string>("stop"));
        CHECK(srv->run == std::optional<std::string>("r-1"));
        CHECK(srv->command.id == std::optional<std::int64_t>(20));
        CHECK(srv->command.reason == runner::reason::kInvalidArgument);
        CHECK(srv->command.message.find("duplicate key \"force\"") != std::string::npos);
    }

    for (const char* line : {
             R"({"command":"stop","run":"r-1","run":"r-2","force":false,"id":21})",
             R"({"command":"stop","run":"r-2","run":"r-1","force":false,"id":21})",
             R"({"command":"stop","run":"r-1","run":"r-1","force":false,"id":21})",
             R"({"command":"stop","r\u0075n":"r-1","run":"r-2","force":false,"id":21})",
         })
    {
        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value() && !srv->command.accepted && !srv->command.is_stop());
        CHECK(srv->command.name == std::optional<std::string>("stop"));
        CHECK(!srv->run.has_value()); // ambiguous run must not be echoed
        CHECK(srv->command.id == std::optional<std::int64_t>(21));
        CHECK(srv->command.reason == runner::reason::kInvalidArgument);
        CHECK(srv->command.message.find("duplicate key \"run\"") != std::string::npos);
    }

    for (const char* line : {
             R"({"command":"step","ms":10,"ms":50,"id":22})",
             R"({"command":"step","ms":50,"ms":10,"id":22})",
             R"({"command":"step","ms":10,"ms":10,"id":22})",
             R"({"command":"step","m\u0073":10,"ms":50,"id":22})",
         })
    {
        const auto single = parse_command(line);
        CHECK(single.has_value() && !single->accepted && !single->is_time());
        CHECK(single->name == std::optional<std::string>("step"));
        CHECK(single->id == std::optional<std::int64_t>(22));
        CHECK(single->reason == runner::reason::kInvalidArgument);
        CHECK(single->message.find("duplicate key \"ms\"") != std::string::npos);

        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value() && !srv->command.accepted && !srv->command.is_time());
        CHECK(srv->command.reason == runner::reason::kInvalidArgument);
    }

    for (const char* line : {
             R"({"command":"pause","run":"r-1","id":1,"id":2})",
             R"({"command":"pause","run":"r-1","id":2,"id":1})",
             R"({"command":"pause","run":"r-1","id":1,"id":1})",
             R"({"command":"pause","run":"r-1","\u0069d":1,"id":2})",
         })
    {
        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value() && !srv->command.accepted);
        CHECK(srv->command.name == std::optional<std::string>("pause"));
        CHECK(srv->run == std::optional<std::string>("r-1"));
        CHECK(!srv->command.id.has_value()); // ambiguous id must not be echoed
        CHECK(srv->command.reason == runner::reason::kInvalidArgument);
        CHECK(srv->command.message.find("duplicate key \"id\"") != std::string::npos);
    }

    // 3. Duplicate keys in nested objects (intent, intent.params, intent.faults[0], run_scenario.params/cli_params,
    //    and empty-string keys).
    for (const char* line : {
             R"({"command":"run","id":30,"intent":{"start_paused":true,"start_paused":false}})",
             R"({"command":"run","id":30,"intent":{"start_paused":false,"start_paused":true}})",
             R"({"command":"run","id":30,"intent":{"start_paused":true,"start_paused":true}})",
             R"({"command":"run","id":30,"intent":{"\u0073tart_paused":true,"start_paused":false}})",
             R"({"command":"run","id":30,"intent":{"params":{"rpm":1000,"rpm":2000}}})",
             R"({"command":"run","id":30,"intent":{"cli_params":{"\u0072pm":"1000","rpm":"2000"}}})",
             R"({"command":"run","id":30,"intent":{"faults":[{"network":"CAN1","network":"CAN2"}]}})",
             R"({"command":"run_scenario","id":30,"scenario":"a.yaml","params":{"rpm":1000,"rpm":2000}})",
             R"({"command":"run_scenario","id":30,"scenario":"a.yaml","cli_params":{"rpm":"1000","rpm":"1000"}})",
             R"({"command":"stop","id":30,"":1,"":2})",
         })
    {
        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value() && !srv->command.accepted);
        CHECK(srv->command.id == std::optional<std::int64_t>(30));
        CHECK(srv->command.reason == runner::reason::kInvalidArgument);
        CHECK(srv->command.message.find("duplicate key") != std::string::npos);
    }

    // 3b. UTF-16 surrogate-pair key collisions (U+1F600, U+10000, U+10FFFF) in both orders, top-level,
    //     nested intent, and nested arrays; lone surrogates stay safe; long multi-byte UTF-8 keys and long
    //     unknown command names are bounded cleanly on UTF-8 boundaries.
    for (const std::string& line : {
             std::string(R"({"command":"stop","id":31,"\ud83d\ude00":1,")") + "\xF0\x9F\x98\x80" + R"(":2})",
             std::string(R"({"command":"stop","id":31,")") + "\xF0\x9F\x98\x80" + R"(":1,"\uD83D\uDE00":2})",
             std::string(R"({"command":"run","id":31,"intent":{"\ud83d\ude00":1,")") + "\xF0\x9F\x98\x80" + R"(":2}})",
             std::string(R"({"command":"run","id":31,"intent":{"a":[{"\ud800\udc00":1,")") + "\xF0\x90\x80\x80" + R"(":2}]}})",
             std::string(R"({"command":"run","id":31,"intent":{"\udbff\udfff":1,")") + "\xF4\x8F\xBF\xBF" + R"(":2}})",
             std::string(R"({"command":"stop","id":31,"\ud83d\ude00":1,"\uD83D\uDE00":2})"),
             std::string(R"({"command":"stop","id":31,"\ud83d":1,"\ud83d":2})"),
         })
    {
        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value() && !srv->command.accepted);
        CHECK(srv->command.id == std::optional<std::int64_t>(31));
        CHECK(srv->command.reason == runner::reason::kInvalidArgument);
        CHECK(srv->command.message.find("duplicate key") != std::string::npos);
        // Normalized diagnostic for U+1F600 must carry valid UTF-8, not raw CESU-8.
        if (line.find("d83d") != std::string::npos && line.find("de00") != std::string::npos)
        {
            CHECK(srv->command.message.find("\xF0\x9F\x98\x80") != std::string::npos);
        }
    }
    {
        // Multi-byte UTF-8 key truncation must not split a 3-byte UTF-8 character, and long unknown command
        // names are bounded in duplicate-key messages.
        std::string multibyte;
        for (int i = 0; i < 25; ++i)
        {
            multibyte += "\xE3\x81\x82"; // "あ" (3 bytes x 25 = 75 bytes)
        }
        const std::string long_cmd(200, 'c');
        const std::string line =
            R"({"command":")" + long_cmd + R"(","id":32,")" + multibyte + R"(":1,")" + multibyte + R"(":2})";
        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value() && !srv->command.accepted);
        CHECK(srv->command.reason == runner::reason::kInvalidArgument);
        CHECK(srv->command.message.size() < 200);
        CHECK(vehicle_sil::detail::is_utf8(srv->command.message));
    }

    // 4. Sibling objects with identical key names remain valid.
    {
        const auto run_sib = parse_serve_command(
            R"({"command":"run","id":40,"intent":{"params":{"rpm":1000,"mode":"a"},"cli_params":{"rpm":"2000","mode":"b"},"faults":[{"network":"CAN1","participant":"Engine","direction":"tx","from_ms":0,"until_ms":10},{"network":"CAN1","participant":"Engine","direction":"rx","from_ms":20,"until_ms":30}]}})");
        CHECK(run_sib.has_value() && run_sib->command.accepted && run_sib->intent_json.has_value());
        CHECK(run_sib->command.id == std::optional<std::int64_t>(40));

        const auto dyn_sib = parse_command(
            R"({"command":"run_scenario","id":41,"scenario":"a.yaml","params":{"rpm":1000},"cli_params":{"rpm":"2000"}})");
        CHECK(dyn_sib.has_value() && dyn_sib->accepted && dyn_sib->id == std::optional<std::int64_t>(41));
    }

    // 5. Side effects through TimeCommands (single-run): rejected duplicate commands cause 0 stops / 0 advances,
    //    and the immediately following valid command executes once.
    {
        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"NeverJoins"};
        options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
        SimulationController controller(options);

        TimeCommands commands(true);
        commands.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
        int stop_calls = 0;

        for (const char* bad : {
                 R"({"command":"stop","command":"pause","id":50})",
                 R"({"command":"stop","command":"stop","id":51})",
                 R"({"command":"run_until","at_ms":20,"at_ms":40,"id":52})",
                 R"({"command":"run_until","at_ms":40,"at_ms":20,"id":53})",
                 R"({"command":"run_until","at_ms":20,"at_ms":20,"id":54})",
                 R"({"command":"step","ms":10,"ms":50,"id":55})",
             })
        {
            const Command parsed = *parse_command(bad);
            CHECK(!parsed.accepted);
            const Command applied = commands.apply(parsed, "stdin", [&] { ++stop_calls; });
            CHECK(!applied.accepted);
        }
        CHECK_EQ(stop_calls, 0);
        CHECK_EQ(commands.time_epoch(), std::uint64_t{0});
        CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{}));

        // Immediately following valid run_until executes once.
        const Command ok_until = commands.apply(*parse_command(R"({"command":"run_until","at_ms":20,"id":56})"), "stdin");
        CHECK(ok_until.accepted);
        CHECK_EQ(commands.time_epoch(), std::uint64_t{1});
        CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(20)));

        // Immediately following valid stop executes once.
        const Command ok_stop =
            commands.apply(*parse_command(R"({"command":"stop","id":57})"), "stdin", [&] { ++stop_calls; });
        CHECK(ok_stop.accepted);
        CHECK_EQ(stop_calls, 1);
        commands.detach();
    }
}
