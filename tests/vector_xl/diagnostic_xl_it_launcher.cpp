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
#include "launcher_support.hpp"
#include "test_timeout_scale.hpp"

#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/process/child_process.hpp"

#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <iostream>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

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
    const auto cap = proc::run_captured(
        o.diagnosticXl, {"--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "bad"},
        proc::CaptureOptions{.timeout = o.timeout});
    bool ok = expect(cap.exit_code == cli::kExitUsage, "exit code " + exit_code_text(cap.exit_code) + ", expected 4");
    ok = expect(cap.standard_output.empty(), "stdout empty (no vector-xl-ready)") && ok;
    ok = expect(cap.standard_error.find("error:") != std::string::npos, "stderr has error message") && ok;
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
        std::cerr << "unknown scenario: " << o.scenario << "\n";
        return cli::kExitUsage;
    }
    catch (const std::exception& e)
    {
        std::cerr << "error: " << e.what() << "\n";
        return 1;
    }
}
