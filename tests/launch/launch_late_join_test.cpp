// SPDX-License-Identifier: MIT
//
// End-to-end integration tests for mid-run individual ECU late-join, same-name restart,
// capability/failure reaping, paused lifecycle races, and real-gRPC GetSnapshot settling.
//
// usage: vehicle_sil_launch_late_join_test <test ECU executable> <scratch directory> <process helper> <part>
#include "test_timeout_scale.hpp"
#include "usecases/peer_start.hpp"

#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/launch/events.hpp"
#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/runner/detail/run_detail.hpp"

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <cerrno>
#include <csignal>
#include <unistd.h>
#endif

#ifdef VEHICLE_SIL_TEST_HAS_CONTROL_GRPC
#include "vehicle_sil/control/v1/control.grpc.pb.h"
#include <grpcpp/grpcpp.h>
#endif

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <exception>
#include <filesystem>
#include <fstream>
#include <functional>
#include <future>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using vehicle_sil::test::scaled_timeout;
namespace fs = std::filesystem;

constexpr int kStopSource = runner::stop_source::kStopCommand;

void require(bool condition, const std::string& what)
{
    if (!condition)
    {
        throw std::runtime_error(what);
    }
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

std::string read_file_text(const fs::path& path)
{
    std::ifstream in(path, std::ios::binary);
    if (!in)
    {
        return {};
    }
    std::ostringstream oss;
    oss << in.rdbuf();
    return oss.str();
}

void write_file_atomic(const fs::path& path, const std::string& content)
{
    static std::atomic<std::uint64_t> seq{0};
    fs::create_directories(path.parent_path());
    fs::path tmp = path;
    tmp += "." + std::to_string(++seq) + ".tmp";
    {
        std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
        require(static_cast<bool>(out), "cannot open temp file " + process::utf8_from_path(tmp));
        out.write(content.data(), static_cast<std::streamsize>(content.size()));
        out.flush();
        require(static_cast<bool>(out), "cannot write temp file " + process::utf8_from_path(tmp));
    }
#ifdef _WIN32
    require(::MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING) != 0,
            "MoveFileExW failed for " + process::utf8_from_path(path));
#else
    fs::rename(tmp, path);
#endif
}

template <typename Pred>
void eventually(Pred&& pred, const std::string& what, std::chrono::milliseconds timeout = 30s)
{
    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(timeout);
    while (std::chrono::steady_clock::now() < deadline)
    {
        if (pred())
        {
            return;
        }
        std::this_thread::sleep_for(5ms);
    }
    require(pred(), "timed out waiting for " + what);
}

bool file_exists(const fs::path& path)
{
    std::error_code ec;
    return fs::exists(path, ec) && !ec;
}

long read_pid_file(const fs::path& path)
{
    eventually([&] { return file_exists(path); }, "pid file " + process::utf8_from_path(path));
    const std::string text = read_file_text(path);
    require(!text.empty(), "empty pid file " + process::utf8_from_path(path));
    return std::stol(text);
}

bool process_alive(long pid)
{
    if (pid <= 0)
    {
        return false;
    }
#ifdef _WIN32
    HANDLE h = ::OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, static_cast<DWORD>(pid));
    if (h == nullptr)
    {
        return false;
    }
    DWORD code = 0;
    const BOOL ok = ::GetExitCodeProcess(h, &code);
    ::CloseHandle(h);
    return ok != 0 && code == STILL_ACTIVE;
#else
    if (::kill(static_cast<pid_t>(pid), 0) == 0)
    {
        return true;
    }
    return errno == EPERM;
#endif
}

struct InvocationRecord
{
    long pid = 0;
    std::string mode{};
    std::string name{};
    std::vector<std::string> args{};
};

class InvocationTracker
{
public:
    explicit InvocationTracker(fs::path dir) : dir_(std::move(dir))
    {
        std::error_code ec;
        fs::remove_all(dir_, ec);
        fs::create_directories(dir_);
    }

    void enable_in(const fs::path& work_dir) const
    {
        write_file_atomic(work_dir / "test-ecu-record-invocations", process::shown_path(dir_) + "\n");
    }

    [[nodiscard]] std::vector<InvocationRecord> read_all() const
    {
        std::vector<InvocationRecord> out;
        std::error_code ec;
        if (!fs::exists(dir_, ec))
        {
            return out;
        }
        std::vector<fs::path> files;
        for (const auto& entry : fs::directory_iterator(dir_, ec))
        {
            if (entry.is_regular_file() && entry.path().extension() == ".rec")
            {
                files.push_back(entry.path());
            }
        }
        std::sort(files.begin(), files.end());
        for (const fs::path& f : files)
        {
            std::ifstream in(f);
            InvocationRecord rec;
            for (std::string line; std::getline(in, line);)
            {
                if (!line.empty() && line.back() == '\r')
                {
                    line.pop_back();
                }
                if (line.rfind("pid=", 0) == 0)
                {
                    rec.pid = std::stol(line.substr(4));
                }
                else if (line.rfind("mode=", 0) == 0)
                {
                    rec.mode = line.substr(5);
                }
                else if (line.rfind("name=", 0) == 0)
                {
                    rec.name = line.substr(5);
                }
                else if (line.rfind("arg=", 0) == 0)
                {
                    rec.args.push_back(line.substr(4));
                }
            }
            out.push_back(std::move(rec));
        }
        return out;
    }

    [[nodiscard]] std::vector<InvocationRecord> matching(std::string_view name, std::string_view mode) const
    {
        std::vector<InvocationRecord> out;
        for (auto& rec : read_all())
        {
            if (rec.name == name && rec.mode == mode)
            {
                out.push_back(std::move(rec));
            }
        }
        return out;
    }

    [[nodiscard]] std::size_t count(std::string_view name, std::string_view mode) const
    {
        return matching(name, mode).size();
    }

private:
    fs::path dir_;
};

launch::RunRequest sim_of(const fs::path& dir, bool start_paused = false)
{
    launch::RunRequest req;
    req.host.config = process::shown_path(dir / "sim.yaml");
    req.intent.start_paused = start_paused;
    req.host.log_dir = dir / "logs";
    return req;
}

config::SimulationConfig read_sim_config(const fs::path& dir)
{
    const fs::path path = dir / "sim.yaml";
    const std::string text = read_file_text(path);
    require(!text.empty(), "failed to read " + process::utf8_from_path(path));
    config::ConfigRead read = config::read_config(text);
    require(read.config.has_value(), "failed to parse " + process::utf8_from_path(path));
    return std::move(*read.config);
}

std::optional<control::PeerInfo> find_peer_info(const control::Hub& hub, std::string_view name)
{
    for (const auto& info : hub.peers())
    {
        if (info.participant == name)
        {
            return info;
        }
    }
    return std::nullopt;
}

control::PeerInfo connected_peer_of(const control::Hub& hub, std::string_view name)
{
    const auto info = find_peer_info(hub, name);
    require(info.has_value() && info->connected && info->connection_id != 0 && !info->incarnation.empty(),
            "expected connected peer " + std::string(name));
    return *info;
}

std::optional<std::int64_t> try_int_value(const control::Hub& hub, const std::string& peer, const std::string& var)
{
    const auto snapshot = hub.latest(peer);
    if (!snapshot)
    {
        return std::nullopt;
    }
    const auto info = find_peer_info(hub, peer);
    if (!info)
    {
        return std::nullopt;
    }
    for (std::size_t i = 0; i < info->schema.size() && i < snapshot->values.size(); ++i)
    {
        if (info->schema[i].name == var && std::holds_alternative<std::int64_t>(snapshot->values[i]))
        {
            return std::get<std::int64_t>(snapshot->values[i]);
        }
    }
    return std::nullopt;
}

std::optional<bool> try_bool_value(const control::Hub& hub, const std::string& peer, const std::string& var)
{
    const auto snapshot = hub.latest(peer);
    if (!snapshot)
    {
        return std::nullopt;
    }
    const auto info = find_peer_info(hub, peer);
    if (!info)
    {
        return std::nullopt;
    }
    for (std::size_t i = 0; i < info->schema.size() && i < snapshot->values.size(); ++i)
    {
        if (info->schema[i].name == var && std::holds_alternative<bool>(snapshot->values[i]))
        {
            return std::get<bool>(snapshot->values[i]);
        }
    }
    return std::nullopt;
}

std::string format_findings(const std::vector<config::Finding>& findings)
{
    std::ostringstream oss;
    for (const auto& f : findings)
    {
        oss << "[" << f.code << "] " << f.message << "; ";
    }
    return oss.str();
}

std::optional<std::int64_t> int_from_snapshot(const control::PeerInfo& info, const control::Snapshot& snapshot,
                                              std::string_view var)
{
    for (std::size_t i = 0; i < info.schema.size() && i < snapshot.values.size(); ++i)
    {
        if (info.schema[i].name == var && std::holds_alternative<std::int64_t>(snapshot.values[i]))
        {
            return std::get<std::int64_t>(snapshot.values[i]);
        }
    }
    return std::nullopt;
}

std::int64_t int_value_of(const control::Hub& hub, const std::string& peer, const std::string& var)
{
    const auto v = try_int_value(hub, peer, var);
    require(v.has_value(), "missing int variable " + peer + "." + var);
    return *v;
}

std::uint64_t peer_generation_of(const control::Hub& hub, std::string_view peer, control::ConnectionId conn_id,
                                 std::string_view inc)
{
    std::uint64_t gen = 0;
    const bool ok = hub.with_connected_peer(peer, conn_id, inc,
                                            [&](control::ConnectionId, std::string_view, std::uint64_t g) { gen = g; });
    require(ok, "with_connected_peer failed for " + std::string(peer));
    return gen;
}

struct SyncPeerStopResult
{
    runner::PeerStopIntake intake{};
    std::optional<runner::PeerStopDecision> decision{};
    std::optional<runner::PeerStopOutcome> outcome{};
};

SyncPeerStopResult sync_peer_stop(runner::RunControls& controls, const std::string& participant,
                                  control::ConnectionId conn_id, const std::string& incarnation)
{
    auto dec_p = std::make_shared<std::promise<runner::PeerStopDecision>>();
    auto dec_f = dec_p->get_future();
    auto out_p = std::make_shared<std::promise<runner::PeerStopOutcome>>();
    auto out_f = out_p->get_future();

    runner::PeerStopRequest req;
    req.participant = participant;
    req.connection_id = conn_id;
    req.incarnation = incarnation;
    req.on_decision = [dec_p](const runner::PeerStopDecision& d) { dec_p->set_value(d); };
    req.on_complete = [out_p](const runner::PeerStopOutcome& o) { out_p->set_value(o); };

    SyncPeerStopResult res;
    res.intake = controls.request_peer_stop(std::move(req));
    if (!res.intake.accepted_for_watch)
    {
        return res;
    }
    require(dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready,
            "timed out waiting for PeerStopDecision for " + participant);
    res.decision = dec_f.get();
    require(out_f.wait_for(scaled_timeout(60s)) == std::future_status::ready,
            "timed out waiting for PeerStopOutcome for " + participant);
    res.outcome = out_f.get();
    return res;
}

struct SyncPeerStartResult
{
    runner::PeerStartIntake intake{};
    std::optional<runner::PeerStartDecision> decision{};
    std::optional<runner::PeerStartOutcome> outcome{};
};

SyncPeerStartResult sync_peer_start(runner::RunControls& controls, runner::PeerStartRequest req)
{
    const std::string participant = req.participant;
    auto dec_p = std::make_shared<std::promise<runner::PeerStartDecision>>();
    auto dec_f = dec_p->get_future();
    auto out_p = std::make_shared<std::promise<runner::PeerStartOutcome>>();
    auto out_f = out_p->get_future();

    auto orig_dec = std::move(req.on_decision);
    auto orig_out = std::move(req.on_complete);
    req.on_decision = [dec_p, orig_dec = std::move(orig_dec)](const runner::PeerStartDecision& d) {
        if (orig_dec)
        {
            orig_dec(d);
        }
        dec_p->set_value(d);
    };
    req.on_complete = [out_p, orig_out = std::move(orig_out)](const runner::PeerStartOutcome& o) {
        if (orig_out)
        {
            orig_out(o);
        }
        out_p->set_value(o);
    };

    SyncPeerStartResult res;
    res.intake = controls.request_peer_start(std::move(req));
    if (!res.intake.accepted_for_watch)
    {
        return res;
    }
    require(dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready,
            "timed out waiting for PeerStartDecision for " + participant);
    res.decision = dec_f.get();
    require(out_f.wait_for(scaled_timeout(60s)) == std::future_status::ready,
            "timed out waiting for PeerStartOutcome for " + participant);
    res.outcome = out_f.get();
    return res;
}

struct HubLatch
{
    std::mutex mu;
    std::condition_variable cv;
    std::shared_ptr<control::Hub> hub;
    std::string abort_reason;

    void set(std::shared_ptr<control::Hub> h)
    {
        {
            const std::lock_guard lock(mu);
            hub = std::move(h);
        }
        cv.notify_all();
    }

    void abort(std::string reason)
    {
        {
            const std::lock_guard lock(mu);
            if (!hub && abort_reason.empty())
            {
                abort_reason = reason.empty() ? std::string("run exited before before_start") : std::move(reason);
            }
        }
        cv.notify_all();
    }

    std::shared_ptr<control::Hub> wait()
    {
        std::unique_lock lock(mu);
        require(cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr || !abort_reason.empty(); }),
                "timed out waiting for Hub");
        require(hub != nullptr, "run aborted before Hub became available: " + abort_reason);
        return hub;
    }
};

struct CheckedOccupants
{
    config::SimulationConfig config{};
    std::map<std::string, config::ParticipantResult> results{};
};

CheckedOccupants check_sim_occupants(const fs::path& dir)
{
    CheckedOccupants out;
    out.config = read_sim_config(dir);
    for (const auto& p : out.config.participants)
    {
        if (!p.enabled)
        {
            continue;
        }
        config::ParticipantConfig copy = p;
        auto described = launch::detail::describe_single_participant(
            copy, dir, launch::describe_by_running(scaled_timeout(15s), dir));
        require(described.result.status == config::ParticipantStatus::Described,
                "failed to describe enabled participant " + p.name);
        out.results.emplace(p.name, std::move(described.result));
    }
    return out;
}

std::vector<config::detail::ActiveOccupant> occupants_of(
    const config::SimulationConfig& cfg, const std::map<std::string, config::ParticipantResult>& results,
    const std::vector<std::string>& names)
{
    std::vector<config::detail::ActiveOccupant> out;
    for (const std::string& name : names)
    {
        config::detail::ActiveOccupant occ;
        for (const auto& p : cfg.participants)
        {
            if (p.name == name)
            {
                occ.effective_participant = p;
                occ.effective_participant.enabled = true;
                break;
            }
        }
        if (occ.effective_participant.name.empty())
        {
            occ.effective_participant.name = name;
            occ.effective_participant.enabled = true;
        }
        if (const auto it = results.find(name); it != results.end())
        {
            occ.result = it->second;
        }
        out.push_back(std::move(occ));
    }
    return out;
}

launch::detail::IndividualStartPreparation prepare_registered_mid_run(
    const config::SimulationConfig& fixed_cfg, const fs::path& base_dir, const std::string& name,
    const std::vector<config::detail::ActiveOccupant>& occupants,
    std::vector<control::Write> initial_inputs = {}, bool sample_every_step = false)
{
    launch::detail::IndividualStartRequest req;
    req.current_manager_id = "mgr-1";
    req.expected_manager_id = "mgr-1";
    req.current_run_id = std::string("run-1");
    req.expected_run_id = std::string("run-1");
    req.run_config = &fixed_cfg;
    req.run_participant_base = base_dir;
    req.occupants = occupants;
    req.registered_name = name;
    req.initial_inputs = std::move(initial_inputs);
    req.sample_every_step = sample_every_step;
    req.describe_timeout = scaled_timeout(15s);
    return launch::detail::prepare_mid_run_individual_start(std::move(req));
}

runner::PeerStartRequest make_runner_start_req(launch::detail::PreparedIndividualPeer prepared,
                                               const config::SimulationConfig& fixed_cfg, const fs::path& base_dir,
                                               std::vector<config::detail::ActiveOccupant> occupants,
                                               std::vector<config::detail::UnregisteredPeerOrigin> unreg_history = {})
{
    return launch::detail::make_mid_run_peer_start_request(
        std::move(prepared), [fixed_cfg, base_dir, occupants = std::move(occupants),
                              unreg_history = std::move(unreg_history)]() {
            launch::detail::IndividualRevalidationContext ctx;
            ctx.expected_manager_id = "mgr-1";
            ctx.current_manager_id = "mgr-1";
            ctx.expected_run_id = std::string("run-1");
            ctx.current_run_id = std::string("run-1");
            ctx.vehicle_config = &fixed_cfg;
            ctx.default_base = base_dir;
            ctx.occupants = occupants;
            ctx.unregistered_history = unreg_history;
            return ctx;
        });
}

void apply_time_cmd(runner::RunControls& controls, runner::Command cmd, const std::string& what)
{
    const runner::Command res = controls.time().apply(cmd, "control_server");
    require(res.accepted, what + " refused: " + res.reason + " (" + res.message + ")");
}

void step_and_wait_paused(runner::RunControls& controls, std::int64_t delta_ms, std::int64_t expected_ms,
                          const std::string& label)
{
    const std::uint64_t epoch_before = controls.time().time_epoch();
    runner::Command cmd = runner::Command::make("step");
    cmd.ms = delta_ms;
    apply_time_cmd(controls, std::move(cmd), label + ": step(" + std::to_string(delta_ms) + "ms)");
    require(controls.time().time_epoch() > epoch_before, label + ": time_epoch did not advance");
    eventually(
        [&] {
            const auto p = controls.time().wait_paused(200ms);
            return p.has_value() && *p == SimTime{std::chrono::milliseconds(expected_ms)};
        },
        label + ": pause at " + std::to_string(expected_ms) + "ms");
}

void run_until_and_wait_paused(runner::RunControls& controls, std::int64_t target_ms, const std::string& label)
{
    const std::uint64_t epoch_before = controls.time().time_epoch();
    runner::Command cmd = runner::Command::make("run_until");
    cmd.at_ms = target_ms;
    apply_time_cmd(controls, std::move(cmd), label + ": run_until(" + std::to_string(target_ms) + "ms)");
    require(controls.time().time_epoch() > epoch_before, label + ": time_epoch did not advance");
    eventually(
        [&] {
            const auto p = controls.time().wait_paused(200ms);
            return p.has_value() && *p == SimTime{std::chrono::milliseconds(target_ms)};
        },
        label + ": pause at " + std::to_string(target_ms) + "ms");
}

void request_global_stop(runner::StopRequests& stops, runner::RunControls& controls)
{
    stops.request(kStopSource);
    controls.publish();
}

// ============================================================================
// Part 1: Pure-SIL FreeRun simple-CAN stop, B continuation, same-name restart,
// initial_inputs once, stale write/stop rejection, reconnect vs restart gen,
// bidirectional CAN resume, and built-in bus gate variables intact/functional.
// ============================================================================
void freerun_simple_can_stop_and_same_name_restart(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
    const fs::path sub = dir / "freerun_simple_can";
    std::error_code ec;
    fs::remove_all(sub, ec);
    fs::create_directories(sub);

    write_file_atomic(sub / "A.behaviour", "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\nrange-variables\n");
    write_file_atomic(sub / "B.behaviour", "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\nrange-variables\n");
    write_file_atomic(sub / "sim.yaml",
                      "vehicle_sil_simulation: 3\n"
                      "networks:\n"
                      "  - name: CAN0\n"
                      "    kind: can\n"
                      "participants:\n"
                      "  - name: A\n"
                      "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                      "  - name: B\n"
                      "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");

    const CheckedOccupants checked = check_sim_occupants(sub);
    const config::SimulationConfig& fixed_cfg = checked.config;

    runner::StopRequests stops;
    runner::RunControls controls(stops, /*start_paused=*/false);
    HubLatch hub_latch;

    launch::RunRequest asked = sim_of(sub, /*start_paused=*/false);
    runner::RunObservers obs;
    obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
    launch::RunLent lent;
    lent.controls = &controls;

    std::exception_ptr driver_err;
    std::thread driver([&] {
        try
        {
            const std::shared_ptr<control::Hub> h = hub_latch.wait();

            // 1. Wait for initial bidirectional CAN between A and B.
            eventually(
                [&] {
                    const auto sa = try_int_value(*h, "A", "step_count");
                    const auto sb = try_int_value(*h, "B", "step_count");
                    const auto ha = try_int_value(*h, "A", "heard_frames");
                    const auto hb = try_int_value(*h, "B", "heard_frames");
                    return sa && *sa >= 3 && sb && *sb >= 3 && ha && *ha >= 2 && hb && *hb >= 2;
                },
                "initial bidirectional CAN between A and B");

            const control::PeerInfo old_a = connected_peer_of(*h, "A");
            const control::PeerInfo init_b = connected_peer_of(*h, "B");
            const long old_a_pid = read_pid_file(sub / "A.pid");
            const long b_pid = read_pid_file(sub / "B.pid");
            const std::uint64_t old_a_gen = peer_generation_of(*h, "A", old_a.connection_id, old_a.incarnation);
            require(old_a_gen == 1, "expected initial A generation == 1");
            require(old_a.first_step == std::optional<SimTime>(SimTime{}), "initial A first_step must be 0");

            // 2. Individually stop first-started A and confirm OS reap.
            const SyncPeerStopResult stop_a =
                sync_peer_stop(controls, "A", old_a.connection_id, old_a.incarnation);
            require(stop_a.intake.accepted_for_watch, "stop A intake rejected: " + stop_a.intake.detail);
            require(stop_a.decision && stop_a.decision->accepted, "stop A decision rejected");
            require(stop_a.outcome && stop_a.outcome->completion == runner::PeerStopCompletion::Stopped,
                    "stop A did not complete as Stopped");
            eventually([&] { return !process_alive(old_a_pid); }, "OS reap of old A PID");
            {
                const auto a_after = find_peer_info(*h, "A");
                require(!a_after || !a_after->connected, "stopped A must not remain connected in Hub");
            }
            fs::remove(sub / "A.pid", ec);

            // 3. Verify B continues computing, maintains its 10 ms period, and keeps CAN TX active while A is stopped.
            const std::int64_t b_steps_0 = int_value_of(*h, "B", "step_count");
            const std::int64_t b_last_0 = int_value_of(*h, "B", "last_step_ms");
            eventually(
                [&] {
                    const auto bs = try_int_value(*h, "B", "step_count");
                    const auto bl = try_int_value(*h, "B", "last_step_ms");
                    return bs && *bs >= b_steps_0 + 5 && bl && *bl > b_last_0;
                },
                "B continuation while A is stopped");
            {
                const control::PeerInfo b_now = connected_peer_of(*h, "B");
                const auto b_snap = h->latest("B");
                require(b_snap != nullptr, "missing B snapshot while A was stopped");
                const auto b_first = int_from_snapshot(b_now, *b_snap, "first_step_ms");
                const auto b_last = int_from_snapshot(b_now, *b_snap, "last_step_ms");
                const auto b_cnt = int_from_snapshot(b_now, *b_snap, "step_count");
                require(b_first && *b_first == 0 && b_cnt && *b_cnt > 1 && b_last &&
                            (*b_last - *b_first) == (*b_cnt - 1) * 10,
                        "B did not maintain its 10 ms step period while A was stopped");
                require(try_bool_value(*h, "B", "ecu.connected") == std::optional<bool>(true),
                        "B ecu.connected must remain true");
                require(try_bool_value(*h, "B", "ecu.bus.CAN0.tx") == std::optional<bool>(true),
                        "B ecu.bus.CAN0.tx must remain true while A is stopped");
                require(b_now.connection_id == init_b.connection_id && b_now.incarnation == init_b.incarnation,
                        "B connection changed while A was stopped");
                require(process_alive(b_pid), "B PID must remain alive while A is stopped");
                require(!controls.state().paused, "FreeRun must remain unpaused while B runs");
            }

            // 4. Restart A by the same name with initial_inputs (u = 42, u-setter-marker).
            const fs::path u_marker = sub / "A_u_writes.txt";
            write_file_atomic(sub / "A.behaviour",
                              "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\nrange-variables\n"
                              "u-setter-marker " + process::shown_path(u_marker) + "\n");

            const auto occ_b = occupants_of(fixed_cfg, checked.results, {"B"});
            launch::detail::IndividualStartPreparation prep = prepare_registered_mid_run(
                fixed_cfg, sub, "A", occ_b, {control::Write{"u", std::int64_t{42}}});
            require(prep.ready() && prep.prepared.has_value() && prep.prepared->initial_inputs.has_value(),
                    "prepare_mid_run_individual_start for A restart failed: " + format_findings(prep.findings));
            {
                // Verify InitialInputsHandoff::take_once() single-use semantics on a copy.
                launch::detail::InitialInputsHandoff probe = *prep.prepared->initial_inputs;
                const auto first_take = probe.take_once();
                const auto second_take = probe.take_once();
                require(first_take.has_value() && first_take->size() == 1 && !second_take.has_value(),
                        "InitialInputsHandoff::take_once() must yield writes once and then empty");
            }

            const std::int64_t b_heard_before_restart = int_value_of(*h, "B", "heard_frames");
            runner::PeerStartRequest start_req = make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ_b);
            const SyncPeerStartResult start_a = sync_peer_start(controls, std::move(start_req));
            require(start_a.intake.accepted_for_watch, "start A intake rejected: " + start_a.intake.detail);
            require(start_a.decision && start_a.decision->accepted, "start A decision rejected");
            require(start_a.outcome && start_a.outcome->completion == runner::PeerStartCompletion::Started,
                    "start A did not complete as Started: " + (start_a.outcome ? start_a.outcome->detail : "none"));

            const control::PeerInfo new_a = connected_peer_of(*h, "A");
            const long new_a_pid = read_pid_file(sub / "A.pid");
            require(new_a.connection_id > old_a.connection_id, "new A connection_id must exceed old");
            require(new_a.incarnation != old_a.incarnation, "new A incarnation must differ from old");
            require(new_a_pid != old_a_pid, "new A PID must differ from old");
            const std::uint64_t new_a_gen = peer_generation_of(*h, "A", new_a.connection_id, new_a.incarnation);
            require(new_a_gen == old_a_gen + 1, "restarted A incarnation_generation must increment");

            // Wait for restarted A's samples, initial input u==42 / u_writes==1, and resumed bidirectional CAN.
            eventually(
                [&] {
                    const auto sa = try_int_value(*h, "A", "step_count");
                    const auto u = try_int_value(*h, "A", "u");
                    const auto uw = try_int_value(*h, "A", "u_writes");
                    const auto ha = try_int_value(*h, "A", "heard_frames");
                    const auto hb = try_int_value(*h, "B", "heard_frames");
                    return sa && *sa >= 3 && u && *u == 42 && uw && *uw == 1 && ha && *ha >= 3 && hb &&
                           *hb >= b_heard_before_restart + 3;
                },
                "restarted A initial inputs and resumed bidirectional CAN");
            require(read_file_text(u_marker) == "1\n", "u-setter-marker expected exactly 1 initial write");
            {
                const control::PeerInfo refreshed_a = connected_peer_of(*h, "A");
                require(refreshed_a.first_step.has_value() && *refreshed_a.first_step > SimTime{},
                        "restarted A must observe non-zero first_step");
            }

            // 5. Stale write AND stale request_peer_stop targeting old (old_conn_id, old_incarnation) are BOTH rejected.
            {
                control::OperationRequest stale_write;
                stale_write.writes.push_back(control::PeerWrite{"A", "u", control::Value{std::int64_t{99}}, std::nullopt});
                stale_write.targets.push_back(control::WriteTarget{"A", old_a.incarnation, old_a.connection_id});
                const std::uint64_t seq = h->write_bound_targets(
                    std::move(stale_write), {{"A", control::PeerTarget{old_a.connection_id, old_a.incarnation}}});
                const auto res = h->wait_done(seq, scaled_timeout(10s));
                require(res.has_value() && res->targets.size() == 1 &&
                            res->targets[0].status == control::TargetStatus::Invalid &&
                            res->targets[0].applied_writes == std::optional<std::uint32_t>(0),
                        "stale bound write to old A must be rejected with Invalid / 0 applied");
            }
            {
                const SyncPeerStopResult stale_stop =
                    sync_peer_stop(controls, "A", old_a.connection_id, old_a.incarnation);
                require(stale_stop.intake.accepted_for_watch, "stale stop should reach watch arbitration");
                require(stale_stop.decision && !stale_stop.decision->accepted &&
                            stale_stop.decision->rejection == runner::PeerStopRejection::ConnectionMismatch,
                        "stale stop targeting old A must reject with ConnectionMismatch");
                require(stale_stop.outcome && stale_stop.outcome->completion == runner::PeerStopCompletion::Rejected,
                        "stale stop outcome must be Rejected");
            }
            // Confirm new A was completely unaffected by both stale requests.
            require(int_value_of(*h, "A", "u") == 42 && int_value_of(*h, "A", "u_writes") == 1,
                    "stale requests must not mutate new A");
            {
                const control::PeerInfo a_still = connected_peer_of(*h, "A");
                require(a_still.connection_id == new_a.connection_id && a_still.incarnation == new_a.incarnation,
                        "new A connection must remain intact after stale rejections");
            }

            // 6. Verify ecu.connected and ecu.bus.CAN0.{connected,tx,rx} are intact and functional on both A and B.
            for (const std::string& p : {std::string("A"), std::string("B")})
            {
                for (const char* var :
                     {"ecu.connected", "ecu.bus.CAN0.connected", "ecu.bus.CAN0.tx", "ecu.bus.CAN0.rx"})
                {
                    require(try_bool_value(*h, p, var) == std::optional<bool>(true),
                            p + "." + var + " must be true");
                }
            }
            {
                // Toggle A.ecu.bus.CAN0.tx false -> true using bound target of new A and verify CAN resumes.
                control::OperationRequest mute;
                mute.writes.push_back(control::PeerWrite{"A", "ecu.bus.CAN0.tx", control::Value{false}, std::nullopt});
                const auto mute_seq = h->write_bound_targets(
                    std::move(mute), {{"A", control::PeerTarget{new_a.connection_id, new_a.incarnation}}});
                const auto mute_res = h->wait_done(mute_seq, scaled_timeout(10s));
                require(mute_res && mute_res->targets.size() == 1 &&
                            mute_res->targets[0].status == control::TargetStatus::Applied,
                        "muting A.ecu.bus.CAN0.tx must apply");
                eventually([&] { return try_bool_value(*h, "A", "ecu.bus.CAN0.tx") == std::optional<bool>(false); },
                           "A.ecu.bus.CAN0.tx reflected false");

                control::OperationRequest unmute;
                unmute.writes.push_back(control::PeerWrite{"A", "ecu.bus.CAN0.tx", control::Value{true}, std::nullopt});
                const auto unmute_seq = h->write_bound_targets(
                    std::move(unmute), {{"A", control::PeerTarget{new_a.connection_id, new_a.incarnation}}});
                const auto unmute_res = h->wait_done(unmute_seq, scaled_timeout(10s));
                require(unmute_res && unmute_res->targets.size() == 1 &&
                            unmute_res->targets[0].status == control::TargetStatus::Applied,
                        "unmuting A.ecu.bus.CAN0.tx must apply");
                const std::int64_t hb_after_unmute = int_value_of(*h, "B", "heard_frames");
                eventually(
                    [&] {
                        const auto hb = try_int_value(*h, "B", "heard_frames");
                        return try_bool_value(*h, "A", "ecu.bus.CAN0.tx") == std::optional<bool>(true) && hb &&
                               *hb >= hb_after_unmute + 2;
                    },
                    "B receives CAN frames after A.ecu.bus.CAN0.tx restored");
            }

            request_global_stop(stops, controls);
        }
        catch (...)
        {
            driver_err = std::current_exception();
            request_global_stop(stops, controls);
        }
    });

    const launch::RunReport report = launch::run_file(asked, obs, lent);
    hub_latch.abort(report.message());
    driver.join();
    if (driver_err)
    {
        std::rethrow_exception(driver_err);
    }
    require(report.ok(), "Part 1 run_file failed: " + report.message());

    // 7. Focused sub-step on a real control::Hub distinguishing same-generation reconnect vs new-generation restart.
    {
        struct NoopLink final : control::AgentLink
        {
            bool send(const control::Command&) override { return true; }
            void close() override {}
        };
        control::Hub local_hub;
        local_hub.retain_incarnation_history("A");
        require(local_hub.expect_late_join("A"), "expect_late_join on registered peer must succeed");

        control::PeerHello h1;
        h1.participant = "A";
        h1.incarnation = "inc-1";
        h1.virtual_time = true;
        h1.step = 10ms;
        h1.sample_period = 10ms;
        h1.max_pending = 8;
        const control::ConnectionId c1 = local_hub.agent_connected(h1, std::make_shared<NoopLink>());
        local_hub.agent_values(c1, control::Snapshot{SimTime{805ms}, 1, {}});
        const std::uint64_t g1 = peer_generation_of(local_hub, "A", c1, "inc-1");
        require(g1 == 1, "first generation must be 1");
        require(connected_peer_of(local_hub, "A").first_step == std::optional<SimTime>(SimTime{805ms}),
                "first_step must latch on seq==1");

        // Same-incarnation reconnect: new connection_id, SAME incarnation_generation, first_step PRESERVED.
        local_hub.agent_disconnected(c1);
        const control::ConnectionId c2 = local_hub.agent_connected(h1, std::make_shared<NoopLink>());
        require(c2 > c1, "reconnect connection_id must increase");
        require(peer_generation_of(local_hub, "A", c2, "inc-1") == g1,
                "same-incarnation reconnect must keep incarnation_generation");
        require(connected_peer_of(local_hub, "A").first_step == std::optional<SimTime>(SimTime{805ms}),
                "same-incarnation reconnect must preserve first_step");

        // New-incarnation restart: new connection_id, generation INCREMENTS, first_step CLEARED.
        control::PeerHello h2 = h1;
        h2.incarnation = "inc-2";
        const control::ConnectionId c3 = local_hub.agent_connected(h2, std::make_shared<NoopLink>());
        require(c3 > c2, "restart connection_id must increase");
        require(peer_generation_of(local_hub, "A", c3, "inc-2") == g1 + 1,
                "new incarnation must increment incarnation_generation");
        require(!connected_peer_of(local_hub, "A").first_step.has_value(),
                "new incarnation must clear first_step until its own seq==1 arrives");
    }
}

// ============================================================================
// Part 2: Defined standby mid-run late-join, initial individual A with [A, B]
// fixed_config-only peer B rejection (0 spawns, A unaffected), A same-name
// restart, and unregistered initial individual Diag same-name restart.
// ============================================================================
void standby_late_join_initial_individual_restart_and_fixed_config_rejection(const fs::path& ecu, const fs::path&,
                                                                             const fs::path& dir)
{
    std::error_code ec;

    // (a) Defined standby (enabled: false) ECU mid-run late-join.
    {
        const fs::path sub = dir / "standby_late_join";
        fs::remove_all(sub, ec);
        fs::create_directories(sub);
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        write_file_atomic(sub / "B.behaviour", "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\n");
        write_file_atomic(sub / "Standby.behaviour", "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\n");
        write_file_atomic(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\n"
                          "networks:\n"
                          "  - name: CAN0\n"
                          "    kind: can\n"
                          "participants:\n"
                          "  - name: B\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: Standby\n"
                          "    enabled: false\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");
        const CheckedOccupants checked = check_sim_occupants(sub);
    const config::SimulationConfig& fixed_cfg = checked.config;

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false);
        HubLatch hub_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        launch::RunLent lent;
        lent.controls = &controls;

        std::exception_ptr driver_err;
        std::thread driver([&] {
            try
            {
                const std::shared_ptr<control::Hub> h = hub_latch.wait();
                eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= 5; },
                           "standby: B initial steps");
                require(tracker.count("Standby", "spawn") == 0,
                        "standby ECU must have 0 spawns before mid-run start request");

                const auto occ_b = occupants_of(fixed_cfg, checked.results, {"B"});
                auto prep = prepare_registered_mid_run(fixed_cfg, sub, "Standby", occ_b);
                require(prep.ready() && prep.prepared.has_value(),
                        "standby preparation failed: " + format_findings(prep.findings));
                const SyncPeerStartResult started =
                    sync_peer_start(controls, make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ_b));
                require(started.intake.accepted_for_watch && started.decision && started.decision->accepted &&
                            started.outcome && started.outcome->completion == runner::PeerStartCompletion::Started,
                        "standby mid-run start failed: " + (started.outcome ? started.outcome->detail : "none"));
                require(tracker.count("Standby", "spawn") == 1, "standby ECU must be spawned exactly once");

                eventually(
                    [&] {
                        const auto ss = try_int_value(*h, "Standby", "step_count");
                        const auto hs = try_int_value(*h, "Standby", "heard_frames");
                        const auto hb = try_int_value(*h, "B", "heard_frames");
                        return ss && *ss >= 3 && hs && *hs >= 2 && hb && *hb >= 2;
                    },
                    "standby ECU exchanges CAN with B");
                const control::PeerInfo standby_info = connected_peer_of(*h, "Standby");
                require(standby_info.first_step.has_value() && *standby_info.first_step > SimTime{},
                        "standby ECU must observe non-zero first_step");
                require(int_value_of(*h, "Standby", "first_step_ms") > 0, "Standby first_step_ms must be > 0");

                request_global_stop(stops, controls);
            }
            catch (...)
            {
                driver_err = std::current_exception();
                request_global_stop(stops, controls);
            }
        });

        const launch::RunReport report = launch::run_file(sim_of(sub), obs, lent);
        hub_latch.abort(report.message());
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(report.ok(), "standby run_file failed: " + report.message());
    }

    // (b) run_initial_individual_peer(A) with vehicle config [A, B]:
    //     - Requesting mid-run start of B rejects with UnknownParticipant, 0 spawns of B, A unaffected.
    //     - Stop A individually -> same-name restart A succeeds & steps cleanly.
    {
        const fs::path sub = dir / "initial_individual_fixed_config";
        fs::remove_all(sub, ec);
        fs::create_directories(sub);
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        write_file_atomic(sub / "A.behaviour", "pid\ntalk CAN0\nstep-variables\n");
        write_file_atomic(sub / "B.behaviour", "pid\ntalk CAN0\nstep-variables\n");
        write_file_atomic(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\n"
                          "networks:\n"
                          "  - name: CAN0\n"
                          "    kind: can\n"
                          "participants:\n"
                          "  - name: A\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: B\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");

        launch::detail::IndividualStartRequest init_req;
        init_req.current_manager_id = "mgr-1";
        init_req.expected_manager_id = "mgr-1";
        init_req.vehicle_config_path = process::shown_path(sub / "sim.yaml");
        init_req.registered_name = "A";
        init_req.describe_timeout = scaled_timeout(15s);

        launch::RunRequest run_req;
        run_req.intent.start_paused = false;
        run_req.host.log_dir = process::shown_path(sub / "logs");

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false);
        HubLatch hub_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        launch::RunLent lent;
        lent.controls = &controls;

        std::mutex fixed_mu;
        std::optional<config::SimulationConfig> fixed_cfg;
        std::map<std::string, config::ParticipantResult> init_results;
        fs::path fixed_base;
        launch::detail::IndividualInitialRunOptions init_opts;
        init_opts.before_revalidate = [&](const launch::detail::PreparedIndividualPeer& p) {
            const std::lock_guard lock(fixed_mu);
            fixed_cfg = p.run_fixed_config;
            init_results[p.effective_participant.name] = p.result;
            fixed_base = p.run_participant_base;
        };

        std::exception_ptr driver_err;
        std::thread driver([&] {
            try
            {
                const std::shared_ptr<control::Hub> h = hub_latch.wait();
                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 3; },
                           "initial individual A stepping");
                require(tracker.count("B", "spawn") == 0, "B must have 0 spawns during initial A run");

                config::SimulationConfig cfg_copy;
                std::map<std::string, config::ParticipantResult> res_copy;
                fs::path base_copy;
                {
                    const std::lock_guard lock(fixed_mu);
                    require(fixed_cfg.has_value(), "run_fixed_config missing");
                    cfg_copy = *fixed_cfg;
                    res_copy = init_results;
                    base_copy = fixed_base;
                }

                const control::PeerInfo old_a = connected_peer_of(*h, "A");
                const long old_a_pid = read_pid_file(sub / "A.pid");
                const std::int64_t a_steps_before_b = int_value_of(*h, "A", "step_count");

                // Prepare B against fixed_config (succeeds) and submit to active single-slot run -> UnknownParticipant!
                const auto occ_a = occupants_of(cfg_copy, res_copy, {"A"});
                auto prep_b = prepare_registered_mid_run(cfg_copy, base_copy, "B", occ_a);
                require(prep_b.ready() && prep_b.prepared.has_value(),
                        "prepare B from fixed_config must succeed so Runner slot boundary is exercised: " +
                            format_findings(prep_b.findings));
                const SyncPeerStartResult start_b = sync_peer_start(
                    controls, make_runner_start_req(std::move(*prep_b.prepared), cfg_copy, base_copy, occ_a));
                require(start_b.intake.accepted_for_watch, "start B should reach watch arbitration");
                require(start_b.decision && !start_b.decision->accepted &&
                            start_b.decision->rejection == runner::PeerStartRejection::UnknownParticipant,
                        "fixed_config-only peer B must be rejected with UnknownParticipant");
                require(start_b.outcome && start_b.outcome->completion == runner::PeerStartCompletion::Rejected,
                        "fixed_config-only peer B outcome must be Rejected");
                require(tracker.count("B", "spawn") == 0, "fixed_config-only peer B must have 0 spawns");

                // Running A must remain completely unaffected.
                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= a_steps_before_b + 3; },
                           "A continues unaffected after B rejection");
                {
                    const control::PeerInfo a_now = connected_peer_of(*h, "A");
                    require(a_now.connection_id == old_a.connection_id && a_now.incarnation == old_a.incarnation,
                            "A connection must remain unchanged after B rejection");
                }

                // Stop A individually -> enters 0-ECU pause -> same-name restart A succeeds & steps cleanly.
                const SyncPeerStopResult stop_a =
                    sync_peer_stop(controls, "A", old_a.connection_id, old_a.incarnation);
                require(stop_a.outcome && stop_a.outcome->completion == runner::PeerStopCompletion::Stopped,
                        "individual stop of A failed");
                eventually([&] { return !process_alive(old_a_pid); }, "OS reap of A");
                eventually([&] { return controls.state().paused; }, "0-ECU pause after stopping sole A");
                fs::remove(sub / "A.pid", ec);

                auto prep_a = prepare_registered_mid_run(cfg_copy, base_copy, "A", {});
                require(prep_a.ready() && prep_a.prepared.has_value(), "prepare same-name restart A failed");
                const SyncPeerStartResult restart_a = sync_peer_start(
                    controls, make_runner_start_req(std::move(*prep_a.prepared), cfg_copy, base_copy, {}));
                require(restart_a.outcome && restart_a.outcome->completion == runner::PeerStartCompletion::Started,
                        "same-name restart of A failed: " + (restart_a.outcome ? restart_a.outcome->detail : "none"));
                const control::PeerInfo new_a = connected_peer_of(*h, "A");
                require(new_a.connection_id > old_a.connection_id && new_a.incarnation != old_a.incarnation,
                        "restarted A must have new connection_id and incarnation");

                apply_time_cmd(controls, runner::Command::make("resume"), "resume after A restart");
                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 3; },
                           "restarted A steps cleanly");
                require(read_pid_file(sub / "A.pid") != old_a_pid, "restarted A must have a new PID");

                request_global_stop(stops, controls);
            }
            catch (...)
            {
                driver_err = std::current_exception();
                request_global_stop(stops, controls);
            }
        });

        const launch::detail::IndividualInitialRunResult init_res = launch::detail::run_initial_individual_peer(
            init_req, run_req, obs, lent, {}, init_opts);
        hub_latch.abort(init_res.report.message());
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(init_res.report.ok(), "initial individual A run failed: " + init_res.report.message());
    }

    // (c) Unregistered initial individual Diag -> stop Diag -> same-name restart Diag -> steps cleanly.
    {
        const fs::path sub = dir / "initial_unregistered_diag";
        fs::remove_all(sub, ec);
        fs::create_directories(sub);

        write_file_atomic(sub / "Diag.behaviour", "pid\ntalk CAN0\nstep-variables\n");
        const fs::path diag_yaml = sub / "diag.yaml";
        write_file_atomic(diag_yaml,
                          "vehicle_sil_peer: 1\n"
                          "name: Diag\n"
                          "command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");

        launch::detail::IndividualStartRequest init_req;
        init_req.current_manager_id = "mgr-1";
        init_req.expected_manager_id = "mgr-1";
        init_req.unregistered_peer_path = process::shown_path(diag_yaml);
        init_req.describe_timeout = scaled_timeout(15s);

        launch::RunRequest run_req;
        run_req.intent.start_paused = false;
        run_req.host.log_dir = process::shown_path(sub / "logs");

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false);
        HubLatch hub_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        launch::RunLent lent;
        lent.controls = &controls;

        std::mutex orig_mu;
        std::optional<config::SimulationConfig> fixed_cfg;
        std::optional<config::detail::UnregisteredPeerOrigin> origin;
        fs::path fixed_base;
        std::vector<config::detail::BusAssignment> resolved_assignments;
        launch::detail::IndividualInitialRunOptions init_opts;
        init_opts.before_revalidate = [&](const launch::detail::PreparedIndividualPeer& p) {
            const std::lock_guard lock(orig_mu);
            fixed_cfg = p.run_fixed_config;
            origin = p.unregistered_origin;
            fixed_base = p.run_participant_base;
            resolved_assignments = p.resolved_assignments;
        };

        std::exception_ptr driver_err;
        std::thread driver([&] {
            try
            {
                const std::shared_ptr<control::Hub> h = hub_latch.wait();
                eventually([&] { return try_int_value(*h, "Diag", "step_count").value_or(0) >= 3; },
                           "unregistered Diag initial steps");

                const control::PeerInfo old_diag = connected_peer_of(*h, "Diag");
                const long old_diag_pid = read_pid_file(sub / "Diag.pid");

                const SyncPeerStopResult stop_diag =
                    sync_peer_stop(controls, "Diag", old_diag.connection_id, old_diag.incarnation);
                require(stop_diag.outcome && stop_diag.outcome->completion == runner::PeerStopCompletion::Stopped,
                        "individual stop of Diag failed");
                eventually([&] { return !process_alive(old_diag_pid); }, "OS reap of Diag");
                eventually([&] { return controls.state().paused; }, "0-ECU pause after stopping Diag");
                fs::remove(sub / "Diag.pid", ec);

                config::SimulationConfig cfg_copy;
                std::vector<config::detail::UnregisteredPeerOrigin> hist;
                fs::path base_copy;
                std::vector<config::detail::BusAssignment> assigns;
                {
                    const std::lock_guard lock(orig_mu);
                    require(fixed_cfg.has_value() && origin.has_value(), "Diag fixed config/origin missing");
                    cfg_copy = *fixed_cfg;
                    hist.push_back(*origin);
                    base_copy = fixed_base;
                    assigns = resolved_assignments;
                }

                launch::detail::IndividualStartRequest restart_prep_req;
                restart_prep_req.current_manager_id = "mgr-1";
                restart_prep_req.expected_manager_id = "mgr-1";
                restart_prep_req.current_run_id = std::string("run-1");
                restart_prep_req.expected_run_id = std::string("run-1");
                restart_prep_req.run_config = &cfg_copy;
                restart_prep_req.run_participant_base = base_copy;
                restart_prep_req.unregistered_peer_path = process::shown_path(diag_yaml);
                restart_prep_req.unregistered_history = hist;
                restart_prep_req.explicit_assignments = assigns;
                restart_prep_req.describe_timeout = scaled_timeout(15s);

                auto prep_diag = launch::detail::prepare_mid_run_individual_start(std::move(restart_prep_req));
                require(prep_diag.ready() && prep_diag.prepared.has_value(),
                        "prepare same-name restart of unregistered Diag failed");
                const SyncPeerStartResult restart_diag = sync_peer_start(
                    controls,
                    make_runner_start_req(std::move(*prep_diag.prepared), cfg_copy, base_copy, {}, std::move(hist)));
                require(restart_diag.outcome && restart_diag.outcome->completion == runner::PeerStartCompletion::Started,
                        "same-name restart of Diag failed: " +
                            (restart_diag.outcome ? restart_diag.outcome->detail : "none"));
                const control::PeerInfo new_diag = connected_peer_of(*h, "Diag");
                require(new_diag.connection_id > old_diag.connection_id && new_diag.incarnation != old_diag.incarnation,
                        "restarted Diag must have new connection_id and incarnation");

                apply_time_cmd(controls, runner::Command::make("resume"), "resume after Diag restart");
                eventually([&] { return try_int_value(*h, "Diag", "step_count").value_or(0) >= 3; },
                           "restarted Diag steps cleanly");
                require(read_pid_file(sub / "Diag.pid") != old_diag_pid, "restarted Diag must have new PID");

                request_global_stop(stops, controls);
            }
            catch (...)
            {
                driver_err = std::current_exception();
                request_global_stop(stops, controls);
            }
        });

        const launch::detail::IndividualInitialRunResult init_res = launch::detail::run_initial_individual_peer(
            init_req, run_req, obs, lent, {}, init_opts);
        hub_latch.abort(init_res.report.message());
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(init_res.report.ok(), "initial unregistered Diag run failed: " + init_res.report.message());
    }
}

// ============================================================================
// Part 3: Pre-spawn capability rejections (0 spawns), mid-run failure local
// reaping & retries (exit-before-start, wire VersionMismatch, fault-scoped
// stall-in-comm-ready), Paused & 0-ECU Pause late-join + pre-first-step Stop
// without forcing Resume, whole-run Stop race, and preceding required-ECU fault.
// ============================================================================
void capability_retry_paused_and_lifecycle_races(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
    std::error_code ec;

    // (a) + (b1) Capability rejections (0 spawns) and local reaping/retry for exit-before-start + wire VersionMismatch.
    {
        const fs::path sub = dir / "capability_and_retry";
        fs::remove_all(sub, ec);
        fs::create_directories(sub);
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "OldEcu.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "NoLjEcu.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "Flaky.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "test-ecu-old", "OldEcu\n");
        write_file_atomic(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\n"
                          "networks: []\n"
                          "participants:\n"
                          "  - name: B\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: OldEcu\n"
                          "    enabled: false\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: NoLjEcu\n"
                          "    enabled: false\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: Flaky\n"
                          "    enabled: false\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");
        const CheckedOccupants checked = check_sim_occupants(sub);
    const config::SimulationConfig& fixed_cfg = checked.config;

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false);
        HubLatch hub_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        launch::RunLent lent;
        lent.controls = &controls;

        std::exception_ptr driver_err;
        std::thread driver([&] {
            try
            {
                const std::shared_ptr<control::Hub> h = hub_latch.wait();
                eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= 3; },
                           "cap/retry: B running");
                const control::PeerInfo init_b = connected_peer_of(*h, "B");
                const long b_pid = read_pid_file(sub / "B.pid");
                const auto occ_b = occupants_of(fixed_cfg, checked.results, {"B"});

                // (a1) Old binary (test-ecu-old): rejected by prepare_mid_run AND by Runner pre-spawn (0 spawns).
                {
                    auto prep_old = prepare_registered_mid_run(fixed_cfg, sub, "OldEcu", occ_b);
                    require(!prep_old.ready() && prep_old.status == config::detail::IndividualStartStatus::Rejected,
                            "test-ecu-old must be rejected by prepare_mid_run_individual_start");

                    config::ParticipantConfig old_cfg = fixed_cfg.participants[1];
                    old_cfg.enabled = true;
                    auto described = launch::detail::describe_single_participant(
                        old_cfg, sub, launch::describe_by_running(scaled_timeout(15s), sub));
                    require(described.result.status == config::ParticipantStatus::Described,
                            "test-ecu-old live describe should return described old JSON");

                    runner::PeerStartRequest direct_old;
                    direct_old.participant = "OldEcu";
                    direct_old.effective_participant = old_cfg;
                    direct_old.result = described.result;
                    direct_old.working_directory = process::shown_path(sub);
                    const SyncPeerStartResult r = sync_peer_start(controls, std::move(direct_old));
                    require(r.decision && !r.decision->accepted &&
                                r.decision->rejection == runner::PeerStartRejection::UnsupportedTarget,
                            "Runner must reject test-ecu-old with UnsupportedTarget");
                    require(r.outcome && r.outcome->completion == runner::PeerStartCompletion::Rejected,
                            "test-ecu-old outcome must be Rejected");
                    require(tracker.count("OldEcu", "spawn") == 0, "test-ecu-old must have 0 spawns");
                }

                // (a2) Non-late-join binary (test-ecu-describe-control silkit 2): rejected pre-spawn (0 spawns).
                {
                    write_file_atomic(sub / "test-ecu-describe-control", "silkit 2\n");
                    auto prep_nolj = prepare_registered_mid_run(fixed_cfg, sub, "NoLjEcu", occ_b);
                    require(!prep_nolj.ready() && prep_nolj.status == config::detail::IndividualStartStatus::Rejected,
                            "non-late-join binary must be rejected by prepare_mid_run_individual_start");

                    config::ParticipantConfig nolj_cfg = fixed_cfg.participants[2];
                    nolj_cfg.enabled = true;
                    auto described = launch::detail::describe_single_participant(
                        nolj_cfg, sub, launch::describe_by_running(scaled_timeout(15s), sub));
                    fs::remove(sub / "test-ecu-describe-control", ec);
                    require(described.result.status == config::ParticipantStatus::Described,
                            "non-late-join live describe should succeed");

                    runner::PeerStartRequest direct_nolj;
                    direct_nolj.participant = "NoLjEcu";
                    direct_nolj.effective_participant = nolj_cfg;
                    direct_nolj.result = described.result;
                    direct_nolj.working_directory = process::shown_path(sub);
                    const SyncPeerStartResult r = sync_peer_start(controls, std::move(direct_nolj));
                    require(r.decision && !r.decision->accepted &&
                                r.decision->rejection == runner::PeerStartRejection::UnsupportedTarget,
                            "Runner must reject non-late-join binary with UnsupportedTarget");
                    require(r.outcome && r.outcome->completion == runner::PeerStartCompletion::Rejected,
                            "non-late-join outcome must be Rejected");
                    require(tracker.count("NoLjEcu", "spawn") == 0, "non-late-join binary must have 0 spawns");
                }

                // (b1) exit-before-start 7 -> locally reaped, B unaffected.
                {
                    write_file_atomic(sub / "Flaky.behaviour", "exit-before-start 7\npid\nstep-variables\n");
                    auto prep = prepare_registered_mid_run(fixed_cfg, sub, "Flaky", occ_b);
                    require(prep.ready() && prep.prepared.has_value(), "prepare Flaky exit-before-start failed");
                    const std::int64_t b_steps_0 = int_value_of(*h, "B", "step_count");
                    const SyncPeerStartResult r =
                        sync_peer_start(controls, make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ_b));
                    require(r.decision && r.decision->accepted, "exit-before-start should be accepted for spawn");
                    require(r.outcome && r.outcome->completion == runner::PeerStartCompletion::Failed,
                            "exit-before-start must complete as Failed");
                    require(r.outcome->exit.has_value() && r.outcome->exit->code == 7,
                            "exit-before-start must preserve exit code 7");
                    const auto spawns = tracker.matching("Flaky", "spawn");
                    require(spawns.size() == 1, "expected 1 Flaky spawn for exit-before-start");
                    eventually([&] { return !process_alive(spawns.back().pid); }, "reap of exit-before-start Flaky");
                    eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= b_steps_0 + 3; },
                               "B unaffected by Flaky exit-before-start");
                }

                // (b2) wire VersionMismatch -> locally reaped, B unaffected.
                {
                    write_file_atomic(sub / "Flaky.behaviour", "wrong-wire-version\npid\nstep-variables\n");
                    auto prep = prepare_registered_mid_run(fixed_cfg, sub, "Flaky", occ_b);
                    require(prep.ready() && prep.prepared.has_value(), "prepare Flaky wrong-wire-version failed");
                    const std::int64_t b_steps_0 = int_value_of(*h, "B", "step_count");
                    const SyncPeerStartResult r =
                        sync_peer_start(controls, make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ_b));
                    require(r.decision && r.decision->accepted, "wrong-wire-version should be accepted for spawn");
                    require(r.outcome && r.outcome->completion == runner::PeerStartCompletion::Failed,
                            "wrong-wire-version must complete as Failed");
                    require(r.outcome->detail.find("version mismatch") != std::string::npos,
                            "wrong-wire-version detail should mention version mismatch, got: " + r.outcome->detail);
                    const auto spawns = tracker.matching("Flaky", "spawn");
                    require(spawns.size() == 2, "expected 2 Flaky spawns after wrong-wire-version");
                    eventually([&] { return !process_alive(spawns.back().pid); }, "reap of wrong-wire-version Flaky");
                    eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= b_steps_0 + 3; },
                               "B unaffected by Flaky wrong-wire-version");
                }

                // (b3) Retry Flaky with healthy behaviour -> succeeds cleanly alongside B!
                {
                    write_file_atomic(sub / "Flaky.behaviour", "pid\nstep-variables\n");
                    auto prep = prepare_registered_mid_run(fixed_cfg, sub, "Flaky", occ_b);
                    require(prep.ready() && prep.prepared.has_value(), "prepare Flaky retry failed");
                    const SyncPeerStartResult r =
                        sync_peer_start(controls, make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ_b));
                    require(r.outcome && r.outcome->completion == runner::PeerStartCompletion::Started,
                            "Flaky retry failed: " + (r.outcome ? r.outcome->detail : "none"));
                    eventually([&] { return try_int_value(*h, "Flaky", "step_count").value_or(0) >= 3; },
                               "Flaky retry stepping");
                    const control::PeerInfo b_now = connected_peer_of(*h, "B");
                    require(b_now.connection_id == init_b.connection_id && b_now.incarnation == init_b.incarnation &&
                                process_alive(b_pid),
                            "B must remain intact across all Flaky failures and retry");
                }

                request_global_stop(stops, controls);
            }
            catch (...)
            {
                driver_err = std::current_exception();
                request_global_stop(stops, controls);
            }
        });

        const launch::RunReport report = launch::run_file(sim_of(sub), obs, lent);
        hub_latch.abort(report.message());
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(report.ok(), "capability/retry run failed: " + report.message());
    }

    // (b4) Fault-scoped short start_timeout_ms: stall-in-comm-ready locally reaps without hurting B, then retry succeeds.
    {
        const fs::path sub = dir / "stall_timeout_retry";
        fs::remove_all(sub, ec);
        fs::create_directories(sub);
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "Stall.behaviour", "stall-in-comm-ready\npid\nstep-variables\n");
        write_file_atomic(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\n"
                          "networks: []\n"
                          "participants:\n"
                          "  - name: B\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: Stall\n"
                          "    enabled: false\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");
        const CheckedOccupants checked = check_sim_occupants(sub);
    const config::SimulationConfig& fixed_cfg = checked.config;

        launch::RunRequest asked = sim_of(sub);
        // Scoped exclusively to this timeout-fault test and scaled for loaded/TSan hosts.
        asked.host.start_timeout_ms = scaled_timeout(3000ms).count();

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false);
        HubLatch hub_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        launch::RunLent lent;
        lent.controls = &controls;

        std::exception_ptr driver_err;
        std::thread driver([&] {
            try
            {
                const std::shared_ptr<control::Hub> h = hub_latch.wait();
                eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= 3; },
                           "stall test: B running");
                const control::PeerInfo init_b = connected_peer_of(*h, "B");
                const auto occ_b = occupants_of(fixed_cfg, checked.results, {"B"});

                auto prep_stall = prepare_registered_mid_run(fixed_cfg, sub, "Stall", occ_b);
                require(prep_stall.ready() && prep_stall.prepared.has_value(), "prepare Stall failed");
                const SyncPeerStartResult r_stall = sync_peer_start(
                    controls, make_runner_start_req(std::move(*prep_stall.prepared), fixed_cfg, sub, occ_b));
                require(r_stall.decision && r_stall.decision->accepted, "Stall should be accepted for spawn");
                require(r_stall.outcome && r_stall.outcome->completion == runner::PeerStartCompletion::Failed,
                        "stall-in-comm-ready must fail by start_timeout_ms");
                const auto spawns = tracker.matching("Stall", "spawn");
                require(spawns.size() == 1, "expected 1 Stall spawn");
                eventually([&] { return !process_alive(spawns.back().pid); }, "OS reap of stalled Stall");

                const std::int64_t b_steps_0 = int_value_of(*h, "B", "step_count");
                eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= b_steps_0 + 3; },
                           "B unaffected after Stall timeout reap");

                // Retry Stall with healthy behaviour -> succeeds cleanly.
                write_file_atomic(sub / "Stall.behaviour", "pid\nstep-variables\n");
                auto prep_ok = prepare_registered_mid_run(fixed_cfg, sub, "Stall", occ_b);
                require(prep_ok.ready() && prep_ok.prepared.has_value(), "prepare Stall retry failed");
                const SyncPeerStartResult r_ok =
                    sync_peer_start(controls, make_runner_start_req(std::move(*prep_ok.prepared), fixed_cfg, sub, occ_b));
                require(r_ok.outcome && r_ok.outcome->completion == runner::PeerStartCompletion::Started,
                        "Stall retry failed: " + (r_ok.outcome ? r_ok.outcome->detail : "none"));
                eventually([&] { return try_int_value(*h, "Stall", "step_count").value_or(0) >= 3; },
                           "Stall retry stepping");
                const control::PeerInfo b_now = connected_peer_of(*h, "B");
                require(b_now.connection_id == init_b.connection_id && b_now.incarnation == init_b.incarnation,
                        "B connection changed during Stall timeout/retry");

                request_global_stop(stops, controls);
            }
            catch (...)
            {
                driver_err = std::current_exception();
                request_global_stop(stops, controls);
            }
        });

        const launch::RunReport report = launch::run_file(asked, obs, lent);
        hub_latch.abort(report.message());
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(report.ok(), "stall timeout/retry run failed: " + report.message());
    }

    // (c) Paused AND 0-ECU Pause mid-run late-join + pre-first-step individual Stop WITHOUT forcing Resume.
    {
        const fs::path sub = dir / "paused_and_zero_ecu_pause";
        fs::remove_all(sub, ec);
        fs::create_directories(sub);
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "Late.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\n"
                          "time_step_ms: 10\n"
                          "networks: []\n"
                          "participants:\n"
                          "  - name: B\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: Late\n"
                          "    enabled: false\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");
        const CheckedOccupants checked = check_sim_occupants(sub);
        const config::SimulationConfig& fixed_cfg = checked.config;

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/true);
        HubLatch hub_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        launch::RunLent lent;
        lent.controls = &controls;

        std::exception_ptr driver_err;
        std::thread driver([&] {
            std::optional<ParticipantRuntime> peer_hold;
            std::thread hold_starter;
            const auto release_peer_hold = [&] {
                if (peer_hold)
                {
                    static_cast<void>(peer_hold->complete_communication_ready());
                    peer_hold->stop("release pre-first-step hold");
                }
                if (hold_starter.joinable())
                {
                    hold_starter.join();
                }
                peer_hold.reset();
            };
            try
            {
                const std::shared_ptr<control::Hub> h = hub_latch.wait();
                require(controls.time().wait_paused(scaled_timeout(30s)) == std::optional<SimTime>(SimTime{}),
                        "paused test: initial pause at 0");
                run_until_and_wait_paused(controls, 50, "paused test: advance to 50ms");
                eventually([&] { return try_int_value(*h, "B", "last_step_ms").value_or(-1) >= 50; },
                           "paused test: B reached 50ms");

                // Read the active run's registry URI from B's recorded spawn arguments so a test-only
                // autonomous virtual-time participant held in CommunicationInitialized keeps SIL Kit
                // from immediately granting Late's first step at 50ms while paused.
                std::string run_registry_uri;
                {
                    const auto spawns = tracker.matching("B", "spawn");
                    require(!spawns.empty(), "paused test: missing B spawn record");
                    const auto& args = spawns.front().args;
                    for (std::size_t i = 0; i + 1 < args.size(); ++i)
                    {
                        if (args[i] == "--registry-uri")
                        {
                            run_registry_uri = args[i + 1];
                            break;
                        }
                    }
                    require(!run_registry_uri.empty(), "paused test: missing --registry-uri in B args");
                }

                std::atomic<bool> hold_comm_ready{false};
                {
                    ParticipantRuntimeOptions hold_opts;
                    hold_opts.participant_name = "PeerHold";
                    hold_opts.registry_uri = run_registry_uri;
                    hold_opts.lifecycle_mode = LifecycleMode::Autonomous;
                    hold_opts.virtual_time = VirtualTimeOptions{.step = 10ms};
                    peer_hold.emplace(std::move(hold_opts));
                    peer_hold->set_step_handler([](SimTime, SimDuration) {});
                    peer_hold->set_communication_ready_handler_async([&] {
                        hold_comm_ready.store(true, std::memory_order_release);
                    });
                    hold_starter = std::thread([&] {
                        try
                        {
                            peer_hold->start(scaled_timeout(30s));
                        }
                        catch (...)
                        {
                        }
                    });
                    eventually([&] { return hold_comm_ready.load(std::memory_order_acquire); },
                               "paused test: PeerHold reached CommunicationInitialized");
                }

                // (c1) Paused (with B running) late-join Late + pre-first-step individual Stop without forcing Resume.
                const auto occ_b = occupants_of(fixed_cfg, checked.results, {"B"});
                {
                    auto prep = prepare_registered_mid_run(fixed_cfg, sub, "Late", occ_b);
                    require(prep.ready() && prep.prepared.has_value(),
                            "paused test: prepare Late failed: " + format_findings(prep.findings));
                    const SyncPeerStartResult r = sync_peer_start(
                        controls, make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ_b));
                    require(r.outcome && r.outcome->completion == runner::PeerStartCompletion::Started,
                            "paused test: late-join while paused failed");

                    const runner::RunState st = controls.state();
                    require(st.paused && st.paused_at_ns == std::optional<std::int64_t>(50'000'000),
                            "paused test: mid-run late-join must not force Resume or advance now");

                    const control::PeerInfo late_info = connected_peer_of(*h, "Late");
                    require(late_info.first_step_origin == control::FirstStepOrigin::Unknown,
                            "paused test: Late must have FirstStepOrigin::Unknown");
                    require(!late_info.first_step.has_value(),
                            "paused test: Late first_step must remain unobserved while paused pre-first-step");

                    const SyncPeerStopResult stop_late =
                        sync_peer_stop(controls, "Late", late_info.connection_id, late_info.incarnation);
                    require(stop_late.outcome && stop_late.outcome->completion == runner::PeerStopCompletion::Stopped,
                            "paused test: pre-first-step Stop of Late failed");
                    const runner::RunState st_after = controls.state();
                    require(st_after.paused && st_after.paused_at_ns == std::optional<std::int64_t>(50'000'000),
                            "paused test: pre-first-step Stop must keep paused at 50ms");
                }

                // (c2) Stop B -> 0-ECU Pause at 50ms -> late-join Late -> pre-first-step Stop -> restart Late & step!
                {
                    const control::PeerInfo b_info = connected_peer_of(*h, "B");
                    const SyncPeerStopResult stop_b =
                        sync_peer_stop(controls, "B", b_info.connection_id, b_info.incarnation);
                    require(stop_b.outcome && stop_b.outcome->completion == runner::PeerStopCompletion::Stopped,
                            "0-ECU pause: stop B failed");

                    auto prep1 = prepare_registered_mid_run(fixed_cfg, sub, "Late", {});
                    require(prep1.ready() && prep1.prepared.has_value(), "0-ECU pause: prepare Late failed");
                    const SyncPeerStartResult r1 =
                        sync_peer_start(controls, make_runner_start_req(std::move(*prep1.prepared), fixed_cfg, sub, {}));
                    require(r1.outcome && r1.outcome->completion == runner::PeerStartCompletion::Started,
                            "0-ECU pause: late-join failed");
                    const runner::RunState st1 = controls.state();
                    require(st1.paused && st1.paused_at_ns == std::optional<std::int64_t>(50'000'000),
                            "0-ECU pause: late-join must keep paused at 50ms");
                    const control::PeerInfo late1 = connected_peer_of(*h, "Late");
                    require(!late1.first_step.has_value(),
                            "0-ECU pause: Late first_step must remain unobserved pre-first-step");

                    const SyncPeerStopResult stop1 =
                        sync_peer_stop(controls, "Late", late1.connection_id, late1.incarnation);
                    require(stop1.outcome && stop1.outcome->completion == runner::PeerStopCompletion::Stopped,
                            "0-ECU pause: pre-first-step Stop failed");

                    // Release PeerHold and execute the next valid operation: start Late in 0-ECU Pause and step to 60ms.
                    release_peer_hold();

                    auto prep2 = prepare_registered_mid_run(fixed_cfg, sub, "Late", {});
                    require(prep2.ready() && prep2.prepared.has_value(), "0-ECU pause: prepare Late #2 failed");
                    const SyncPeerStartResult r2 =
                        sync_peer_start(controls, make_runner_start_req(std::move(*prep2.prepared), fixed_cfg, sub, {}));
                    require(r2.outcome && r2.outcome->completion == runner::PeerStartCompletion::Started,
                            "0-ECU pause: second late-join failed");
                    step_and_wait_paused(controls, 10, 60, "0-ECU pause: step Late to 60ms");
                    eventually(
                        [&] {
                            const auto info = find_peer_info(*h, "Late");
                            return info && info->first_step.has_value() &&
                                   try_int_value(*h, "Late", "last_step_ms") == std::optional<std::int64_t>(60);
                        },
                        "0-ECU pause: Late executes cleanly through 60ms");
                }

                release_peer_hold();
                request_global_stop(stops, controls);
            }
            catch (...)
            {
                driver_err = std::current_exception();
                release_peer_hold();
                request_global_stop(stops, controls);
            }
        });

        const launch::RunReport report = launch::run_file(sim_of(sub, /*start_paused=*/true), obs, lent);
        hub_latch.abort(report.message());
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(report.ok(), "paused/0-ECU pause run failed: " + report.message());
    }

    // (d1) Whole-run Stop race: in-flight mid-run start -> HandedOver; post-stop request -> NotRunning.
    {
        const fs::path sub = dir / "whole_run_stop_race";
        fs::remove_all(sub, ec);
        fs::create_directories(sub);

        const fs::path gate_connect = sub / "never_released_connect.go";
        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "Late.behaviour",
                          "wait-file-before-connect " + process::shown_path(gate_connect) + "\npid\nstep-variables\n");
        write_file_atomic(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\n"
                          "networks: []\n"
                          "participants:\n"
                          "  - name: B\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: Late\n"
                          "    enabled: false\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");
        const CheckedOccupants checked = check_sim_occupants(sub);
    const config::SimulationConfig& fixed_cfg = checked.config;

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false);
        HubLatch hub_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        launch::RunLent lent;
        lent.controls = &controls;

        std::exception_ptr driver_err;
        std::thread driver([&] {
            try
            {
                const std::shared_ptr<control::Hub> h = hub_latch.wait();
                eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= 3; },
                           "stop race: B running");
                const auto occ_b = occupants_of(fixed_cfg, checked.results, {"B"});
                auto prep = prepare_registered_mid_run(fixed_cfg, sub, "Late", occ_b);
                require(prep.ready() && prep.prepared.has_value(), "stop race: prepare Late failed");

                std::promise<runner::PeerStartDecision> dec_p;
                auto dec_f = dec_p.get_future();
                std::promise<runner::PeerStartOutcome> out_p;
                auto out_f = out_p.get_future();

                runner::PeerStartRequest req = make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ_b);
                req.on_decision = [&](const runner::PeerStartDecision& d) { dec_p.set_value(d); };
                req.on_complete = [&](const runner::PeerStartOutcome& o) { out_p.set_value(o); };

                const runner::PeerStartIntake intake = controls.request_peer_start(std::move(req));
                require(intake.accepted_for_watch, "stop race: intake rejected");
                require(dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready,
                        "stop race: timed out waiting for Late decision");
                require(dec_f.get().accepted, "stop race: Late must be accepted before global stop");

                // Trigger global stop while Late is in-flight waiting before SIL Kit connect.
                request_global_stop(stops, controls);

                require(out_f.wait_for(scaled_timeout(30s)) == std::future_status::ready,
                        "stop race: timed out waiting for Late HandedOver outcome");
                const runner::PeerStartOutcome outcome = out_f.get();
                require(outcome.completion == runner::PeerStartCompletion::HandedOver,
                        "stop race: in-flight start must complete as HandedOver");

                // Follow-up start request after global stop must reject with NotRunning.
                runner::PeerStartRequest late_req;
                late_req.participant = "Late";
                const runner::PeerStartIntake after_stop = controls.request_peer_start(std::move(late_req));
                require(!after_stop.accepted_for_watch && after_stop.rejection == runner::PeerStartRejection::NotRunning,
                        "post-stop peer start must reject with NotRunning");
            }
            catch (...)
            {
                driver_err = std::current_exception();
                request_global_stop(stops, controls);
            }
        });

        const launch::RunReport report = launch::run_file(sim_of(sub), obs, lent);
        hub_latch.abort(report.message());
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(report.ok(), "whole-run stop race run failed: " + report.message());
    }

    // (d2) Preceding required-ECU fault (exit-on-file) -> PrecedingFault, 0 spawns of Late, failed_participant preserved.
    {
        const fs::path sub = dir / "preceding_required_fault";
        fs::remove_all(sub, ec);
        fs::create_directories(sub);
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        const fs::path crash_req = sub / "crash_req.go";
        write_file_atomic(sub / "Req.behaviour",
                          "pid\nstep-variables\nexit-on-file " + process::shown_path(crash_req) + " 42\n");
        write_file_atomic(sub / "Late.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\n"
                          "networks: []\n"
                          "participants:\n"
                          "  - name: Req\n"
                          "    required: true\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: Late\n"
                          "    enabled: false\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");
        const CheckedOccupants checked = check_sim_occupants(sub);
    const config::SimulationConfig& fixed_cfg = checked.config;

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false);
        HubLatch hub_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        launch::RunLent lent;
        lent.controls = &controls;

        std::exception_ptr driver_err;
        std::thread driver([&] {
            try
            {
                const std::shared_ptr<control::Hub> h = hub_latch.wait();
                eventually([&] { return try_int_value(*h, "Req", "step_count").value_or(0) >= 3; },
                           "preceding fault: Req running");

                const auto occ_req = occupants_of(fixed_cfg, checked.results, {"Req"});
                auto prep = prepare_registered_mid_run(fixed_cfg, sub, "Late", occ_req);
                require(prep.ready() && prep.prepared.has_value(), "preceding fault: prepare Late failed");

                runner::PeerStartRequest req = make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ_req);
                auto orig_before_spawn = std::move(req.before_spawn);
                req.before_spawn = [orig_before_spawn = std::move(orig_before_spawn), crash_req,
                                    h]() -> runner::PeerStartRevalidation {
                    // Crash required Req while the watch thread is at the pre-spawn boundary and wait
                    // until SIL Kit's callback thread observes Req's departure (do not wait on POSIX
                    // waitpid/reap here because the watch thread itself owns reaping).
                    write_file_atomic(crash_req, "crash\n");
                    eventually(
                        [&] {
                            const auto info = find_peer_info(*h, "Req");
                            return !info || !info->connected;
                        },
                        "Hub observes Req disconnected");
                    return orig_before_spawn ? orig_before_spawn() : runner::PeerStartRevalidation{.ok = true};
                };

                const SyncPeerStartResult r = sync_peer_start(controls, std::move(req));
                require(r.intake.accepted_for_watch, "preceding fault: intake should accept for watch");
                require(r.decision && !r.decision->accepted &&
                            r.decision->rejection == runner::PeerStartRejection::PrecedingFault,
                        "preceding fault must reject Late with PrecedingFault");
                require(r.outcome && r.outcome->completion == runner::PeerStartCompletion::Rejected,
                        "preceding fault outcome must be Rejected");
                require(tracker.count("Late", "spawn") == 0, "Late must have 0 spawns on PrecedingFault");
            }
            catch (...)
            {
                driver_err = std::current_exception();
                request_global_stop(stops, controls);
            }
        });

        const launch::RunReport report = launch::run_file(sim_of(sub), obs, lent);
        hub_latch.abort(report.message());
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(!report.ok() && report.run.has_value(), "preceding fault run must fail with RunOutcome");
        require(report.run->end.failed_participant == "Req",
                "preceding fault must preserve failed_participant == 'Req', got '" +
                    report.run->end.failed_participant + "'");
    }
}

// ============================================================================
// Part 4: Real-launch + real-gRPC ControlService::GetSnapshot late-join
// settling with drop-first-sample, observed happy control, and mixed orderings.
// ============================================================================
void real_grpc_get_snapshot_late_join_settling(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
#ifndef VEHICLE_SIL_TEST_HAS_CONTROL_GRPC
    (void)ecu;
    (void)dir;
    std::printf("skipping real_grpc_get_snapshot_late_join_settling (built without VEHICLE_SIL_BUILD_CONTROL_SERVER)\n");
    return;
#else
    using vehicle_sil::control::v1::ControlService;
    using vehicle_sil::control::v1::GetSnapshotReply;
    using vehicle_sil::control::v1::GetSnapshotRequest;
    using vehicle_sil::control::v1::PeerValues;

    const auto find_pv = [](const GetSnapshotReply& rep, std::string_view peer) -> const PeerValues& {
        for (const auto& pv : rep.values())
        {
            if (pv.peer() == peer)
            {
                return pv;
            }
        }
        throw std::runtime_error("PeerValues missing for " + std::string(peer));
    };

    const auto call_get_snapshot = [](ControlService::Stub& stub, const std::vector<std::string>& peers,
                                      std::uint32_t settle_timeout_ms) -> GetSnapshotReply {
        grpc::ClientContext ctx;
        ctx.set_deadline(std::chrono::system_clock::now() + scaled_timeout(20s));
        GetSnapshotRequest req;
        for (const auto& p : peers)
        {
            req.add_peers(p);
        }
        req.set_settle_timeout_ms(settle_timeout_ms);
        GetSnapshotReply rep;
        const grpc::Status st = stub.GetSnapshot(&ctx, req, &rep);
        require(st.ok(), "GetSnapshot RPC failed: " + st.error_message());
        return rep;
    };

    struct ControlAddrLatch
    {
        std::mutex mu;
        std::condition_variable cv;
        std::string addr;

        void on_line(std::string_view line)
        {
            const std::string_view prefix = "[vehicle_sil_launch] control server at ";
            if (line.size() > prefix.size() && line.substr(0, prefix.size()) == prefix)
            {
                const std::lock_guard lock(mu);
                addr = std::string(line.substr(prefix.size()));
                if (const auto sp = addr.find(' '); sp != std::string::npos)
                {
                    addr.resize(sp);
                }
                cv.notify_all();
            }
        }

        std::string wait()
        {
            std::unique_lock lock(mu);
            require(cv.wait_for(lock, scaled_timeout(20s), [&] { return !addr.empty(); }),
                    "timed out waiting for control server address");
            return addr;
        }
    };

    const auto wait_released_from_hold_and_pause_at_800 = [](runner::RunControls& controls) {
        require(controls.time().wait_paused(scaled_timeout(30s)) == std::optional<SimTime>(SimTime{}),
                "initial hold at t=0");
        run_until_and_wait_paused(controls, 800, "advance to 800ms");
    };

    const auto wait_anchor_settled_at = [&](ControlService::Stub& stub, std::int64_t expected_ms) {
        const GetSnapshotReply rep = call_get_snapshot(stub, {"Anchor"},
                                                       static_cast<std::uint32_t>(scaled_timeout(5000ms).count()));
        require(rep.consistent() && rep.settled() && rep.time().now_ns() == expected_ms * 1'000'000,
                "Anchor did not settle at " + std::to_string(expected_ms) + "ms");
    };

    std::error_code ec;

    // ------------------------------------------------------------------------
    // 4A. drop-first-sample (seq=1 dropped, gate-at-ms 1005):
    //     805ms & 900ms -> settled=false immediately;
    //     905ms (seq=2 arrives) -> settled=true (first_step stays unobserved);
    //     1000ms -> settled=false immediately (no false Zero-origin hang);
    //     1005ms gated -> settled=false immediately; release -> seq=3 settles.
    // ------------------------------------------------------------------------
    {
        const fs::path sub = dir / "grpc_drop_first_sample";
        fs::remove_all(sub, ec);
        fs::create_directories(sub);

        const fs::path mark805 = sub / "mark805.txt";
        const fs::path gate_in = sub / "gate1005.in";
        const fs::path gate_go = sub / "gate1005.go";
        write_file_atomic(sub / "Anchor.behaviour", "step-ms 5\nstep-variables\n");
        write_file_atomic(sub / "Late.behaviour",
                          "step-ms 100\nsample-ms 100\nstep-variables\ndrop-first-sample\nmark-at-ms 805 " +
                              process::shown_path(mark805) + "\ngate-at-ms 1005 " +
                              process::shown_path(gate_in) + " " + process::shown_path(gate_go) + "\n");
        write_file_atomic(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\n"
                          "time_step_ms: 5\n"
                          "networks: []\n"
                          "participants:\n"
                          "  - name: Anchor\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: Late\n"
                          "    enabled: false\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");
        const CheckedOccupants checked = check_sim_occupants(sub);
    const config::SimulationConfig& fixed_cfg = checked.config;

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/true);
        controls.set_control_server(true);
        launch::RunRequest asked = sim_of(sub, /*start_paused=*/true);
        asked.host.control.emplace().listen = "127.0.0.1:0";

        HubLatch hub_latch;
        ControlAddrLatch addr_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        obs.write_line = [&](std::string_view line) { addr_latch.on_line(line); };
        launch::RunLent lent;
        lent.controls = &controls;

        std::exception_ptr driver_err;
        std::thread driver([&] {
            try
            {
                const std::shared_ptr<control::Hub> h = hub_latch.wait();
                auto channel = grpc::CreateChannel(addr_latch.wait(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                wait_released_from_hold_and_pause_at_800(controls);
                wait_anchor_settled_at(*stub, 800);
                // Step to 805ms so Late's first SIL Kit step lands on off-grid F=805ms (grid 805, 905, 1005ms).
                step_and_wait_paused(controls, 5, 805, "4A: step to 805ms");
                wait_anchor_settled_at(*stub, 805);

                const auto occ = occupants_of(fixed_cfg, checked.results, {"Anchor"});
                auto prep = prepare_registered_mid_run(fixed_cfg, sub, "Late", occ);
                require(prep.ready() && prep.prepared.has_value(), "4A: prepare Late failed");
                const SyncPeerStartResult started =
                    sync_peer_start(controls, make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ));
                require(started.outcome && started.outcome->completion == runner::PeerStartCompletion::Started,
                        "4A: start Late failed");

                const std::uint32_t settle_ms = static_cast<std::uint32_t>(scaled_timeout(5000ms).count());

                // Late executes seq=1 at 805ms and drops it on the wire.
                eventually([&] { return file_exists(mark805); }, "4A @805ms: Late executed dropped seq=1");
                {
                    const GetSnapshotReply rep = call_get_snapshot(*stub, {"Late"}, settle_ms);
                    require(rep.consistent() && !rep.settled(), "4A @805ms: must return settled=false (no false settled=true)");
                    require(!find_pv(rep, "Late").settled(), "4A @805ms: Late.settled must be false");
                    require(!connected_peer_of(*h, "Late").first_step.has_value(),
                            "4A @805ms: first_step must stay unobserved");
                }

                // Step to 900ms (pre-seq=1 still): returns immediately with settled=false (no wait/timeout).
                run_until_and_wait_paused(controls, 900, "4A: advance to 900ms");
                wait_anchor_settled_at(*stub, 900);
                {
                    const GetSnapshotReply rep = call_get_snapshot(*stub, {"Late"}, settle_ms);
                    require(rep.consistent() && !rep.settled(), "4A @900ms: must return settled=false immediately");
                    require(!find_pv(rep, "Late").settled(), "4A @900ms: Late.settled must be false");
                }

                // Step to 905ms: seq=2 arrives -> settled=true while first_step stays unobserved!
                step_and_wait_paused(controls, 5, 905, "4A: step to 905ms");
                wait_anchor_settled_at(*stub, 905);
                eventually(
                    [&] {
                        const auto snap = h->latest("Late");
                        return snap && snap->time == SimTime{905ms};
                    },
                    "4A @905ms: seq=2 arrives in Hub");
                {
                    const GetSnapshotReply rep = call_get_snapshot(*stub, {"Late"}, settle_ms);
                    require(rep.consistent() && rep.settled(), "4A @905ms: must return settled=true after seq=2");
                    const PeerValues& pv = find_pv(rep, "Late");
                    require(pv.settled() && pv.has_snapshot() && pv.snapshot().time_ns() == 905'000'000,
                            "4A @905ms: Late snapshot must be at 905ms and settled");
                    require(!connected_peer_of(*h, "Late").first_step.has_value(),
                            "4A @905ms: first_step must remain unobserved after seq=2");
                }

                // Step to 1000ms: returns immediately with settled=false (no false Zero-origin hang at 1000ms!).
                run_until_and_wait_paused(controls, 1000, "4A: advance to 1000ms");
                wait_anchor_settled_at(*stub, 1000);
                {
                    const GetSnapshotReply rep = call_get_snapshot(*stub, {"Late"}, settle_ms);
                    require(rep.consistent() && !rep.settled(),
                            "4A @1000ms: must return settled=false immediately (no false Zero-origin hang)");
                    require(!find_pv(rep, "Late").settled(), "4A @1000ms: Late.settled must be false");
                }

                // Step to 1005ms (Late gated at gate1005.in): returns immediately with settled=false; release -> seq=3 settles.
                step_and_wait_paused(controls, 5, 1005, "4A: step to 1005ms");
                eventually([&] { return file_exists(gate_in); }, "4A @1005ms: Late entered gate1005");
                wait_anchor_settled_at(*stub, 1005);
                {
                    const GetSnapshotReply rep = call_get_snapshot(*stub, {"Late"}, settle_ms);
                    require(rep.consistent() && !rep.settled(),
                            "4A @1005ms gated: must return settled=false immediately (no false settled=true)");
                    require(!find_pv(rep, "Late").settled(), "4A @1005ms gated: Late.settled must be false");
                }

                write_file_atomic(gate_go, "go\n");
                eventually(
                    [&] {
                        const auto snap = h->latest("Late");
                        return snap && snap->time == SimTime{1005ms};
                    },
                    "4A @1005ms: seq=3 arrives after gate release");
                {
                    const GetSnapshotReply rep = call_get_snapshot(*stub, {"Late"}, settle_ms);
                    require(rep.consistent() && rep.settled(), "4A @1005ms released: must settle at 1005ms");
                    const PeerValues& pv = find_pv(rep, "Late");
                    require(pv.settled() && pv.has_snapshot() && pv.snapshot().time_ns() == 1005'000'000,
                            "4A @1005ms released: Late snapshot must be at 1005ms");
                }

                request_global_stop(stops, controls);
            }
            catch (...)
            {
                driver_err = std::current_exception();
                write_file_atomic(gate_go, "cleanup\n");
                request_global_stop(stops, controls);
            }
        });

        const launch::RunReport report = launch::run_file(asked, obs, lent);
        hub_latch.abort(report.message());
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(report.ok(), "4A run_file failed: " + report.message());
    }

    // ------------------------------------------------------------------------
    // 4B. Observed happy control (no drop, gate-at-ms 905):
    //     805ms -> seq=1 observed (first_step == 805ms);
    //     900ms -> settled=true immediately (snapshot.time == 805ms);
    //     905ms gated -> GetSnapshot(settle) blocks until gate905.go -> settled=true, snapshot.time == 905ms.
    // ------------------------------------------------------------------------
    {
        const fs::path sub = dir / "grpc_observed_happy";
        fs::remove_all(sub, ec);
        fs::create_directories(sub);

        const fs::path gate_in = sub / "gate905.in";
        const fs::path gate_go = sub / "gate905.go";
        write_file_atomic(sub / "Anchor.behaviour", "step-ms 5\nstep-variables\n");
        write_file_atomic(sub / "Late.behaviour",
                          "step-ms 100\nsample-ms 100\nstep-variables\ngate-at-ms 905 " +
                              process::shown_path(gate_in) + " " + process::shown_path(gate_go) + "\n");
        write_file_atomic(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\n"
                          "time_step_ms: 5\n"
                          "networks: []\n"
                          "participants:\n"
                          "  - name: Anchor\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: Late\n"
                          "    enabled: false\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");
        const CheckedOccupants checked = check_sim_occupants(sub);
    const config::SimulationConfig& fixed_cfg = checked.config;

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/true);
        controls.set_control_server(true);
        launch::RunRequest asked = sim_of(sub, /*start_paused=*/true);
        asked.host.control.emplace().listen = "127.0.0.1:0";

        HubLatch hub_latch;
        ControlAddrLatch addr_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        obs.write_line = [&](std::string_view line) { addr_latch.on_line(line); };
        launch::RunLent lent;
        lent.controls = &controls;

        std::exception_ptr driver_err;
        std::thread driver([&] {
            try
            {
                const std::shared_ptr<control::Hub> h = hub_latch.wait();
                auto channel = grpc::CreateChannel(addr_latch.wait(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                wait_released_from_hold_and_pause_at_800(controls);
                wait_anchor_settled_at(*stub, 800);
                step_and_wait_paused(controls, 5, 805, "4B: step to 805ms");
                wait_anchor_settled_at(*stub, 805);

                const auto occ = occupants_of(fixed_cfg, checked.results, {"Anchor"});
                auto prep = prepare_registered_mid_run(fixed_cfg, sub, "Late", occ);
                require(prep.ready() && prep.prepared.has_value(), "4B: prepare Late failed");
                const SyncPeerStartResult started =
                    sync_peer_start(controls, make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ));
                require(started.outcome && started.outcome->completion == runner::PeerStartCompletion::Started,
                        "4B: start Late failed");

                const std::uint32_t settle_ms = static_cast<std::uint32_t>(scaled_timeout(10000ms).count());

                // Late executes seq=1 at 805ms -> first_step == 805ms observed.
                eventually(
                    [&] {
                        const auto info = find_peer_info(*h, "Late");
                        return info && info->first_step == std::optional<SimTime>(SimTime{805ms});
                    },
                    "4B @805ms: first_step == 805ms observed");
                {
                    const GetSnapshotReply rep = call_get_snapshot(*stub, {"Late"}, settle_ms);
                    require(rep.consistent() && rep.settled(), "4B @805ms: must settle");
                    require(find_pv(rep, "Late").snapshot().time_ns() == 805'000'000,
                            "4B @805ms: snapshot time must be 805ms");
                }

                // Step to 900ms -> settled=true immediately with snapshot.time == 805ms.
                run_until_and_wait_paused(controls, 900, "4B: advance to 900ms");
                wait_anchor_settled_at(*stub, 900);
                {
                    const GetSnapshotReply rep = call_get_snapshot(*stub, {"Late"}, settle_ms);
                    require(rep.consistent() && rep.settled(), "4B @900ms: must settle immediately");
                    const PeerValues& pv = find_pv(rep, "Late");
                    require(pv.settled() && pv.has_snapshot() && pv.snapshot().time_ns() == 805'000'000,
                            "4B @900ms: snapshot.time must remain 805ms (no step at 900ms)");
                }

                // Step to 905ms (gated at gate905.in): GetSnapshot(settle) blocks until gate905.go is released!
                step_and_wait_paused(controls, 5, 905, "4B: step to 905ms");
                eventually([&] { return file_exists(gate_in); }, "4B @905ms: Late entered gate905");
                wait_anchor_settled_at(*stub, 905);

                std::atomic<bool> rpc_done{false};
                std::promise<GetSnapshotReply> rep_p;
                auto rep_f = rep_p.get_future();
                std::thread caller([&] {
                    try
                    {
                        GetSnapshotReply r = call_get_snapshot(*stub, {"Late"}, settle_ms);
                        rpc_done.store(true, std::memory_order_release);
                        rep_p.set_value(std::move(r));
                    }
                    catch (...)
                    {
                        rpc_done.store(true, std::memory_order_release);
                        rep_p.set_exception(std::current_exception());
                    }
                });

                // While gate905 is held, the RPC must stay blocked (never early-return unsettled or stale).
                std::this_thread::sleep_for(150ms);
                require(!rpc_done.load(std::memory_order_acquire),
                        "4B @905ms: GetSnapshot(settle) must block while observed Late is gated at 905ms");

                write_file_atomic(gate_go, "go\n");
                require(rep_f.wait_for(scaled_timeout(15s)) == std::future_status::ready,
                        "4B @905ms: GetSnapshot(settle) did not return after gate905 release");
                const GetSnapshotReply rep = rep_f.get();
                caller.join();
                require(rep.consistent() && rep.settled(), "4B @905ms: must return settled=true after release");
                const PeerValues& pv = find_pv(rep, "Late");
                require(pv.settled() && pv.has_snapshot() && pv.snapshot().time_ns() == 905'000'000,
                        "4B @905ms: snapshot.time must be 905ms after release");

                request_global_stop(stops, controls);
            }
            catch (...)
            {
                driver_err = std::current_exception();
                write_file_atomic(gate_go, "cleanup\n");
                request_global_stop(stops, controls);
            }
        });

        const launch::RunReport report = launch::run_file(asked, obs, lent);
        hub_latch.abort(report.message());
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(report.ok(), "4B run_file failed: " + report.message());
    }

    // ------------------------------------------------------------------------
    // 4C. Mixed both orderings ({A_unknown, B_waiting}, {B_waiting, A_unknown},
    //     and whole-run {}): wait ONLY for B_waiting, exit promptly when ONLY
    //     B_waiting is released (0 hang/busy-spin on A_unknown), overall
    //     settled=false, A_unknown.settled=false, B_waiting.settled=true, plus
    //     per-peer {B_waiting} -> settled=true.
    // ------------------------------------------------------------------------
    {
        const fs::path sub = dir / "grpc_mixed_orderings";
        fs::remove_all(sub, ec);
        fs::create_directories(sub);

        const fs::path a_mark805 = sub / "a_mark805.txt";
        const fs::path a_in = sub / "a_gate905.in";
        const fs::path a_go = sub / "a_gate905.go";
        const fs::path b_in = sub / "b_gate905.in";
        const fs::path b_go = sub / "b_gate905.go";
        write_file_atomic(sub / "Anchor.behaviour", "step-ms 5\nstep-variables\n");
        write_file_atomic(sub / "A_unknown.behaviour",
                          "step-ms 100\nsample-ms 100\nstep-variables\ndrop-first-sample\nmark-at-ms 805 " +
                              process::shown_path(a_mark805) + "\ngate-at-ms 905 " +
                              process::shown_path(a_in) + " " + process::shown_path(a_go) + "\n");
        write_file_atomic(sub / "B_waiting.behaviour",
                          "step-ms 100\nsample-ms 100\nstep-variables\ngate-at-ms 905 " +
                              process::shown_path(b_in) + " " + process::shown_path(b_go) + "\n");
        write_file_atomic(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\n"
                          "time_step_ms: 5\n"
                          "networks: []\n"
                          "participants:\n"
                          "  - name: Anchor\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: A_unknown\n"
                          "    enabled: false\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: B_waiting\n"
                          "    enabled: false\n"
                          "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");
        const CheckedOccupants checked = check_sim_occupants(sub);
    const config::SimulationConfig& fixed_cfg = checked.config;

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/true);
        controls.set_control_server(true);
        launch::RunRequest asked = sim_of(sub, /*start_paused=*/true);
        asked.host.control.emplace().listen = "127.0.0.1:0";

        HubLatch hub_latch;
        ControlAddrLatch addr_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        obs.write_line = [&](std::string_view line) { addr_latch.on_line(line); };
        launch::RunLent lent;
        lent.controls = &controls;

        std::exception_ptr driver_err;
        std::thread driver([&] {
            try
            {
                const std::shared_ptr<control::Hub> h = hub_latch.wait();
                auto channel = grpc::CreateChannel(addr_latch.wait(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                wait_released_from_hold_and_pause_at_800(controls);
                wait_anchor_settled_at(*stub, 800);
                step_and_wait_paused(controls, 5, 805, "4C: step to 805ms");
                wait_anchor_settled_at(*stub, 805);

                // Late-join both A_unknown and B_waiting at 805ms so both land on F=805ms.
                std::map<std::string, config::ParticipantResult> res_map = checked.results;
                {
                    const auto occ = occupants_of(fixed_cfg, res_map, {"Anchor"});
                    auto prep_a = prepare_registered_mid_run(fixed_cfg, sub, "A_unknown", occ);
                    require(prep_a.ready() && prep_a.prepared.has_value(),
                            "4C: prepare A_unknown failed: " + format_findings(prep_a.findings));
                    res_map["A_unknown"] = prep_a.prepared->result;
                    const auto r_a = sync_peer_start(
                        controls, make_runner_start_req(std::move(*prep_a.prepared), fixed_cfg, sub, occ));
                    require(r_a.outcome && r_a.outcome->completion == runner::PeerStartCompletion::Started,
                            "4C: start A_unknown failed");
                }
                {
                    const auto occ = occupants_of(fixed_cfg, res_map, {"Anchor", "A_unknown"});
                    auto prep_b = prepare_registered_mid_run(fixed_cfg, sub, "B_waiting", occ);
                    require(prep_b.ready() && prep_b.prepared.has_value(),
                            "4C: prepare B_waiting failed: " + format_findings(prep_b.findings));
                    const auto r_b = sync_peer_start(
                        controls, make_runner_start_req(std::move(*prep_b.prepared), fixed_cfg, sub, occ));
                    require(r_b.outcome && r_b.outcome->completion == runner::PeerStartCompletion::Started,
                            "4C: start B_waiting failed");
                }

                // At 805ms: B_waiting observes first_step=805ms; A_unknown executes 805ms and drops seq=1.
                eventually([&] { return file_exists(a_mark805); }, "4C @805ms: A_unknown executed dropped seq=1");
                eventually(
                    [&] {
                        const auto info = find_peer_info(*h, "B_waiting");
                        return info && info->first_step == std::optional<SimTime>(SimTime{805ms});
                    },
                    "4C @805ms: B_waiting observed first_step=805ms");
                require(!connected_peer_of(*h, "A_unknown").first_step.has_value(),
                        "4C @805ms: A_unknown first_step must remain unobserved");

                // Advance to 905ms: both A_unknown and B_waiting block at their 905ms gates.
                run_until_and_wait_paused(controls, 905, "4C: advance to 905ms");
                eventually([&] { return file_exists(a_in) && file_exists(b_in); },
                           "4C @905ms: both A_unknown and B_waiting entered gate905");
                wait_anchor_settled_at(*stub, 905);

                const std::uint32_t settle_ms = static_cast<std::uint32_t>(scaled_timeout(10000ms).count());

                struct RpcTask
                {
                    std::string label;
                    std::vector<std::string> peers;
                    std::atomic<bool> done{false};
                    std::promise<GetSnapshotReply> promise;
                    std::future<GetSnapshotReply> future;
                    std::thread thread;

                    RpcTask(std::string l, std::vector<std::string> p) :
                      label(std::move(l)), peers(std::move(p)), future(promise.get_future())
                    {
                    }
                };

                std::vector<std::unique_ptr<RpcTask>> tasks;
                tasks.push_back(std::make_unique<RpcTask>("A_then_B", std::vector<std::string>{"A_unknown", "B_waiting"}));
                tasks.push_back(std::make_unique<RpcTask>("B_then_A", std::vector<std::string>{"B_waiting", "A_unknown"}));
                tasks.push_back(std::make_unique<RpcTask>("whole_run", std::vector<std::string>{}));

                for (auto& t : tasks)
                {
                    t->thread = std::thread([&, task = t.get()] {
                        try
                        {
                            GetSnapshotReply r = call_get_snapshot(*stub, task->peers, settle_ms);
                            task->done.store(true, std::memory_order_release);
                            task->promise.set_value(std::move(r));
                        }
                        catch (...)
                        {
                            task->done.store(true, std::memory_order_release);
                            task->promise.set_exception(std::current_exception());
                        }
                    });
                }

                // All 3 RPCs must wait while B_waiting is gated.
                std::this_thread::sleep_for(150ms);
                for (const auto& t : tasks)
                {
                    require(!t->done.load(std::memory_order_acquire),
                            "4C: RPC " + t->label + " returned before B_waiting was released");
                }

                // Release ONLY B_waiting (keep A_unknown gated!). All 3 must return promptly.
                write_file_atomic(b_go, "go\n");
                for (auto& t : tasks)
                {
                    require(t->future.wait_for(scaled_timeout(10s)) == std::future_status::ready,
                            "4C: RPC " + t->label + " hung after releasing B_waiting");
                    const GetSnapshotReply rep = t->future.get();
                    t->thread.join();
                    require(rep.consistent(), "4C " + t->label + ": expected consistent=true");
                    require(!rep.settled(), "4C " + t->label + ": overall settled must be false while A_unknown undetermined");
                    require(!find_pv(rep, "A_unknown").settled(), "4C " + t->label + ": A_unknown.settled must be false");
                    const PeerValues& pb = find_pv(rep, "B_waiting");
                    require(pb.settled() && pb.has_snapshot() && pb.snapshot().time_ns() == 905'000'000,
                            "4C " + t->label + ": B_waiting must be settled at 905ms");
                }

                // Per-peer GetSnapshot({B_waiting}) returns settled=true.
                {
                    const GetSnapshotReply rep = call_get_snapshot(*stub, {"B_waiting"}, settle_ms);
                    require(rep.consistent() && rep.settled(), "4C per-peer B_waiting must return settled=true");
                    require(find_pv(rep, "B_waiting").settled(), "4C per-peer B_waiting.settled must be true");
                }

                // Release A_unknown so teardown completes cleanly.
                write_file_atomic(a_go, "go\n");
                eventually(
                    [&] {
                        const auto snap = h->latest("A_unknown");
                        return snap && snap->time == SimTime{905ms};
                    },
                    "4C: A_unknown completes 905ms step after release");

                request_global_stop(stops, controls);
            }
            catch (...)
            {
                driver_err = std::current_exception();
                write_file_atomic(b_go, "cleanup\n");
                write_file_atomic(a_go, "cleanup\n");
                request_global_stop(stops, controls);
            }
        });

        const launch::RunReport report = launch::run_file(asked, obs, lent);
        hub_latch.abort(report.message());
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(report.ok(), "4C run_file failed: " + report.message());
    }
#endif
}

} // namespace

int main(int argc, char** argv)
{
    if (argc != 5)
    {
        std::fprintf(stderr, "usage: %s <test ECU> <scratch dir> <process helper> <part>\n", argv[0]);
        return 2;
    }
    const fs::path ecu = process::path_from_utf8(argv[1]);
    const fs::path scratch = process::path_from_utf8(argv[2]);
    const fs::path helper = process::path_from_utf8(argv[3]);
    const std::string part = argv[4];
    fs::create_directories(scratch);

    try
    {
        if (part == "freerun_simple_can_stop_and_same_name_restart")
        {
            freerun_simple_can_stop_and_same_name_restart(ecu, helper, scratch);
        }
        else if (part == "standby_late_join_initial_individual_restart_and_fixed_config_rejection")
        {
            standby_late_join_initial_individual_restart_and_fixed_config_rejection(ecu, helper, scratch);
        }
        else if (part == "capability_retry_paused_and_lifecycle_races")
        {
            capability_retry_paused_and_lifecycle_races(ecu, helper, scratch);
        }
        else if (part == "real_grpc_get_snapshot_late_join_settling")
        {
            real_grpc_get_snapshot_late_join_settling(ecu, helper, scratch);
        }
        else
        {
            std::fprintf(stderr, "unknown test part: %s\n", part.c_str());
            return 2;
        }
        return 0;
    }
    catch (const std::exception& e)
    {
        std::fprintf(stderr, "FAIL [%s]: %s\n", part.c_str(), e.what());
        return 1;
    }
}
