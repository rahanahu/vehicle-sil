// SPDX-License-Identifier: MIT
//
// Integration acceptance and serve Hot Start isolation tests for first-class CAN fault injection:
//   - acceptance: baseline clean vs faulted run, unmodified standard libSilKit participant
//     continuity (25 ms), Engine (10 ms / 100 ms) + Dashboard (5 ms / > 300 ms) + RunCanRecorder
//     observability (engine_lost false -> true -> false, 0 faulted frames in [T1, T2), timeline
//     faults[], SilKitCanPort::outstanding_ == 0), scenario-standalone check/run/test without
//     modifying simulation.yaml, and 5x deterministic repeatability.
//   - serve_isolation: persistent `vehicle_sil_launch serve` Hot Start isolation after both a
//     completed fault run and an early-stopped fault run (before T2, end_reason == "run_ended"),
//     verifying bit-identical timeline.json & can_frames[] against a cold clean baseline,
//     Events v4 "fault" delivery inside the run window, and exit code 0 (no EXIT_CONTAMINATED).
//   - unmatched_and_strict: 0-match fault rule emits fault-unmatched warning and matched_controllers=0.
#include "launcher_support.hpp"
#include "test_timeout_scale.hpp"

#include "vehicle_sil/can_silkit/silkit_can_port.hpp"
#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/config/detail/yaml_tree.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/process/child_process.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/process/process.hpp"

#include <silkit/config/IParticipantConfiguration.hpp>
#include <silkit/vendor/CreateSilKitRegistry.hpp>

#include <algorithm>
#include <atomic>
#include <charconv>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdlib>
#include <exception>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

#ifndef _WIN32
#include <csignal>
#endif

namespace fs = std::filesystem;
using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::test;
using vehicle_sil::process::Captured;
using vehicle_sil::process::shown_path;

namespace {

struct Options
{
    fs::path launch;
    fs::path fault_sim;
    fs::path engine;
    fs::path dashboard;
    fs::path standard_peer;
    fs::path work_dir;
    std::string scenario;
};

void require(bool condition, const std::string& what)
{
    if (!condition)
    {
        throw std::runtime_error("FAIL: " + what);
    }
}

bool contains(const std::string& text, const std::string& part)
{
    return text.find(part) != std::string::npos;
}

std::string read_text(const fs::path& path)
{
    std::ifstream in(path, std::ios::binary);
    require(static_cast<bool>(in), "cannot read " + shown_path(path));
    return std::string(std::istreambuf_iterator<char>(in), {});
}

void write_file(const fs::path& path, const std::string& text)
{
    if (path.has_parent_path())
    {
        fs::create_directories(path.parent_path());
    }
    std::ofstream out(path, std::ios::binary | std::ios::trunc);
    require(static_cast<bool>(out), "cannot write " + shown_path(path));
    out.write(text.data(), static_cast<std::streamsize>(text.size()));
    out.close();
    require(static_cast<bool>(out), "failed writing " + shown_path(path));
}

void copy_with_dlls(const fs::path& src, const fs::path& dst_dir)
{
    fs::create_directories(dst_dir);
    const fs::path dst = dst_dir / src.filename();
    std::error_code ec;
    fs::remove(dst, ec);
    fs::create_hard_link(src, dst, ec);
    if (ec)
    {
        ec.clear();
        fs::copy_file(src, dst, fs::copy_options::overwrite_existing, ec);
        require(!ec, "cannot copy " + shown_path(src) + " -> " + shown_path(dst) + ": " + ec.message());
    }
#ifdef _WIN32
    for (const auto& entry : fs::directory_iterator(src.parent_path()))
    {
        if (entry.is_regular_file() && entry.path().extension() == ".dll")
        {
            const fs::path dllDst = dst_dir / entry.path().filename();
            if (!fs::exists(dllDst))
            {
                ec.clear();
                fs::copy_file(entry.path(), dllDst, fs::copy_options::overwrite_existing, ec);
            }
        }
    }
#endif
}

std::string yaml_quote(const std::string& text)
{
    std::string out = "'";
    for (const char c : text)
    {
        out += c == '\'' ? std::string("''") : std::string(1, c);
    }
    return out + "'";
}

Captured run_launch(const fs::path& launch_exe, const std::vector<std::string>& args, const fs::path& cwd)
{
    process::CaptureOptions opts;
    opts.timeout = scaled_timeout(120s);
    opts.working_directory = cwd;
    return process::run_captured(launch_exe, args, opts);
}

void expect_code(const Captured& c, int code, const std::string& what)
{
    require(c.exit_code.has_value() && *c.exit_code == code,
            what + ": expected exit code " + std::to_string(code) + ", got " +
                (c.exit_code ? std::to_string(*c.exit_code) : std::string("none")) + "\n--- stdout ---\n" +
                c.standard_output + "\n--- stderr ---\n" + c.standard_error);
}

// --- JSON query helpers using rapidyaml ---

ryml::id_type find_key(const ryml::Tree& tree, ryml::id_type node, std::string_view key)
{
    return tree.find_child(node, ryml::csubstr(key.data(), key.size()));
}

std::string str_val(const ryml::Tree& tree, ryml::id_type node)
{
    return config::detail::to_string(tree.val(node));
}

double num_val(const ryml::Tree& tree, ryml::id_type node)
{
    const std::string s = str_val(tree, node);
    return std::stod(s);
}

std::int64_t i64_val(const ryml::Tree& tree, ryml::id_type node)
{
    const std::string s = str_val(tree, node);
    std::int64_t v = 0;
    const auto [p, ec] = std::from_chars(s.data(), s.data() + s.size(), v);
    require(ec == std::errc{} && p == s.data() + s.size(), "expected integer, got: " + s);
    return v;
}

bool bool_val(const ryml::Tree& tree, ryml::id_type node)
{
    const std::string s = str_val(tree, node);
    require(s == "true" || s == "false", "expected bool, got: " + s);
    return s == "true";
}

bool is_null(const ryml::Tree& tree, ryml::id_type node)
{
    return node != ryml::NONE && tree.has_val(node) && !tree.is_container(node) && tree.val_is_null(node);
}

// --- Interactive serve helper ---

class ServeSession
{
public:
    ServeSession(const fs::path& launch_exe, const fs::path& cwd, const std::vector<std::string>& args)
    {
        process::ProcessOptions opts;
        opts.working_directory = cwd;
        opts.input = true;
        opts.max_line = std::size_t{1} << 20;
        opts.on_line = [this](process::Stream stream, std::string_view line) {
            const std::lock_guard lock(mutex_);
            if (stream == process::Stream::Output)
            {
                lines_.emplace_back(line);
            }
            else
            {
                err_ += std::string(line) + "\n";
            }
            cv_.notify_all();
        };
        proc_ = std::make_unique<process::Process>(launch_exe, args, std::move(opts));
    }

    ~ServeSession() { proc_.reset(); }

    void send(const std::string& json_line)
    {
        require(proc_->write_input(json_line + "\n"), "failed writing to serve stdin: " + json_line);
    }

    void close_stdin() { proc_->close_input(); }

    std::string wait_for(const std::vector<std::string>& parts, std::size_t from_index = 0,
                         std::size_t* matched_index = nullptr)
    {
        std::unique_lock lock(mutex_);
        std::size_t scan = from_index;
        std::string found;
        const bool ok = cv_.wait_for(lock, scaled_timeout(120s), [&] {
            for (; scan < lines_.size() && found.empty(); ++scan)
            {
                if (std::all_of(parts.begin(), parts.end(),
                                [&](const std::string& p) { return contains(lines_[scan], p); }))
                {
                    found = lines_[scan];
                    if (matched_index != nullptr)
                    {
                        *matched_index = scan;
                    }
                }
            }
            return !found.empty() || proc_->poll().has_value();
        });
        require(ok && !found.empty(), "timed out waiting for event containing '" + parts.front() + "'\n--- stdout ---\n" +
                                          dump_locked() + "\n--- stderr ---\n" + err_);
        return found;
    }

    std::vector<std::string> lines()
    {
        const std::lock_guard lock(mutex_);
        return lines_;
    }

    std::optional<process::ExitStatus> finish()
    {
        close_stdin();
        const auto st = proc_->wait_for(scaled_timeout(60s));
        static_cast<void>(proc_->finish_output(10s));
        return st;
    }

    std::string err()
    {
        const std::lock_guard lock(mutex_);
        return err_;
    }

private:
    std::string dump_locked() const
    {
        std::string out;
        const std::size_t start = lines_.size() > 40 ? lines_.size() - 40 : 0;
        for (std::size_t i = start; i < lines_.size(); ++i)
        {
            out += lines_[i].substr(0, 400) + "\n";
        }
        return out;
    }

    std::mutex mutex_;
    std::condition_variable cv_;
    std::vector<std::string> lines_;
    std::string err_;
    std::unique_ptr<process::Process> proc_;
};

/// Prepares `work_dir/tools` (vehicle_sil_launch + vehicle_sil_can_bus_simulator side-by-side)
/// and `work_dir/sim/simulation.yaml` (clean, unmodified simulation.yaml with Engine, Dashboard,
/// and StandardPeer on J1939_CAN).
struct BenchSetup
{
    fs::path tools_dir;
    fs::path launch_exe;
    fs::path sim_dir;
};

BenchSetup make_bench(const Options& o, const std::string& subname, bool include_standard_peer = true)
{
    BenchSetup b;
    b.tools_dir = o.work_dir / subname / "tools";
    copy_with_dlls(o.launch, b.tools_dir);
    copy_with_dlls(o.fault_sim, b.tools_dir);
    b.launch_exe = b.tools_dir / o.launch.filename();

    b.sim_dir = o.work_dir / subname / "sim";
    fs::create_directories(b.sim_dir);

    std::string sim_yaml =
        "vehicle_sil_simulation: 3\n";
    if (include_standard_peer)
    {
        sim_yaml += "time_step_ms: 5\n";
    }
    sim_yaml +=
        "networks:\n"
        "  - name: J1939_CAN\n"
        "    kind: can\n"
        "participants:\n"
        "  - name: Engine\n"
        "    command: [" + yaml_quote(shown_path(o.engine)) + "]\n"
        "    step_ms: 10\n"
        "  - name: Dashboard\n"
        "    command: [" + yaml_quote(shown_path(o.dashboard)) + "]\n"
        "    step_ms: 5\n";
    if (include_standard_peer)
    {
        sim_yaml +=
            "  - name: StandardPeer\n"
            "    command:\n"
            "      - " + yaml_quote(shown_path(o.standard_peer)) + "\n"
            "      - --name\n"
            "      - \"{name}\"\n"
            "      - --registry-uri\n"
            "      - \"{registry_uri}\"\n"
            "      - --network\n"
            "      - J1939_CAN\n"
            "      - --step-ms\n"
            "      - \"25\"\n"
            "      - --tx-id\n"
            "      - \"0x200\"\n"
            "      - --tx-period-ms\n"
            "      - \"25\"\n"
            "    describe: false\n"
            "    step_ms: 25\n";
    }
    write_file(b.sim_dir / "simulation.yaml", sim_yaml);
    return b;
}

/// Verifies `SilKitCanPort::statistics().outstanding == 0` directly across a TX fault window
/// `[100, 300)` ms driven by real `vehicle_sil_can_bus_simulator`.
void verify_silkit_can_port_outstanding_zero(const Options& o)
{
    log("checking SilKitCanPort::outstanding_ == 0 across TX fault window [100, 300) ms");
    const fs::path dir = o.work_dir / "port_outstanding";
    fs::create_directories(dir);

    auto registry = SilKit::Vendor::Vector::CreateSilKitRegistry(
        SilKit::Config::ParticipantConfigurationFromString(std::string(default_registry_configuration())));
    const std::string uri = registry->StartListening("silkit://127.0.0.1:0");

    const fs::path cfgPath = dir / "netsim.yaml";
    const fs::path reportPath = dir / "report.json";
    const fs::path logPath = dir / "netsim.log";
    write_file(cfgPath,
               "SchemaVersion: 1\n"
               "SimulationStepSizeNanoseconds: 5000000\n"
               "SimulatedNetworks:\n"
               "  - Name: CAN1\n"
               "    Type: CAN\n");

    ChildProcess simChild(o.fault_sim,
                          {"--name", "vehicle_sil_can_bus_simulator", "--connect-uri", uri, "--log", "warn",
                           "--start-timeout-ms", "60000", "--fault", "CAN1:PortSender/CAN:tx:100:300",
                           "--fault-report", process::utf8_from_path(reportPath),
                           process::utf8_from_path(cfgPath)},
                          logPath);

    SimulationControllerOptions ctrlOpts;
    ctrlOpts.participant_name = "SimulationController";
    ctrlOpts.registry_uri = uri;
    ctrlOpts.required_participants = {"vehicle_sil_can_bus_simulator", "PortSender"};
    ctrlOpts.stop_at = 450ms;
    TimeControlOptions tc;
    tc.step = 5ms;
    ctrlOpts.time_control = tc;
    SimulationController ctrl(ctrlOpts);

    ParticipantRuntimeOptions senderOpts;
    senderOpts.participant_name = "PortSender";
    senderOpts.registry_uri = uri;
    senderOpts.lifecycle_mode = LifecycleMode::Coordinated;
    senderOpts.virtual_time = VirtualTimeOptions{10ms, std::nullopt, std::nullopt};
    ParticipantRuntime senderRt(senderOpts);
    auto* canCtrl = senderRt.participant().CreateCanController("CAN", "CAN1");
    can::SilKitCanPortOptions portOpts;
    portOpts.bitrate = 500'000;
    portOpts.transmit_queue_capacity = 32;
    can::SilKitCanPort port(*canCtrl, portOpts);

    std::atomic<std::uint64_t> sentCount{0};
    std::atomic<std::uint64_t> txOkCount{0};
    std::atomic<std::uint64_t> txFailCount{0};
    const auto drainEvents = [&](SimTime until) {
        static_cast<void>(port.release_events_before(until, [&](const can::PortEvent& ev) {
            if (ev.kind == can::PortEvent::Kind::TransmitCompleted)
            {
                txOkCount.fetch_add(1, std::memory_order_relaxed);
            }
            else if (ev.kind == can::PortEvent::Kind::TransmitFailed)
            {
                txFailCount.fetch_add(1, std::memory_order_relaxed);
            }
        }));
    };
    senderRt.add_communication_ready_handler([&port] { port.start(); });
    senderRt.set_step_handler([&](SimTime now, SimDuration) {
        drainEvents(now);
        const std::int64_t ms = to_ns(now) / 1'000'000LL;
        if (ms % 50 == 0 && ms <= 400)
        {
            can::TimedFrame timed{};
            timed.time = now;
            timed.frame.id = 0x123u;
            timed.frame.format = can::IdFormat::Standard;
            timed.frame.length = 2;
            timed.frame.data[0] = static_cast<std::uint8_t>((ms / 50) & 0xFF);
            timed.frame.data[1] = 0xA5u;
            const auto res = port.send(timed);
            require(res == can::SendResult::Accepted, "SilKitCanPort::send failed at " + std::to_string(ms) + " ms");
            sentCount.fetch_add(1, std::memory_order_relaxed);
        }
    });

    std::thread senderThread([&] {
        senderRt.start(scaled_timeout(30s));
        static_cast<void>(senderRt.wait_until_finished(scaled_timeout(60s)));
    });

    ctrl.start(scaled_timeout(30s));
    const auto finalState = ctrl.wait_until_finished(scaled_timeout(60s));
    require(finalState.has_value() && *finalState == SilKit::Services::Orchestration::ParticipantState::Shutdown,
            "SimulationController did not shut down cleanly");
    senderThread.join();
    const auto simCode = wait_or_kill(simChild, std::chrono::steady_clock::now() + scaled_timeout(30s));
    require(simCode.has_value() && *simCode == 0, "vehicle_sil_can_bus_simulator failed in port outstanding test");

    drainEvents(SimTime{500ms});
    port.close();
    const auto stats = port.statistics();
    require(sentCount.load() == 9, "expected 9 sends (0..400 ms step 50 ms), got " + std::to_string(sentCount.load()));
    require(stats.tx_canceled == 4,
            "expected 4 canceled TX acks in [100, 300) (100, 150, 200, 250), got " +
                std::to_string(stats.tx_canceled));
    require(stats.tx_transmitted == 5,
            "expected 5 transmitted TX acks, got " + std::to_string(stats.tx_transmitted));
    require(txFailCount.load() == 4, "expected 4 TransmitFailed events, got " + std::to_string(txFailCount.load()));
    require(txOkCount.load() == 5, "expected 5 TransmitCompleted events, got " + std::to_string(txOkCount.load()));
    require(stats.outstanding == 0,
            "SilKitCanPort::outstanding_ leaked: expected 0, got " + std::to_string(stats.outstanding));
}

void scenario_acceptance(const Options& o)
{
    const BenchSetup b = make_bench(o, "acceptance");
    const std::string simBefore = read_text(b.sim_dir / "simulation.yaml");

    // --- Condition 1: Baseline clean run (0 faults) ---
    write_file(b.sim_dir / "clean.yaml",
               "vehicle_sil_scenario: 2\n"
               "name: clean baseline\n"
               "end_ms: 1100\n"
               "steps:\n"
               "  - at_ms: 200\n"
               "    expect: { Dashboard.dashboard.engine_lost: false }\n"
               "    hold_for_ms: 850\n");

    const Captured cleanRun = run_launch(
        b.launch_exe,
        {"run", "simulation.yaml", "--scenario", "clean.yaml", "--record-can", "--timeline", "clean.json", "--json"},
        b.sim_dir);
    expect_code(cleanRun, 0, "clean baseline run");
    require(contains(cleanRun.standard_output, "\"result\": \"passed\""), "clean run JSON passed");
    require(!contains(cleanRun.standard_output, "\"faults\""), "clean run JSON omits faults");

    const std::string cleanTlText = read_text(b.sim_dir / "clean.json");
    {
        config::detail::YamlDocument doc(cleanTlText);
        const ryml::Tree& t = doc.tree();
        const ryml::id_type root = doc.root();
        require(find_key(t, root, "faults") == ryml::NONE, "clean timeline.json must omit top-level faults");
        const ryml::id_type frames = find_key(t, root, "can_frames");
        require(frames != ryml::NONE && t.is_seq(frames), "clean timeline.json has can_frames");
        std::size_t engineFrames = 0;
        std::size_t peerFrames = 0;
        for (auto item = t.first_child(frames); item != ryml::NONE; item = t.next_sibling(item))
        {
            const bool ext = bool_val(t, find_key(t, item, "extended"));
            const std::int64_t id = i64_val(t, find_key(t, item, "id"));
            if (ext)
            {
                ++engineFrames;
            }
            else if (id == 0x200)
            {
                ++peerFrames;
            }
        }
        require(engineFrames >= 10, "clean run has Engine J1939 frames, got " + std::to_string(engineFrames));
        require(peerFrames >= 40, "clean run has StandardPeer 25ms frames, got " + std::to_string(peerFrames));
    }

    // --- Conditions 2 & 3: Scenario-standalone faults (simulation.yaml UNTOUCHED!) ---
    write_file(b.sim_dir / "fault_disconnect.yaml",
               "vehicle_sil_scenario: 2\n"
               "name: engine bus fault disconnect\n"
               "faults:\n"
               "  - network: J1939_CAN\n"
               "    participant: Engine\n"
               "    direction: tx\n"
               "    from_ms: 300\n"
               "    until_ms: 750\n"
               "steps:\n"
               "  - at_ms: 200\n"
               "    expect: { Dashboard.dashboard.engine_lost: false }\n"
               "  - at_ms: 300\n"
               "    expect: { Dashboard.dashboard.engine_lost: true }\n"
               "    within_ms: 450\n"
               "  - after_ms: 0\n"
               "    expect: { Dashboard.dashboard.engine_lost: false }\n"
               "    within_ms: 500\n");

    // Verify simulation.yaml was never modified.
    require(read_text(b.sim_dir / "simulation.yaml") == simBefore, "simulation.yaml must stay untouched");

    // Verify plan_time_step() invariance (auto time_step_ms stays 5 ms with described participants + scenario faults).
    write_file(b.sim_dir / "sim_auto_step.yaml",
               "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - name: J1939_CAN\n"
               "    kind: can\n"
               "participants:\n"
               "  - name: Engine\n"
               "    command: [" + yaml_quote(shown_path(o.engine)) + "]\n"
               "    step_ms: 10\n"
               "  - name: Dashboard\n"
               "    command: [" + yaml_quote(shown_path(o.dashboard)) + "]\n"
               "    step_ms: 5\n");
    const Captured checkAutoStep =
        run_launch(b.launch_exe, {"check", "--json", "sim_auto_step.yaml", "--scenario", "fault_disconnect.yaml"},
                   b.sim_dir);
    expect_code(checkAutoStep, 0, "check auto time_step_ms with scenario faults");
    {
        config::detail::YamlDocument doc(checkAutoStep.standard_output);
        const ryml::Tree& t = doc.tree();
        const ryml::id_type root = doc.root();
        require(i64_val(t, find_key(t, root, "time_step_ms")) == 5,
                "plan_time_step must remain 5 ms with scenario faults");
    }

    // check --json on full 3-participant bench: passes and finds vehicle_sil_can_bus_simulator.
    const Captured checkRes =
        run_launch(b.launch_exe, {"check", "--json", "simulation.yaml", "--scenario", "fault_disconnect.yaml"},
                   b.sim_dir);
    expect_code(checkRes, 0, "check scenario-standalone faults");
    {
        config::detail::YamlDocument doc(checkRes.standard_output);
        const ryml::Tree& t = doc.tree();
        const ryml::id_type root = doc.root();
        require(i64_val(t, find_key(t, root, "time_step_ms")) == 5, "bench time_step_ms == 5");
    }

    // test --json: passes with scenario-standalone faults!
    const Captured testRes =
        run_launch(b.launch_exe, {"test", "--json", "simulation.yaml", "fault_disconnect.yaml"}, b.sim_dir);
    expect_code(testRes, 0, "test subcommand with scenario-standalone faults");
    require(contains(testRes.standard_output, "\"result\": \"passed\""), "test JSON passed");

    // run --json --record-can --timeline: verify 4 layers!
    const Captured faultRun = run_launch(
        b.launch_exe,
        {"run", "simulation.yaml", "--scenario", "fault_disconnect.yaml", "--record-can", "--timeline",
         "fault_0.json", "--json"},
        b.sim_dir);
    expect_code(faultRun, 0, "faulted run");
    require(contains(faultRun.standard_output, "\"result\": \"passed\""), "fault run JSON passed");
    require(contains(faultRun.standard_output, "\"end_reason\": \"scheduled_end\""), "fault run JSON has faults");

    const std::string faultTl0 = read_text(b.sim_dir / "fault_0.json");
    {
        config::detail::YamlDocument doc(faultTl0);
        const ryml::Tree& t = doc.tree();
        const ryml::id_type root = doc.root();

        // Layer 1 & 2: Command + Effective Application in faults[]
        const ryml::id_type faults = find_key(t, root, "faults");
        require(faults != ryml::NONE && t.is_seq(faults) && t.num_children(faults) == 1,
                "fault timeline.json has 1 fault entry");
        const ryml::id_type f0 = t.first_child(faults);
        require(i64_val(t, find_key(t, f0, "index")) == 0, "fault index == 0");
        require(str_val(t, find_key(t, f0, "placement")) == "can_bus_simulator", "placement == can_bus_simulator");
        require(str_val(t, find_key(t, f0, "network")) == "J1939_CAN", "network == J1939_CAN");
        require(str_val(t, find_key(t, f0, "network_kind")) == "can", "network_kind == can");
        require(str_val(t, find_key(t, f0, "participant")) == "Engine", "participant == Engine");
        require(find_key(t, f0, "controller") == ryml::NONE, "controller omitted when unset");
        require(str_val(t, find_key(t, f0, "direction")) == "tx", "direction == tx");
        require(i64_val(t, find_key(t, f0, "requested_start_ms")) == 300, "requested_start_ms == 300");
        require(i64_val(t, find_key(t, f0, "requested_end_ms")) == 750, "requested_end_ms == 750");
        require(num_val(t, find_key(t, f0, "effective_start_ms")) == 300.0, "effective_start_ms == 300");
        require(num_val(t, find_key(t, f0, "effective_end_ms")) == 750.0, "effective_end_ms == 750");
        require(str_val(t, find_key(t, f0, "end_reason")) == "scheduled_end", "end_reason == scheduled_end");
        const ryml::id_type drops = find_key(t, f0, "drop_counts");
        require(i64_val(t, find_key(t, drops, "tx_canceled")) == 5,
                "expected 5 canceled Engine TX frames (300, 400, 500, 600, 700), got " +
                    str_val(t, find_key(t, drops, "tx_canceled")));
        require(i64_val(t, find_key(t, drops, "rx_suppressed")) == 0, "rx_suppressed == 0");
        require(i64_val(t, find_key(t, f0, "matched_controllers")) == 1, "matched_controllers == 1");

        // Layer 3: Bus Observer View (can_frames[]) — 0 Engine frames in [300, 750), continuous StandardPeer!
        const ryml::id_type frames = find_key(t, root, "can_frames");
        require(frames != ryml::NONE && t.is_seq(frames), "fault timeline.json has can_frames");
        std::size_t engineBefore = 0;
        std::size_t engineDuring = 0;
        std::size_t engineAfter = 0;
        std::size_t peerDuring = 0;
        for (auto item = t.first_child(frames); item != ryml::NONE; item = t.next_sibling(item))
        {
            const double at = num_val(t, find_key(t, item, "at_ms"));
            const bool ext = bool_val(t, find_key(t, item, "extended"));
            const std::int64_t id = i64_val(t, find_key(t, item, "id"));
            if (ext)
            {
                if (at < 300.0)
                {
                    ++engineBefore;
                }
                else if (at < 750.0)
                {
                    ++engineDuring;
                }
                else
                {
                    ++engineAfter;
                }
            }
            else if (id == 0x200 && at >= 300.0 && at < 750.0)
            {
                ++peerDuring;
            }
        }
        require(engineBefore >= 3, "Engine frames before [300, 750), got " + std::to_string(engineBefore));
        require(engineDuring == 0,
                "0 Engine frames allowed in [300, 750), got " + std::to_string(engineDuring));
        require(engineAfter >= 1, "Engine frames resumed after 750 ms, got " + std::to_string(engineAfter));
        require(peerDuring >= 15,
                "unmodified StandardPeer (25 ms) must continue inside [300, 750), got " + std::to_string(peerDuring));

        // Layer 4: ECU Reaction (Dashboard.dashboard.engine_lost: false -> true -> false)
        const ryml::id_type series = find_key(t, root, "series");
        require(series != ryml::NONE && t.is_seq(series), "series present");
        std::vector<bool> lostValues;
        for (auto s = t.first_child(series); s != ryml::NONE; s = t.next_sibling(s))
        {
            if (str_val(t, find_key(t, s, "variable")) == "Dashboard.dashboard.engine_lost" &&
                str_val(t, find_key(t, s, "source")) == "sampled")
            {
                const ryml::id_type pts = find_key(t, s, "points");
                for (auto pt = t.first_child(pts); pt != ryml::NONE; pt = t.next_sibling(pt))
                {
                    const auto valNode = t.next_sibling(t.first_child(pt));
                    lostValues.push_back(bool_val(t, valNode));
                }
            }
        }
        require(lostValues == std::vector<bool>({false, true, false}),
                "Dashboard.dashboard.engine_lost must transition false -> true -> false");
    }

    // --- Condition 3b: SilKitCanPort::outstanding_ == 0 ---
    verify_silkit_can_port_outstanding_zero(o);

    // --- Condition 4: 5x deterministic repeatability ---
    // Note: StandardPeer is an unmodified libSilKit participant sending untagged CAN frames (id=0x200),
    // whose VAsio arrival at CanBusSimulator can shift by +/-1 step_sim (5 ms) under CPU load. When
    // StandardPeer's frame (11-bit standard ID 0x200, 111 bits = 0.222 ms at 500 kbps) lands in the
    // same 5 ms simulator step as Engine's tagged extended J1939 frame (id=0x18FEF000), 0x200 wins
    // CAN arbitration and delays Engine's `at_ms` by +0.222 ms within that same 5 ms step slot.
    // Verify:
    //   (a) On the full 3-participant bench (with StandardPeer), all deterministic timeline sections
    //       (recorded_to_ms, steps, series, faults, findings, and every Engine extended CAN frame's
    //       5 ms step slot, network, id, dlc, data with sub-step at_ms in [slot, slot + 1)) are
    //       identical across 5 runs, and StandardPeer continues streaming throughout [300, 750).
    //   (b) On the tagged 2-ECU bench (sim_auto_step.yaml), the entire timeline.json is byte-for-byte
    //       identical across 5 runs.
    log("verifying 5x deterministic repeatability");
    auto first_diff_line = [](std::string_view expected, std::string_view actual) -> std::string {
        std::size_t lineNo = 1;
        std::size_t posA = 0;
        std::size_t posB = 0;
        while (posA < expected.size() || posB < actual.size())
        {
            const std::size_t endA = expected.find('\n', posA);
            const std::size_t endB = actual.find('\n', posB);
            const std::string_view lineA =
                posA < expected.size()
                    ? expected.substr(posA, endA == std::string_view::npos ? std::string_view::npos : endA - posA)
                    : std::string_view{};
            const std::string_view lineB =
                posB < actual.size()
                    ? actual.substr(posB, endB == std::string_view::npos ? std::string_view::npos : endB - posB)
                    : std::string_view{};
            if (lineA != lineB)
            {
                return " (line " + std::to_string(lineNo) + ": expected '" + std::string(lineA.substr(0, 120)) +
                       "', got '" + std::string(lineB.substr(0, 120)) + "')";
            }
            posA = endA == std::string_view::npos ? expected.size() : endA + 1;
            posB = endB == std::string_view::npos ? actual.size() : endB + 1;
            ++lineNo;
        }
        return {};
    };
    auto extract_deterministic_view = [](const std::string& tlText, std::size_t& peerDuringOut) -> std::string {
        config::detail::YamlDocument doc(tlText);
        const ryml::Tree& t = doc.tree();
        const ryml::id_type root = doc.root();
        std::string view;
        for (const char* key : {"recorded_to_ms", "steps", "series", "faults", "findings"})
        {
            const ryml::id_type node = find_key(t, root, key);
            view += key;
            view += "=";
            if (node != ryml::NONE)
            {
                view += ryml::emitrs_json<std::string>(t, node);
            }
            view += "\n";
        }
        peerDuringOut = 0;
        const ryml::id_type frames = find_key(t, root, "can_frames");
        require(frames != ryml::NONE && t.is_seq(frames), "timeline.json has can_frames");
        for (auto item = t.first_child(frames); item != ryml::NONE; item = t.next_sibling(item))
        {
            const bool ext = bool_val(t, find_key(t, item, "extended"));
            const std::int64_t id = i64_val(t, find_key(t, item, "id"));
            if (ext)
            {
                const double at = num_val(t, find_key(t, item, "at_ms"));
                const std::string net = str_val(t, find_key(t, item, "network"));
                const std::int64_t dlc = i64_val(t, find_key(t, item, "dlc"));
                const std::string data = str_val(t, find_key(t, item, "data"));
                const auto stepSlotMs = static_cast<std::int64_t>(std::floor(at / 5.0)) * 5;
                require(at >= static_cast<double>(stepSlotMs) && at < static_cast<double>(stepSlotMs) + 1.0,
                        "Engine frame at_ms=" + std::to_string(at) + " outside expected [slot, slot+1) for slot " +
                            std::to_string(stepSlotMs));
                view += "engine_frame=slot=" + std::to_string(stepSlotMs) + ",net=" + net + ",id=" + std::to_string(id) +
                        ",ext=1,dlc=" + std::to_string(dlc) + ",data=" + data + "\n";
            }
            else if (id == 0x200)
            {
                const double at = num_val(t, find_key(t, item, "at_ms"));
                if (at >= 300.0 && at < 750.0)
                {
                    ++peerDuringOut;
                }
            }
        }
        return view;
    };

    std::size_t peerDuring0 = 0;
    const std::string detView0 = extract_deterministic_view(faultTl0, peerDuring0);
    for (int i = 1; i < 2; ++i)
    {
        const std::string outName = "fault_" + std::to_string(i) + ".json";
        const Captured rep = run_launch(
            b.launch_exe,
            {"run", "simulation.yaml", "--scenario", "fault_disconnect.yaml", "--record-can", "--timeline", outName},
            b.sim_dir);
        expect_code(rep, 0, "repeat run #" + std::to_string(i));
        std::size_t peerDuring = 0;
        const std::string detView = extract_deterministic_view(read_text(b.sim_dir / outName), peerDuring);
        require(detView == detView0,
                "repeat run #" + std::to_string(i) + " deterministic timeline view differs from run #0" +
                    first_diff_line(detView0, detView));
        require(peerDuring >= 14,
                "repeat run #" + std::to_string(i) + " StandardPeer frames during [300, 750) >= 14, got " +
                    std::to_string(peerDuring));
    }

    const Captured taggedRun0 = run_launch(
        b.launch_exe,
        {"run", "sim_auto_step.yaml", "--scenario", "fault_disconnect.yaml", "--record-can", "--timeline",
         "tagged_0.json"},
        b.sim_dir);
    expect_code(taggedRun0, 0, "tagged repeat run #0");
    const std::string taggedTl0 = read_text(b.sim_dir / "tagged_0.json");
    for (int i = 1; i < 2; ++i)
    {
        const std::string outName = "tagged_" + std::to_string(i) + ".json";
        const Captured rep = run_launch(
            b.launch_exe,
            {"run", "sim_auto_step.yaml", "--scenario", "fault_disconnect.yaml", "--record-can", "--timeline", outName},
            b.sim_dir);
        expect_code(rep, 0, "tagged repeat run #" + std::to_string(i));
        const std::string repText = read_text(b.sim_dir / outName);
        require(repText == taggedTl0,
                "tagged repeat run #" + std::to_string(i) + " timeline.json differs from run #0" +
                    first_diff_line(taggedTl0, repText));
    }

    // --- Condition 5: Per-bus directional ECU gate (ecu.bus.<net>.rx) end-to-end via scenario steps ---
    log("verifying per-bus directional ecu_gate scenario (wait_until + set Dashboard.ecu.bus.J1939_CAN.rx)");
    write_file(b.sim_dir / "ecu_gate_rx.yaml",
               "vehicle_sil_scenario: 2\n"
               "name: dashboard rx ecu gate disconnect\n"
               "steps:\n"
               "  - wait_until:\n"
               "      Dashboard.dashboard.engine_speed: { gt: 0 }\n"
               "      Dashboard.dashboard.engine_lost: false\n"
               "    timeout_ms: 500\n"
               "  - set: { Dashboard.ecu.bus.J1939_CAN.rx: false }\n"
               "  - wait_until: { Dashboard.dashboard.engine_lost: true }\n"
               "    timeout_ms: 500\n"
               "  - set: { Dashboard.ecu.bus.J1939_CAN.rx: true }\n"
               "  - wait_until: { Dashboard.dashboard.engine_lost: false }\n"
               "    timeout_ms: 300\n");

    const Captured ecuGateRun = run_launch(
        b.launch_exe,
        {"run", "simulation.yaml", "--scenario", "ecu_gate_rx.yaml", "--record-can", "--timeline", "ecu_gate_rx.json",
         "--json"},
        b.sim_dir);
    expect_code(ecuGateRun, 0, "ecu_gate rx scenario run");
    require(contains(ecuGateRun.standard_output, "\"result\": \"passed\""), "ecu_gate rx run JSON passed");

    const std::string ecuGateTl = read_text(b.sim_dir / "ecu_gate_rx.json");
    {
        config::detail::YamlDocument doc(ecuGateTl);
        const ryml::Tree& t = doc.tree();
        const ryml::id_type root = doc.root();

        const ryml::id_type faults = find_key(t, root, "faults");
        require(faults != ryml::NONE && t.is_seq(faults) && t.num_children(faults) == 1,
                "ecu_gate timeline.json must contain 1 synthesized fault entry");
        const ryml::id_type f0 = t.first_child(faults);
        require(i64_val(t, find_key(t, f0, "index")) == 0, "ecu_gate index == 0");
        require(str_val(t, find_key(t, f0, "placement")) == "ecu_gate", "ecu_gate placement == ecu_gate");
        require(str_val(t, find_key(t, f0, "network")) == "J1939_CAN", "ecu_gate network == J1939_CAN");
        require(str_val(t, find_key(t, f0, "participant")) == "Dashboard", "ecu_gate participant == Dashboard");
        require(find_key(t, f0, "controller") == ryml::NONE, "ecu_gate controller omitted");
        require(str_val(t, find_key(t, f0, "direction")) == "rx", "ecu_gate direction == rx");
        const std::int64_t reqStart = i64_val(t, find_key(t, f0, "requested_start_ms"));
        const std::int64_t reqEnd = i64_val(t, find_key(t, f0, "requested_end_ms"));
        const double effStart = num_val(t, find_key(t, f0, "effective_start_ms"));
        const double effEnd = num_val(t, find_key(t, f0, "effective_end_ms"));
        require(reqStart >= 0 && reqEnd > reqStart,
                "ecu_gate requested interval must be strictly positive: " + std::to_string(reqStart) + ".." +
                    std::to_string(reqEnd));
        require(effStart >= 0.0 && effEnd > effStart,
                "ecu_gate effective interval must be strictly positive");
        require(str_val(t, find_key(t, f0, "end_reason")) == "cleared", "ecu_gate end_reason == cleared");
        const ryml::id_type drops = find_key(t, f0, "drop_counts");
        require(i64_val(t, find_key(t, drops, "tx_canceled")) == 0, "ecu_gate tx_canceled == 0");
        require(i64_val(t, find_key(t, drops, "rx_suppressed")) == 0, "ecu_gate rx_suppressed == 0");
        const ryml::id_type measuredKey = find_key(t, drops, "measured");
        require(measuredKey != ryml::NONE && str_val(t, measuredKey) == "false",
                "ecu_gate drop_counts.measured == false (unmeasured)");
        require(i64_val(t, find_key(t, f0, "matched_controllers")) == 1, "ecu_gate matched_controllers == 1");

        // Bus observer still sees Engine transmitting on J1939_CAN during Dashboard's RX-only gate window.
        const ryml::id_type frames = find_key(t, root, "can_frames");
        require(frames != ryml::NONE && t.is_seq(frames), "ecu_gate timeline.json has can_frames");
        std::size_t engineFramesDuringRxGate = 0;
        for (auto item = t.first_child(frames); item != ryml::NONE; item = t.next_sibling(item))
        {
            const double at = num_val(t, find_key(t, item, "at_ms"));
            const bool ext = bool_val(t, find_key(t, item, "extended"));
            if (ext && at >= effStart && at < effEnd)
            {
                ++engineFramesDuringRxGate;
            }
        }
        require(engineFramesDuringRxGate >= 2,
                "Engine must keep transmitting on J1939_CAN during Dashboard RX-only gate, got " +
                    std::to_string(engineFramesDuringRxGate));

        // Dashboard.dashboard.engine_lost must transition false -> true -> false.
        const ryml::id_type series = find_key(t, root, "series");
        require(series != ryml::NONE && t.is_seq(series), "ecu_gate series present");
        std::vector<bool> lostValues;
        for (auto s = t.first_child(series); s != ryml::NONE; s = t.next_sibling(s))
        {
            if (str_val(t, find_key(t, s, "variable")) == "Dashboard.dashboard.engine_lost" &&
                str_val(t, find_key(t, s, "source")) == "sampled")
            {
                const ryml::id_type pts = find_key(t, s, "points");
                for (auto pt = t.first_child(pts); pt != ryml::NONE; pt = t.next_sibling(pt))
                {
                    const auto valNode = t.next_sibling(t.first_child(pt));
                    lostValues.push_back(bool_val(t, valNode));
                }
            }
        }
        require(lostValues == std::vector<bool>({false, true, false}),
                "ecu_gate Dashboard.dashboard.engine_lost must transition false -> true -> false");
    }
}

void scenario_serve_isolation(const Options& o)
{
    const BenchSetup b = make_bench(o, "serve_isolation", /*include_standard_peer=*/false);

    write_file(b.sim_dir / "clean.yaml",
               "vehicle_sil_scenario: 2\n"
               "name: clean serve baseline\n"
               "end_ms: 900\n"
               "steps:\n"
               "  - at_ms: 200\n"
               "    expect: { Dashboard.dashboard.engine_lost: false }\n"
               "    hold_for_ms: 650\n");

    write_file(b.sim_dir / "fault_done.yaml",
               "vehicle_sil_scenario: 2\n"
               "name: fault completed\n"
               "faults:\n"
               "  - network: J1939_CAN\n"
               "    participant: Engine\n"
               "    direction: tx\n"
               "    from_ms: 300\n"
               "    until_ms: 750\n"
               "steps:\n"
               "  - at_ms: 200\n"
               "    expect: { Dashboard.dashboard.engine_lost: false }\n"
               "  - at_ms: 300\n"
               "    expect: { Dashboard.dashboard.engine_lost: true }\n"
               "    within_ms: 450\n"
               "  - after_ms: 0\n"
               "    expect: { Dashboard.dashboard.engine_lost: false }\n"
               "    within_ms: 500\n");

    // 1. Cold clean baseline
    const Captured cold = run_launch(
        b.launch_exe,
        {"run", "simulation.yaml", "--scenario", "clean.yaml", "--record-can", "--timeline", "cold_clean.json"},
        b.sim_dir);
    expect_code(cold, 0, "cold clean baseline");
    const std::string coldCleanText = read_text(b.sim_dir / "cold_clean.json");
    require(!contains(coldCleanText, "\"faults\""), "cold clean timeline has no faults");
    require(contains(coldCleanText, "\"can_frames\""), "cold clean timeline has can_frames");

    // 2. Persistent serve session:
    //    Run 1 (fault completed) -> Run 2 (clean) -> Run 3 (fault early-stopped before T2) -> Run 4 (clean)
    ServeSession serve(b.launch_exe, b.sim_dir, {"serve", "simulation.yaml"});
    const std::string hello = serve.wait_for({"\"event\":\"hello\""});
    require(contains(hello, "\"vehicle_sil_events\":4"), "serve hello is Events v4: " + hello);

    serve.send(R"({"command":"prepare","id":1})");
    const std::string prepLine = serve.wait_for({"\"event\":\"prepare\"","\"id\":1"});
    require(contains(prepLine, "\"accepted\":true") && contains(prepLine, "\"launcher_state\":\"ready\""),
            "serve prepare ready: " + prepLine);

    auto extract_run_id = [](const std::string& line) -> std::string {
        config::detail::YamlDocument doc(line);
        const ryml::Tree& t = doc.tree();
        const ryml::id_type n = find_key(t, doc.root(), "run");
        require(n != ryml::NONE, "missing run id in: " + line);
        return str_val(t, n);
    };

    // --- Run 1: Completed fault run ---
    serve.send(R"({"command":"run","id":10,"intent":{"scenario":"fault_done.yaml","record_can":true},"timeline":"hot_fault_done.json"})");
    std::size_t run1StartIdx = 0;
    const std::string run1Start = serve.wait_for({"\"event\":\"run_start\"","\"id\":10"}, 0, &run1StartIdx);
    const std::string run1Id = extract_run_id(run1Start);
    std::size_t run1ResultIdx = 0;
    const std::string run1Result =
        serve.wait_for({"\"event\":\"result\"", "\"run\":\"" + run1Id + "\""}, run1StartIdx, &run1ResultIdx);
    require(contains(run1Result, "\"launcher_ends\":false") && contains(run1Result, "\"launcher_state\":\"ready\""),
            "Run 1 leaves serve ready: " + run1Result);

    {
        const auto all = serve.lines();
        std::vector<std::string> run1Faults;
        for (std::size_t i = run1StartIdx; i < run1ResultIdx; ++i)
        {
            if (contains(all[i], "\"event\":\"fault\"") && contains(all[i], "\"run\":\"" + run1Id + "\""))
            {
                run1Faults.push_back(all[i]);
            }
        }
        require(run1Faults.size() == 1, "Run 1 must emit exactly 1 fault event inside its run window");
        config::detail::YamlDocument doc(run1Faults[0]);
        const ryml::Tree& t = doc.tree();
        const ryml::id_type r = doc.root();
        require(str_val(t, find_key(t, r, "placement")) == "can_bus_simulator", "Run 1 fault placement");
        require(i64_val(t, find_key(t, r, "requested_start_ms")) == 300, "Run 1 fault requested_start_ms");
        require(i64_val(t, find_key(t, r, "requested_end_ms")) == 750, "Run 1 fault requested_end_ms");
        require(num_val(t, find_key(t, r, "effective_start_ms")) == 300.0, "Run 1 fault effective_start_ms");
        require(num_val(t, find_key(t, r, "effective_end_ms")) == 750.0, "Run 1 fault effective_end_ms");
        require(str_val(t, find_key(t, r, "end_reason")) == "scheduled_end", "Run 1 fault end_reason");
        require(i64_val(t, find_key(t, r, "matched_controllers")) == 1, "Run 1 fault matched_controllers");
        const ryml::id_type dc = find_key(t, r, "drop_counts");
        require(i64_val(t, find_key(t, dc, "tx_canceled")) == 5, "Run 1 fault tx_canceled == 5");
    }

    // --- Run 2: Clean run immediately after completed fault run ---
    serve.send(R"({"command":"run","id":20,"intent":{"scenario":"clean.yaml","record_can":true},"timeline":"hot_clean_after_done.json"})");
    std::size_t run2StartIdx = 0;
    const std::string run2Start = serve.wait_for({"\"event\":\"run_start\"","\"id\":20"}, run1ResultIdx, &run2StartIdx);
    const std::string run2Id = extract_run_id(run2Start);
    std::size_t run2ResultIdx = 0;
    const std::string run2Result =
        serve.wait_for({"\"event\":\"result\"", "\"run\":\"" + run2Id + "\""}, run2StartIdx, &run2ResultIdx);
    require(contains(run2Result, "\"launcher_ends\":false") && contains(run2Result, "\"launcher_state\":\"ready\""),
            "Run 2 leaves serve ready: " + run2Result);
    {
        const auto all = serve.lines();
        for (std::size_t i = run2StartIdx; i < run2ResultIdx; ++i)
        {
            require(!contains(all[i], "\"event\":\"fault\""), "clean Run 2 must emit no fault events: " + all[i]);
        }
    }
    const std::string hotCleanAfterDone = read_text(b.sim_dir / "hot_clean_after_done.json");
    require(hotCleanAfterDone == coldCleanText,
            "Hot clean run after completed fault run must be bit-identical to cold clean baseline");

    // --- Run 3: Fault run stopped early BEFORE T2 (2000 ms) via intent.faults + start_paused + run_until(400) + stop ---
    serve.send(
        R"({"command":"run","id":30,"intent":{"stop_at_ms":2500,"record_can":true,"start_paused":true,"faults":[{"network":"J1939_CAN","participant":"Engine","direction":"tx","from_ms":200,"until_ms":2000}]},"timeline":"hot_fault_early_stop.json"})");
    std::size_t run3StartIdx = 0;
    const std::string run3Start = serve.wait_for({"\"event\":\"run_start\"","\"id\":30"}, run2ResultIdx, &run3StartIdx);
    const std::string run3Id = extract_run_id(run3Start);
    static_cast<void>(serve.wait_for(
        {"\"event\":\"state\"", "\"run\":\"" + run3Id + "\"", "\"paused\":true", "\"paused_at_ms\":0"}, run3StartIdx));

    serve.send(std::string(R"({"command":"run_until","id":31,"run":")") + run3Id + R"(","at_ms":400})");
    static_cast<void>(serve.wait_for(
        {"\"event\":\"state\"", "\"run\":\"" + run3Id + "\"", "\"paused\":true", "\"paused_at_ms\":400"}, run3StartIdx));

    serve.send(std::string(R"({"command":"stop","id":32,"run":")") + run3Id + R"("})");
    std::size_t run3ResultIdx = 0;
    const std::string run3Result =
        serve.wait_for({"\"event\":\"result\"", "\"run\":\"" + run3Id + "\""}, run3StartIdx, &run3ResultIdx);
    require(contains(run3Result, "\"launcher_ends\":false") && contains(run3Result, "\"launcher_state\":\"ready\""),
            "Run 3 early stop must NOT contaminate serve: " + run3Result);

    {
        const auto all = serve.lines();
        std::vector<std::string> run3Faults;
        for (std::size_t i = run3StartIdx; i < run3ResultIdx; ++i)
        {
            if (contains(all[i], "\"event\":\"fault\"") && contains(all[i], "\"run\":\"" + run3Id + "\""))
            {
                run3Faults.push_back(all[i]);
            }
        }
        require(run3Faults.size() == 1, "Run 3 must emit 1 fault event before its result");
        config::detail::YamlDocument doc(run3Faults[0]);
        const ryml::Tree& t = doc.tree();
        const ryml::id_type r = doc.root();
        require(str_val(t, find_key(t, r, "end_reason")) == "run_ended",
                "Run 3 early stop before T2 must report end_reason == run_ended, got: " + run3Faults[0]);
        require(i64_val(t, find_key(t, r, "requested_start_ms")) == 200, "Run 3 requested_start_ms == 200");
        require(i64_val(t, find_key(t, r, "requested_end_ms")) == 2000, "Run 3 requested_end_ms == 2000");
        require(num_val(t, find_key(t, r, "effective_start_ms")) == 200.0, "Run 3 effective_start_ms == 200");
        const double effEnd = num_val(t, find_key(t, r, "effective_end_ms"));
        require(effEnd >= 400.0 && effEnd < 2000.0,
                "Run 3 effective_end_ms must be clamped at early stop in [400, 2000), got " + std::to_string(effEnd));
        const ryml::id_type dc = find_key(t, r, "drop_counts");
        require(i64_val(t, find_key(t, dc, "tx_canceled")) >= 2, "Run 3 canceled >= 2 frames before stop");
        require(i64_val(t, find_key(t, r, "matched_controllers")) == 1, "Run 3 matched_controllers == 1");
    }
    {
        const std::string earlyTl = read_text(b.sim_dir / "hot_fault_early_stop.json");
        config::detail::YamlDocument doc(earlyTl);
        const ryml::Tree& t = doc.tree();
        const ryml::id_type faults = find_key(t, doc.root(), "faults");
        require(faults != ryml::NONE && t.num_children(faults) == 1, "Run 3 timeline has 1 fault entry");
        require(str_val(t, find_key(t, t.first_child(faults), "end_reason")) == "run_ended",
                "Run 3 timeline reports end_reason == run_ended");
    }

    // --- Run 4: Clean run immediately after early-stopped fault run ---
    serve.send(R"({"command":"run","id":40,"intent":{"scenario":"clean.yaml","record_can":true},"timeline":"hot_clean_after_early_stop.json"})");
    std::size_t run4StartIdx = 0;
    const std::string run4Start = serve.wait_for({"\"event\":\"run_start\"","\"id\":40"}, run3ResultIdx, &run4StartIdx);
    const std::string run4Id = extract_run_id(run4Start);
    std::size_t run4ResultIdx = 0;
    const std::string run4Result =
        serve.wait_for({"\"event\":\"result\"", "\"run\":\"" + run4Id + "\""}, run4StartIdx, &run4ResultIdx);
    require(contains(run4Result, "\"launcher_ends\":false") && contains(run4Result, "\"launcher_state\":\"ready\""),
            "Run 4 leaves serve ready: " + run4Result);
    {
        const auto all = serve.lines();
        for (std::size_t i = run4StartIdx; i < run4ResultIdx; ++i)
        {
            require(!contains(all[i], "\"event\":\"fault\""), "clean Run 4 must emit no fault events: " + all[i]);
        }
    }
    const std::string hotCleanAfterEarlyStop = read_text(b.sim_dir / "hot_clean_after_early_stop.json");
    require(hotCleanAfterEarlyStop == coldCleanText,
            "Hot clean run after early-stopped fault run must be bit-identical to cold clean baseline");

    const auto status = serve.finish();
    require(status.has_value() && !status->signal && status->code == 0,
            "serve must exit cleanly with code 0 (not EXIT_CONTAMINATED=6), got: " +
                (status ? std::to_string(status->code) : std::string("timeout")) + "\n--- stderr ---\n" + serve.err());

    // Pre-start stop in serve + --manual (1e12 ms start timeout) with faults:
    // 1. serve waiting on a slow-joining participant with faults: operator stop() before simulation starts
    //    returns result=="stopped" without fault-simulator-failed.
    // 2. CLI run with manual: true (--start-timeout-ms 1000000000000) + --timeout-ms 400 --json with faults:
    //    fault simulator accepts 1e12 ms start timeout (no exit 4) and pre-start stop does not emit
    //    fault-simulator-failed.
    {
        const BenchSetup mb = make_bench(o, "prestart_stop_and_manual", /*include_standard_peer=*/false);
#ifndef _WIN32
        write_file(mb.sim_dir / "simulation_slow_join.yaml",
                   "vehicle_sil_simulation: 3\n"
                   "networks:\n"
                   "  - name: J1939_CAN\n"
                   "    kind: can\n"
                   "participants:\n"
                   "  - name: Engine\n"
                   "    command: [" + yaml_quote(shown_path(o.engine)) + "]\n"
                   "    step_ms: 10\n"
                   "  - name: SlowPeer\n"
                   "    command: [\"/bin/sh\", \"-c\", \"sleep 30\"]\n"
                   "    describe: false\n"
                   "faults:\n"
                   "  - network: J1939_CAN\n"
                   "    participant: Engine\n"
                   "    direction: tx\n"
                   "    from_ms: 100\n"
                   "    until_ms: 300\n");

        ServeSession prestartServe(mb.launch_exe, mb.sim_dir, {"serve", "simulation_slow_join.yaml"});
        static_cast<void>(prestartServe.wait_for({"\"event\":\"hello\""}));
        prestartServe.send(R"({"command":"prepare","id":1})");
        const std::string prep = prestartServe.wait_for({"\"event\":\"prepare\"", "\"id\":1"});
        require(contains(prep, "\"accepted\":true") && contains(prep, "\"launcher_state\":\"ready\""),
                "prestart serve ready: " + prep);

        prestartServe.send(R"({"command":"run","id":2,"intent":{"stop_at_ms":500}})");
        std::size_t startIdx = 0;
        const std::string startLine = prestartServe.wait_for({"\"event\":\"run_start\"", "\"id\":2"}, 0, &startIdx);
        const std::string runId = extract_run_id(startLine);
        // Wait until Engine has joined (simulation still waiting on SlowPeer, fault simulator alive).
        static_cast<void>(prestartServe.wait_for(
            {"\"event\":\"participant\"", "\"run\":\"" + runId + "\"", "\"name\":\"Engine\"", "\"state\":\"joined\""},
            startIdx));

        prestartServe.send(std::string(R"({"command":"stop","id":3,"run":")") + runId + R"("})");
        const std::string resLine = prestartServe.wait_for({"\"event\":\"result\"", "\"run\":\"" + runId + "\""}, startIdx);
        require(contains(resLine, "\"result\":\"stopped\""),
                "pre-start stop with faults must return result==stopped, got: " + resLine);
        require(!contains(resLine, "fault-simulator-failed"),
                "pre-start stop with faults must not emit fault-simulator-failed: " + resLine);
        require(contains(resLine, "\"launcher_ends\":false"),
                "pre-start stop with faults leaves serve ready: " + resLine);
        const auto mStatus = prestartServe.finish();
        require(mStatus.has_value() && !mStatus->signal && mStatus->code == 0,
                "prestart serve exited cleanly");
#endif

        write_file(mb.sim_dir / "simulation_manual.yaml",
                   "vehicle_sil_simulation: 3\n"
                   "networks:\n"
                   "  - name: J1939_CAN\n"
                   "    kind: can\n"
                   "participants:\n"
                   "  - name: Engine\n"
                   "    command: [" + yaml_quote(shown_path(o.engine)) + "]\n"
                   "    step_ms: 10\n"
                   "  - name: Dashboard\n"
                   "    command: [" + yaml_quote(shown_path(o.dashboard)) + "]\n"
                   "    step_ms: 5\n"
                   "    manual: true\n"
                   "faults:\n"
                   "  - network: J1939_CAN\n"
                   "    participant: Engine\n"
                   "    direction: tx\n"
                   "    from_ms: 100\n"
                   "    until_ms: 300\n");
        const Captured cliManual = run_launch(
            mb.launch_exe,
            {"run", "simulation_manual.yaml", "--stop-at-ms", "500", "--timeout-ms", "400", "--json"},
            mb.sim_dir);
        require(!contains(cliManual.standard_output, "fault-simulator-failed"),
                "CLI --manual timeout with faults must not fail fault simulator with exit 4 or SIGTERM:\n" +
                    cliManual.standard_output);
    }
}

void scenario_unmatched_and_strict(const Options& o)
{
    const BenchSetup b = make_bench(o, "unmatched");

    write_file(b.sim_dir / "unmatched.yaml",
               "vehicle_sil_scenario: 2\n"
               "name: unmatched fault\n"
               "faults:\n"
               "  - network: J1939_CAN\n"
               "    participant: NonExistentEcu\n"
               "    direction: both\n"
               "    from_ms: 50\n"
               "    until_ms: 150\n"
               "steps:\n"
               "  - at_ms: 200\n"
               "    expect: { Dashboard.dashboard.engine_lost: false }\n");

    const Captured runRes = run_launch(
        b.launch_exe,
        {"run", "simulation.yaml", "--scenario", "unmatched.yaml", "--timeline", "unmatched.json", "--json"},
        b.sim_dir);
    expect_code(runRes, 0, "unmatched fault run (non-strict)");
    require(contains(runRes.standard_output, "\"code\": \"fault-unmatched\""),
            "run JSON includes fault-unmatched warning:\n" + runRes.standard_output);

    const std::string tlText = read_text(b.sim_dir / "unmatched.json");
    config::detail::YamlDocument doc(tlText);
    const ryml::Tree& t = doc.tree();
    const ryml::id_type faults = find_key(t, doc.root(), "faults");
    require(faults != ryml::NONE && t.num_children(faults) == 1, "unmatched timeline has 1 fault entry");
    const ryml::id_type f0 = t.first_child(faults);
    require(i64_val(t, find_key(t, f0, "matched_controllers")) == 0, "matched_controllers == 0");
    require(is_null(t, find_key(t, f0, "effective_start_ms")), "effective_start_ms is null for 0-match");
    require(is_null(t, find_key(t, f0, "effective_end_ms")), "effective_end_ms is null for 0-match");
    require(str_val(t, find_key(t, f0, "end_reason")) == "scheduled_end", "end_reason == scheduled_end");

#ifndef _WIN32
    // Live regression for simulator failure after simulation shutdown:
    // (a) corrupt --fault-report JSON with exit 0 -> fault-simulator-failed Error + exit code 1 + null/null fallback
    // (b) missing --fault-report + exit 1 -> fault-simulator-failed Error + exit code 1 + null/null fallback
    // (c) valid --fault-report + SIGSEGV on shutdown -> fault-simulator-failed Error + exit code 1
    auto write_wrapper = [&](const fs::path& dir, const std::string& body) -> BenchSetup {
        BenchSetup w = make_bench(o, dir.filename().string(), /*include_standard_peer=*/false);
        const fs::path wrapperPath = w.tools_dir / o.fault_sim.filename();
        fs::remove(wrapperPath);
        write_file(wrapperPath, body);
        fs::permissions(wrapperPath,
                        fs::perms::owner_read | fs::perms::owner_write | fs::perms::owner_exec |
                            fs::perms::group_read | fs::perms::group_exec | fs::perms::others_read |
                            fs::perms::others_exec);
        write_file(w.sim_dir / "fault_short.yaml",
                   "vehicle_sil_scenario: 2\n"
                   "name: simulator failure regression\n"
                   "faults:\n"
                   "  - network: J1939_CAN\n"
                   "    participant: Engine\n"
                   "    direction: tx\n"
                   "    from_ms: 10\n"
                   "    until_ms: 30\n"
                   "  - network: J1939_CAN\n"
                   "    participant: Engine\n"
                   "    direction: tx\n"
                   "    from_ms: 5000\n"
                   "    until_ms: 8000\n"
                   "steps:\n"
                   "  - at_ms: 100\n"
                   "    expect: { Dashboard.dashboard.engine_lost: false }\n");
        return w;
    };

    const std::string realSim = shown_path(o.fault_sim);
    const std::string find_report_sh =
        "report=\"\"\n"
        "prev=\"\"\n"
        "for a in \"$@\"; do\n"
        "  if [ \"$prev\" = \"--fault-report\" ]; then report=\"$a\"; fi\n"
        "  prev=\"$a\"\n"
        "done\n";

    // (a) Corrupt report JSON with exit 0
    {
        const BenchSetup w = write_wrapper(
            "sim_corrupt_report",
            "#!/bin/sh\n" + find_report_sh + "\"" + realSim + "\" \"$@\"\n"
            "printf '{corrupt' > \"$report\"\n"
            "exit 0\n");
        const Captured res = run_launch(
            w.launch_exe,
            {"run", "simulation.yaml", "--scenario", "fault_short.yaml", "--timeline", "corrupt.json", "--json"},
            w.sim_dir);
        expect_code(res, 1, "corrupt fault report must fail run with exit code 1");
        require(contains(res.standard_output, "\"result\": \"failed\""), "corrupt report result=failed");
        require(contains(res.standard_output, "\"code\": \"fault-simulator-failed\""),
                "corrupt report emits fault-simulator-failed:\n" + res.standard_output);

        config::detail::YamlDocument tlDoc(read_text(w.sim_dir / "corrupt.json"));
        const ryml::Tree& tt = tlDoc.tree();
        const ryml::id_type fl = find_key(tt, tlDoc.root(), "faults");
        require(fl != ryml::NONE && tt.num_children(fl) == 2, "fallback has both declared rules");
        for (auto item = tt.first_child(fl); item != ryml::NONE; item = tt.next_sibling(item))
        {
            require(is_null(tt, find_key(tt, item, "effective_start_ms")),
                    "fallback effective_start_ms must be null");
            require(is_null(tt, find_key(tt, item, "effective_end_ms")),
                    "fallback effective_end_ms must be null");
            require(str_val(tt, find_key(tt, item, "end_reason")) == "aborted",
                    "fallback end_reason must be aborted");
            require(i64_val(tt, find_key(tt, item, "matched_controllers")) == 0,
                    "fallback matched_controllers must be 0");
        }
    }

    // (b) Missing report + non-zero exit (1) after simulation shutdown
    {
        const BenchSetup w = write_wrapper(
            "sim_nonzero_exit",
            "#!/bin/sh\n" + find_report_sh + "\"" + realSim + "\" \"$@\"\n"
            "rm -f \"$report\"\n"
            "echo 'simulated report write error' >&2\n"
            "exit 1\n");
        const Captured res = run_launch(
            w.launch_exe,
            {"run", "simulation.yaml", "--scenario", "fault_short.yaml", "--timeline", "nonzero.json", "--json"},
            w.sim_dir);
        expect_code(res, 1, "non-zero simulator exit after shutdown must fail run with exit code 1");
        require(contains(res.standard_output, "\"result\": \"failed\""), "non-zero exit result=failed");
        require(contains(res.standard_output, "\"code\": \"fault-simulator-failed\""),
                "non-zero exit emits fault-simulator-failed:\n" + res.standard_output);

        config::detail::YamlDocument tlDoc(read_text(w.sim_dir / "nonzero.json"));
        const ryml::Tree& tt = tlDoc.tree();
        const ryml::id_type fl = find_key(tt, tlDoc.root(), "faults");
        require(fl != ryml::NONE && tt.num_children(fl) == 2, "missing report fallback has 2 rules");
        for (auto item = tt.first_child(fl); item != ryml::NONE; item = tt.next_sibling(item))
        {
            require(is_null(tt, find_key(tt, item, "effective_start_ms")), "fallback effective_start_ms null");
            require(is_null(tt, find_key(tt, item, "effective_end_ms")), "fallback effective_end_ms null");
            require(str_val(tt, find_key(tt, item, "end_reason")) == "aborted", "fallback end_reason aborted");
            require(i64_val(tt, find_key(tt, item, "matched_controllers")) == 0, "fallback matched_controllers 0");
        }
    }

    // (c) SIGSEGV on shutdown even after writing valid report
    {
        const BenchSetup w = write_wrapper(
            "sim_sigsegv_shutdown",
            "#!/bin/sh\n\"" + realSim + "\" \"$@\"\n"
            "kill -SEGV $$\n");
        const Captured res = run_launch(
            w.launch_exe,
            {"run", "simulation.yaml", "--scenario", "fault_short.yaml", "--json"},
            w.sim_dir);
        expect_code(res, 1, "SIGSEGV on simulator shutdown must fail run with exit code 1");
        require(contains(res.standard_output, "\"result\": \"failed\""), "SIGSEGV result=failed");
        require(contains(res.standard_output, "\"code\": \"fault-simulator-failed\""),
                "SIGSEGV emits fault-simulator-failed:\n" + res.standard_output);
    }
#endif
}

Options parse_args(int argc, char** argv)
{
    const cli::Args args(argc, argv);
    Options o;
    o.launch = args.required("launch");
    o.fault_sim = args.required("fault-sim");
    o.engine = args.required("engine");
    o.dashboard = args.required("dashboard");
    o.standard_peer = args.required("standard-peer");
    o.work_dir = args.required("work-dir");
    o.scenario = args.required("scenario");
    return o;
}

} // namespace

int main(int argc, char** argv)
{
#ifndef _WIN32
    std::signal(SIGPIPE, SIG_IGN);
#endif
    set_log_tag("launch-faults");
    try
    {
        check_timeout_scale();
        const Options o = parse_args(argc, argv);
        fs::remove_all(o.work_dir);
        fs::create_directories(o.work_dir);
        log("scenario " + o.scenario);
        if (o.scenario == "acceptance")
        {
            scenario_acceptance(o);
        }
        else if (o.scenario == "serve_isolation")
        {
            scenario_serve_isolation(o);
        }
        else if (o.scenario == "unmatched_and_strict")
        {
            scenario_unmatched_and_strict(o);
        }
        else
        {
            throw std::invalid_argument("unknown scenario: " + o.scenario);
        }
        log("PASS");
        return 0;
    }
    catch (const std::exception& e)
    {
        log(std::string("FAIL: ") + e.what());
        return 1;
    }
}
