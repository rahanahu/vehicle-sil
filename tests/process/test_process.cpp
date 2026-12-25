// SPDX-License-Identifier: MIT
//
// vehicle_sil::process::Process with the helper executable (process_helper.cpp): the lines of
// both streams, long lines, the working directory, the exit status, the stop request, the end of
// the processes it started (also after its own end), no inherited handle; and the same working
// directory, inheritance and time limit for run_captured().
#include "test_harness.hpp"

#include "spawn_sleeper.hpp"
#include "vehicle_sil/process/child_process.hpp"
#include "process_test_hooks.hpp"
#include "vehicle_sil/process/process.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <cerrno>
#include <csignal>
#include <fcntl.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

namespace fs = std::filesystem;
using namespace std::chrono_literals;
using vehicle_sil::test::scaled_timeout;
using vehicle_sil::process::DescendantsCheck;
using vehicle_sil::process::DescendantsState;
using vehicle_sil::process::ExitStatus;
using vehicle_sil::process::ForceStopOutcome;
using vehicle_sil::process::ForceStopResult;
using vehicle_sil::process::Process;
using vehicle_sil::process::ProcessOptions;
using vehicle_sil::process::Stream;
using vehicle_sil::process::TreeReapResult;
using vehicle_sil::process::TreeReapStatus;

namespace {

const fs::path kHelper = VEHICLE_SIL_PROCESS_HELPER;

fs::path scratch(const std::string& name)
{
    const fs::path dir = fs::path(VEHICLE_SIL_PROCESS_SCRATCH) / name;
    fs::remove_all(dir);
    fs::create_directories(dir);
    return dir;
}

/// The lines a process passed on, "out: <line>" and "err: <line>", and a wait for one of them.
class Lines
{
public:
    ProcessOptions options(std::size_t max_line = 4096)
    {
        ProcessOptions o;
        o.max_line = max_line;
        o.on_line = [this](Stream stream, std::string_view line) {
            const std::lock_guard lock(mutex_);
            lines_.push_back((stream == Stream::Output ? "out: " : "err: ") + std::string(line));
            changed_.notify_all();
        };
        return o;
    }
    std::vector<std::string> take()
    {
        const std::lock_guard lock(mutex_);
        return lines_;
    }
    /// Waits (up to 60 s, only against a hang) until `line` came.
    bool wait_for(const std::string& line)
    {
        std::unique_lock lock(mutex_);
        return changed_.wait_for(lock, scaled_timeout(60s), [&] { return std::find(lines_.begin(), lines_.end(), line) != lines_.end(); });
    }

private:
    std::mutex mutex_;
    std::condition_variable changed_;
    std::vector<std::string> lines_;
};

void check_lines(const std::vector<std::string>& actual, const std::vector<std::string>& expected)
{
    if (actual != expected)
    {
        std::string text = "got:";
        for (const auto& line : actual)
        {
            text += "\n  [" + line + "]";
        }
        text += "\nexpected:";
        for (const auto& line : expected)
        {
            text += "\n  [" + line + "]";
        }
        throw vehicle_sil::unit::Failure(text);
    }
}

/// The lines of one stream, in order.
std::vector<std::string> of(const std::vector<std::string>& lines, const std::string& stream)
{
    std::vector<std::string> out;
    for (const auto& line : lines)
    {
        if (line.rfind(stream + ": ", 0) == 0)
        {
            out.push_back(line);
        }
    }
    return out;
}

/// A stop request can be sent here: always on POSIX; on Windows only with a console.
bool can_request_stop()
{
#ifdef _WIN32
    return GetConsoleWindow() != nullptr || GetConsoleCP() != 0;
#else
    return true;
#endif
}

} // namespace

TEST_CASE(process_passes_each_line_of_both_streams_without_its_line_end)
{
    Lines lines;
    Process p(kHelper, {"--out", "one\ntwo\r\nlast without end", "--err", "e1\n\ne3\n"}, lines.options());
    const auto status = p.wait_for(scaled_timeout(60s));
    CHECK(status.has_value());
    CHECK(*status == (ExitStatus{0, std::nullopt}));
    CHECK(p.finish_output(60s));
    check_lines(of(lines.take(), "out"), {"out: one", "out: two", "out: last without end"});
    check_lines(of(lines.take(), "err"), {"err: e1", "err: ", "err: e3"});
}

TEST_CASE(process_reads_the_null_device_or_what_is_written_to_its_input)
{
    Lines none;
    Process silent(kHelper, {"--read-stdin"}, none.options());
    CHECK(!silent.write_input("x")); // no input pipe
    CHECK(silent.wait_for(scaled_timeout(60s)).has_value());
    CHECK(silent.finish_output(60s));
    check_lines(of(none.take(), "out"), {"out: stdin 0"});

    Lines lines;
    ProcessOptions options = lines.options();
    options.input = true;
    Process p(kHelper, {"--read-stdin"}, std::move(options));
    CHECK(p.write_input("{\"command\":\"stop\"}\n"));
    CHECK(p.write_input("x"));
    // It reads to the end: it has not ended before the input closes.
    CHECK(!p.wait_for(60ms).has_value());
    p.close_input();
    p.close_input(); // idempotent
    CHECK(!p.write_input("late"));
    const auto status = p.wait_for(scaled_timeout(60s));
    CHECK(status.has_value() && status->code == 0);
    CHECK(p.finish_output(60s));
    check_lines(of(lines.take(), "out"), {"out: stdin 20"});
}

TEST_CASE(process_passes_a_line_longer_than_the_limit_in_pieces)
{
    Lines lines;
    Process p(kHelper, {"--out", "abcdefghij\nabcd\r\nxy\n"}, lines.options(4));
    CHECK(p.wait_for(scaled_timeout(60s)).has_value());
    CHECK(p.finish_output(60s));
    // "abcd\r\n" right at the limit is one line, not "abcd" and an empty one.
    check_lines(lines.take(), {"out: abcd", "out: efgh", "out: ij", "out: abcd", "out: xy"});
}

TEST_CASE(process_does_not_cut_a_utf8_character_when_it_cuts_a_long_line)
{
    Lines lines;
    // "ab" then "ü" (2 bytes) across the limit of 3, then "€" (3 bytes) whole, then a 4-byte one.
    Process p(kHelper, {"--out", "ab\xC3\xBC\xE2\x82\xAC\xF0\x9F\x98\x80\n"}, lines.options(3));
    CHECK(p.wait_for(scaled_timeout(60s)).has_value());
    CHECK(p.finish_output(60s));
    // A piece of the limit's length cannot hold a 4-byte character: it is cut where it must be.
    check_lines(lines.take(), {"out: ab", "out: \xC3\xBC", "out: \xE2\x82\xAC", "out: \xF0\x9F\x98", "out: \x80"});
}

TEST_CASE(process_starts_in_its_working_directory)
{
    const fs::path dir = scratch("process working dir");
    Lines lines;
    ProcessOptions options = lines.options();
    options.working_directory = dir;
    Process p(kHelper, {"--pwd"}, std::move(options));
    CHECK(p.wait_for(scaled_timeout(60s)).has_value());
    CHECK(p.finish_output(60s));
    const auto got = lines.take();
    CHECK_EQ(got.size(), std::size_t{1});
    CHECK(fs::equivalent(fs::path(got[0].substr(5)), dir));
}

TEST_CASE(process_gets_the_variables_it_is_given_over_the_callers_environment)
{
#ifdef _WIN32
    CHECK(_putenv_s("VSIL_PROCESS_TEST_KEPT", "kept") == 0);
    CHECK(_putenv_s("VSIL_PROCESS_TEST_REPLACED", "old") == 0);
#else
    CHECK(::setenv("VSIL_PROCESS_TEST_KEPT", "kept", 1) == 0);
    CHECK(::setenv("VSIL_PROCESS_TEST_REPLACED", "old", 1) == 0);
#endif
    Lines lines;
    ProcessOptions options = lines.options();
    options.environment = {{"VSIL_PROCESS_TEST_REPLACED", "new"}, {"VSIL_PROCESS_TEST_ADDED", "added value"}};
    Process p(kHelper,
              {"--env", "VSIL_PROCESS_TEST_KEPT", "--env", "VSIL_PROCESS_TEST_REPLACED", "--env", "VSIL_PROCESS_TEST_ADDED"},
              std::move(options));
    CHECK(p.wait_for(scaled_timeout(60s)).has_value());
    CHECK(p.finish_output(60s));
    check_lines(lines.take(), {"out: VSIL_PROCESS_TEST_KEPT=kept", "out: VSIL_PROCESS_TEST_REPLACED=new",
                               "out: VSIL_PROCESS_TEST_ADDED=added value"});
    // Without variables of its own: the caller's environment as it is.
    Lines plainLines;
    Process plain(kHelper, {"--env", "VSIL_PROCESS_TEST_REPLACED", "--env", "VSIL_PROCESS_TEST_ADDED"}, plainLines.options());
    CHECK(plain.wait_for(scaled_timeout(60s)).has_value());
    CHECK(plain.finish_output(60s));
    check_lines(plainLines.take(), {"out: VSIL_PROCESS_TEST_REPLACED=old", "out: VSIL_PROCESS_TEST_ADDED is not set"});
}

TEST_CASE(process_reports_its_exit_code_and_the_signal_that_ended_it)
{
    Lines lines;
    Process exited(kHelper, {"--exit", "3"}, lines.options());
    CHECK(exited.wait_for(scaled_timeout(60s)) == (ExitStatus{3, std::nullopt}));
#ifndef _WIN32
    Process aborted(kHelper, {"--abort"}, lines.options());
    CHECK(aborted.wait_for(scaled_timeout(60s)) == (ExitStatus{128 + SIGABRT, SIGABRT}));
    CHECK(vehicle_sil::process::signal_name(SIGABRT) == "SIGABRT");
#endif
}

TEST_CASE(process_stop_request_reaches_the_process)
{
    if (!can_request_stop())
    {
        throw vehicle_sil::unit::Skipped("no console: request_stop() cannot send Ctrl+Break here");
    }
    Lines lines;
    Process p(kHelper, {"--on-stop", "9", "--out", "ready\n", "--sleep-ms", "600000"}, lines.options());
    CHECK(lines.wait_for("out: ready"));
    CHECK(p.request_stop());
    CHECK(p.wait_for(scaled_timeout(60s)) == (ExitStatus{9, std::nullopt}));
    CHECK(!p.request_stop()); // it has ended
}

TEST_CASE(process_kill_tree_ends_it_and_the_processes_it_started)
{
    const fs::path dir = scratch("process kill tree");
    const std::string pidFile = (dir / "grandchild.pid").string();
    Lines lines;
    Process p(kHelper, {"--spawn-sleeper", pidFile, "--ignore-stop", "--sleep-ms", "600000"}, lines.options());
    const long grandchild = vehicle_sil::test::read_pid(pidFile, 60s);
    CHECK(grandchild > 0);
    CHECK(vehicle_sil::test::process_alive(grandchild));
    CHECK(!p.others_running()); // it runs itself: nothing is left yet
    p.kill_tree();
    CHECK(p.poll().has_value());
    const bool gone = vehicle_sil::test::wait_gone(grandchild, 60s);
    if (!gone)
    {
        vehicle_sil::test::kill_one(grandchild);
    }
    CHECK(gone);
    // The grandchild held the pipes too: they close once it is gone.
    CHECK(p.finish_output(60s));
}

TEST_CASE(process_tells_that_processes_it_started_outlive_it)
{
    const fs::path dir = scratch("process others");
    const std::string pidFile = (dir / "grandchild.pid").string();
    Lines lines;
    Process p(kHelper, {"--spawn-sleeper", pidFile, "--exit", "0"}, lines.options());
    const long grandchild = vehicle_sil::test::read_pid(pidFile, 60s);
    CHECK(grandchild > 0);
    CHECK(p.wait_for(scaled_timeout(60s)) == (ExitStatus{0, std::nullopt}));
    CHECK(p.others_running());
    p.kill_tree();
    const bool gone = vehicle_sil::test::wait_gone(grandchild, 60s);
    if (!gone)
    {
        vehicle_sil::test::kill_one(grandchild);
    }
    CHECK(gone);
    // The grandchild is gone as a process to signal, but it counts as running until it was reaped.
    CHECK(vehicle_sil::unit::eventually([&] { return !p.others_running(); }, 60s));
}

TEST_CASE(process_reports_no_others_running_after_clean_exit)
{
    // Repeat immediately after exit so Windows exercises the post-exit job query while the exited
    // process (and in headless runs, conhost.exe) may still be tearing down.
    for (int i = 0; i < 32; ++i)
    {
        Lines lines;
        Process p(kHelper, {"--exit", "0"}, lines.options());
        CHECK(p.wait_for(scaled_timeout(60s)) == (ExitStatus{0, std::nullopt}));
        if (p.others_running())
        {
            throw vehicle_sil::unit::Failure("others_running() returned true after clean exit at iteration " +
                                             std::to_string(i));
        }
    }
}

TEST_CASE(process_others_running_without_console)
{
#ifdef _WIN32
    if (GetConsoleCP() != 0)
    {
        CHECK(std::getenv("VEHICLE_SIL_PROCESS_DETACHED") == nullptr);
        Lines lines;
        ProcessOptions options = lines.options();
        options.environment = {{"VEHICLE_SIL_PROCESS_DETACHED", "1"}};
        Process detached(
            kHelper,
            {"--run-detached", vehicle_sil::test::own_executable(), "process_others_running_without_console"},
            std::move(options));
        const auto status = detached.wait_for(scaled_timeout(90s));
        if (!status)
        {
            detached.kill_tree();
        }
        static_cast<void>(detached.finish_output(10s));
        if (!status || *status != (ExitStatus{0, std::nullopt}))
        {
            std::string message = "detached process_others_running_without_console failed";
            if (status)
            {
                message += " (exit " + std::to_string(status->code) + ")";
            }
            else
            {
                message += " (timed out)";
            }
            for (const auto& line : lines.take())
            {
                message += "\n  " + line;
            }
            throw vehicle_sil::unit::Failure(message);
        }
        return;
    }
    // Without a console (GetConsoleCP() == 0), Process uses CREATE_NO_WINDOW and Windows spawns
    // <system32>\conhost.exe inside each child job. Verify both clean exits and live grandchildren.
    for (int i = 0; i < 32; ++i)
    {
        Lines lines;
        Process p(kHelper, {"--exit", "0"}, lines.options());
        CHECK(p.wait_for(scaled_timeout(60s)) == (ExitStatus{0, std::nullopt}));
        if (p.others_running())
        {
            throw vehicle_sil::unit::Failure("others_running() returned true after clean exit at iteration " +
                                             std::to_string(i));
        }
    }
    const fs::path dir = scratch("process others detached");
    const std::string pidFile = (dir / "grandchild.pid").string();
    Lines lines;
    Process p(kHelper, {"--spawn-sleeper", pidFile, "--exit", "0"}, lines.options());
    const long grandchild = vehicle_sil::test::read_pid(pidFile, 60s);
    CHECK(grandchild > 0);
    CHECK(p.wait_for(scaled_timeout(60s)) == (ExitStatus{0, std::nullopt}));
    CHECK(p.others_running());
    p.kill_tree();
    const bool gone = vehicle_sil::test::wait_gone(grandchild, 60s);
    if (!gone)
    {
        vehicle_sil::test::kill_one(grandchild);
    }
    CHECK(gone);
    CHECK(vehicle_sil::unit::eventually([&] { return !p.others_running(); }, 60s));
#endif
}

TEST_CASE(process_ends_with_what_it_started_when_destroyed)
{
    const fs::path dir = scratch("process destroyed");
    const std::string pidFile = (dir / "child.pid").string();
    long child = 0;
    {
        Lines lines;
        Process p(kHelper, {"--pid-file", pidFile, "--ignore-stop", "--sleep-ms", "600000"}, lines.options());
        child = vehicle_sil::test::read_pid(pidFile, 60s);
        CHECK(child > 0);
    }
    const bool gone = vehicle_sil::test::wait_gone(child, 60s);
    if (!gone)
    {
        vehicle_sil::test::kill_one(child);
    }
    CHECK(gone);
}

TEST_CASE(process_inherits_no_other_handle)
{
    // A pipe whose write end the caller could hand on: once the caller closes its own, the pipe
    // ends at once, unless the running child holds the write end too.
#ifdef _WIN32
    SECURITY_ATTRIBUTES inherit{};
    inherit.nLength = sizeof(inherit);
    inherit.bInheritHandle = TRUE;
    HANDLE read = nullptr;
    HANDLE write = nullptr;
    CHECK(CreatePipe(&read, &write, &inherit, 0) != 0);
#else
    // Without close-on-exec: a plain fork and exec would hand it on.
    int fds[2] = {-1, -1};
    CHECK(::pipe(fds) == 0);
    ::fcntl(fds[0], F_SETFL, ::fcntl(fds[0], F_GETFL) | O_NONBLOCK);
#endif
    Lines lines;
    Process p(kHelper, {"--out", "ready\n", "--sleep-ms", "600000"}, lines.options());
    CHECK(lines.wait_for("out: ready"));
#ifdef _WIN32
    CloseHandle(write);
    DWORD available = 0;
    const bool ended = PeekNamedPipe(read, nullptr, 0, nullptr, &available, nullptr) == 0 && GetLastError() == ERROR_BROKEN_PIPE;
    CloseHandle(read);
#else
    ::close(fds[1]);
    char byte = 0;
    const bool ended = ::read(fds[0], &byte, 1) == 0; // end of file, not EAGAIN
    ::close(fds[0]);
#endif
    p.kill_tree();
    CHECK(ended);
}

TEST_CASE(run_captured_inherits_no_other_descriptor)
{
#ifndef _WIN32
    // POSIX: the child has descriptors 0 to 2 only, so the number tells. (Windows reuses handle
    // values; run_captured() starts its child the same way as Process, which the test above checks.)
    const int fd = ::open("/dev/null", O_RDONLY);
    CHECK(fd >= 0);
    const auto captured = vehicle_sil::process::run_captured(kHelper, {"--check-handle", std::to_string(fd)});
    ::close(fd);
    CHECK(captured.standard_output == "closed\n");
#endif
}

TEST_CASE(process_cannot_start_a_missing_executable_or_in_a_missing_directory)
{
    const fs::path dir = scratch("process missing");
    CHECK(vehicle_sil::unit::throws_if<vehicle_sil::process::StartError>(
        [&] { Process p(dir / "no_such_program", {}, ProcessOptions{}); },
        [](const vehicle_sil::process::StartError& e) {
            const std::string what = e.what();
            return what.rfind("cannot start ", 0) == 0 && what.find("no_such_program") != std::string::npos &&
                   e.cause() == vehicle_sil::process::StartError::Cause::Executable;
        }));
    ProcessOptions options;
    options.working_directory = dir / "no such directory";
    CHECK(vehicle_sil::unit::throws_if<vehicle_sil::process::StartError>(
        [&] { Process p(kHelper, {}, options); },
        [](const vehicle_sil::process::StartError& e) { return std::string(e.what()).rfind("cannot start ", 0) == 0; }));
}

TEST_CASE(run_captured_starts_in_its_working_directory)
{
    const fs::path dir = scratch("captured working dir");
    vehicle_sil::process::CaptureOptions options;
    options.timeout = 60s;
    options.working_directory = dir;
    const auto captured = vehicle_sil::process::run_captured(kHelper, {"--pwd"}, options);
    CHECK(captured.exit_code == 0);
    CHECK(captured.standard_output.size() > 1);
    CHECK(fs::equivalent(fs::path(captured.standard_output.substr(0, captured.standard_output.size() - 1)), dir));
}

TEST_CASE(run_captured_time_limit_ends_what_the_process_started)
{
    const fs::path dir = scratch("captured tree");
    const std::string pidFile = (dir / "grandchild.pid").string();
    vehicle_sil::process::CaptureOptions options;
    // The helper sleeps for 10 minutes; before the limit ends it, it has to start the grandchild
    // and write its ID, which takes longer on a slow machine (scaled).
    options.timeout = scaled_timeout(800ms);
    const auto captured =
        vehicle_sil::process::run_captured(kHelper, {"--spawn-sleeper", pidFile, "--sleep-ms", "600000"}, options);
    CHECK(!captured.exit_code.has_value());
    const long grandchild = vehicle_sil::test::read_pid(pidFile, 60s);
    CHECK(grandchild > 0);
    const bool gone = vehicle_sil::test::wait_gone(grandchild, 60s);
    if (!gone)
    {
        vehicle_sil::test::kill_one(grandchild);
    }
    CHECK(gone);
}

TEST_CASE(concurrent_helper_starts_atomically_append_mark_file)
{
    constexpr std::size_t kWorkers = 8;
    const fs::path dir = scratch("helper mark");
    const fs::path mark = dir / "started.txt";
    ProcessOptions options;
    options.environment.emplace_back("VEHICLE_SIL_HELPER_MARK", vehicle_sil::process::utf8_from_path(mark));

    std::vector<std::unique_ptr<Process>> children;
    children.reserve(kWorkers);
    for (std::size_t i = 0; i < kWorkers; ++i)
    {
        children.push_back(std::make_unique<Process>(kHelper, std::vector<std::string>{}, options));
    }

    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
    std::vector<std::optional<ExitStatus>> exits(kWorkers);
    while (true)
    {
        bool allDone = true;
        for (std::size_t i = 0; i < kWorkers; ++i)
        {
            if (!exits[i])
            {
                exits[i] = children[i]->poll();
            }
            if (!exits[i])
            {
                allDone = false;
            }
        }
        if (allDone || std::chrono::steady_clock::now() >= deadline)
        {
            break;
        }
        std::this_thread::sleep_for(5ms);
    }
    for (std::size_t i = 0; i < kWorkers; ++i)
    {
        CHECK(exits[i].has_value());
        CHECK(!exits[i]->signal.has_value());
        CHECK_EQ(exits[i]->code, 0);
    }
    children.clear();

    std::ifstream in(mark, std::ios::binary);
    const std::string text((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    std::string expected;
    for (std::size_t i = 0; i < kWorkers; ++i)
    {
        expected += "started\n";
    }
    CHECK(text == expected);
}

TEST_CASE(process_dedicated_stdin_close_idempotent_and_not_inherited_by_siblings)
{
    const fs::path dir = scratch("process stdin inheritance");
    const std::string grandchildPidFile = (dir / "grandchild.pid").string();

    // Process without input pipe reports has_open_input() == false and close_input() == false.
    {
        Lines plainLines;
        Process plain(kHelper, {"--exit", "0"}, plainLines.options());
        CHECK(!plain.has_open_input());
        CHECK(!plain.close_input());
        CHECK(plain.wait_for(scaled_timeout(60s)) == (ExitStatus{0, std::nullopt}));
    }

    // Start target A with dedicated stdin pipe; wait until A is running and reading stdin.
    Lines aLines;
    ProcessOptions aOptions = aLines.options();
    aOptions.input = true;
    Process a(kHelper, {"--out", "ready\n", "--read-stdin"}, std::move(aOptions));
    CHECK(aLines.wait_for("out: ready"));
    CHECK(a.has_open_input());

    // While A's parent write-end is open, spawn sibling B (no stdin pipe, spawns a sleeper
    // grandchild) and sibling C (its own dedicated stdin pipe). Neither sibling nor B's grandchild
    // may inherit A's stdin write-end.
    Lines bLines;
    Process b(kHelper, {"--spawn-sleeper", grandchildPidFile, "--out", "ready\n", "--sleep-ms", "600000"},
              bLines.options());
    CHECK(bLines.wait_for("out: ready"));
    const long grandchild = vehicle_sil::test::read_pid(grandchildPidFile, 60s);
    CHECK(grandchild > 0);
    CHECK(vehicle_sil::test::process_alive(grandchild));

    Lines cLines;
    ProcessOptions cOptions = cLines.options();
    cOptions.input = true;
    Process c(kHelper, {"--out", "ready\n", "--read-stdin"}, std::move(cOptions));
    CHECK(cLines.wait_for("out: ready"));
    CHECK(c.has_open_input());

    // Close A's stdin write-end once: idempotent and delivers EOF immediately while B, B's
    // grandchild, and C remain alive.
    CHECK(a.close_input());
    CHECK(!a.close_input());
    CHECK(!a.has_open_input());
    CHECK(!a.write_input("after-close"));

    const auto aStatus = a.wait_for(scaled_timeout(60s));
    CHECK(aStatus == (ExitStatus{0, std::nullopt}));
    CHECK(vehicle_sil::unit::eventually([&] { return a.output_closed(); }, 60s));
    CHECK(a.finish_output(0ms));
    check_lines(of(aLines.take(), "out"), {"out: ready", "out: stdin 0"});

    // Siblings B, B's grandchild, and C must still be running unaffected.
    CHECK(!b.poll().has_value());
    CHECK(vehicle_sil::test::process_alive(grandchild));
    CHECK(!c.poll().has_value());
    CHECK(c.has_open_input());

    // Closing C's stdin stops C cleanly as well.
    CHECK(c.close_input());
    CHECK(!c.close_input());
    CHECK(c.wait_for(scaled_timeout(60s)) == (ExitStatus{0, std::nullopt}));
    CHECK(c.finish_output(scaled_timeout(60s)));
    check_lines(of(cLines.take(), "out"), {"out: ready", "out: stdin 0"});

    // Cleanly force-stop B and its grandchild.
    const ForceStopResult bForced = b.request_force_stop();
    CHECK(bForced.outcome == ForceStopOutcome::Sent);
    const TreeReapResult bReap = b.wait_tree_reaped(scaled_timeout(60s));
    CHECK(bReap.status == TreeReapStatus::Confirmed);
    const bool gone = vehicle_sil::test::wait_gone(grandchild, 60s);
    if (!gone)
    {
        vehicle_sil::test::kill_one(grandchild);
    }
    CHECK(gone);
}

TEST_CASE(process_output_closed_tracks_reader_without_cancelling_early)
{
    Lines lines;
    Process p(kHelper, {"--out", "first\nsecond\n", "--exit", "0"}, lines.options());
    CHECK(p.wait_for(scaled_timeout(60s)) == (ExitStatus{0, std::nullopt}));
    CHECK(vehicle_sil::unit::eventually([&] { return p.output_closed(); }, 60s));
    check_lines(of(lines.take(), "out"), {"out: first", "out: second"});
    CHECK(p.finish_output(0ms));
}

TEST_CASE(process_leader_exited_zero_with_surviving_grandchild_is_distinguished)
{
    const auto wait_leader_exited_without_polling = [](long pid) {
#ifdef _WIN32
        HANDLE handle = OpenProcess(SYNCHRONIZE, FALSE, static_cast<DWORD>(pid));
        if (handle != nullptr)
        {
            const DWORD rc = WaitForSingleObject(handle, static_cast<DWORD>(scaled_timeout(60s).count()));
            CloseHandle(handle);
            CHECK(rc == WAIT_OBJECT_0);
        }
#else
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(60s);
        while (true)
        {
            siginfo_t info{};
            const int rc = ::waitid(P_PID, static_cast<id_t>(pid), &info, WEXITED | WNOHANG | WNOWAIT);
            if (rc == 0 && info.si_pid == static_cast<pid_t>(pid))
            {
                CHECK(info.si_code == CLD_EXITED);
                CHECK_EQ(info.si_status, 0);
                break;
            }
            CHECK(std::chrono::steady_clock::now() < deadline);
            std::this_thread::sleep_for(5ms);
        }
#endif
    };

    // Case 1: leader exited 0 (unpolled) with surviving grandchild -> request_stop() MUST return
    // false rather than misleadingly returning true from signaling the grandchild.
    {
        const fs::path dir = scratch("process leader exited request_stop");
        const std::string pidFile = (dir / "grandchild.pid").string();
        Lines lines;
        Process p(kHelper, {"--spawn-sleeper", pidFile, "--exit", "0"}, lines.options());
        const long grandchild = vehicle_sil::test::read_pid(pidFile, 60s);
        CHECK(grandchild > 0);
        wait_leader_exited_without_polling(p.id());

        CHECK(!p.request_stop());
        CHECK(p.poll() == (ExitStatus{0, std::nullopt}));
        const DescendantsCheck desc = p.check_descendants();
        CHECK(desc.state == DescendantsState::Running);
        CHECK(p.others_running());

        const ForceStopResult killedDesc = p.request_force_stop_descendants();
        CHECK(killedDesc.outcome == ForceStopOutcome::Sent);
        const TreeReapResult reap = p.wait_tree_reaped(scaled_timeout(60s));
        CHECK(reap.status == TreeReapStatus::Confirmed);
        CHECK(reap.exit == (ExitStatus{0, std::nullopt}));
        const bool gone = vehicle_sil::test::wait_gone(grandchild, 60s);
        if (!gone)
        {
            vehicle_sil::test::kill_one(grandchild);
        }
        CHECK(gone);
    }

    // Case 2: leader exited 0 (unpolled) with surviving grandchild -> request_force_stop() MUST
    // return AlreadyExited (with exit 0) and leave descendant termination explicit.
    {
        const fs::path dir = scratch("process leader exited force_stop");
        const std::string pidFile = (dir / "grandchild.pid").string();
        Lines lines;
        Process p(kHelper, {"--spawn-sleeper", pidFile, "--exit", "0"}, lines.options());
        const long grandchild = vehicle_sil::test::read_pid(pidFile, 60s);
        CHECK(grandchild > 0);
        wait_leader_exited_without_polling(p.id());

        const ForceStopResult forced = p.request_force_stop();
        CHECK(forced.outcome == ForceStopOutcome::AlreadyExited);
        CHECK(forced.exit == (ExitStatus{0, std::nullopt}));
        CHECK(p.check_descendants().state == DescendantsState::Running);
        CHECK(p.others_running());

        // Bounded reap check before killing descendants reports DescendantsRemaining with exit 0.
        const TreeReapResult remaining = p.wait_tree_reaped(30ms);
        CHECK(remaining.status == TreeReapStatus::DescendantsRemaining);
        CHECK(remaining.exit == (ExitStatus{0, std::nullopt}));

        const ForceStopResult killedDesc = p.request_force_stop_descendants();
        CHECK(killedDesc.outcome == ForceStopOutcome::Sent);
        const TreeReapResult confirmed = p.wait_tree_reaped(scaled_timeout(60s));
        CHECK(confirmed.status == TreeReapStatus::Confirmed);
        CHECK(confirmed.exit == (ExitStatus{0, std::nullopt}));
        CHECK(p.check_descendants().state == DescendantsState::None);
        CHECK(!p.others_running());
        CHECK(p.request_force_stop_descendants().outcome == ForceStopOutcome::AlreadyExited);
        const bool gone = vehicle_sil::test::wait_gone(grandchild, 60s);
        if (!gone)
        {
            vehicle_sil::test::kill_one(grandchild);
        }
        CHECK(gone);
    }
}

TEST_CASE(process_forced_stop_and_bounded_reap_confirms_frozen_tree)
{
    const fs::path dir = scratch("process frozen force stop");
    const std::string pidFile = (dir / "grandchild.pid").string();
    Lines lines;
    Process p(kHelper, {"--spawn-sleeper", pidFile, "--ignore-stop", "--out", "ready\n", "--sleep-ms", "600000"},
              lines.options());
    CHECK(lines.wait_for("out: ready"));
    const long grandchild = vehicle_sil::test::read_pid(pidFile, 60s);
    CHECK(grandchild > 0);
    CHECK(vehicle_sil::test::process_alive(grandchild));

#ifndef _WIN32
    // Freeze the leader completely with SIGSTOP so cooperative mechanisms cannot reach it.
    CHECK(::kill(static_cast<pid_t>(p.id()), SIGSTOP) == 0);
#endif
    CHECK(p.check_descendants().state == DescendantsState::LeaderRunning);
    CHECK(!p.others_running());

    const ForceStopResult forced = p.request_force_stop();
    CHECK(forced.outcome == ForceStopOutcome::Sent);
    const TreeReapResult reap = p.wait_tree_reaped(scaled_timeout(60s));
    CHECK(reap.status == TreeReapStatus::Confirmed);
    CHECK(reap.exit.has_value());
#ifndef _WIN32
    CHECK(reap.exit->signal == SIGKILL);
#endif
    CHECK(p.check_descendants().state == DescendantsState::None);
    CHECK(!p.others_running());
    const bool gone = vehicle_sil::test::wait_gone(grandchild, 60s);
    if (!gone)
    {
        vehicle_sil::test::kill_one(grandchild);
    }
    CHECK(gone);
    CHECK(p.finish_output(scaled_timeout(60s)));
    CHECK(p.output_closed());
}

TEST_CASE(process_posix_eperm_and_unconfirmed_reap_never_misclassify_or_hang)
{
#ifndef _WIN32
    static std::atomic<pid_t> g_target_pid{0};
    static std::atomic<int> g_mode{0}; // 1: EPERM on probe (sig==0), 2: EPERM on all, 3: swallow SIGKILL

    const auto hook = +[](pid_t pid, int sig) noexcept -> int {
        const pid_t target = g_target_pid.load(std::memory_order_acquire);
        if (target > 0 && (pid == target || pid == -target))
        {
            const int mode = g_mode.load(std::memory_order_acquire);
            if (mode == 1 && sig == 0)
            {
                errno = EPERM;
                return -1;
            }
            if (mode == 2)
            {
                errno = EPERM;
                return -1;
            }
            if (mode == 3 && sig == SIGKILL)
            {
                return 0; // pretend OS accepted SIGKILL while target remains unkillable
            }
        }
        return ::kill(pid, sig);
    };

    // Case 1: EPERM on process-group probe (kill(-pid, 0)) MUST NOT be misclassified as empty.
    {
        const fs::path dir = scratch("process eperm probe");
        const std::string pidFile = (dir / "grandchild.pid").string();
        Lines lines;
        Process p(kHelper, {"--spawn-sleeper", pidFile, "--exit", "0"}, lines.options());
        const long grandchild = vehicle_sil::test::read_pid(pidFile, 60s);
        CHECK(grandchild > 0);
        CHECK(p.wait_for(scaled_timeout(60s)) == (ExitStatus{0, std::nullopt}));

        g_target_pid.store(static_cast<pid_t>(p.id()), std::memory_order_release);
        g_mode.store(1, std::memory_order_release);
        {
            vehicle_sil::process::detail::ScopedPosixKillHook guard(hook);
            const DescendantsCheck desc = p.check_descendants();
            CHECK(desc.state == DescendantsState::Error);
            CHECK_EQ(desc.os_error, EPERM);
            CHECK(p.others_running());

            const TreeReapResult reap = p.wait_tree_reaped(30ms);
            CHECK(reap.status == TreeReapStatus::Error);
            CHECK(reap.exit == (ExitStatus{0, std::nullopt}));
            CHECK_EQ(reap.os_error, EPERM);
        }
        g_target_pid.store(0, std::memory_order_release);
        g_mode.store(0, std::memory_order_release);

        // group_gone_ must NOT have been set by EPERM: real probe still sees the live grandchild.
        CHECK(p.check_descendants().state == DescendantsState::Running);
        CHECK(p.request_force_stop_descendants().outcome == ForceStopOutcome::Sent);
        CHECK(p.wait_tree_reaped(scaled_timeout(60s)).status == TreeReapStatus::Confirmed);
        const bool gone = vehicle_sil::test::wait_gone(grandchild, 60s);
        if (!gone)
        {
            vehicle_sil::test::kill_one(grandchild);
        }
        CHECK(gone);
    }

    // Case 2: EPERM on forced termination MUST report Failed without entering blocking waitpid,
    // and neither kill_tree() nor ~Process() may hang.
    {
        Lines lines;
        auto p = std::make_unique<Process>(kHelper, std::vector<std::string>{"--out", "ready\n", "--sleep-ms", "600000"},
                                           lines.options());
        CHECK(lines.wait_for("out: ready"));
        const pid_t childPid = static_cast<pid_t>(p->id());

        g_target_pid.store(childPid, std::memory_order_release);
        g_mode.store(2, std::memory_order_release);
        const auto start = std::chrono::steady_clock::now();
        {
            vehicle_sil::process::detail::ScopedPosixKillHook guard(hook);
            const ForceStopResult forced = p->request_force_stop();
            CHECK(forced.outcome == ForceStopOutcome::Failed);
            CHECK_EQ(forced.os_error, EPERM);
            CHECK(!forced.exit.has_value());

            p->kill_tree();
            p.reset(); // ~Process() must not block-wait after failed forced stop
        }
        const auto elapsed = std::chrono::steady_clock::now() - start;
        g_target_pid.store(0, std::memory_order_release);
        g_mode.store(0, std::memory_order_release);

        // Reap the real child outside the hook so zero orphans/zombies leak.
        ::kill(-childPid, SIGKILL);
        ::kill(childPid, SIGKILL);
        int status = 0;
        while (::waitpid(childPid, &status, 0) < 0 && errno == EINTR)
        {
        }
        CHECK(elapsed < 2000ms);
    }

    // Case 3: Unconfirmed reap timeout after request_force_stop() marks destructor non-blocking so
    // retained Process teardown does not re-enter a 5-second or indefinite wait.
    {
        Lines lines;
        auto p = std::make_unique<Process>(kHelper, std::vector<std::string>{"--out", "ready\n", "--sleep-ms", "600000"},
                                           lines.options());
        CHECK(lines.wait_for("out: ready"));
        const pid_t childPid = static_cast<pid_t>(p->id());

        g_target_pid.store(childPid, std::memory_order_release);
        g_mode.store(3, std::memory_order_release);
        std::chrono::steady_clock::duration dtorElapsed{};
        {
            vehicle_sil::process::detail::ScopedPosixKillHook guard(hook);
            const ForceStopResult forced = p->request_force_stop();
            CHECK(forced.outcome == ForceStopOutcome::Sent);

            const TreeReapResult reap = p->wait_tree_reaped(20ms);
            CHECK(reap.status == TreeReapStatus::LeaderStillRunning);
            CHECK(!reap.exit.has_value());

            const auto dtorStart = std::chrono::steady_clock::now();
            p.reset();
            dtorElapsed = std::chrono::steady_clock::now() - dtorStart;
        }
        g_target_pid.store(0, std::memory_order_release);
        g_mode.store(0, std::memory_order_release);

        ::kill(-childPid, SIGKILL);
        ::kill(childPid, SIGKILL);
        int status = 0;
        while (::waitpid(childPid, &status, 0) < 0 && errno == EINTR)
        {
        }
        CHECK(dtorElapsed < 2000ms);
    }
#endif
}

TEST_CASE(process_output_poll_error_never_reports_clean_eof)
{
#ifndef _WIN32
    // 1. 3 unread lines (2 stdout + 1 stderr, plus stdin EOF line) left in pipes when poll fails
    //    with ENOMEM: finish_output() MUST return false, stay false on repeated calls, and mark
    //    output_failed(). Exact order is synchronized deterministically without sleeps:
    //      (1) reader delivers "ready"
    //      (2) next poll hook parks (bounded wait + RAII release guard) before calling ::poll
    //      (3) parent closes child stdin
    //      (4) child writes remaining lines and exits normally (0, no signal)
    //      (5) parent confirms ExitStatus{0, nullopt}
    //      (6) parent releases poll hook gate
    //      (7) reader verifies unread pipe data is ready and injects ENOMEM
    //      (8) parent verifies finish_output() fails (and stays false on repeat) + g_injected
    {
        struct PollSync
        {
            std::mutex mutex;
            std::condition_variable cv;
            bool ready_delivered = false;
            bool hook_parked = false;
            bool release_hook = false;
            bool injected = false;
            bool unread_ready = false;
            std::chrono::milliseconds wait_limit{};
        };
        static std::atomic<PollSync*> g_sync{nullptr};

        PollSync sync;
        sync.wait_limit = scaled_timeout(30s);
        struct SyncPtrGuard
        {
            explicit SyncPtrGuard(PollSync* ptr) { g_sync.store(ptr, std::memory_order_release); }
            ~SyncPtrGuard() { g_sync.store(nullptr, std::memory_order_release); }
            SyncPtrGuard(const SyncPtrGuard&) = delete;
            SyncPtrGuard& operator=(const SyncPtrGuard&) = delete;
        } const sync_ptr_guard(&sync);

        const auto hook = +[](struct pollfd* fds, nfds_t nfds, int timeout) noexcept -> int {
            PollSync* const s = g_sync.load(std::memory_order_acquire);
            if (s != nullptr)
            {
                try
                {
                    bool should_inject = false;
                    {
                        std::unique_lock lock(s->mutex);
                        if (s->ready_delivered && !s->injected)
                        {
                            s->hook_parked = true;
                            s->cv.notify_all();
                            const bool released =
                                s->cv.wait_for(lock, s->wait_limit, [&] { return s->release_hook; });
                            should_inject = released;
                        }
                    }
                    if (should_inject)
                    {
                        const int rc = ::poll(fds, nfds, 0);
                        if (rc > 0)
                        {
                            for (nfds_t i = 0; i < nfds; ++i)
                            {
                                fds[i].revents = 0;
                            }
                        }
                        {
                            const std::lock_guard lock(s->mutex);
                            s->unread_ready = (rc > 0);
                            s->injected = true;
                        }
                        errno = ENOMEM;
                        return -1;
                    }
                }
                catch (...)
                {
                }
            }
            return ::poll(fds, nfds, timeout);
        };

        Lines lines;
        ProcessOptions opts = lines.options();
        opts.input = true;
        auto base_on_line = std::move(opts.on_line);
        opts.on_line = [base = std::move(base_on_line), &sync](Stream stream, std::string_view line) {
            if (stream == Stream::Output && line == "ready")
            {
                const std::lock_guard lock(sync.mutex);
                sync.ready_delivered = true;
            }
            base(stream, line);
        };
        {
            vehicle_sil::process::detail::ScopedPosixPollHook guard(hook);
            Process p(kHelper,
                      {"--out", "ready\n", "--read-stdin", "--out", "u1\n", "--out", "u2\n", "--err", "e1\n"},
                      std::move(opts));
            // Declared after `p` so any early failure/exception wakes a parked reader thread
            // BEFORE `~Process()` joins `reader_`.
            struct ReleaseHookGuard
            {
                PollSync& s;
                explicit ReleaseHookGuard(PollSync& sync_ref) : s(sync_ref) {}
                ~ReleaseHookGuard()
                {
                    {
                        const std::lock_guard lock(s.mutex);
                        s.release_hook = true;
                    }
                    s.cv.notify_all();
                }
                ReleaseHookGuard(const ReleaseHookGuard&) = delete;
                ReleaseHookGuard& operator=(const ReleaseHookGuard&) = delete;
            } const release_guard(sync);

            CHECK(lines.wait_for("out: ready"));
            {
                std::unique_lock lock(sync.mutex);
                CHECK(sync.cv.wait_for(lock, sync.wait_limit, [&] { return sync.hook_parked; }));
            }
            CHECK(p.close_input());
            CHECK(p.wait_for(scaled_timeout(30s)) == (ExitStatus{0, std::nullopt}));
            {
                const std::lock_guard lock(sync.mutex);
                sync.release_hook = true;
            }
            sync.cv.notify_all();
            CHECK(!p.finish_output(scaled_timeout(5s)));
            {
                const std::lock_guard lock(sync.mutex);
                CHECK(sync.injected);
                CHECK(sync.unread_ready);
            }
            CHECK(!p.output_closed());
            CHECK(p.output_failed());
            // Idempotent second call must still report failure, never clean EOF.
            CHECK(!p.finish_output(scaled_timeout(1s)));
        }
        const auto snapshot = lines.take();
        CHECK(std::find(snapshot.begin(), snapshot.end(), "out: ready") != snapshot.end());
        CHECK(std::find(snapshot.begin(), snapshot.end(), "out: stdin 0") == snapshot.end());
        CHECK(std::find(snapshot.begin(), snapshot.end(), "out: u1") == snapshot.end());
        CHECK(std::find(snapshot.begin(), snapshot.end(), "out: u2") == snapshot.end());
        CHECK(std::find(snapshot.begin(), snapshot.end(), "err: e1") == snapshot.end());
    }

    // 2. Explicit cancellation via finish_output(0ms) while output pipes are still open:
    //    returns false, output_failed() == true, and repeat finish_output() stays false.
    {
        Lines lines;
        ProcessOptions opts = lines.options();
        opts.input = true;
        Process p(kHelper,
                  {"--out", "ready\n", "--read-stdin", "--out", "c1\n", "--out", "c2\n", "--err", "c3\n"},
                  std::move(opts));
        CHECK(lines.wait_for("out: ready"));
        CHECK(!p.finish_output(0ms));
        CHECK(!p.output_closed());
        CHECK(p.output_failed());
        CHECK(p.close_input());
        // Writing to the closed pipe may end the child with SIGPIPE or exit 0.
        CHECK(p.wait_for(scaled_timeout(30s)).has_value());
        // Repeat call after child exited must NEVER flip false -> true.
        CHECK(!p.finish_output(scaled_timeout(1s)));
        CHECK(!p.output_closed());
        CHECK(p.output_failed());
    }

    // The reader sees both EOFs in the same poll as the timeout wake. The child
    // has exited, but its output was still pending at the cancellation boundary.
    {
        const auto wait_for_cancel = +[](pollfd* fds, nfds_t count, int timeout) noexcept {
            if (count == 3 && ::poll(&fds[2], 1, 30000) == 1)
            {
                return ::poll(fds, count, 0);
            }
            return ::poll(fds, count, timeout);
        };
        const vehicle_sil::process::detail::ScopedPosixPollHook hook(wait_for_cancel);
        Process p(kHelper, {"--exit", "0"}, {});
        CHECK(p.wait_for(scaled_timeout(30s)) == (ExitStatus{0, std::nullopt}));
        CHECK(!p.finish_output(0ms));
        CHECK(!p.output_closed());
        CHECK(p.output_failed());
        CHECK(!p.finish_output(scaled_timeout(1s)));
    }

    // 3. Control: normal 3-line delivery (2 stdout + 1 stderr) and delayed 3-line delivery both
    //    deliver all 3 lines cleanly with finish_output() == true (idempotent).
    {
        Lines lines;
        Process p(kHelper, {"--out", "n1\n", "--out", "n2\n", "--err", "n3\n"}, lines.options());
        CHECK(p.wait_for(scaled_timeout(30s)) == (ExitStatus{0, std::nullopt}));
        CHECK(p.finish_output(scaled_timeout(5s)));
        CHECK(p.output_closed());
        CHECK(!p.output_failed());
        CHECK(p.finish_output(scaled_timeout(1s)));
        const auto got = lines.take();
        CHECK_EQ(got.size(), 3u);
        CHECK(std::find(got.begin(), got.end(), "out: n1") != got.end());
        CHECK(std::find(got.begin(), got.end(), "out: n2") != got.end());
        CHECK(std::find(got.begin(), got.end(), "err: n3") != got.end());
    }
    {
        Lines lines;
        ProcessOptions opts = lines.options();
        opts.input = true;
        Process p(kHelper,
                  {"--out", "gate\n", "--read-stdin", "--out", "d1\n", "--out", "d2\n", "--err", "d3\n"},
                  std::move(opts));
        CHECK(lines.wait_for("out: gate"));
        CHECK(p.close_input());
        CHECK(p.wait_for(scaled_timeout(30s)) == (ExitStatus{0, std::nullopt}));
        CHECK(p.finish_output(scaled_timeout(5s)));
        CHECK(p.output_closed());
        CHECK(!p.output_failed());
        const auto got = lines.take();
        CHECK_EQ(got.size(), 5u);
        CHECK(std::find(got.begin(), got.end(), "out: gate") != got.end());
        CHECK(std::find(got.begin(), got.end(), "out: stdin 0") != got.end());
        CHECK(std::find(got.begin(), got.end(), "out: d1") != got.end());
        CHECK(std::find(got.begin(), got.end(), "out: d2") != got.end());
        CHECK(std::find(got.begin(), got.end(), "err: d3") != got.end());
    }
#endif
}
