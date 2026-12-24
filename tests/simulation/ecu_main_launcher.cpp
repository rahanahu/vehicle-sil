// SPDX-License-Identifier: MIT
//
// ECU executables made with ecu_main() (examples/ecu_main: Engine and Dashboard), run as
// processes:
//
//   describe  --describe writes the JSON that docs/ecu-executable.md shows (the block after the
//             line "<!-- vehicle_sil_engine_ecu --describe -->"), byte for byte (also on Windows:
//             no "\r") but for the version in "vehicle_sil"; --name renames
//   local     --local --run-for-ms runs one ECU alone (the dashboard receives nothing)
//   silkit    a sil-kit-registry, vehicle_sil_sim_controller and both ECUs with --registry-uri:
//             the dashboard shows the engine's speed; every process exits 0
//   j1939_node  two engines with --registry-uri, the second with --name Engine2 and --j1939-node:
//             its node is at 0x01 and the first one's at 0x00 (their monitoring outputs, read by
//             a hub on the controller's participant); every process exits 0
//   usage     without arguments: the usage and exit code 4; on Windows also a --map-network and a
//             --j1939-node that are not ASCII: exit code 4
//   signal    a stop request (POSIX SIGTERM, Windows Ctrl+Break) to an ECU with --registry-uri:
//             before the start it ends at once; while the simulation runs it stops the simulation
//             in order (the controller of this test sees it shut down) and ends; exit code 130
#include "launcher_support.hpp"
#include "test_timeout_scale.hpp"

#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/process/process.hpp"

#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <exception>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <memory>
#include <string>
#include <thread>
#include <variant>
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

namespace fs = std::filesystem;
using namespace std::chrono_literals;
using namespace vehicle_sil::test;

namespace {

struct Options
{
    fs::path registry;
    fs::path controller;
    fs::path engine;
    fs::path dashboard;
    fs::path docs;
    fs::path work_dir;
    std::string scenario;
    std::chrono::milliseconds timeout{120000};
};

Options parse(int argc, char** argv)
{
    const vehicle_sil::cli::Args args(argc, argv);
    Options o;
    o.registry = args.required("registry");
    o.controller = args.required("controller");
    o.engine = args.required("engine");
    o.dashboard = args.required("dashboard");
    o.docs = args.required("docs");
    o.work_dir = args.required("work-dir");
    o.scenario = args.required("scenario");
    // An upper bound of waiting: scaled by VEHICLE_SIL_TEST_TIMEOUT_SCALE.
    o.timeout = vehicle_sil::test::scaled_timeout(args.millis("timeout-ms", o.timeout));
    return o;
}

/// The scenario cannot run on this machine: main() exits with 77 (CTest's SKIP_RETURN_CODE).
struct Skip : std::runtime_error
{
    using std::runtime_error::runtime_error;
};

void require(bool condition, const std::string& what)
{
    if (!condition)
    {
        throw std::runtime_error(what);
    }
}

bool contains(const std::string& text, const std::string& part) { return text.find(part) != std::string::npos; }

/// `text` without '\r': what the ECUs print in text mode has "\r\n" on Windows, and so may a
/// checked-out Markdown file.
std::string lf(std::string text)
{
    std::erase(text, '\r');
    return text;
}

/// Runs `exe args` to its end; returns its exit code and what it wrote (stdout and stderr).
std::pair<int, std::string> run(const Options& o, const fs::path& exe, const std::vector<std::string>& args,
                                const std::string& log_name)
{
    const fs::path log_file = o.work_dir / (log_name + ".log");
    ChildProcess process(exe, args, log_file);
    const auto code = wait_or_kill(process, std::chrono::steady_clock::now() + o.timeout);
    require(code.has_value(), log_name + " did not exit in time");
    return {*code, read_file(log_file)};
}

/// The fenced block after the line `marker` in the Markdown file `path`, without the fences.
std::string block_after(const fs::path& path, const std::string& marker)
{
    const std::string text = lf(read_file(path));
    const auto at = text.find(marker + "\n");
    require(at != std::string::npos, path.string() + " has no line " + marker);
    const auto open = text.find('\n', text.find("```", at)) + 1;
    const auto close = text.find("\n```", open);
    require(close != std::string::npos, path.string() + ": the block after " + marker + " does not end");
    return text.substr(open, close - open + 1);
}

/// `json` with the value of its "vehicle_sil" key (the project's version) replaced by
/// "<version>": the documented example does not change with every version.
std::string without_version(const std::string& json)
{
    const std::string key = "\n  \"vehicle_sil\": \"";
    const auto at = json.find(key);
    require(at != std::string::npos, "no \"vehicle_sil\" key in:\n" + json);
    const auto from = at + key.size();
    const auto to = json.find("\",\n", from);
    require(to != std::string::npos, "the \"vehicle_sil\" line does not end in:\n" + json);
    return json.substr(0, from) + "<version>" + json.substr(to);
}

void describe(const Options& o)
{
    const auto [code, written] = run(o, o.engine, {"--describe"}, "engine-describe");
    require(code == 0, "engine --describe exited " + std::to_string(code) + ":\n" + written);
    // Byte for byte, except the version (also no "\r" on Windows).
    const std::string out = without_version(written);
    const std::string documented = without_version(block_after(o.docs, "<!-- vehicle_sil_engine_ecu --describe -->"));
    if (out != documented)
    {
        throw std::runtime_error("engine --describe differs from " + o.docs.string() + "\n--- written ---\n" + out +
                                 "--- documented ---\n" + documented);
    }
    log("CHECK engine --describe is the documented JSON -> ok");

    const auto [renamedCode, renamed] = run(o, o.dashboard, {"--describe", "--name", "Dashboard2"}, "dashboard-describe");
    require(renamedCode == 0, "dashboard --describe --name exited " + std::to_string(renamedCode) + ":\n" + renamed);
    require(renamed.rfind("{\n  \"vehicle_sil_ecu\": 1,\n", 0) == 0 &&
                contains(renamed, "\n  \"name\": \"Dashboard2\",\n  \"step_ns\": 5000000,\n"),
            "dashboard --describe --name Dashboard2 wrote:\n" + renamed);
    require(contains(renamed, "\"name\": \"dashboard.engine_speed\""), "the dashboard's variable is missing:\n" + renamed);
    require(contains(renamed, "\"sample_period_ns\": 5000000"), "the dashboard's sample_period_ns is missing:\n" + renamed);
    require(contains(renamed, "\"initial-inputs\""), "dashboard --describe announces initial-inputs:\n" + renamed);
    log("CHECK dashboard --describe --name Dashboard2 -> ok");

    const auto [noCtrlCode, noCtrl] = run(o, o.engine, {"--describe", "--no-control"}, "engine-describe-no-control");
    require(noCtrlCode == 0, "engine --describe --no-control exited " + std::to_string(noCtrlCode) + ":\n" + noCtrl);
    require(contains(noCtrl, "  \"control\": null,\n") && !contains(noCtrl, "\"initial-inputs\""),
            "engine --describe --no-control omits initial-inputs:\n" + noCtrl);
    log("CHECK engine --describe --no-control omits initial-inputs -> ok");
}

void local(const Options& o)
{
    const auto [code, printed] = run(o, o.dashboard, {"--local", "--run-for-ms", "1000"}, "dashboard-local");
    const std::string out = lf(printed);
    require(code == 0, "dashboard --local exited " + std::to_string(code) + ":\n" + out);
    require(out == "t=0 ms engine speed 0 rpm (0 messages)\nt=500 ms engine speed 0 rpm (0 messages)\n",
            "dashboard --local wrote:\n" + out);
    const auto [engineCode, engineOut] = run(o, o.engine, {"--local", "--run-for-ms", "1000"}, "engine-local");
    require(engineCode == 0 && engineOut.empty(), "engine --local exited " + std::to_string(engineCode) + ":\n" + engineOut);
    log("CHECK both ECUs run alone with --local -> ok");
}

void silkit(const Options& o)
{
    RegistryProcess registry(o.registry, o.work_dir);
    const std::string& uri = registry.uri();
    const auto deadline = std::chrono::steady_clock::now() + o.timeout;
    ChildProcess controller(o.controller,
                            {"--registry-uri", uri, "--required", "Engine,Dashboard", "--stop-at-ms", "1000", "--timeout-ms",
                             std::to_string(o.timeout.count())},
                            o.work_dir / "controller.log");
    ChildProcess engine(o.engine, {"--registry-uri", uri}, o.work_dir / "engine.log");
    ChildProcess dashboard(o.dashboard, {"--registry-uri", uri}, o.work_dir / "dashboard.log");
    const auto controllerCode = wait_or_kill(controller, deadline);
    const auto engineCode = wait_or_kill(engine, deadline);
    const auto dashboardCode = wait_or_kill(dashboard, deadline);
    if (controllerCode != 0 || engineCode != 0 || dashboardCode != 0)
    {
        dump_log(o.work_dir / "controller.log");
        dump_log(o.work_dir / "engine.log");
        dump_log(o.work_dir / "dashboard.log");
        throw std::runtime_error("exit codes: controller " + exit_code_text(controllerCode) + ", engine " +
                                 exit_code_text(engineCode) + ", dashboard " + exit_code_text(dashboardCode));
    }
    // SIL Kit may log to the console; the engine itself writes nothing, and no error line.
    const std::string engineOut = read_file(o.work_dir / "engine.log");
    require(!contains(engineOut, "error"), "the engine wrote:\n" + engineOut);
    // Every 100 ms from 0 the engine sends its speed, which reaches 1200 rpm at 20 % throttle; the
    // dashboard prints at 0 and 500 ms what it received in the steps before. Its step at 1000 ms
    // races with the controller's stop at 1000 ms, so that line may be missing.
    const std::string shown = lf(read_file(o.work_dir / "dashboard.log"));
    const std::string first = "t=0 ms engine speed 0 rpm (0 messages)\n"
                              "t=500 ms engine speed 1200 rpm (5 messages)\n";
    require(shown == first || shown == first + "t=1000 ms engine speed 1200 rpm (10 messages)\n",
            "the dashboard showed:\n" + shown);
    log("CHECK the dashboard shows the engine's speed over SIL Kit -> ok");
}

/// The integer value of the variable `name` in the last sample of `participant` that `hub` got.
std::int64_t latest_integer(const vehicle_sil::control::Hub& hub, const std::string& participant, const std::string& name)
{
    const auto snapshot = hub.latest(participant);
    require(snapshot != nullptr, "the hub has no sample of " + participant);
    for (const auto& peer : hub.peers())
    {
        if (peer.participant != participant)
        {
            continue;
        }
        for (std::size_t i = 0; i < peer.schema.size() && i < snapshot->values.size(); ++i)
        {
            if (peer.schema[i].name == name)
            {
                const auto* value = std::get_if<std::int64_t>(&snapshot->values[i]);
                require(value != nullptr, participant + ": " + name + " is not an integer");
                return *value;
            }
        }
    }
    throw std::runtime_error(participant + " has no variable " + name);
}

void j1939_node(const Options& o)
{
    RegistryProcess registry(o.registry, o.work_dir);
    const std::string& uri = registry.uri();
    vehicle_sil::SimulationControllerOptions c;
    c.registry_uri = uri;
    c.required_participants = {"Engine", "Engine2"};
    c.stop_at = 1000ms;
    c.time_control = vehicle_sil::TimeControlOptions{};
    vehicle_sil::SimulationController controller(std::move(c));
    vehicle_sil::control::Hub hub;
    vehicle_sil::control_silkit::HubTransport transport(hub, controller.runtime());
    const auto deadline = std::chrono::steady_clock::now() + o.timeout;
    // The same executable twice: without --j1939-node, both nodes would ask for 0x00 with one NAME.
    ChildProcess engine(o.engine, {"--registry-uri", uri}, o.work_dir / "engine.log");
    ChildProcess engine2(o.engine,
                         {"--registry-uri", uri, "--name", "Engine2", "--j1939-node", "J1939_CAN=address:0x01,identity_number:2"},
                         o.work_dir / "engine2.log");
    controller.start(o.timeout);
    const auto end = controller.wait_until_finished(o.timeout);
    const auto engineCode = wait_or_kill(engine, deadline);
    const auto engine2Code = wait_or_kill(engine2, deadline);
    if (end != SilKit::Services::Orchestration::ParticipantState::Shutdown || engineCode != 0 || engine2Code != 0)
    {
        dump_log(o.work_dir / "engine.log");
        dump_log(o.work_dir / "engine2.log");
        throw std::runtime_error("the simulation did not shut down in order, or exit codes: engine " +
                                 exit_code_text(engineCode) + ", engine2 " + exit_code_text(engine2Code));
    }
    const std::string variable = "j1939.J1939_CAN.node0.address";
    const auto first = latest_integer(hub, "Engine", variable);
    const auto second = latest_integer(hub, "Engine2", variable);
    require(first == 0 && second == 1,
            variable + ": Engine " + std::to_string(first) + ", Engine2 " + std::to_string(second) + " (expected 0 and 1)");
    log("CHECK --j1939-node puts the second engine's node at 0x01 -> ok");
}

fs::path write_command_file(const fs::path& path, std::vector<vehicle_sil::control::Write> writes)
{
    vehicle_sil::control::wire::CommandMessage message;
    message.session = 0;
    message.command.seq = 0;
    message.command.at = std::nullopt;
    message.command.late = vehicle_sil::control::LatePolicy::Reject;
    message.command.writes = std::move(writes);
    vehicle_sil::control::wire::Bytes bytes;
    require(vehicle_sil::control::wire::encode_command(message, bytes), "encode_command failed");
    std::ofstream out(path, std::ios::binary);
    out.write(reinterpret_cast<const char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
    require(out.good(), "could not write " + path.string());
    return path;
}

void initial_inputs(const Options& o)
{
    const fs::path throttle_file = write_command_file(o.work_dir / "throttle_100.bin", {{"engine.throttle", 100.0}});
    const fs::path disconnected_file = write_command_file(o.work_dir / "disconnected.bin", {{"ecu.connected", false}});
    const fs::path bad_type_file = write_command_file(o.work_dir / "bad_type.bin", {{"engine.throttle", true}});
    const fs::path corrupt_file = o.work_dir / "corrupt.bin";
    {
        std::ofstream out(corrupt_file, std::ios::binary);
        out << "not-vscw";
        require(out.good(), "could not write corrupt.bin");
    }
    const auto write_raw_file = [](const fs::path& path, const vehicle_sil::control::wire::Bytes& bytes) {
        std::ofstream out(path, std::ios::binary);
        out.write(reinterpret_cast<const char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
        require(out.good(), "could not write " + path.string());
        return path;
    };
    const auto encode_single = [](vehicle_sil::control::Write w) {
        vehicle_sil::control::wire::CommandMessage msg;
        msg.command.writes = {std::move(w)};
        vehicle_sil::control::wire::Bytes bytes;
        require(vehicle_sil::control::wire::encode_command(msg, bytes), "encode_command failed");
        return bytes;
    };
    const auto rev_next = static_cast<std::uint8_t>(vehicle_sil::control::wire::kRevision + 1);
    auto rev2_standalone_bytes = encode_single({"ecu.connected", true});
    rev2_standalone_bytes[7] = rev_next;
    auto rev2_true_false_bytes = rev2_standalone_bytes;
    {
        const auto second = encode_single({"ecu.connected", false});
        rev2_true_false_bytes.insert(rev2_true_false_bytes.end(), second.begin(), second.end());
    }
    auto rev2_false_true_bytes = encode_single({"ecu.connected", false});
    rev2_false_true_bytes[7] = rev_next;
    {
        const auto second = encode_single({"ecu.connected", true});
        rev2_false_true_bytes.insert(rev2_false_true_bytes.end(), second.begin(), second.end());
    }
    const fs::path rev2_standalone_file = write_raw_file(o.work_dir / "rev2_standalone.bin", rev2_standalone_bytes);
    const fs::path rev2_true_false_file = write_raw_file(o.work_dir / "rev2_true_false.bin", rev2_true_false_bytes);
    const fs::path rev2_false_true_file = write_raw_file(o.work_dir / "rev2_false_true.bin", rev2_false_true_bytes);

    const auto run_pair = [&](const std::string& tag, const std::optional<fs::path>& init_file) {
        const fs::path run_dir = o.work_dir / tag;
        fs::create_directories(run_dir);
        RegistryProcess registry(o.registry, run_dir);
        const std::string& uri = registry.uri();
        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = uri;
        c.required_participants = {"Engine", "Dashboard"};
        c.stop_at = 600ms;
        c.time_control = vehicle_sil::TimeControlOptions{};
        vehicle_sil::SimulationController controller(std::move(c));

        vehicle_sil::control::Hub hub;
        std::mutex mu;
        std::shared_ptr<const vehicle_sil::control::Snapshot> first_snapshot;
        hub.set_values_tap([&](const std::string& participant, const std::string&,
                               const std::shared_ptr<const vehicle_sil::control::Snapshot>& sample) {
            if (participant != "Engine")
            {
                return;
            }
            const std::lock_guard lock(mu);
            if (!first_snapshot)
            {
                first_snapshot = sample;
            }
        });
        vehicle_sil::control_silkit::HubTransport transport(hub, controller.runtime());
        controller.set_start_window([&](const vehicle_sil::StartWindow& window) {
            const auto report =
                transport.wait_for_hellos({"Engine"}, window.deadline(), [&window] { return window.cancelled(); });
            if (std::find(report.connected.begin(), report.connected.end(), "Engine") == report.connected.end())
            {
                throw std::runtime_error(tag + ": Engine control hub never became ready");
            }
        });

        const std::string start_timeout_ms = std::to_string(o.timeout.count());
        std::vector<std::string> engine_args{"--registry-uri", uri, "--start-timeout-ms", start_timeout_ms,
                                             "--sample-every-step"};
        if (init_file)
        {
            engine_args.push_back("--initial-inputs");
            engine_args.push_back(init_file->string());
        }
        const auto deadline = std::chrono::steady_clock::now() + o.timeout;
        ChildProcess engine(o.engine, engine_args, run_dir / "engine.log");
        ChildProcess dashboard(o.dashboard, {"--registry-uri", uri, "--start-timeout-ms", start_timeout_ms},
                               run_dir / "dashboard.log");
        controller.start(o.timeout);
        const auto end = controller.wait_until_finished(o.timeout);
        const auto engineCode = wait_or_kill(engine, deadline);
        const auto dashboardCode = wait_or_kill(dashboard, deadline);
        hub.set_values_tap({});
        if (end != SilKit::Services::Orchestration::ParticipantState::Shutdown || engineCode != 0 || dashboardCode != 0)
        {
            dump_log(run_dir / "engine.log");
            dump_log(run_dir / "dashboard.log");
            throw std::runtime_error(tag + ": shutdown failed or exit codes: engine " + exit_code_text(engineCode) +
                                     ", dashboard " + exit_code_text(dashboardCode));
        }
        std::optional<double> first_throttle;
        std::shared_ptr<const vehicle_sil::control::Snapshot> snap;
        {
            const std::lock_guard lock(mu);
            snap = first_snapshot;
        }
        require(snap != nullptr, tag + ": hub received no Engine sample");
        require(snap->time == vehicle_sil::SimTime{},
                tag + ": first Engine sample time expected 0 ns, got " +
                    std::to_string(snap->time.time_since_epoch().count()) + " ns");
        for (const auto& peer : hub.peers())
        {
            if (peer.participant != "Engine")
            {
                continue;
            }
            for (std::size_t i = 0; i < peer.schema.size() && i < snap->values.size(); ++i)
            {
                if (peer.schema[i].name == "engine.throttle")
                {
                    if (const auto* v = std::get_if<double>(&snap->values[i]))
                    {
                        first_throttle = *v;
                    }
                }
            }
        }
        return std::pair<std::optional<double>, std::string>{first_throttle, lf(read_file(run_dir / "dashboard.log"))};
    };

    // 1. With --initial-inputs engine.throttle=100: first sample is 100 and Dashboard receives 2050 rpm by 500 ms.
    const auto [initThrottle, initDash] = run_pair("with_init", throttle_file);
    require(initThrottle && *initThrottle == 100.0,
            "first Engine sample throttle expected 100.0, got " +
                (initThrottle ? std::to_string(*initThrottle) : std::string("none")));
    require(initDash == "t=0 ms engine speed 0 rpm (0 messages)\n"
                        "t=500 ms engine speed 2050 rpm (5 messages)\n",
            "with_init dashboard output:\n" + initDash);
    log("CHECK real child with --initial-inputs sees throttle=100 from step 0 -> ok");

    // 2. Next fresh child omitting --initial-inputs starts with default throttle=20 (1200 rpm at 500 ms).
    const auto [defaultThrottle, defaultDash] = run_pair("without_init", std::nullopt);
    require(defaultThrottle && *defaultThrottle == 20.0,
            "fresh Engine sample throttle expected 20.0, got " +
                (defaultThrottle ? std::to_string(*defaultThrottle) : std::string("none")));
    require(defaultDash == "t=0 ms engine speed 0 rpm (0 messages)\n"
                           "t=500 ms engine speed 1200 rpm (5 messages)\n",
            "without_init dashboard output:\n" + defaultDash);
    log("CHECK fresh child omitting --initial-inputs uses default throttle=20 -> ok");

    // 3. With --initial-inputs ecu.connected=false: Dashboard receives 0 messages.
    const auto [discThrottle, discDash] = run_pair("disconnected", disconnected_file);
    require(discThrottle.has_value(), "disconnected Engine still reports control samples");
    require(discDash == "t=0 ms engine speed 0 rpm (0 messages)\n"
                        "t=500 ms engine speed 0 rpm (0 messages)\n",
            "disconnected dashboard output:\n" + discDash);
    log("CHECK real child with --initial-inputs ecu.connected=false blocks initial TX -> ok");

    // 4. Child failure exit codes (3 for missing/corrupt/invalid/future-revision file, 4 for bad CLI combinations).
    {
        const fs::path fail_dir = o.work_dir / "failures";
        fs::create_directories(fail_dir);
        RegistryProcess registry(o.registry, fail_dir);
        const std::string& uri = registry.uri();
        vehicle_sil::ParticipantRuntimeOptions obs_opts;
        obs_opts.participant_name = "ObserverHub";
        obs_opts.registry_uri = uri;
        vehicle_sil::ParticipantRuntime obs_runtime(obs_opts);
        vehicle_sil::control::Hub obs_hub;
        vehicle_sil::control_silkit::HubTransport obs_transport(obs_hub, obs_runtime);
        for (const auto& [label, path] : std::vector<std::pair<std::string, fs::path>>{
                 {"missing", o.work_dir / "missing.bin"},
                 {"corrupt", corrupt_file},
                 {"bad_type", bad_type_file},
                 {"rev2_standalone", rev2_standalone_file},
                 {"rev2_true_false", rev2_true_false_file},
                 {"rev2_false_true", rev2_false_true_file}})
        {
            const auto [code, out] =
                run(o, o.engine, {"--registry-uri", uri, "--initial-inputs", path.string()}, "fail-" + label);
            require(code == 3, "fail-" + label + " expected exit 3, got " + std::to_string(code) + ":\n" + out);
            if (label.rfind("rev2_", 0) == 0)
            {
                require(contains(out, "revision"), "fail-" + label + " should mention revision:\n" + out);
            }
        }
        require(obs_hub.peers().empty(), "failed children must not publish standard Agent Hello");
        for (const auto& [label, args] : std::vector<std::pair<std::string, std::vector<std::string>>>{
                 {"describe", {"--describe", "--initial-inputs", throttle_file.string()}},
                 {"local", {"--local", "--run-for-ms", "10", "--initial-inputs", throttle_file.string()}},
                 {"no_control", {"--registry-uri", uri, "--no-control", "--initial-inputs", throttle_file.string()}},
             })
        {
            const auto [code, out] = run(o, o.engine, args, "usage-" + label);
            require(code == 4, "usage-" + label + " expected exit 4, got " + std::to_string(code) + ":\n" + out);
        }
        log("CHECK real child failure exit codes (3 setup, 4 usage) -> ok");
    }
}

void usage(const Options& o)
{
    const auto [code, written] = run(o, o.engine, {}, "engine-usage");
    const std::string out = lf(written);
    require(code == 4, "engine without arguments exited " + std::to_string(code) + ":\n" + out);
    require(out.rfind("error: Engine: no arguments: give --describe, --registry-uri <uri> or --local --run-for-ms <ms>\n"
                      "usage: vehicle_sil_engine_ecu",
                      0) == 0,
            "engine without arguments wrote:\n" + out);
    log("CHECK engine without arguments: usage and exit code 4 -> ok");
#ifdef _WIN32
    // A name that is not ASCII reaches main() in the code page (as "??CAN" where the code page has
    // no such characters): refused from the wide command line, before anything connects.
    const std::string renamed = "\xE8\xBB\x8A\xE4\xB8\xA1" "CAN=J1939_CAN";
    const auto [mapCode, mapWritten] =
        run(o, o.engine, {"--registry-uri", "silkit://localhost:8500", "--map-network", renamed}, "engine-map-not-ascii");
    const std::string mapOut = lf(mapWritten);
    require(mapCode == 4, "engine with a --map-network that is not ASCII exited " + std::to_string(mapCode) + ":\n" + mapOut);
    require(mapOut.rfind("error: Engine: --map-network \"" + renamed + "\" has characters that are not ASCII: on Windows", 0) == 0,
            "engine with a --map-network that is not ASCII wrote:\n" + mapOut);
    log("CHECK engine with a --map-network that is not ASCII (Windows): exit code 4 -> ok");
    const std::string node = "\xE8\xBB\x8A\xE4\xB8\xA1" "CAN=address:0x01";
    const auto [nodeCode, nodeWritten] =
        run(o, o.engine, {"--registry-uri", "silkit://localhost:8500", "--j1939-node", node}, "engine-node-not-ascii");
    const std::string nodeOut = lf(nodeWritten);
    require(nodeCode == 4, "engine with a --j1939-node that is not ASCII exited " + std::to_string(nodeCode) + ":\n" + nodeOut);
    require(nodeOut.rfind("error: Engine: --j1939-node \"" + node + "\" has characters that are not ASCII: on Windows", 0) == 0,
            "engine with a --j1939-node that is not ASCII wrote:\n" + nodeOut);
    log("CHECK engine with a --j1939-node that is not ASCII (Windows): exit code 4 -> ok");
#endif
    {
        const auto [helpCode, helpWritten] = run(o, o.controller, {"--help"}, "controller-help");
        const std::string helpOut = lf(helpWritten);
        require(helpCode == 0 && contains(helpOut, "--name <name>") && !contains(helpOut, "--participant"),
                "sim_controller --help exited " + std::to_string(helpCode) + ":\n" + helpOut);
        const auto [partCode, partWritten] =
            run(o, o.controller, {"--registry-uri", "silkit://127.0.0.1:8500", "--required", "A", "--participant", "Ctrl"},
                "controller-participant");
        require(partCode == 4 && contains(partWritten, "unknown option --participant"),
                "sim_controller --participant exited " + std::to_string(partCode) + ":\n" + partWritten);
        const auto [unkCode, unkWritten] =
            run(o, o.controller, {"--registry-uri", "silkit://127.0.0.1:8500", "--required", "A", "--bogus", "1"},
                "controller-unknown");
        require(unkCode == 4 && contains(unkWritten, "unknown option --bogus"),
                "sim_controller --bogus exited " + std::to_string(unkCode) + ":\n" + unkWritten);
        const auto [posCode, posWritten] =
            run(o, o.controller, {"--registry-uri", "silkit://127.0.0.1:8500", "--required", "A", "extra"},
                "controller-positional");
        require(posCode == 4 && contains(posWritten, "unexpected argument: extra"),
                "sim_controller extra positional exited " + std::to_string(posCode) + ":\n" + posWritten);
        log("CHECK sim_controller --help, rejects --participant / unknown option / positional -> ok");
    }
}

/// The engine with --registry-uri `uri` in a process group of its own, its lines collected.
struct Engine
{
    std::mutex mutex;
    std::string lines;
    std::unique_ptr<vehicle_sil::process::Process> process;

    Engine(const Options& o, const std::string& uri)
    {
        vehicle_sil::process::ProcessOptions options;
        options.on_line = [this](vehicle_sil::process::Stream, std::string_view line) {
            const std::lock_guard lock(mutex);
            lines += std::string(line) + "\n";
        };
        process = std::make_unique<vehicle_sil::process::Process>(o.engine, std::vector<std::string>{"--registry-uri", uri},
                                                                   std::move(options));
    }
    std::string text()
    {
        process->finish_output(10s);
        const std::lock_guard lock(mutex);
        return lines;
    }
};

void signal(const Options& o)
{
#ifdef _WIN32
    if (GetConsoleWindow() == nullptr && GetConsoleCP() == 0)
    {
        throw Skip("no console to send Ctrl+Break through");
    }
    const std::string by = "Ctrl+Break";
#else
    const std::string by = "SIGTERM";
#endif
    RegistryProcess registry(o.registry, o.work_dir);
    const auto deadline = std::chrono::steady_clock::now() + o.timeout;
    {
        // Before the start: the controller waits for Ghost too, which never comes. Once the
        // engine has connected, it has its handler (it installs it before it connects).
        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri();
        c.required_participants = {"Engine", "Ghost"};
        vehicle_sil::SimulationController controller(c);
        Engine engine(o, registry.uri());
        const auto engine_missing = [&controller] {
            const std::vector<std::string> missing = controller.missing_participants();
            return std::find(missing.begin(), missing.end(), "Engine") != missing.end();
        };
        while (engine_missing())
        {
            require(std::chrono::steady_clock::now() < deadline && !engine.process->poll(), "the engine did not connect");
            std::this_thread::sleep_for(10ms);
        }
        require(engine.process->request_stop(), "the stop request could not be sent");
        const auto status = engine.process->wait_for(o.timeout);
        const std::string out = lf(engine.text());
        require(status && status->code == 130 && !status->signal,
                "before the start: exit code 130, not " + (status ? std::to_string(status->code) : std::string("running")) +
                    ":\n" + out);
        require(out == "error: Engine: interrupted (" + by + ") before the simulation started: it ends at once\n",
                "before the start the engine wrote:\n" + out);
        log("CHECK a stop request before the start ends the ECU at once -> ok");
    }
    {
        vehicle_sil::SimulationControllerOptions c;
        c.participant_name = "SignalController";
        c.registry_uri = registry.uri();
        c.required_participants = {"Engine"};
        vehicle_sil::SimulationController controller(c);
        Engine engine(o, registry.uri());
        controller.start(o.timeout);
        // The controller runs before the engine may: wait until the engine itself runs (its
        // published state), so that the request finds it running.
        while (controller.runtime().peer_status("Engine").state != SilKit::Services::Orchestration::ParticipantState::Running)
        {
            require(std::chrono::steady_clock::now() < deadline && !engine.process->poll(), "the engine did not run");
            std::this_thread::sleep_for(10ms);
        }
        require(engine.process->request_stop(), "the stop request could not be sent");
        // The engine stops the simulation in order: the controller shuts down.
        const auto end = controller.wait_until_finished(o.timeout);
        require(end == SilKit::Services::Orchestration::ParticipantState::Shutdown,
                "the simulation did not shut down in order after the stop request");
        const auto status = engine.process->wait_for(o.timeout);
        const std::string out = lf(engine.text());
        require(status && status->code == 130 && !status->signal,
                "while running: exit code 130, not " + (status ? std::to_string(status->code) : std::string("running")) +
                    ":\n" + out);
        require(out == "error: Engine: interrupted (" + by + "): it stopped the simulation and left it\n",
                "while running the engine wrote:\n" + out);
        log("CHECK a stop request while the simulation runs stops it in order -> ok");
    }
}

} // namespace

int main(int argc, char** argv)
{
    set_log_tag("ecu-main-launcher");
    try
    {
        vehicle_sil::test::check_timeout_scale();
        const Options o = parse(argc, argv);
        fs::remove_all(o.work_dir);
        fs::create_directories(o.work_dir);
        log("scenario " + o.scenario);
        if (o.scenario == "describe")
        {
            describe(o);
        }
        else if (o.scenario == "local")
        {
            local(o);
        }
        else if (o.scenario == "silkit")
        {
            silkit(o);
        }
        else if (o.scenario == "j1939_node")
        {
            j1939_node(o);
        }
        else if (o.scenario == "initial_inputs")
        {
            initial_inputs(o);
        }
        else if (o.scenario == "usage")
        {
            usage(o);
        }
        else if (o.scenario == "signal")
        {
            signal(o);
        }
        else
        {
            throw std::invalid_argument("unknown scenario " + o.scenario);
        }
        log("PASS");
        return 0;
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
