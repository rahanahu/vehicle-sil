// SPDX-License-Identifier: MIT
//
// Shared helpers for mid-run individual ECU late-join, restart, and gRPC GetSnapshot E2E tests.
#pragma once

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
#include <random>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <type_traits>
#include <utility>
#include <vector>

namespace vehicle_sil::launch_late_join_test {

using namespace std::chrono_literals;
using vehicle_sil::test::scaled_timeout;
namespace fs = std::filesystem;

inline constexpr int kStopSource = runner::stop_source::kStopCommand;

inline void require(bool condition, const std::string& what)
{
    if (!condition)
    {
        throw std::runtime_error(what);
    }
}

inline std::string yaml_quote(const std::string& text)
{
    std::string out = "'";
    for (const char c : text)
    {
        out += c == '\'' ? std::string("''") : std::string(1, c);
    }
    return out + "'";
}

inline std::string read_file_text(const fs::path& path)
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

inline void write_file_atomic(const fs::path& path, const std::string& content)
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

inline bool file_exists(const fs::path& path)
{
    std::error_code ec;
    return fs::exists(path, ec) && !ec;
}

inline long read_pid_file(const fs::path& path)
{
    eventually([&] { return file_exists(path); }, "pid file " + process::utf8_from_path(path));
    const std::string text = read_file_text(path);
    require(!text.empty(), "empty pid file " + process::utf8_from_path(path));
    return std::stol(text);
}

inline bool process_alive(long pid)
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

/// Unique per-case working directory under the test scratch root (safe under parallel CTest).
struct TempDir
{
    fs::path path;

    TempDir(const fs::path& root, std::string_view prefix)
    {
        fs::create_directories(root);
        std::random_device rd;
        do
        {
            path = root / (std::string(prefix) + "_" + std::to_string(rd()));
        } while (!fs::create_directory(path));
    }

    ~TempDir() noexcept
    {
        std::error_code ec;
        fs::remove_all(path, ec);
    }

    TempDir(const TempDir&) = delete;
    TempDir& operator=(const TempDir&) = delete;
};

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

struct SimParticipantSpec
{
    std::string name;
    bool enabled = true;
    std::optional<bool> required{};
};

inline void write_sim_yaml(const fs::path& dir, const fs::path& ecu,
                           const std::vector<SimParticipantSpec>& participants,
                           const std::vector<std::string>& can_networks = {},
                           std::optional<int> time_step_ms = std::nullopt)
{
    std::ostringstream oss;
    oss << "vehicle_sil_simulation: 3\n";
    if (time_step_ms.has_value())
    {
        oss << "time_step_ms: " << *time_step_ms << "\n";
    }
    if (can_networks.empty())
    {
        oss << "networks: []\n";
    }
    else
    {
        oss << "networks:\n";
        for (const std::string& net : can_networks)
        {
            oss << "  - name: " << net << "\n"
                << "    kind: can\n";
        }
    }
    oss << "participants:\n";
    const std::string quoted_ecu = yaml_quote(process::shown_path(ecu));
    for (const SimParticipantSpec& p : participants)
    {
        oss << "  - name: " << p.name << "\n";
        if (!p.enabled)
        {
            oss << "    enabled: false\n";
        }
        if (p.required.has_value())
        {
            oss << "    required: " << (*p.required ? "true" : "false") << "\n";
        }
        oss << "    command: [" << quoted_ecu << "]\n";
    }
    write_file_atomic(dir / "sim.yaml", oss.str());
}

inline launch::RunRequest sim_of(const fs::path& dir, bool start_paused = false)
{
    launch::RunRequest req;
    req.host.config = process::shown_path(dir / "sim.yaml");
    req.intent.start_paused = start_paused;
    req.host.log_dir = dir / "logs";
    return req;
}

inline config::SimulationConfig read_sim_config(const fs::path& dir)
{
    const fs::path path = dir / "sim.yaml";
    const std::string text = read_file_text(path);
    require(!text.empty(), "failed to read " + process::utf8_from_path(path));
    config::ConfigRead read = config::read_config(text);
    require(read.config.has_value(), "failed to parse " + process::utf8_from_path(path));
    return std::move(*read.config);
}

inline std::optional<control::PeerInfo> find_peer_info(const control::Hub& hub, std::string_view name)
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

inline control::PeerInfo connected_peer_of(const control::Hub& hub, std::string_view name)
{
    const auto info = find_peer_info(hub, name);
    require(info.has_value() && info->connected && info->connection_id != 0 && !info->incarnation.empty(),
            "expected connected peer " + std::string(name));
    return *info;
}

inline std::optional<std::int64_t> try_int_value(const control::Hub& hub, const std::string& peer,
                                                 const std::string& var)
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

inline std::optional<bool> try_bool_value(const control::Hub& hub, const std::string& peer, const std::string& var)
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

inline std::string format_findings(const std::vector<config::Finding>& findings)
{
    std::ostringstream oss;
    for (const auto& f : findings)
    {
        oss << "[" << f.code << "] " << f.message << "; ";
    }
    return oss.str();
}

inline std::optional<std::int64_t> int_from_snapshot(const control::PeerInfo& info, const control::Snapshot& snapshot,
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

inline std::int64_t int_value_of(const control::Hub& hub, const std::string& peer, const std::string& var)
{
    const auto v = try_int_value(hub, peer, var);
    require(v.has_value(), "missing int variable " + peer + "." + var);
    return *v;
}

inline std::uint64_t peer_generation_of(const control::Hub& hub, std::string_view peer, control::ConnectionId conn_id,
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

inline SyncPeerStopResult sync_peer_stop(runner::RunControls& controls, const std::string& participant,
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

inline SyncPeerStartResult sync_peer_start(runner::RunControls& controls, runner::PeerStartRequest req)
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

inline CheckedOccupants check_sim_occupants(const fs::path& dir)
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

inline std::vector<config::detail::ActiveOccupant> occupants_of(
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

inline launch::detail::IndividualStartPreparation prepare_registered_mid_run(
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

inline runner::PeerStartRequest make_runner_start_req(
    launch::detail::PreparedIndividualPeer prepared, const config::SimulationConfig& fixed_cfg,
    const fs::path& base_dir, std::vector<config::detail::ActiveOccupant> occupants,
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

inline SyncPeerStartResult start_registered_peer(
    runner::RunControls& controls, const config::SimulationConfig& fixed_cfg, const fs::path& base_dir,
    const std::string& name, const std::vector<config::detail::ActiveOccupant>& occupants,
    const std::string& label, std::vector<control::Write> initial_inputs = {},
    std::map<std::string, config::ParticipantResult>* record_result = nullptr)
{
    auto prep = prepare_registered_mid_run(fixed_cfg, base_dir, name, occupants, std::move(initial_inputs));
    require(prep.ready() && prep.prepared.has_value(),
            label + ": prepare " + name + " failed: " + format_findings(prep.findings));
    if (record_result != nullptr)
    {
        (*record_result)[name] = prep.prepared->result;
    }
    const SyncPeerStartResult res =
        sync_peer_start(controls, make_runner_start_req(std::move(*prep.prepared), fixed_cfg, base_dir, occupants));
    require(res.intake.accepted_for_watch, label + ": start " + name + " intake rejected: " + res.intake.detail);
    require(res.decision && res.decision->accepted, label + ": start " + name + " decision rejected");
    require(res.outcome && res.outcome->completion == runner::PeerStartCompletion::Started,
            label + ": start " + name + " did not complete as Started: " +
                (res.outcome ? res.outcome->detail : "none"));
    return res;
}

inline void apply_time_cmd(runner::RunControls& controls, runner::Command cmd, const std::string& what)
{
    const runner::Command res = controls.time().apply(cmd, "control_server");
    require(res.accepted, what + " refused: " + res.reason + " (" + res.message + ")");
}

inline void step_and_wait_paused(runner::RunControls& controls, std::int64_t delta_ms, std::int64_t expected_ms,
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

inline void run_until_and_wait_paused(runner::RunControls& controls, std::int64_t target_ms, const std::string& label)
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

inline void request_global_stop(runner::StopRequests& stops, runner::RunControls& controls)
{
    stops.request(kStopSource);
    controls.publish();
}

/// RAII wrapper that guarantees a spawned thread is cleaned up and joined even on unwind.
struct JoinGuard
{
    std::thread thread;
    std::function<void()> on_cleanup;

    JoinGuard() = default;
    JoinGuard(std::thread t, std::function<void()> cleanup = {}) :
      thread(std::move(t)), on_cleanup(std::move(cleanup))
    {
    }
    JoinGuard(const JoinGuard&) = delete;
    JoinGuard& operator=(const JoinGuard&) = delete;
    JoinGuard(JoinGuard&&) noexcept = default;
    JoinGuard& operator=(JoinGuard&&) noexcept = default;

    void join()
    {
        if (thread.joinable())
        {
            thread.join();
        }
    }

    ~JoinGuard() noexcept
    {
        if (thread.joinable())
        {
            if (on_cleanup)
            {
                try
                {
                    on_cleanup();
                }
                catch (...)
                {
                }
            }
            thread.join();
        }
    }
};

struct DriverContext
{
    runner::StopRequests& stops;
    runner::RunControls& controls;
    HubLatch& hub_latch;

    void stop() const { request_global_stop(stops, controls); }
};

/// Runs a launch driver thread alongside a blocking launch function with guaranteed global stop
/// and driver.join() on any exception or normal exit (preventing std::terminate()).
template <typename RunnerFn, typename DriverFn>
auto run_with_driver(bool start_paused, bool control_server, RunnerFn&& runner_fn, DriverFn&& driver_fn,
                     std::function<void(std::string_view)> on_line = {},
                     std::function<void()> on_driver_cleanup = {}, bool allow_scenarios = false)
{
    runner::StopRequests stops;
    runner::RunControls controls(stops, start_paused, runner::RunControls::Observers{}, /*scenario=*/false,
                                 allow_scenarios);
    if (control_server)
    {
        controls.set_control_server(true);
    }
    HubLatch hub_latch;
    runner::RunObservers obs;
    obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
    if (on_line)
    {
        obs.write_line = std::move(on_line);
    }
    launch::RunLent lent;
    lent.controls = &controls;

    std::exception_ptr driver_err;
    JoinGuard driver(
        std::thread([&] {
            try
            {
                DriverContext dctx{stops, controls, hub_latch};
                driver_fn(dctx);
            }
            catch (...)
            {
                driver_err = std::current_exception();
                if (on_driver_cleanup)
                {
                    try
                    {
                        on_driver_cleanup();
                    }
                    catch (...)
                    {
                    }
                }
                request_global_stop(stops, controls);
            }
        }),
        [&] {
            hub_latch.abort("run exited unexpectedly");
            if (on_driver_cleanup)
            {
                on_driver_cleanup();
            }
            request_global_stop(stops, controls);
        });

    auto result = runner_fn(obs, lent);
    if constexpr (std::is_same_v<decltype(result), launch::RunReport>)
    {
        hub_latch.abort(result.message());
    }
    else
    {
        hub_latch.abort(result.report.message());
    }
    driver.join();
    if (driver_err)
    {
        std::rethrow_exception(driver_err);
    }
    return result;
}

template <typename DriverFn>
launch::RunReport run_file_with_driver(const launch::RunRequest& asked, const std::string& label,
                                       DriverFn&& driver_fn, bool expect_ok = true,
                                       std::function<void(std::string_view)> on_line = {},
                                       std::function<void()> on_driver_cleanup = {})
{
    launch::RunReport report = run_with_driver(
        asked.intent.start_paused, asked.host.control.has_value(),
        [&](runner::RunObservers& obs, launch::RunLent& lent) { return launch::run_file(asked, obs, lent); },
        std::forward<DriverFn>(driver_fn), std::move(on_line), std::move(on_driver_cleanup),
        asked.intent.allow_scenarios);
    if (expect_ok)
    {
        require(report.ok(), label + " run_file failed: " + report.message());
    }
    return report;
}

} // namespace vehicle_sil::launch_late_join_test
