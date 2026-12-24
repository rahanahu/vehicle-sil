// SPDX-License-Identifier: MIT
//
// Process level tests of the bridge executable (built against the fake XL driver):
//   echo-roundtrip            registry + bridge (fake XL echo node on Virtual Channel 1) + SIL Kit
//                             peer. The peer checks every answer; the launcher checks the bridge's
//                             statistics (forwarded counts, no rejected frames). Without --bitrate
//                             the bridge has no init access, so it cannot switch TX receipts off:
//                             it must drop them (own_tx_dropped == sent) and the peer sees no loop.
//   echo-roundtrip-physical   the same on a hardware CAN channel (fake "Test CAN Device Channel 1") selected
//                             with --xl-target physical, including --bitrate: with init access the
//                             receipts are switched off (own_tx_dropped == 0).
//   list-channels             --list-targets prints the CAN channels by target, not the LIN one.
//   list-channels-json        --list-targets --json: one JSON object on stdout with the channels
//                             ("virtual:1" ...); with a driver that cannot be opened exit 3, the
//                             error (driver-missing) in the JSON and the FAIL line on stderr.
//   bad-channel               a channel number that does not exist: exit 3 with the available list.
//   bad-usage                 an invalid --xl-target: exit 4, with the error and where the options
//                             are, not the whole usage text.
//   no-registry               no registry at the address: exit 3, with the address and what to do.
//   no-driver                 the XL driver cannot be opened: exit 3.
//   describe                  --describe writes the JSON of an ecu_main executable and exits 0
//                             without the XL driver (one that cannot be opened makes no
//                             difference); a missing argument is still exit 4.
//   device-lost               the XL device disappears while the bridge runs (fake: 1.5 s after the
//                             driver was opened): the bridge reports it and exits 1 on its own,
//                             with its statistics.
//   no-answers                registry + bridge (no echo node) with --stats-every-ms 100 + the
//                             peer with --answers none: the bridge prints its statistics line
//                             while it runs, a line only where it changed, and the one with every
//                             frame sent out has ext_to_silkit=0, and the link line ("link bus=...")
//                             comes before the start line, once per value. Only the lines while running are
//                             checked, so that the bridge can be ended as on Windows.
//   device-shared             bridges on Virtual CAN, whose channels are one bus: with the default
//                             scope of the fake driver two bridges do not find each other; with one
//                             scope (VEHICLE_SIL_FAKE_DEVICE_SCOPE) a bridge on virtual:2 and one on
//                             virtual:1 find each other (at the start and while running), the first
//                             warns, the list says both virtual channels are in use, and once the
//                             first ends the second's shared is 0 again.
//   stop-request              registry + bridge: once the bridge says "Ctrl+C to stop", the
//                             launcher asks it to stop (POSIX SIGTERM, Windows Ctrl+Break to its
//                             process group). The bridge stops in order: one statistics line,
//                             "stopped", exit code 0. Skipped on Windows without a console the
//                             processes share (the request cannot be sent).
#include "launcher_support.hpp"
#include "test_timeout_scale.hpp"

#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/process/process.hpp"

#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <exception>
#include <filesystem>
#include <memory>
#include <mutex>
#include <optional>
#include <regex>
#include <stdexcept>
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

namespace fs = std::filesystem;
using namespace std::chrono_literals;
using namespace vehicle_sil::test;
namespace cli = vehicle_sil::cli;

namespace {

/// Sets an environment variable for child processes started while it lives.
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
    fs::path registry, bridge, peer, workDir;
    std::string scenario;
    std::chrono::milliseconds timeout{60000};
};

Options parse(int argc, char** argv)
{
    const cli::Args args(argc, argv);
    Options options;
    options.registry = args.required("registry");
    options.bridge = args.required("bridge");
    options.peer = args.required("peer");
    options.workDir = args.required("work-dir");
    options.scenario = args.required("scenario");
    // An upper bound of waiting: scaled by VEHICLE_SIL_TEST_TIMEOUT_SCALE.
    options.timeout = vehicle_sil::test::scaled_timeout(args.millis("timeout-ms", options.timeout));
    return options;
}

/// Value of "key=<number>" in `text`, or nullopt.
std::optional<unsigned long long> stat(const std::string& text, const std::string& key)
{
    const std::regex pattern("\\b" + key + "=([0-9]+)");
    std::smatch match;
    if (!std::regex_search(text, match, pattern))
    {
        return std::nullopt;
    }
    return std::stoull(match[1].str());
}

int run_echo(const Options& options, bool physical)
{
    // Fake channel index 0 = "Virtual Channel 1", 2 = "Test CAN Device Channel 1" (see fake_xl::default_channels()).
    const ScopedEnv echo("VEHICLE_SIL_FAKE_XL_ECHO", physical ? "2" : "0");
    RegistryProcess registry(options.registry, options.workDir);
    log("registry listening on " + registry.uri());

    const fs::path bridgeLog = options.workDir / "bridge.log";
    const fs::path peerLog = options.workDir / "peer.log";
    const auto deadline = std::chrono::steady_clock::now() + options.timeout;
    std::vector<std::string> bridgeArgs{"--registry-uri", registry.uri(), "--name", "VectorXlBridge",
                                        "--network", "XL_IT_CAN", "--xl-target", physical ? "physical" : "virtual",
                                        "--xl-channel", "1"};
    if (physical)
    {
        bridgeArgs.insert(bridgeArgs.end(), {"--bitrate", "250000"});
    }
    ChildProcess bridge(options.bridge, bridgeArgs, bridgeLog);
    ChildProcess peer(options.peer,
                      {"--registry-uri", registry.uri(), "--network", "XL_IT_CAN", "--bridge", "VectorXlBridge",
                       "--timeout-ms", std::to_string(std::max<std::chrono::milliseconds>(options.timeout - 15s, 5s).count())},
                      peerLog);

    const auto peerCode = wait_or_kill(peer, deadline);
    // POSIX: kill() sends SIGTERM first; the bridge stops gracefully and prints its statistics.
    bridge.kill();
    [[maybe_unused]] const auto bridgeCode = bridge.poll(); // not checked on Windows (below)

    const std::string peerText = read_file(peerLog);
    const std::string bridgeText = read_file(bridgeLog);
    bool ok = expect(peerCode == 0, "peer exit code " + exit_code_text(peerCode) + ", expected 0");
    const std::string expectedChannel = physical ? "XL channel: physical 1 = \"Test CAN Device Channel 1\"" : "XL channel: virtual 1 = \"Virtual Channel 1\"";
    ok = expect(bridgeText.find(expectedChannel) != std::string::npos, "bridge selected '" + expectedChannel + "'") && ok;
    if (physical)
    {
        ok = expect(bridgeText.find("init access: yes, bit rate 250000") != std::string::npos,
                    "bridge got init access and set 250000 bit/s") && ok;
    }
#ifdef _WIN32
    log("bridge statistics not checked on Windows (the launcher cannot stop it gracefully)");
#else
    ok = expect(bridgeCode == 0, "bridge exit code " + exit_code_text(bridgeCode) + ", expected 0") && ok;
    const auto sent = stat(peerText, "sent");
    const auto toXl = stat(bridgeText, "silkit_to_ext");
    const auto toSilKit = stat(bridgeText, "ext_to_silkit");
    const auto dropped = stat(bridgeText, "own_tx_dropped");
    ok = expect(sent.has_value() && *sent > 0, "peer sent " + (sent ? std::to_string(*sent) : std::string("?")) + " frames") && ok;
    ok = expect(sent && toXl == sent, "bridge silkit_to_ext == sent") && ok;
    ok = expect(sent && toSilKit == sent, "bridge ext_to_silkit == sent (one answer per frame)") && ok;
    // TX receipts are always on (with init access the port switches them on itself): one per
    // frame, never forwarded.
    ok = expect(dropped == sent, "bridge own_tx_dropped == sent") && ok;
    for (const char* key : {"error_frames", "overruns", "silkit_rejected", "ext_rejected", "ext_queue_full",
                            "ext_tx_failures", "silkit_tx_failures", "ext_tx_dropped", "ext_tx_unsent"})
    {
        ok = expect(stat(bridgeText, key) == std::optional<unsigned long long>(0), std::string("bridge ") + key + " == 0") && ok;
    }
#endif
    if (!ok)
    {
        dump_log(registry.log_file());
    }
    dump_log(bridgeLog);
    dump_log(peerLog);
    return ok ? 0 : 1;
}

/// Runs the bridge once with `args` and checks its exit code and output.
int run_single(const Options& options, const std::vector<std::string>& args, int expectedCode,
               const std::vector<std::string>& mustContain, const std::vector<std::string>& mustNotContain)
{
    const fs::path bridgeLog = options.workDir / "bridge.log";
    ChildProcess bridge(options.bridge, args, bridgeLog);
    const auto code = wait_or_kill(bridge, std::chrono::steady_clock::now() + options.timeout);
    const std::string text = read_file(bridgeLog);
    bool ok = expect(code == expectedCode, "bridge exit code " + exit_code_text(code) + ", expected " + std::to_string(expectedCode));
    for (const auto& needle : mustContain)
    {
        ok = expect(text.find(needle) != std::string::npos, "output contains '" + needle + "'") && ok;
    }
    for (const auto& needle : mustNotContain)
    {
        ok = expect(text.find(needle) == std::string::npos, "output does not contain '" + needle + "'") && ok;
    }
    dump_log(bridgeLog);
    return ok ? 0 : 1;
}

/// Runs the bridge once with `args` for JSON on stdout: checks its exit code, that stdout is one
/// JSON object ending with a line break and holds every part of `inStdout`, and that stderr holds
/// every part of `inStderr` (nothing if that is empty).
int run_json(const Options& options, const std::vector<std::string>& args, int expectedCode,
             const std::vector<std::string>& inStdout, const std::vector<std::string>& inStderr = {})
{
    vehicle_sil::process::CaptureOptions capture;
    capture.timeout = options.timeout;
    const auto run = vehicle_sil::process::run_captured(options.bridge, args, capture);
    std::string out = run.standard_output;
    std::string err = run.standard_error;
    std::erase(out, '\r');
    std::erase(err, '\r');
    log("stdout:\n" + out + "stderr:\n" + err);
    bool ok = expect(run.exit_code == expectedCode,
                     "bridge exit code " + exit_code_text(run.exit_code) + ", expected " + std::to_string(expectedCode));
    ok = expect(out.starts_with("{\n") && out.ends_with("\n}\n") && out.find("\n}\n") == out.size() - 3,
                "stdout is one JSON object and a line break") && ok;
    for (const auto& needle : inStdout)
    {
        ok = expect(out.find(needle) != std::string::npos, "stdout contains '" + needle + "'") && ok;
    }
    ok = expect(inStderr.empty() == err.empty(), inStderr.empty() ? "nothing on stderr" : "stderr says why") && ok;
    for (const auto& needle : inStderr)
    {
        ok = expect(err.find(needle) != std::string::npos, "stderr contains '" + needle + "'") && ok;
    }
    return ok ? 0 : 1;
}

int run_device_lost(const Options& options)
{
    const ScopedEnv lose("VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_MS", "1500");
    RegistryProcess registry(options.registry, options.workDir);
    log("registry listening on " + registry.uri());
    return run_single(options,
                      {"--registry-uri", registry.uri(), "--name", "VectorXlBridge", "--network", "XL_IT_CAN",
                       "--xl-target", "physical", "--xl-channel", "1"},
                      cli::kExitFailed,
                      {"FAIL: XL channel 'Test CAN Device Channel 1' stopped working (device removed?): "
                       "xlCanRequestChipState failed: device lost (fake)",
                       "stats silkit_to_ext=", "stopped"},
                      {});
}

/// The scenario cannot run on this machine: main() exits with 77 (CTest's SKIP_RETURN_CODE).
struct Skip : std::runtime_error
{
    using std::runtime_error::runtime_error;
};

std::size_t count(const std::string& text, const std::string& part)
{
    std::size_t n = 0;
    for (auto at = text.find(part); at != std::string::npos; at = text.find(part, at + part.size()))
    {
        ++n;
    }
    return n;
}

/// The bridge in a process group of its own (so that it can be asked to stop), its lines collected.
class StoppableBridge
{
public:
    StoppableBridge(const fs::path& executable, const std::vector<std::string>& args)
    {
        vehicle_sil::process::ProcessOptions processOptions;
        processOptions.on_line = [this](vehicle_sil::process::Stream, std::string_view line) {
            const std::lock_guard lock(mutex_);
            lines_ += std::string(line) + "\n";
        };
        process_ = std::make_unique<vehicle_sil::process::Process>(executable, args, std::move(processOptions));
    }

    vehicle_sil::process::Process& process() { return *process_; }

    /// What it wrote so far.
    std::string lines()
    {
        const std::lock_guard lock(mutex_);
        return lines_;
    }

    /// Everything it wrote, after its end.
    std::string all_lines()
    {
        process_->finish_output(10s);
        return lines();
    }

private:
    std::mutex mutex_;
    std::string lines_;
    std::unique_ptr<vehicle_sil::process::Process> process_;
};

/// Waits until `bridge` has printed `part` after position `from` of its output: where it begins, or
/// nullopt once the bridge has ended or `deadline` has passed.
std::optional<std::size_t> wait_for_text(StoppableBridge& bridge, const std::string& part, std::chrono::steady_clock::time_point deadline,
                                         std::size_t from = 0)
{
    for (;;)
    {
        const std::string text = bridge.lines();
        if (const auto at = text.find(part, from); at != std::string::npos)
        {
            return at;
        }
        if (bridge.process().poll() || std::chrono::steady_clock::now() >= deadline)
        {
            return std::nullopt;
        }
        std::this_thread::sleep_for(10ms);
    }
}

/// " peers=<pid>" where the device marks name their processes (Linux), else nothing.
std::string peers_key(long pid)
{
#ifdef __linux__
    return " peers=" + std::to_string(pid);
#else
    (void)pid;
    return {};
#endif
}

long this_process_id()
{
#ifdef _WIN32
    return static_cast<long>(GetCurrentProcessId());
#else
    return static_cast<long>(::getpid());
#endif
}

/// Bridges on the channels of Virtual CAN, which are one bus. With the default scope of the fake
/// driver (this process's tests run at the same time as others on virtual:1), two bridges do not
/// find each other. With one scope, a bridge on virtual:2 finds the one on virtual:1 at its start,
/// the first finds the second while it runs and warns, both run on, --list-targets --json says
/// both virtual channels are in use by 2 bridges and the physical ones by none, and once the first
/// ends the second's shared is 0 again.
int run_device_shared(const Options& options)
{
    RegistryProcess registry(options.registry, options.workDir);
    log("registry listening on " + registry.uri());
    const auto deadline = std::chrono::steady_clock::now() + options.timeout;
    const auto args = [&registry](const std::string& participant, const std::string& channel) {
        return std::vector<std::string>{"--registry-uri", registry.uri(), "--name", participant, "--network",
                                        "XL_IT_CAN",      "--xl-target",  "virtual",      "--xl-channel",  channel};
    };
    bool ok = true;
    {
        StoppableBridge a(options.bridge, args("DefaultScopeA", "1"));
        ok = expect(wait_for_text(a, "Ctrl+C to stop", deadline).has_value(), "the first bridge started") && ok;
        StoppableBridge b(options.bridge, args("DefaultScopeB", "1"));
        ok = expect(wait_for_text(b, "Ctrl+C to stop", deadline).has_value(), "the second bridge started") && ok;
        const std::string first = a.lines();
        const std::string second = b.lines();
        ok = expect(first.find(" marked=1 shared=0\n") != std::string::npos && second.find(" marked=1 shared=0\n") != std::string::npos &&
                        (first + second).find(" shared=1") == std::string::npos && (first + second).find("is also used") == std::string::npos,
                    "with the default scope the two bridges on virtual:1 do not find each other") && ok;
        log("default scope, first bridge:\n" + first + "second bridge:\n" + second);
        a.process().kill_tree();
        b.process().kill_tree();
    }

    const ScopedEnv scope("VEHICLE_SIL_FAKE_DEVICE_SCOPE", "device-shared-" + std::to_string(this_process_id()));
    StoppableBridge first(options.bridge, args("FirstBridge", "1"));
    ok = expect(wait_for_text(first, "Ctrl+C to stop", deadline).has_value(), "the first bridge started") && ok;
    ok = expect(first.lines().find("[bridge] link bus=") != std::string::npos && first.lines().find(" marked=1 shared=0\n") != std::string::npos,
                "the first bridge's first link line: marked=1 shared=0") && ok;
    StoppableBridge second(options.bridge, args("SecondBridge", "2"));
    ok = expect(wait_for_text(second, "Ctrl+C to stop", deadline).has_value(), "the second bridge started") && ok;
    ok = expect(second.lines().find(" marked=1 shared=1" + peers_key(first.process().id()) + "\n") != std::string::npos,
                "the bridge on virtual:2 finds the one on virtual:1 at its start: shared=1" + peers_key(first.process().id())) && ok;
    ok = expect(wait_for_text(first, " marked=1 shared=1" + peers_key(second.process().id()) + "\n", deadline).has_value(),
                "the first bridge finds the second while it runs: shared=1" + peers_key(second.process().id())) && ok;
#ifdef __linux__
    const std::string who = " (process " + std::to_string(second.process().id()) + ")";
#else
    const std::string who;
#endif
    ok = expect(wait_for_text(first, "warning: XL 'Virtual Channel 1' (Vector Virtual CAN device hwType=100 hwIndex=0) is also used by "
                                     "another vehicle-sil bridge" + who + ": ", deadline)
                    .has_value(),
                "the first bridge warns") && ok;

    vehicle_sil::process::CaptureOptions capture;
    capture.timeout = options.timeout;
    auto listed = vehicle_sil::process::run_captured(options.bridge, {"--list-targets", "--json"}, capture);
    std::erase(listed.standard_output, '\r');
    const std::string& json = listed.standard_output;
    log("list:\n" + json);
    ok = expect(listed.exit_code == 0 && count(json, "      \"in_use\": true,\n") == 2 && count(json, "      \"in_use_count\": 2,\n") == 2 &&
                    json.find("      \"in_use\": false,\n", json.find("\"value\": \"physical:1\"")) != std::string::npos,
                "--list-targets --json: both virtual channels on hwIndex=0 in use by 2 bridges, physical by none") && ok;

    ok = expect(!first.process().poll() && !second.process().poll(), "both bridges run on") && ok;
    first.process().kill_tree();
    const auto shared = second.lines().find(" marked=1 shared=1");
    ok = expect(shared != std::string::npos && wait_for_text(second, " marked=1 shared=0\n", deadline, shared).has_value(),
                "once the first bridge has ended, the second's shared is 0 again") && ok;
    second.process().kill_tree();
    log("first bridge:\n" + first.all_lines() + "second bridge:\n" + second.all_lines());

    // Interleaved 2 virtual devices (A1, B1, A2, B2) with identical names and serial=0:
    // bridges on A1 (virtual:1) and A2 (virtual:3) share device A, while B1 (virtual:2) and B2 (virtual:4)
    // remain completely independent (shared=0, in_use=false, in_use_count=0).
    {
        const ScopedEnv interleaved(
            "VEHICLE_SIL_FAKE_XL_CHANNELS",
            "Virtual Channel 1,1,1,1,0,0,0,Virtual CAN;"
            "Virtual Channel 1,1,1,1,1,0,0,Virtual CAN;"
            "Virtual Channel 1,1,1,1,0,1,0,Virtual CAN;"
            "Virtual Channel 1,1,1,1,1,1,0,Virtual CAN");
        StoppableBridge a1(options.bridge, args("BridgeA1", "1"));
        ok = expect(wait_for_text(a1, "Ctrl+C to stop", deadline).has_value(), "A1 started") && ok;
        StoppableBridge b1(options.bridge, args("BridgeB1", "2"));
        ok = expect(wait_for_text(b1, "Ctrl+C to stop", deadline).has_value(), "B1 started") && ok;
        ok = expect(b1.lines().find(" marked=1 shared=0\n") != std::string::npos &&
                        b1.lines().find("is also used") == std::string::npos,
                    "B1 on hwIndex=1 does not share with A1 on hwIndex=0") && ok;
        StoppableBridge a2(options.bridge, args("BridgeA2", "3"));
        ok = expect(wait_for_text(a2, "Ctrl+C to stop", deadline).has_value(), "A2 started") && ok;
        ok = expect(a2.lines().find(" marked=1 shared=1" + peers_key(a1.process().id()) + "\n") != std::string::npos,
                    "A2 on hwIndex=0 finds A1 (and not B1)") && ok;

        auto listed2 = vehicle_sil::process::run_captured(options.bridge, {"--list-targets", "--json"}, capture);
        std::erase(listed2.standard_output, '\r');
        const std::string& json2 = listed2.standard_output;
        log("interleaved list:\n" + json2);
        const auto posV1 = json2.find("\"value\": \"virtual:1\"");
        const auto posV2 = json2.find("\"value\": \"virtual:2\"");
        const auto posV3 = json2.find("\"value\": \"virtual:3\"");
        const auto posV4 = json2.find("\"value\": \"virtual:4\"");
        ok = expect(listed2.exit_code == 0 && posV1 != std::string::npos && posV2 != std::string::npos &&
                        posV3 != std::string::npos && posV4 != std::string::npos &&
                        json2.substr(posV1, posV2 - posV1).find("\"in_use_count\": 2,") != std::string::npos &&
                        json2.substr(posV2, posV3 - posV2).find("\"in_use_count\": 1,") != std::string::npos &&
                        json2.substr(posV3, posV4 - posV3).find("\"in_use_count\": 2,") != std::string::npos &&
                        json2.substr(posV4).find("\"in_use_count\": 1,") != std::string::npos,
                    "interleaved list counts A(v1,v3)=2 and B(v2,v4)=1 independently") && ok;
        a1.process().kill_tree();
        a2.process().kill_tree();
        b1.process().kill_tree();
    }
    if (!ok)
    {
        dump_log(registry.log_file());
    }
    return ok ? 0 : 1;
}

int run_expect_xl(const Options& options)
{
    const ScopedEnv interleaved(
        "VEHICLE_SIL_FAKE_XL_CHANNELS",
        "Virtual Channel 1,1,1,1,0,0,0,Virtual CAN;"
        "Virtual Channel 1,1,1,1,1,0,0,Virtual CAN;"
        "Virtual Channel 1,1,1,1,0,1,0,Virtual CAN;"
        "Virtual Channel 1,1,1,1,1,1,0,Virtual CAN");
    int result = 0;
    // 1. Channel swap mismatch (virtual:1 expecting B1): exit 3 BEFORE opening port.
    result |= run_single(options,
                         {"--registry-uri", "silkit://127.0.0.1:1", "--network", "XL_IT_CAN", "--xl-target", "virtual",
                          "--xl-channel", "1", "--expect-xl", "1,1,0,0"},
                         cli::kExitSetupFailed, {"refusing to open the port", "re-select"}, {"XL port open"});
    // 2. Same device, only hwChannel changed (virtual:1 expecting A2): exit 3 BEFORE opening port.
    result |= run_single(options,
                         {"--registry-uri", "silkit://127.0.0.1:1", "--network", "XL_IT_CAN", "--xl-target", "virtual",
                          "--xl-channel", "1", "--expect-xl", "1,0,0,1"},
                         cli::kExitSetupFailed, {"not expected", "refusing to open the port"}, {"XL port open"});
    // 3. Missing channel with --expect-xl: exit 3 BEFORE opening port.
    result |= run_single(options,
                         {"--registry-uri", "silkit://127.0.0.1:1", "--network", "XL_IT_CAN", "--xl-target", "virtual",
                          "--xl-channel", "5", "--expect-xl", "1,2,0,0"},
                         cli::kExitSetupFailed, {"no virtual CAN channel 5", "re-select"}, {"XL port open"});
    // 4. Exact match with serial=0: opens port and reaches ready state.
    {
        RegistryProcess registry(options.registry, options.workDir);
        const auto deadline = std::chrono::steady_clock::now() + options.timeout;
        StoppableBridge bridge(options.bridge,
                               {"--registry-uri", registry.uri(), "--name", "ExpectOk", "--network", "XL_IT_CAN",
                                "--xl-target", "virtual", "--xl-channel", "3", "--expect-xl", "1,0,0,1"});
        const bool ok = expect(wait_for_text(bridge, "Ctrl+C to stop", deadline).has_value(),
                               "matching --expect-xl with serial=0 opens port and starts");
        bridge.process().kill_tree();
        if (!ok)
        {
            log("bridge output:\n" + bridge.all_lines());
            result |= 1;
        }
    }
    // 5. Duplicate 4-tuple among selectable channels: ambiguous, exit 3 BEFORE opening port.
    {
        const ScopedEnv dup(
            "VEHICLE_SIL_FAKE_XL_CHANNELS",
            "Virtual Channel 1,1,1,1,0,0,0,Virtual CAN;"
            "Virtual Channel 1,1,1,1,0,0,0,Virtual CAN");
        result |= run_single(options,
                             {"--registry-uri", "silkit://127.0.0.1:1", "--network", "XL_IT_CAN", "--xl-target",
                              "virtual", "--xl-channel", "1", "--expect-xl", "1,0,0,0"},
                             cli::kExitSetupFailed, {"ambiguous", "refusing to open the port"}, {"XL port open"});
    }
    return result;
}

/// The statistics lines the bridge printed while it ran (before "stopping"), without the tag.
std::vector<std::string> running_statistics(const std::string& raw)
{
    std::string text = raw;
    std::erase(text, '\r');
    std::vector<std::string> lines;
    std::size_t at = 0;
    while (at < text.size())
    {
        const auto end = std::min(text.find('\n', at), text.size());
        const std::string line = text.substr(at, end - at);
        at = end + 1;
        if (line == "[bridge] stopping")
        {
            break;
        }
        if (line.starts_with("[bridge] stats "))
        {
            lines.push_back(line.substr(std::string("[bridge] ").size()));
        }
    }
    return lines;
}

int run_no_answers(const Options& options)
{
    RegistryProcess registry(options.registry, options.workDir);
    log("registry listening on " + registry.uri());
    const auto deadline = std::chrono::steady_clock::now() + options.timeout;
    StoppableBridge bridge(options.bridge, {"--registry-uri", registry.uri(), "--name", "VectorXlBridge", "--network",
                                            "XL_IT_CAN", "--xl-target", "virtual", "--xl-channel", "1", "--stats-every-ms", "100"});
    const fs::path peerLog = options.workDir / "peer.log";
    ChildProcess peer(options.peer,
                      {"--registry-uri", registry.uri(), "--network", "XL_IT_CAN", "--bridge", "VectorXlBridge", "--answers", "none",
                       "--timeout-ms", std::to_string(std::max<std::chrono::milliseconds>(options.timeout - 15s, 5s).count())},
                      peerLog);
    const auto peerCode = wait_or_kill(peer, deadline);
    const auto sent = stat(read_file(peerLog), "sent");
    // The line with every frame the peer sent going out: printed once the count changed.
    std::string complete;
    while (sent && std::chrono::steady_clock::now() < deadline && !bridge.process().poll())
    {
        const auto lines = running_statistics(bridge.lines());
        if (!lines.empty() && stat(lines.back(), "silkit_to_ext") == sent)
        {
            complete = lines.back();
            break;
        }
        std::this_thread::sleep_for(20ms);
    }
    bridge.process().kill_tree();
    const std::string text = bridge.all_lines();
    const auto lines = running_statistics(text);

    bool ok = expect(peerCode == 0, "peer exit code " + exit_code_text(peerCode) + ", expected 0 (no frame came back)");
    ok = expect(sent.has_value() && *sent > 0, "peer sent " + (sent ? std::to_string(*sent) : std::string("?")) + " frames") && ok;
    ok = expect(!complete.empty(), "bridge printed a statistics line with silkit_to_ext == sent while running") && ok;
    ok = expect(stat(complete, "ext_to_silkit") == std::optional<unsigned long long>(0), "that line has ext_to_silkit=0") && ok;
    // The link line: first, before the start line, then only where the value changed (the fake bus stays error active).
    const auto firstLink = text.find("link bus=");
    ok = expect(firstLink != std::string::npos && firstLink < text.find("Ctrl+C to stop"),
                "the link line comes before the start line") && ok;
    ok = expect(text.find("link bus=", firstLink + 1) == std::string::npos || text.find("link bus=active") != std::string::npos,
                "the later link lines are about a changed value (active)") && ok;
    ok = expect(text.find("link bus=active", text.find("link bus=active") + 1) == std::string::npos,
                "the link line with the same value is printed once") && ok;
    std::string keys = "stats";
    for (const char* key : {"silkit_to_ext", "ext_to_silkit", "ext_from_devices", "own_tx_dropped", "error_frames", "overruns", "silkit_rejected",
                            "ext_rejected", "ext_queue_full", "ext_tx_failures", "silkit_tx_failures", "ext_tx_dropped", "ext_tx_unsent"})
    {
        keys += std::string(" ") + key + "=";
    }
    for (std::size_t i = 0; i < lines.size(); ++i)
    {
        ok = expect(i == 0 || lines[i] != lines[i - 1], "statistics line " + std::to_string(i + 1) + " differs from the one before") && ok;
        ok = expect(std::regex_replace(lines[i], std::regex("=[0-9]+"), "=") == keys, "'" + lines[i] + "' has every key in order") && ok;
    }
    if (!ok)
    {
        dump_log(registry.log_file());
    }
    log("bridge output:\n" + text);
    dump_log(peerLog);
    return ok ? 0 : 1;
}

int run_stop_request(const Options& options)
{
#ifdef _WIN32
    if (GetConsoleWindow() == nullptr && GetConsoleCP() == 0)
    {
        throw Skip("no console to send Ctrl+Break through");
    }
#endif
    RegistryProcess registry(options.registry, options.workDir);
    log("registry listening on " + registry.uri());
    const auto deadline = std::chrono::steady_clock::now() + options.timeout;
    StoppableBridge bridge(options.bridge, {"--registry-uri", registry.uri(), "--name", "VectorXlBridge", "--network",
                                            "XL_IT_CAN", "--xl-target", "virtual", "--xl-channel", "1"});
    // The bridge says "Ctrl+C to stop" once its stop handlers are in place.
    while (bridge.lines().find("Ctrl+C to stop") == std::string::npos)
    {
        if (bridge.process().poll() || std::chrono::steady_clock::now() >= deadline)
        {
            const std::string text = bridge.all_lines();
            dump_log(registry.log_file());
            throw std::runtime_error("the bridge did not get ready to bridge:\n" + text);
        }
        std::this_thread::sleep_for(10ms);
    }
    if (!bridge.process().request_stop())
    {
        throw std::runtime_error("the stop request could not be sent");
    }
    const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - std::chrono::steady_clock::now());
    const auto status = bridge.process().wait_for(std::max(remaining, std::chrono::milliseconds::zero()));
    const std::string text = bridge.all_lines();
    bool ok = expect(status && status->code == cli::kExitOk && !status->signal,
                     "bridge exit code " + (status ? std::to_string(status->code) : std::string("none (still running)")) +
                         ", expected 0");
    const auto stopping = text.find("stopping\n");
    const auto stats = text.find("stats silkit_to_ext=");
    const auto stopped = text.find("stopped\n");
    ok = expect(count(text, "stats silkit_to_ext=") == 1, "bridge printed one statistics line") && ok;
    ok = expect(stopping != std::string::npos && stats != std::string::npos && stopped != std::string::npos &&
                    stopping < stats && stats < stopped,
                "bridge printed 'stopping', the statistics and 'stopped', in this order") &&
         ok;
    // Nothing was bridged: every counter of the statistics line is 0.
    for (const char* key : {"silkit_to_ext", "ext_to_silkit", "ext_from_devices", "own_tx_dropped", "error_frames", "overruns", "silkit_rejected",
                            "ext_rejected", "ext_queue_full", "ext_tx_failures", "silkit_tx_failures", "ext_tx_dropped", "ext_tx_unsent"})
    {
        ok = expect(stat(text, key) == std::optional<unsigned long long>(0), std::string("bridge ") + key + " == 0") && ok;
    }
    ok = expect(text.find("FAIL") == std::string::npos, "bridge reported no failure") && ok;
    if (!ok)
    {
        dump_log(registry.log_file());
    }
    log("bridge output:\n" + text);
    return ok ? 0 : 1;
}

} // namespace

int main(int argc, char** argv)
{
    try
    {
        vehicle_sil::test::check_timeout_scale();
        const Options options = parse(argc, argv);
        fs::create_directories(options.workDir);
        log("scenario " + options.scenario + ", logs in " + options.workDir.string());
        int result = 1;
        if (options.scenario == "echo-roundtrip")
        {
            result = run_echo(options, false);
        }
        else if (options.scenario == "echo-roundtrip-physical")
        {
            result = run_echo(options, true);
        }
        else if (options.scenario == "list-channels")
        {
            result = run_single(options, {"--list-targets"}, cli::kExitOk,
                                {"virtual CAN channels (--xl-target virtual):", "--xl-channel 1  Virtual Channel 1",
                                 "--xl-channel 2  Virtual Channel 2", "physical CAN channels (--xl-target physical):",
                                 "--xl-channel 1  Test CAN Device Channel 1", "--xl-channel 2  Test CAN Device Channel 2"},
                                {"Test CAN Device Channel 3"});
        }
        else if (options.scenario == "bad-channel")
        {
            result = run_single(options,
                                {"--registry-uri", "silkit://127.0.0.1:1", "--network", "XL_IT_CAN", "--xl-target", "physical", "--xl-channel", "3"}, cli::kExitSetupFailed,
                                {"no physical CAN channel 3; available: 1=\"Test CAN Device Channel 1\" 2=\"Test CAN Device Channel 2\""}, {});
        }
        else if (options.scenario == "bad-usage")
        {
            result = run_single(options, {"--registry-uri", "silkit://127.0.0.1:1", "--network", "XL_IT_CAN", "--xl-target", "cancase", "--xl-channel", "1"},
                                cli::kExitUsage,
                                {"error: --xl-target must be 'virtual' or 'physical', got: cancase",
                                 "Run 'vehicle_sil_vector_xl_bridge --help' for the options."},
                                {"usage:", "--bitrate"});
        }
        else if (options.scenario == "no-registry")
        {
            const std::string nowhere = "silkit://127.0.0.1:1";
            result = run_single(options, {"--registry-uri", nowhere, "--network", "XL_IT_CAN", "--xl-target", "virtual", "--xl-channel", "1"},
                                cli::kExitSetupFailed,
                                {"[bridge] FAIL setup: cannot connect to the SIL Kit registry at " + nowhere + " (",
                                 "). Start the registry first ('sil-kit-registry --listen-uri " + nowhere +
                                     "'), or give the address it listens at with --registry-uri."},
                                {});
        }
        else if (options.scenario == "list-channels-json")
        {
            result = run_json(options, {"--list-targets", "--json"}, cli::kExitOk,
                              {"  \"tool\": \"vehicle_sil_vector_xl_bridge\",\n",
                               "      \"value\": \"virtual:1\",\n      \"label\": \"Virtual Channel 1\",\n",
                               "      \"value\": \"virtual:2\",\n", "      \"value\": \"physical:1\",\n",
                               "      \"value\": \"physical:2\",\n", "        \"transceiver\": \"Virtual CAN\"\n",
                               "  \"error\": null\n}\n"});
            const ScopedEnv fail("VEHICLE_SIL_FAKE_XL_FAIL_OPEN", "1");
            result |= run_json(options, {"--list-targets", "--json"}, cli::kExitSetupFailed,
                               {"  \"targets\": [],\n", "    \"code\": \"driver-missing\",\n",
                                "    \"message\": \"cannot open the Vector XL driver: "},
                               {"[bridge] FAIL setup: cannot open the Vector XL driver: "});
        }
        else if (options.scenario == "no-driver")
        {
            const ScopedEnv fail("VEHICLE_SIL_FAKE_XL_FAIL_OPEN", "1");
            result = run_single(options, {"--list-targets"}, cli::kExitSetupFailed, {"cannot open the Vector XL driver"}, {});
        }
        else if (options.scenario == "describe")
        {
            const ScopedEnv fail("VEHICLE_SIL_FAKE_XL_FAIL_OPEN", "1");
            result = run_single(options,
                                {"--describe", "--name", "XlBridge", "--network", "VehicleCAN", "--xl-target", "physical",
                                 "--xl-channel", "2"},
                                cli::kExitOk,
                                {"\"vehicle_sil_ecu\": 1,", "\"name\": \"XlBridge\",", "\"step_ns\": null,",
                                 "\"name\": \"VehicleCAN\",", "\"kind\": \"can\",", "\"use\": \"raw\","},
                                {"[bridge]", "cannot open"});
            result |= run_single(options, {"--describe", "--network", "VehicleCAN", "--xl-target", "physical"}, cli::kExitUsage,
                                 {"missing --xl-channel"}, {"\"vehicle_sil_ecu\""});
            result |= run_single(options, {"--describe", "--xl-target", "physical", "--xl-channel", "2"}, cli::kExitUsage,
                                 {"missing --network: name the SIL Kit CAN network to bridge"}, {"\"vehicle_sil_ecu\""});
        }
        else if (options.scenario == "device-lost")
        {
            result = run_device_lost(options);
        }
        else if (options.scenario == "stop-request")
        {
            result = run_stop_request(options);
        }
        else if (options.scenario == "device-shared")
        {
            result = run_device_shared(options);
        }
        else if (options.scenario == "expect-xl")
        {
            result = run_expect_xl(options);
        }
        else if (options.scenario == "no-answers")
        {
            result = run_no_answers(options);
        }
        else
        {
            throw std::invalid_argument("unknown scenario " + options.scenario);
        }
        log(result == 0 ? "PASS" : "FAIL");
        return result;
    }
    catch (const Skip& e)
    {
        log(std::string("SKIP: ") + e.what());
        return 77;
    }
    catch (const std::exception& e)
    {
        log(std::string("FAIL: ") + e.what());
        return 1;
    }
}
