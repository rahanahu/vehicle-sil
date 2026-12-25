// SPDX-License-Identifier: MIT
#include "launch_individual_start_test.hpp"

#include "test_timeout_scale.hpp"
#include "usecases/peer_start.hpp"

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/launch/events.hpp"
#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/launch/run_sink.hpp"
#include "vehicle_sil/process/child_process.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/process/process.hpp"
#include "vehicle_sil/runner/detail/runner.hpp"

#include <silkit/SilKit.hpp>
#include <silkit/vendor/CreateSilKitRegistry.hpp>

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
#include <sys/wait.h>
#include <unistd.h>
#endif

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <functional>
#include <future>
#include <iterator>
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

namespace vehicle_sil::launch::test_individual_start {

namespace {

using namespace std::chrono_literals;
using vehicle_sil::test::scaled_timeout;
namespace fs = std::filesystem;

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

std::string filename_utf8(const fs::path& path)
{
    return process::utf8_from_path(path.filename());
}

void replace_path_atomic(const fs::path& tmp, const fs::path& dst)
{
#ifdef _WIN32
    if (!::MoveFileExW(tmp.c_str(), dst.c_str(), MOVEFILE_REPLACE_EXISTING))
    {
        const DWORD err = ::GetLastError();
        throw std::runtime_error("MoveFileExW failed for " + process::utf8_from_path(dst) +
                                 " (Win32 error " + std::to_string(err) + ")");
    }
#else
    fs::rename(tmp, dst);
#endif
}

std::string read_file_bytes(const fs::path& path)
{
    std::ifstream in(path, std::ios::binary);
    require(static_cast<bool>(in), "cannot open file " + process::utf8_from_path(path));
    return std::string((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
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
    replace_path_atomic(tmp, path);
}

fs::path copy_executable(const fs::path& src, const fs::path& dst_dir, const std::string& stem)
{
    fs::create_directories(dst_dir);
    fs::path dst = dst_dir / process::path_from_utf8(stem);
    dst += src.extension();
    fs::copy_file(src, dst, fs::copy_options::overwrite_existing);
#ifndef _WIN32
    fs::permissions(dst, fs::perms::owner_all);
#endif
    return dst;
}

void replace_executable_same_size_same_mtime(const fs::path& target)
{
    const auto orig_time = fs::last_write_time(target);
    std::string bytes = read_file_bytes(target);
    constexpr std::string_view kStampPrefix = "VEHICLE_SIL_TEST_BINARY_STAMP_";
    const std::size_t pos = bytes.find(kStampPrefix);
    require(pos != std::string::npos && pos + kStampPrefix.size() < bytes.size(),
            "test binary stamp marker missing in " + process::utf8_from_path(target));
    char& flip = bytes[pos + kStampPrefix.size()];
    flip = (flip == '0') ? '1' : '0';

    fs::path tmp = target;
    tmp += ".swapped.tmp";
    {
        std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
        require(static_cast<bool>(out), "cannot open swapped temp file " + process::utf8_from_path(tmp));
        out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
        out.flush();
        require(static_cast<bool>(out), "cannot write swapped temp file " + process::utf8_from_path(tmp));
    }
#ifndef _WIN32
    fs::permissions(tmp, fs::perms::owner_all);
#endif
    fs::last_write_time(tmp, orig_time);
    replace_path_atomic(tmp, target);
    require(fs::file_size(target) == bytes.size(), "swapped executable size changed");
}

struct InvocationRecord
{
    long pid = 0;
    std::string mode{};
    std::string name{};
    std::string cwd{};
    std::string initial_inputs{};
    std::string argv0{};
    std::vector<std::string> args{};
};

class InvocationTracker
{
public:
    explicit InvocationTracker(fs::path dir) : dir_(std::move(dir))
    {
        fs::remove_all(dir_);
        fs::create_directories(dir_);
    }

    void enable_in(const fs::path& work_dir) const
    {
        write_file_atomic(work_dir / "test-ecu-record-invocations", process::utf8_from_path(dir_) + "\n");
    }

    void clear() const
    {
        fs::remove_all(dir_);
        fs::create_directories(dir_);
    }

    [[nodiscard]] std::vector<InvocationRecord> read_all() const
    {
        std::vector<fs::path> files;
        std::error_code ec;
        for (const fs::directory_entry& entry : fs::directory_iterator(dir_, ec))
        {
            if (!ec && entry.is_regular_file() && entry.path().extension() == ".rec")
            {
                files.push_back(entry.path());
            }
        }
        std::sort(files.begin(), files.end());
        std::vector<InvocationRecord> out;
        for (const fs::path& p : files)
        {
            std::ifstream in(p);
            if (!in)
            {
                continue;
            }
            InvocationRecord rec;
            std::string line;
            while (std::getline(in, line))
            {
                if (!line.empty() && line.back() == '\r')
                {
                    line.pop_back();
                }
                const auto eq = line.find('=');
                if (eq == std::string::npos)
                {
                    continue;
                }
                const std::string key = line.substr(0, eq);
                const std::string val = line.substr(eq + 1);
                if (key == "pid")
                {
                    rec.pid = std::stol(val);
                }
                else if (key == "mode")
                {
                    rec.mode = val;
                }
                else if (key == "name")
                {
                    rec.name = val;
                }
                else if (key == "cwd")
                {
                    rec.cwd = val;
                }
                else if (key == "initial_inputs")
                {
                    rec.initial_inputs = val;
                }
                else if (key == "argv0")
                {
                    rec.argv0 = val;
                }
                else if (key == "arg")
                {
                    rec.args.push_back(val);
                }
            }
            if (rec.pid > 0 && !rec.mode.empty())
            {
                out.push_back(std::move(rec));
            }
        }
        return out;
    }

    [[nodiscard]] std::size_t count(std::string_view name, std::string_view mode) const
    {
        const auto all = read_all();
        return static_cast<std::size_t>(std::count_if(all.begin(), all.end(), [&](const InvocationRecord& r) {
            return r.name == name && r.mode == mode;
        }));
    }

    [[nodiscard]] std::vector<InvocationRecord> spawns_of(std::string_view name) const
    {
        std::vector<InvocationRecord> out;
        for (InvocationRecord& r : read_all())
        {
            if (r.name == name && r.mode == "spawn")
            {
                out.push_back(std::move(r));
            }
        }
        return out;
    }

    InvocationRecord wait_for_spawn(std::string_view name, std::size_t min_count = 1) const
    {
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
        while (std::chrono::steady_clock::now() < deadline)
        {
            const auto s = spawns_of(name);
            if (s.size() >= min_count)
            {
                return s.back();
            }
            std::this_thread::sleep_for(5ms);
        }
        throw std::runtime_error("timed out waiting for spawn invocation record of '" + std::string(name) + "'");
    }

private:
    fs::path dir_;
};

class EventCapture
{
public:
    EventWrite write(std::string_view batch)
    {
        const std::lock_guard lock(mutex_);
        partial_.append(batch);
        std::size_t nl = 0;
        while ((nl = partial_.find('\n')) != std::string::npos)
        {
            lines_.push_back(partial_.substr(0, nl));
            partial_.erase(0, nl + 1);
        }
        cv_.notify_all();
        return EventWrite{batch.size()};
    }

    std::size_t wait_for(const std::vector<std::string>& substrings, std::size_t from = 0)
    {
        std::unique_lock lock(mutex_);
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
        while (true)
        {
            for (std::size_t i = from; i < lines_.size(); ++i)
            {
                const bool match = std::all_of(substrings.begin(), substrings.end(), [&](const std::string& sub) {
                    return lines_[i].find(sub) != std::string::npos;
                });
                if (match)
                {
                    return i;
                }
            }
            if (!cv_.wait_until(lock, deadline, [&] {
                    for (std::size_t i = from; i < lines_.size(); ++i)
                    {
                        const bool match =
                            std::all_of(substrings.begin(), substrings.end(), [&](const std::string& sub) {
                                return lines_[i].find(sub) != std::string::npos;
                            });
                        if (match)
                        {
                            return true;
                        }
                    }
                    return false;
                }))
            {
                std::string dump;
                for (const std::string& l : lines_)
                {
                    dump += l + "\n";
                }
                throw std::runtime_error("EventCapture timed out waiting for pattern; captured:\n" + dump);
            }
        }
    }

    [[nodiscard]] std::vector<std::string> snapshot() const
    {
        const std::lock_guard lock(mutex_);
        return lines_;
    }

private:
    mutable std::mutex mutex_;
    std::condition_variable cv_;
    std::string partial_;
    std::vector<std::string> lines_;
};

#ifndef _WIN32
bool process_alive_posix(long pid) noexcept
{
    if (pid <= 0)
    {
        return false;
    }
    return ::kill(static_cast<pid_t>(pid), 0) == 0 || errno == EPERM;
}
#endif

void wait_pid_gone(long pid, std::chrono::milliseconds timeout = 30s)
{
    if (pid <= 0)
    {
        throw std::runtime_error("invalid pid " + std::to_string(pid));
    }
    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(timeout);
#ifdef _WIN32
    while (true)
    {
        HANDLE h = ::OpenProcess(SYNCHRONIZE, FALSE, static_cast<DWORD>(pid));
        if (h != nullptr)
        {
            const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::max(std::chrono::steady_clock::duration::zero(), deadline - std::chrono::steady_clock::now()));
            const DWORD wait_rc = ::WaitForSingleObject(h, static_cast<DWORD>(remaining.count()));
            const DWORD wait_err = wait_rc == WAIT_FAILED ? ::GetLastError() : 0;
            ::CloseHandle(h);
            if (wait_rc == WAIT_OBJECT_0)
            {
                return;
            }
            if (wait_rc == WAIT_FAILED)
            {
                throw std::runtime_error("WaitForSingleObject failed for process " + std::to_string(pid) +
                                         " (Win32 error " + std::to_string(wait_err) + ")");
            }
            throw std::runtime_error("process " + std::to_string(pid) + " still alive after timeout");
        }
        const DWORD last_err = ::GetLastError();
        if (last_err == ERROR_INVALID_PARAMETER)
        {
            return;
        }
        if (std::chrono::steady_clock::now() >= deadline)
        {
            throw std::runtime_error("OpenProcess(SYNCHRONIZE) failed for process " + std::to_string(pid) +
                                     " (Win32 error " + std::to_string(last_err) + ")");
        }
        std::this_thread::sleep_for(5ms);
    }
#else
    while (std::chrono::steady_clock::now() < deadline)
    {
        if (!process_alive_posix(pid))
        {
            return;
        }
        std::this_thread::sleep_for(5ms);
    }
    throw std::runtime_error("process " + std::to_string(pid) + " still alive after timeout");
#endif
}

void wait_pid_exited_or_zombie(long pid, std::chrono::milliseconds timeout = 30s)
{
#ifdef _WIN32
    wait_pid_gone(pid, timeout);
#else
    if (pid <= 0)
    {
        throw std::runtime_error("invalid pid " + std::to_string(pid));
    }
    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(timeout);
    while (std::chrono::steady_clock::now() < deadline)
    {
        if (!process_alive_posix(pid))
        {
            return;
        }
#ifdef __linux__
        std::ifstream stat_in("/proc/" + std::to_string(pid) + "/stat");
        if (!stat_in)
        {
            return;
        }
        std::string stat_line;
        std::getline(stat_in, stat_line);
        const auto rparen = stat_line.rfind(')');
        if (rparen != std::string::npos && rparen + 2 < stat_line.size())
        {
            const char state = stat_line[rparen + 2];
            if (state == 'Z' || state == 'X' || state == 'x')
            {
                std::error_code task_ec;
                std::size_t task_count = 0;
                for (const auto& entry :
                     fs::directory_iterator("/proc/" + std::to_string(pid) + "/task", task_ec))
                {
                    (void)entry;
                    if (task_ec)
                    {
                        break;
                    }
                    ++task_count;
                }
                if (task_ec || task_count <= 1)
                {
                    return;
                }
            }
        }
#endif
        std::this_thread::sleep_for(5ms);
    }
    throw std::runtime_error("process " + std::to_string(pid) + " did not exit before timeout");
#endif
}

long read_pid_file(const fs::path& path)
{
    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
    while (std::chrono::steady_clock::now() < deadline)
    {
        std::ifstream in(path);
        long pid = 0;
        if (in >> pid && pid > 0)
        {
            return pid;
        }
        std::this_thread::sleep_for(5ms);
    }
    throw std::runtime_error("timed out waiting for PID file " + process::utf8_from_path(path));
}

void wait_for_file_exists(const fs::path& path)
{
    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
    while (std::chrono::steady_clock::now() < deadline)
    {
        std::error_code ec;
        if (fs::exists(path, ec) && !ec)
        {
            return;
        }
        std::this_thread::sleep_for(5ms);
    }
    throw std::runtime_error("timed out waiting for file " + process::utf8_from_path(path));
}

control::LatestValues wait_for_live_first_sample(const control::Hub& hub, const std::string& peer)
{
    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
    while (std::chrono::steady_clock::now() < deadline)
    {
        const auto latest = hub.latest_of({peer});
        if (!latest.empty() && latest.front().connected && latest.front().connection_id != 0 &&
            !latest.front().incarnation.empty() && latest.front().snapshot != nullptr &&
            latest.front().snapshot->sequence >= 1)
        {
            return latest.front();
        }
        std::this_thread::sleep_for(5ms);
    }
    throw std::runtime_error("timed out waiting for live first sample of '" + peer + "'");
}

void wait_for_paused_running_at_zero(runner::RunControls& controls)
{
    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
    while (std::chrono::steady_clock::now() < deadline)
    {
        const runner::RunState st = controls.state();
        if (st.phase == runner::Phase::Running && st.paused && st.paused_at_ns == std::int64_t{0})
        {
            return;
        }
        if (st.phase == runner::Phase::Stopping || st.phase == runner::Phase::Ended)
        {
            throw std::runtime_error("RunControls left startup before reaching paused Running at 0 ns");
        }
        std::this_thread::sleep_for(5ms);
    }
    throw std::runtime_error("timed out waiting for RunControls::state() paused Running at 0 ns");
}

control::Value sample_value_of(const std::vector<control::VariableInfo>& schema, const control::Snapshot& snap,
                               std::string_view var_name)
{
    for (std::size_t i = 0; i < schema.size() && i < snap.values.size(); ++i)
    {
        if (schema[i].name == var_name)
        {
            return snap.values[i];
        }
    }
    throw std::runtime_error("variable '" + std::string(var_name) + "' not found in schema");
}

std::int64_t sample_int_of(const control::Hub& hub, const std::string& peer, const control::Snapshot& snap,
                           std::string_view var_name)
{
    for (const control::PeerInfo& info : hub.peers())
    {
        if (info.participant == peer)
        {
            const control::Value v = sample_value_of(info.schema, snap, var_name);
            require(std::holds_alternative<std::int64_t>(v),
                    peer + "." + std::string(var_name) + " is not int64");
            return std::get<std::int64_t>(v);
        }
    }
    throw std::runtime_error("peer '" + peer + "' not found in Hub::peers()");
}

double sample_double_of(const control::Hub& hub, const std::string& peer, const control::Snapshot& snap,
                        std::string_view var_name)
{
    for (const control::PeerInfo& info : hub.peers())
    {
        if (info.participant == peer)
        {
            const control::Value v = sample_value_of(info.schema, snap, var_name);
            require(std::holds_alternative<double>(v),
                    peer + "." + std::string(var_name) + " is not double");
            return std::get<double>(v);
        }
    }
    throw std::runtime_error("peer '" + peer + "' not found in Hub::peers()");
}

runner::PeerStopOutcome stop_peer_and_wait(runner::RunControls& controls, const std::string& name,
                                           control::ConnectionId conn_id, const std::string& incarnation,
                                           std::optional<runner::PeerStopDecision>* out_decision = nullptr)
{
    std::promise<runner::PeerStopOutcome> done;
    auto fut = done.get_future();
    runner::PeerStopRequest req;
    req.participant = name;
    req.connection_id = conn_id;
    req.incarnation = incarnation;
    req.on_decision = [out_decision](const runner::PeerStopDecision& d) {
        if (out_decision != nullptr)
        {
            *out_decision = d;
        }
    };
    req.on_complete = [&done](const runner::PeerStopOutcome& o) { done.set_value(o); };
    static_cast<void>(controls.request_peer_stop(std::move(req)));
    require(fut.wait_for(scaled_timeout(60s)) == std::future_status::ready,
            "timed out waiting for individual stop of '" + name + "'");
    return fut.get();
}

bool has_finding_code(const std::vector<config::Finding>& findings, std::string_view code,
                      std::optional<config::Severity> severity = std::nullopt)
{
    return std::any_of(findings.begin(), findings.end(), [&](const config::Finding& f) {
        return f.code == code && (!severity || f.severity == *severity);
    });
}

class StubControlEndpoint final : public ControlEndpoint
{
public:
    runner::ControlServerInfo start(std::shared_ptr<control::Hub> hub) override
    {
        {
            const std::lock_guard lock(mu_);
            hub_ = std::move(hub);
        }
        cv_.notify_all();
        return runner::ControlServerInfo{"127.0.0.1:0", false, false};
    }

    void end() override
    {
        const std::lock_guard lock(mu_);
        ended_ = true;
    }

    std::shared_ptr<control::Hub> wait_hub()
    {
        std::unique_lock lock(mu_);
        require(cv_.wait_for(lock, scaled_timeout(30s), [&] { return hub_ != nullptr; }),
                "StubControlEndpoint::start was not called");
        return hub_;
    }

private:
    std::mutex mu_;
    std::condition_variable cv_;
    std::shared_ptr<control::Hub> hub_;
    bool ended_ = false;
};

class ThrowingEventSink final : public RunEventSink
{
public:
    void phase(runner::Phase p) override
    {
        if (p == runner::Phase::Running)
        {
            saw_running.store(true, std::memory_order_release);
        }
    }
    void check(const Checked&) override {}
    void command(const runner::Command&, std::string_view) override {}
    void state(const runner::RunState&) override {}
    void registry(const std::string&) override {}
    void control_server(const std::string&, bool, bool) override {}
    void participant(const std::string&, runner::ParticipantState) override {}
    void participant_not_started(const std::string&, const std::string&) override {}
    void participant_failed(const std::string&, std::string_view, const std::string&) override
    {
        failed_calls.fetch_add(1, std::memory_order_acq_rel);
        throw std::runtime_error("second_observer_boom_participant_failed");
    }
    void participant_started(const std::string&, long, const std::vector<std::string>&, const std::string&) override {}
    void participant_ended(const std::string&, const process::ExitStatus&) override
    {
        ended_calls.fetch_add(1, std::memory_order_acq_rel);
        throw std::runtime_error("first_observer_boom_participant_ended");
    }
    void participant_manual(const std::string&, const std::vector<std::string>&, const std::string&,
                            const std::string&, const std::vector<std::pair<std::string, std::string>>&) override
    {
    }
    void control_link(const std::string&, std::string_view, std::optional<std::size_t>, std::optional<int>) override {}
    void scenario_step(const scenario::ScenarioStepRun&) override {}
    void log(const std::string& source, const std::string&) override
    {
        if (source == "vehicle_sil_launch" && ended_calls.load(std::memory_order_acquire) > 0)
        {
            throw std::runtime_error("third_observer_boom_log");
        }
    }
    void can_status(std::string_view, const std::vector<std::string>&) override {}
    void can_batch(const std::vector<std::string>&, std::span<const runner::CapturedCanFrame>) override {}
    void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>&,
                     const std::vector<std::pair<std::string, std::uint64_t>>&) override
    {
    }
    void outside(const std::string&, std::uint64_t, std::uint64_t) override {}
    void finding(const std::string&, const config::Finding&) override {}
    void time(const runner::TimeEvent&) override {}
    [[nodiscard]] std::size_t waiting_events() const override { return 0; }

    std::atomic<bool> saw_running{false};
    std::atomic<int> ended_calls{0};
    std::atomic<int> failed_calls{0};
};

} // namespace

void individual_initial_start_standalone_and_registered_standby(const fs::path& ecu, const fs::path&,
                                                                const fs::path& dir)
{
    // =========================================================================
    // Standalone portless saved diagnostic peer B (0 other ECUs, 0 buses)
    // =========================================================================
    {
        const fs::path sub = dir / "standalone_portless";
        const fs::path peer_dir = sub / "diag_b";
        const InvocationTracker tracker(sub / "invocations");
        const fs::path b_exe = copy_executable(ecu, peer_dir, "diag_b_ecu");
        tracker.enable_in(peer_dir);
        write_file_atomic(peer_dir / "B.behaviour", "pid\nrange-variables\nstep-variables\n");
        write_file_atomic(peer_dir / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(b_exe) + "]\n");

        // Pre-start hold (--start-paused with a control endpoint): does NOT execute step 0 until released.
        {
            StubControlEndpoint endpoint;
            runner::StopRequests stops;
            runner::RunControls controls(stops, /*start_paused=*/true);
            controls.set_control_server(true);

            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};

            RunRequest rreq;
            rreq.intent.start_paused = true;

            std::thread driver([&] {
                const auto hub = endpoint.wait_hub();
                const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
                while (std::chrono::steady_clock::now() < deadline)
                {
                    const runner::RunState st = controls.state();
                    if (st.holding)
                    {
                        break;
                    }
                    std::this_thread::sleep_for(5ms);
                }
                require(controls.state().holding, "pre-start hold: expected RunState::holding == true");
                // While held before step 0, B must NOT have executed step 0 or emitted any live sample.
                std::error_code ec;
                require(!fs::exists(peer_dir / "B.pid", ec), "pre-start hold: B.pid written before hold release");
                const auto pre_latest = hub->latest_of({"B"});
                require(pre_latest.empty() || pre_latest.front().snapshot == nullptr,
                        "pre-start hold: live sample emitted before hold release");

                // Release the pre-start hold via a 0-step pause/step command -> step(10ms) to 10 ms and pause.
                auto step_cmd = runner::Command::make("step");
                step_cmd.ms = 10;
                require(controls.time().apply(step_cmd, "api").accepted, "pre-start hold: step(10ms) accepted");
                const auto lv = wait_for_live_first_sample(*hub, "B");
                require(lv.snapshot != nullptr && lv.snapshot->sequence >= 1, "pre-start hold: sample missing after release");
                require(sample_int_of(*hub, "B", *lv.snapshot, "u") == 42, "pre-start hold: u != 42");
                require(sample_int_of(*hub, "B", *lv.snapshot, "u_writes") == 1, "pre-start hold: u_writes != 1");

                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
            });

            RunLent lent;
            lent.controls = &controls;
            lent.control_endpoint = &endpoint;
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            const detail::IndividualInitialRunResult res =
                detail::run_initial_individual_peer(sreq, rreq, obs, lent);
            driver.join();
            require(res.preparation.ready(), "pre-start hold: preparation not ready");
            require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0,
                    "pre-start hold: expected clean Stopped(0):\n" + format_run_text(res.report));
            fs::remove(peer_dir / "B.pid");
            tracker.clear();
        }

        // Start-paused at 0 ns WITHOUT RunLent::events (verifying RunControls::Observers::on_state,
        //      RunControls::state(), Hub connection, and raw 0 ns / seq 1 sample directly without
        //      unpausing or extra stepping), followed by individual Stop and global Stop.
        std::string first_incarnation;
        control::ConnectionId first_conn_id = 0;
        {
            std::mutex state_mu;
            std::condition_variable state_cv;
            std::optional<runner::RunState> settled_zero_state;
            runner::StopRequests stops;
            runner::RunControls::Observers control_obs;
            control_obs.on_state = [&](const runner::RunState& st) {
                if (st.phase == runner::Phase::Running && st.paused && st.paused_at_ms == std::int64_t{0} &&
                    st.paused_at_ns == std::int64_t{0})
                {
                    {
                        const std::lock_guard lock(state_mu);
                        if (!settled_zero_state)
                        {
                            settled_zero_state = st;
                        }
                    }
                    state_cv.notify_all();
                }
            };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(control_obs), /*scenario=*/false,
                                         /*allow_scenarios=*/false);
            std::shared_ptr<control::Hub> hub;
            std::mutex hub_mu;
            std::condition_variable hub_cv;

            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};

            RunRequest rreq;
            rreq.intent.start_paused = true;

            long pidB = 0;
            std::thread driver([&] {
                {
                    std::unique_lock lock(state_mu);
                    require(state_cv.wait_for(lock, scaled_timeout(30s), [&] { return settled_zero_state.has_value(); }),
                            "standalone start_paused: on_state did not publish settled 0 ms paused Running without events");
                }
                wait_for_paused_running_at_zero(controls);
                std::shared_ptr<control::Hub> h;
                {
                    std::unique_lock lock(hub_mu);
                    require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                            "standalone start_paused: before_start hub missing");
                    h = hub;
                }
                const auto lv = wait_for_live_first_sample(*h, "B");
                first_incarnation = lv.incarnation;
                first_conn_id = lv.connection_id;
                pidB = read_pid_file(peer_dir / "B.pid");

                // Only 1 peer in Hub, at 0 ns, seq 1, u=42, u_writes=1, step_count=1 (no extra step!).
                require(h->peers().size() == 1 && h->peers().front().participant == "B",
                        "standalone start_paused: expected exactly 1 peer B in Hub");
                require(to_ns(lv.snapshot->time) == 0,
                        "standalone start_paused: first sample raw timestamp != 0 ns");
                require(lv.snapshot->sequence == 1,
                        "standalone start_paused: first sample sequence != 1");
                require(sample_int_of(*h, "B", *lv.snapshot, "u") == 42,
                        "standalone start_paused: expected u == 42");
                require(sample_int_of(*h, "B", *lv.snapshot, "u_writes") == 1,
                        "standalone start_paused: expected u_writes == 1");
                require(sample_int_of(*h, "B", *lv.snapshot, "first_step_ms") == 0 &&
                            sample_int_of(*h, "B", *lv.snapshot, "step_count") == 1,
                        "standalone start_paused: expected single step at 0 ms while paused");

                // Reap B via existing individual Stop while paused at 0 ns, then global Stop.
                std::optional<runner::PeerStopDecision> dec;
                const runner::PeerStopOutcome stop_out =
                    stop_peer_and_wait(controls, "B", lv.connection_id, lv.incarnation, &dec);
                require(dec && dec->accepted, "standalone start_paused: individual stop not accepted");
                require(stop_out.completion == runner::PeerStopCompletion::Stopped && !stop_out.forced &&
                            !stop_out.reap_unconfirmed,
                        "standalone start_paused: individual stop failed: " + stop_out.detail);
                wait_pid_gone(pidB);
                require(controls.phase() == runner::Phase::Running,
                        "standalone start_paused: paused run closed prematurely after individual stop");

                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
            });

            RunLent lent;
            lent.controls = &controls; // lent.events intentionally nullptr!
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            obs.before_start = [&](const std::shared_ptr<control::Hub>& h) {
                {
                    const std::lock_guard lock(hub_mu);
                    hub = h;
                }
                hub_cv.notify_all();
            };

            const detail::IndividualInitialRunResult res =
                detail::run_initial_individual_peer(sreq, rreq, obs, lent);
            driver.join();

            const std::string text = format_run_text(res.report);
            require(res.preparation.ready(), "standalone start_paused: preparation not ready");
            require(res.preparation.prepared->effective_buses.empty(),
                    "standalone start_paused: expected 0 effective buses");
            require(res.preparation.prepared->run_fixed_config.has_value() &&
                        res.preparation.prepared->run_fixed_config->networks.empty() &&
                        res.preparation.prepared->run_fixed_config->participants.empty(),
                    "standalone start_paused: expected empty fixed config (0 registered peers, 0 buses)");
            require(res.revalidation.has_value() && res.revalidation->ok,
                    "standalone start_paused: pre-spawn revalidation did not run or failed");
            require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0 &&
                        res.report.errors() == 0 && res.report.warnings() == 0,
                    "standalone start_paused: expected Stopped(0) without warnings:\n" + text);
            require(res.report.run.has_value() && res.report.run->participants.size() == 1,
                    "standalone start_paused: expected 1 ParticipantRun row");
            const runner::ParticipantRun& prun = res.report.run->participants[0];
            require(prun.startup_connection_id == first_conn_id && first_conn_id != 0,
                    "standalone start_paused: startup_connection_id mismatch");
            require(prun.initial_sample.has_value() && to_ns(prun.initial_sample->time) == 0 &&
                        prun.initial_sample->sequence == 1,
                    "standalone start_paused: ParticipantRun::initial_sample mismatch");
            require(tracker.count("B", "describe") == 1 && tracker.count("B", "spawn") == 1,
                    "standalone start_paused: expected describe=1, spawn=1 for B");
            const auto spawns = tracker.spawns_of("B");
            require(spawns.size() == 1 && !spawns[0].initial_inputs.empty(),
                    "standalone start_paused: expected --initial-inputs passed once");
            require(!fs::exists(process::path_from_utf8(spawns[0].initial_inputs)),
                    "standalone start_paused: --initial-inputs file was not cleaned up");
        }

        // Next fresh Run (normal unpaused start, stop_at_ms = 10 -> only step 0 ns executes)
        //      OMITTING initial_inputs -> default u=0, u_writes=0, 0 --initial-inputs argument.
        fs::remove(peer_dir / "B.pid");
        {
            std::shared_ptr<control::Hub> hub;
            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");

            RunRequest rreq;
            rreq.intent.start_paused = false;
            rreq.intent.stop_at_ms = 10;

            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub = h; };

            const detail::IndividualInitialRunResult res = detail::run_initial_individual_peer(sreq, rreq, obs);
            const std::string text = format_run_text(res.report);
            require(res.report.result() == RunResult::Passed && res.report.exit_code() == 0,
                    "standalone omitted inputs: expected Passed(0):\n" + text);
            require(hub != nullptr && res.report.run && res.report.run->participants.size() == 1,
                    "standalone omitted inputs: missing hub or participant outcome");

            const runner::ParticipantRun& prun = res.report.run->participants[0];
            require(prun.startup_connection_id != 0, "standalone omitted inputs: startup_connection_id == 0");
            require(prun.initial_sample.has_value() && to_ns(prun.initial_sample->time) == 0 &&
                        prun.initial_sample->sequence == 1,
                    "standalone omitted inputs: initial_sample not (0 ns, seq 1)");
            const auto end_lv = hub->latest_of({"B"}, /*include_ended=*/true);
            require(!end_lv.empty() && !end_lv.front().incarnation.empty() &&
                        end_lv.front().incarnation != first_incarnation,
                    "standalone omitted inputs: expected distinct fresh incarnation on second Run");
            require(sample_int_of(*hub, "B", *prun.initial_sample, "u") == 0,
                    "standalone omitted inputs: expected default u == 0");
            require(sample_int_of(*hub, "B", *prun.initial_sample, "u_writes") == 0,
                    "standalone omitted inputs: expected u_writes == 0");

            // Cumulative across both Runs: describe == 2, spawn == 2, second spawn had NO --initial-inputs!
            require(tracker.count("B", "describe") == 2 && tracker.count("B", "spawn") == 2,
                    "standalone omitted inputs: expected cumulative describe=2, spawn=2");
            const auto spawns = tracker.spawns_of("B");
            require(spawns.size() == 2 && spawns[1].initial_inputs.empty(),
                    "standalone omitted inputs: --initial-inputs must not be passed when omitted");
            wait_pid_gone(spawns[1].pid);
        }
    }

    // =========================================================================
    // Registered standby peer B selected behind enabled peer A
    // =========================================================================
    {
        const fs::path sub = dir / "registered_standby_b";
        const fs::path dir_a = sub / "peer_a";
        const fs::path dir_b = sub / "peer_b";
        const fs::path veh_dir = sub / "vehicle";
        const InvocationTracker tracker(sub / "invocations");

        const fs::path a_exe = copy_executable(ecu, dir_a, "ecu_a");
        const fs::path b_exe = copy_executable(ecu, dir_b, "ecu_b");
        tracker.enable_in(dir_a);
        tracker.enable_in(dir_b);

        write_file_atomic(dir_a / "A.behaviour", "pid\nvariables\ntalk VehicleCAN\n");
        write_file_atomic(dir_a / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: A\ncommand: [./" + filename_utf8(a_exe) + "]\n");

        write_file_atomic(dir_b / "B.behaviour", "step-ms 5\npid\nrange-variables\nstep-variables\ntalk CAN0\n");
        write_file_atomic(dir_b / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(b_exe) + "]\n");

        const fs::path sim_cfg = veh_dir / "sim.yaml";
        write_file_atomic(sim_cfg,
                          "vehicle_sil_simulation: 3\n"
                          "networks:\n"
                          "  - { name: VehicleCAN, kind: can }\n"
                          "participants:\n"
                          "  - peer: ../peer_a/peer.yaml\n"
                          "    required: true\n"
                          "    enabled: true\n"
                          "  - peer: ../peer_b/peer.yaml\n"
                          "    enabled: false\n"
                          "    network_names:\n"
                          "      VehicleCAN: CAN0\n"
                          "    variables:\n"
                          "      diag_u: u\n");

        std::shared_ptr<control::Hub> hub;
        detail::IndividualStartRequest sreq;
        sreq.vehicle_config_path = process::utf8_from_path(sim_cfg);
        sreq.registered_name = "B";
        sreq.initial_inputs = {control::Write{"diag_u", std::int64_t{42}}};

        RunRequest rreq;
        rreq.intent.stop_at_ms = 10;
        rreq.intent.record_can = true;
        rreq.host.timeline = process::utf8_from_path(sub / "standby_b.timeline.json");

        runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub = h; };

        const detail::IndividualInitialRunResult res = detail::run_initial_individual_peer(sreq, rreq, obs);
        const std::string text = format_run_text(res.report);
        require(res.preparation.ready(), "registered standby B: preparation not ready");
        require(res.report.result() == RunResult::Passed && res.report.exit_code() == 0,
                "registered standby B: expected Passed(0):\n" + text);

        // Leading enabled A must have 0 --describe and 0 spawns; B must have 1 --describe and 1 spawn.
        require(tracker.count("A", "describe") == 0 && tracker.count("A", "spawn") == 0,
                "registered standby B: leading enabled A must have describe=0, spawn=0");
        require(tracker.count("B", "describe") == 1 && tracker.count("B", "spawn") == 1,
                "registered standby B: B must have describe=1, spawn=1");

        // Verify B's working directory, effective definition, 5 ms period, startup record, and CAN tx.
        const auto spawns = tracker.spawns_of("B");
        require(spawns.size() == 1, "registered standby B: expected 1 spawn record");
        require(fs::equivalent(process::path_from_utf8(spawns[0].cwd), dir_b),
                "registered standby B: child working directory mismatch (" + spawns[0].cwd + ")");
        require(!spawns[0].initial_inputs.empty() && !fs::exists(process::path_from_utf8(spawns[0].initial_inputs)),
                "registered standby B: --initial-inputs temp file was not cleaned up");

        const runner::ParticipantRun& prun = res.report.run->participants.at(0);
        require(prun.name == "B" && prun.required && prun.startup_connection_id != 0,
                "registered standby B: startup record mismatch");
        require(prun.effective_participant.has_value() && prun.effective_participant->name == "B" &&
                    prun.effective_participant->enabled,
                "registered standby B: effective_participant missing");
        require(prun.step == SimDuration{5ms} && res.preparation.prepared->initial_timing->time_step_ms == 5,
                "registered standby B: expected 5 ms period and time_step_ms");
        require(fs::equivalent(process::path_from_utf8(prun.working_directory), dir_b),
                "registered standby B: ParticipantRun::working_directory mismatch");
        require(prun.initial_sample.has_value() && to_ns(prun.initial_sample->time) == 0 &&
                    prun.initial_sample->sequence == 1,
                "registered standby B: initial_sample not (0 ns, seq 1)");
        require(hub != nullptr && sample_int_of(*hub, "B", *prun.initial_sample, "diag_u") == 42 &&
                    sample_int_of(*hub, "B", *prun.initial_sample, "u_writes") == 1,
                "registered standby B: mapped initial input diag_u=42 not observed at (0 ns, seq 1)");
        require(res.report.run->scenario.can_log != nullptr &&
                    res.report.run->scenario.can_log->summary().retention.total_frames >= 1,
                "registered standby B: expected CAN frame on VehicleCAN");

        // Fixed configuration preserves original batch enabled flags (A enabled, B disabled).
        const auto& fixed = *res.preparation.prepared->run_fixed_config;
        require(fixed.participants.size() == 2 && fixed.participants[0].name == "A" &&
                    fixed.participants[0].enabled && fixed.participants[1].name == "B" &&
                    !fixed.participants[1].enabled,
                "registered standby B: run_fixed_config mutated batch enabled flags");

        // Subsequent batch run_file() on the same sim.yaml still runs original enabled targets (A only).
        RunRequest batch_req;
        batch_req.host.config = process::utf8_from_path(sim_cfg);
        batch_req.intent.stop_at_ms = 20;
        runner::RunObservers batch_obs;
        batch_obs.write_line = [](std::string_view) {};
        const RunReport batch_rep = run_file(batch_req, batch_obs);
        require(batch_rep.result() == RunResult::Passed && batch_rep.exit_code() == 0,
                "subsequent batch run failed:\n" + format_run_text(batch_rep));
        require(tracker.count("A", "describe") == 1 && tracker.count("A", "spawn") == 1,
                "subsequent batch run: expected A describe=1, spawn=1");
        require(tracker.count("B", "describe") == 1 && tracker.count("B", "spawn") == 1,
                "subsequent batch run: standby B must get +0 describe and +0 spawn");
    }
}

void individual_initial_start_unregistered_bus_revalidation_and_inputs(const fs::path& ecu, const fs::path&,
                                                                       const fs::path& dir)
{
    // =========================================================================
    // Vehicle-present unregistered peer B (selection, pre-spawn swap, upfront rejection)
    // =========================================================================
    {
        const fs::path sub = dir / "unregistered_vehicle_bus";
        const fs::path dir_a = sub / "peer_a";
        const fs::path dir_b = sub / "diag_b";
        const fs::path veh_dir = sub / "vehicle";
        const InvocationTracker tracker(sub / "invocations");

        const fs::path a_exe = copy_executable(ecu, dir_a, "ecu_a");
        const fs::path b_exe = copy_executable(ecu, dir_b, "diag_b");
        tracker.enable_in(dir_a);
        tracker.enable_in(dir_b);

        write_file_atomic(dir_a / "A.behaviour", "pid\nvariables\ntalk PowertrainCAN\n");
        write_file_atomic(dir_a / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: A\ncommand: [./" + filename_utf8(a_exe) + "]\n");

        write_file_atomic(dir_b / "B.behaviour", "pid\nrange-variables\ntalk CAN0\n");
        write_file_atomic(dir_b / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(b_exe) + "]\n");

        const fs::path sim_cfg = veh_dir / "sim.yaml";
        write_file_atomic(sim_cfg,
                          "vehicle_sil_simulation: 3\n"
                          "networks:\n"
                          "  - { name: PowertrainCAN, kind: can }\n"
                          "  - { name: DiagnosticCAN, kind: can }\n"
                          "participants:\n"
                          "  - peer: ../peer_a/peer.yaml\n");

        // Upfront authorization / eligibility / active-Run rejections -> describe=0, spawn=0.
        {
            detail::IndividualStartRequest unauth;
            unauth.vehicle_config_path = process::utf8_from_path(sim_cfg);
            unauth.unregistered_peer_path = process::utf8_from_path(dir_b / "peer.yaml");
            unauth.authorized = false;
            const auto r1 = detail::run_initial_individual_peer(unauth);
            require(r1.preparation.status == config::detail::IndividualStartStatus::Rejected &&
                        has_finding_code(r1.preparation.findings, "not-authorized", config::Severity::Error),
                    "upfront unauthorized must reject with not-authorized");

            detail::IndividualStartRequest fixed_sc;
            fixed_sc.vehicle_config_path = process::utf8_from_path(sim_cfg);
            fixed_sc.unregistered_peer_path = process::utf8_from_path(dir_b / "peer.yaml");
            RunRequest sc_run;
            sc_run.intent.scenario = "some_scenario.yaml";
            const auto r2 = detail::run_initial_individual_peer(fixed_sc, sc_run);
            require(r2.preparation.status == config::detail::IndividualStartStatus::Rejected &&
                        has_finding_code(r2.preparation.findings, "run-not-eligible", config::Severity::Error),
                    "upfront fixed scenario must reject with run-not-eligible");

            detail::IndividualStartRequest active_run;
            active_run.vehicle_config_path = process::utf8_from_path(sim_cfg);
            active_run.unregistered_peer_path = process::utf8_from_path(dir_b / "peer.yaml");
            active_run.expected_run_id = "existing-run-1";
            active_run.current_run_id = "existing-run-1";
            const auto r3 = detail::run_initial_individual_peer(active_run);
            require(r3.preparation.status == config::detail::IndividualStartStatus::Rejected &&
                        has_finding_code(r3.preparation.findings, "run-active", config::Severity::Error),
                    "upfront active Run must reject on initial-Run entry point");

            require(tracker.count("A", "describe") == 0 && tracker.count("A", "spawn") == 0 &&
                        tracker.count("B", "describe") == 0 && tracker.count("B", "spawn") == 0,
                    "upfront rejections must invoke 0 describes and 0 spawns");
        }

        // Multiple bus candidates unselected -> SelectionRequired, B describe=1, spawn=0.
        detail::IndividualStartRequest sel_req;
        sel_req.expected_manager_id = "mgr-initial";
        sel_req.current_manager_id = "mgr-initial";
        sel_req.vehicle_config_path = process::utf8_from_path(sim_cfg);
        sel_req.unregistered_peer_path = process::utf8_from_path(dir_b / "peer.yaml");
        const auto unselected = detail::run_initial_individual_peer(sel_req);
        require(unselected.preparation.status == config::detail::IndividualStartStatus::SelectionRequired &&
                    unselected.preparation.selection_prerequisite.has_value() &&
                    !unselected.report.run.has_value(),
                "multiple bus candidates unselected: expected SelectionRequired without Run");
        require(tracker.count("B", "describe") == 1 && tracker.count("B", "spawn") == 0 &&
                    tracker.count("A", "describe") == 0 && tracker.count("A", "spawn") == 0,
                "multiple bus candidates unselected: expected B describe=1, spawn=0 and A=0");

        // Selection confirmed, but executable is replaced after prepare and before spawn ->
        //      rejected by pre-spawn revalidation with spawn=0 (and no extra --describe), while
        //      preserving any pre-existing --timeline and .canlog files on disk untouched!
        const fs::path selected_tl = sub / "selected_bus.timeline.json";
        const fs::path selected_canlog = sub / "selected_bus.timeline.canlog";
        const std::string tl_sentinel = "{\"sentinel\":\"pre_existing_timeline\"}\n";
        const std::string canlog_sentinel = "PRE_EXISTING_CANLOG_SENTINEL\n";
        write_file_atomic(selected_tl, tl_sentinel);
        write_file_atomic(selected_canlog, canlog_sentinel);
        {
            detail::IndividualStartRequest swap_req = sel_req;
            swap_req.expected_selection = unselected.preparation.selection_prerequisite;
            swap_req.explicit_assignments = {{"CAN0", "DiagnosticCAN"}};

            RunRequest rreq;
            rreq.intent.stop_at_ms = 10;
            rreq.intent.record_can = true;
            rreq.host.timeline = process::utf8_from_path(selected_tl);
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            detail::IndividualInitialRunOptions opts;
            opts.before_revalidate = [&](const detail::PreparedIndividualPeer&) {
                replace_executable_same_size_same_mtime(b_exe);
            };

            const auto swapped = detail::run_initial_individual_peer(swap_req, rreq, obs, {}, {}, opts);
            require(swapped.preparation.ready(), "post-prepare swap: preparation itself must have succeeded");
            require(swapped.revalidation.has_value() && !swapped.revalidation->ok &&
                        has_finding_code(swapped.revalidation->findings, "executable-changed", config::Severity::Error),
                    "post-prepare swap: expected pre-spawn executable-changed failure");
            require(swapped.report.result() == RunResult::Failed && swapped.report.exit_code() == 1 &&
                        has_finding_code(swapped.report.findings, "executable-changed", config::Severity::Error),
                    "post-prepare swap: RunReport must fail with executable-changed:\n" +
                        format_run_text(swapped.report));
            require(tracker.count("B", "describe") == 2 && tracker.count("B", "spawn") == 0,
                    "post-prepare swap: expected 0 spawns and no extra describe during revalidation");
            require(read_file_bytes(selected_tl) == tl_sentinel,
                    "post-prepare swap: pre-existing --timeline file was clobbered on pre-spawn rejection");
            require(read_file_bytes(selected_canlog) == canlog_sentinel,
                    "post-prepare swap: pre-existing .canlog file was clobbered on pre-spawn rejection");
        }

        // Re-requesting cleanly with explicit bus selection -> B runs ONLY on DiagnosticCAN and writes timeline!
        {
            detail::IndividualStartRequest ok_req = sel_req;
            ok_req.explicit_assignments = {{"CAN0", "DiagnosticCAN"}};

            RunRequest rreq;
            rreq.intent.stop_at_ms = 20;
            rreq.intent.record_can = true;
            rreq.host.timeline = process::utf8_from_path(selected_tl);
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};

            const auto ok_res = detail::run_initial_individual_peer(ok_req, rreq, obs);
            const std::string text = format_run_text(ok_res.report);
            require(ok_res.report.result() == RunResult::Passed && ok_res.report.exit_code() == 0,
                    "selected bus start failed:\n" + text);
            require(read_file_bytes(selected_tl) != tl_sentinel && read_file_bytes(selected_canlog) != canlog_sentinel,
                    "selected bus start: expected --timeline and .canlog to be written on succeeding run");
            require(tracker.count("A", "describe") == 0 && tracker.count("A", "spawn") == 0,
                    "selected bus start: A must remain untouched");
            require(tracker.count("B", "describe") == 3 && tracker.count("B", "spawn") == 1,
                    "selected bus start: expected B spawn=1");

            const auto spawns = tracker.spawns_of("B");
            const auto& args = spawns.at(0).args;
            const auto map_it = std::find(args.begin(), args.end(), "--map-network");
            require(map_it != args.end() && (map_it + 1) != args.end() && *(map_it + 1) == "DiagnosticCAN=CAN0",
                    "selected bus start: expected --map-network DiagnosticCAN=CAN0 in child argv");

            const auto& can_log = ok_res.report.run->scenario.can_log;
            require(can_log != nullptr && can_log->summary().retention.total_frames >= 1,
                    "selected bus start: expected CAN frames recorded");
            const auto summary = can_log->summary();
            std::uint64_t diag_frames = 0;
            std::uint64_t pt_frames = 0;
            for (const auto& net : summary.can_networks)
            {
                if (net.name == "DiagnosticCAN")
                {
                    diag_frames = net.total_frames;
                }
                else if (net.name == "PowertrainCAN")
                {
                    pt_frames = net.total_frames;
                }
            }
            require(diag_frames >= 1 && pt_frames == 0,
                    "selected bus start: expected frames only on DiagnosticCAN, got diag=" +
                        std::to_string(diag_frames) + " pt=" + std::to_string(pt_frames));
        }
    }

    // =========================================================================
    // Initial inputs mapped/scaled parity, setter exception (level=13), and recovery
    // =========================================================================
    {
        const fs::path sub = dir / "initial_inputs_and_setter_throw";
        const fs::path peer_dir = sub / "ecu_b";
        const fs::path veh_dir = sub / "vehicle";
        const InvocationTracker tracker(sub / "invocations");
        const fs::path b_exe = copy_executable(ecu, peer_dir, "ecu_b");
        tracker.enable_in(peer_dir);

        // Mapped + scaled variable (scaled_u = 2 * u + 10): writing 94.0 sets actual u = 42 once!
        write_file_atomic(peer_dir / "B.behaviour", "pid\nrange-variables\n");
        write_file_atomic(peer_dir / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(b_exe) + "]\n");
        const fs::path mapped_cfg = veh_dir / "mapped.yaml";
        write_file_atomic(mapped_cfg,
                          "vehicle_sil_simulation: 3\n"
                          "networks: []\n"
                          "participants:\n"
                          "  - peer: ../ecu_b/peer.yaml\n"
                          "    enabled: false\n"
                          "    variables:\n"
                          "      scaled_u: { from: u, scale: 2.0, offset: 10.0 }\n");
        {
            std::shared_ptr<control::Hub> hub;
            detail::IndividualStartRequest sreq;
            sreq.vehicle_config_path = process::utf8_from_path(mapped_cfg);
            sreq.registered_name = "B";
            sreq.initial_inputs = {control::Write{"scaled_u", 94.0}};

            RunRequest rreq;
            rreq.intent.stop_at_ms = 10;
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub = h; };

            const auto res = detail::run_initial_individual_peer(sreq, rreq, obs);
            require(res.report.result() == RunResult::Passed && res.report.exit_code() == 0,
                    "mapped scaled initial input failed:\n" + format_run_text(res.report));
            const auto& snap = *res.report.run->participants.at(0).initial_sample;
            require(to_ns(snap.time) == 0 && snap.sequence == 1, "mapped scaled: expected (0 ns, seq 1)");
            require(sample_double_of(*hub, "B", snap, "scaled_u") == 94.0,
                    "mapped scaled: expected seen scaled_u == 94.0 (no double scaling)");
            require(sample_int_of(*hub, "B", snap, "u_writes") == 1,
                    "mapped scaled: expected u_writes == 1 (applied once)");
        }

        // scenario-variables with level=13 -> setter throws before control transport & before steps:
        //      startup fails, Hello=0, tx=0, actual samples=0, --initial-inputs temp file cleaned up!
        tracker.clear();
        fs::remove(peer_dir / "B.pid");
        write_file_atomic(peer_dir / "B.behaviour", "pid\nscenario-variables\ntalk CAN0\n");
        {
            std::shared_ptr<control::Hub> hub;
            std::atomic<bool> saw_running{false};
            EventCapture cap;
            EventStreamOptions eopts;
            eopts.heartbeat = 0ms;
            EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
            runner::StopRequests stops;
            runner::RunControls::Observers cobs;
            cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
            cobs.on_phase = [&](runner::Phase p) {
                if (p == runner::Phase::Running)
                {
                    saw_running.store(true, std::memory_order_release);
                }
                stream.phase(p);
            };
            cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
            runner::RunControls controls(stops, /*start_paused=*/false, std::move(cobs), false);

            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            sreq.initial_inputs = {control::Write{"level", std::int64_t{13}}};

            RunRequest rreq;
            rreq.intent.stop_at_ms = 20;
            rreq.intent.record_can = true;
            rreq.host.timeline = process::utf8_from_path(sub / "setter_throw.timeline.json");
            rreq.host.control_metrics = process::utf8_from_path(sub / "setter_throw_metrics.json");

            RunLent lent;
            lent.controls = &controls;
            lent.events = &stream;
            runner::RunObservers obs;
            obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub = h; };

            const auto failed = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
            require(stream.wait_written(scaled_timeout(20s)) && stream.shutdown(),
                    "setter throw: event stream shutdown failed");

            const std::string text = format_run_text(failed.report);
            require(failed.report.result() == RunResult::Failed && failed.report.exit_code() == 1,
                    "setter throw: expected startup failure (exit 1):\n" + text);
            require(!saw_running.load(std::memory_order_acquire),
                    "setter throw: Phase::Running must never be published");
            require(failed.report.run.has_value() && failed.report.run->participants.size() == 1,
                    "setter throw: missing RunOutcome");
            const runner::ParticipantRun& prun = failed.report.run->participants[0];
            require(prun.startup_connection_id == 0 && !prun.initial_sample.has_value() &&
                        prun.observed_samples == 0,
                    "setter throw: expected startup_connection_id=0 and observed_samples=0");
            require(!failed.report.run->control.transport_stats.has_value() ||
                        failed.report.run->control.transport_stats->hellos == 0,
                    "setter throw: expected control Hello == 0");
            require(hub == nullptr || hub->peers().empty(),
                    "setter throw: expected 0 connected Hub peers");
            require(failed.report.run->scenario.can_log == nullptr ||
                        failed.report.run->scenario.can_log->summary().retention.total_frames == 0,
                    "setter throw: expected CAN tx == 0");

            const auto spawns = tracker.spawns_of("B");
            require(spawns.size() == 1 && !spawns[0].initial_inputs.empty(),
                    "setter throw: expected 1 child spawn with --initial-inputs");
            require(!fs::exists(process::path_from_utf8(spawns[0].initial_inputs)),
                    "setter throw: --initial-inputs temp file must be cleaned up on failure");
            wait_pid_gone(spawns[0].pid);
        }

        // Immediately following normal start with valid level=42 succeeds cleanly!
        {
            std::shared_ptr<control::Hub> hub;
            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            sreq.initial_inputs = {control::Write{"level", std::int64_t{42}}};

            RunRequest rreq;
            rreq.intent.stop_at_ms = 10;
            rreq.intent.record_can = true;
            rreq.host.timeline = process::utf8_from_path(sub / "recovery.timeline.json");
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub = h; };

            const auto ok = detail::run_initial_individual_peer(sreq, rreq, obs);
            require(ok.report.result() == RunResult::Passed && ok.report.exit_code() == 0,
                    "post-setter-throw recovery failed:\n" + format_run_text(ok.report));
            const auto& prun = ok.report.run->participants.at(0);
            require(prun.startup_connection_id != 0 && prun.initial_sample.has_value() &&
                        to_ns(prun.initial_sample->time) == 0 && prun.initial_sample->sequence == 1,
                    "post-setter-throw recovery: initial_sample missing");
            require(hub != nullptr && sample_int_of(*hub, "B", *prun.initial_sample, "level") == 42,
                    "post-setter-throw recovery: expected level == 42");
            require(ok.report.run->scenario.can_log != nullptr &&
                        ok.report.run->scenario.can_log->summary().retention.total_frames >= 1,
                    "post-setter-throw recovery: expected CAN tx >= 1");
        }
    }
}

void individual_initial_start_pre_commit_exits_stop_and_zero_hold(const fs::path& ecu, const fs::path& helper,
                                                                  const fs::path& dir)
{
    // =========================================================================
    // Pre-startup-confirmation exits/stop on optional peer B and 0-time scenario hold
    // =========================================================================
    const fs::path peer_dir = dir / "opt_b";
    const InvocationTracker tracker(dir / "invocations");
    const fs::path b_exe = copy_executable(ecu, peer_dir, "opt_b");
    tracker.enable_in(peer_dir);
    write_file_atomic(peer_dir / "peer.yaml",
                      "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(b_exe) + "]\n");

    // Pre-prepare TimeCommands "stop" -> 0 describes, 0 spawns, Stopped(0).
    {
        tracker.clear();
        write_file_atomic(peer_dir / "B.behaviour", "pid\nvariables\n");
        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false);
        require(controls.time().apply(runner::Command::make("stop"), "api").accepted,
                "pre-prepare TimeCommands stop must be accepted");
        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        RunLent lent;
        lent.controls = &controls;
        const auto res = detail::run_initial_individual_peer(sreq, {}, {}, lent);
        require(tracker.count("B", "describe") == 0 && tracker.count("B", "spawn") == 0,
                "pre-prepare TimeCommands stop: expected describe=0 and spawn=0");
        require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0 &&
                    res.report.errors() == 0,
                "pre-prepare TimeCommands stop: expected Stopped(0):\n" + format_run_text(res.report));
    }

    // SIGINT arriving during prepare_individual_start and terminating the live --describe child:
    // must return Interrupted(130) rather than CheckFailed(1) (describe-failed).
    {
        const fs::path slow_dir = dir / "slow_describe_sigint";
        fs::create_directories(slow_dir);
        const fs::path desc_pid_file = slow_dir / "desc.pid";
        write_file_atomic(slow_dir / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: B\ncommand: [" + yaml_quote(process::shown_path(helper)) +
                              ", --pid-file, desc.pid, --sleep-ms, \"60000\"]\n");

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false);
        long desc_pid = 0;
        std::thread killer([&] {
            desc_pid = read_pid_file(desc_pid_file);
            stops.request(SIGINT);
            controls.publish();
#ifdef _WIN32
            if (HANDLE h = ::OpenProcess(PROCESS_TERMINATE, FALSE, static_cast<DWORD>(desc_pid)); h != nullptr)
            {
                ::TerminateProcess(h, 130);
                ::CloseHandle(h);
            }
#else
            ::kill(static_cast<pid_t>(desc_pid), SIGINT);
#endif
        });

        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(slow_dir / "peer.yaml");
        RunLent lent;
        lent.controls = &controls;
        runner::RunObservers obs;
        obs.interrupt_name = [] { return std::string("SIGINT"); };
        const auto res = detail::run_initial_individual_peer(sreq, {}, obs, lent);
        killer.join();
        wait_pid_gone(desc_pid);
        require(res.report.result() == RunResult::Interrupted && res.report.exit_code() == kExitInterrupted &&
                    res.report.errors() == 0 &&
                    !has_finding_code(res.report.findings, "describe-failed"),
                "SIGINT killing --describe must return Interrupted(130), not CheckFailed:\n" +
                    format_run_text(res.report));
    }

    // Pre-spawn Stop / TimeCommands("stop") / SIGINT arriving FIRST, followed by binary tamper before
    // pre-spawn revalidation: prior stop/signal MUST win (0 spawns, 0 executable-changed errors).
    for (const int mode : {0, 1, 2})
    {
        tracker.clear();
        write_file_atomic(peer_dir / "B.behaviour", "pid\nrange-variables\n");

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false);
        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
        RunRequest rreq;
        rreq.intent.stop_at_ms = 10;
        RunLent lent;
        lent.controls = &controls;
        runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        if (mode == 2)
        {
            obs.interrupt_name = [] { return std::string("SIGINT"); };
        }
        detail::IndividualInitialRunOptions opts;
        opts.before_revalidate = [&](const detail::PreparedIndividualPeer&) {
            if (mode == 0)
            {
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
            }
            else if (mode == 1)
            {
                require(controls.time().apply(runner::Command::make("stop"), "api").accepted,
                        "before_revalidate TimeCommands stop rejected");
            }
            else
            {
                stops.request(SIGINT);
                controls.publish();
            }
            replace_executable_same_size_same_mtime(b_exe);
        };

        const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent, {}, opts);
        require(tracker.count("B", "describe") == 1 && tracker.count("B", "spawn") == 0,
                "stop-then-tamper before revalidate: expected describe=1, spawn=0");
        require(!res.revalidation.has_value() && res.report.errors() == 0 &&
                    !has_finding_code(res.report.findings, "executable-changed"),
                "stop-then-tamper before revalidate: prior stop/SIGINT must not be overwritten by executable-changed:\n" +
                    format_run_text(res.report));
        if (mode == 2)
        {
            require(res.report.result() == RunResult::Interrupted &&
                        res.report.exit_code() == kExitInterrupted,
                    "SIGINT-then-tamper before revalidate: expected Interrupted(130):\n" +
                        format_run_text(res.report));
        }
        else
        {
            require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0,
                    "Stop-then-tamper before revalidate: expected Stopped(0):\n" + format_run_text(res.report));
        }
    }

    // Global Stop before connect (Operator Stop -> Stopped/0, TimeCommands("stop") -> Stopped/0,
    // and Signal SIGINT -> Interrupted/130).
    for (const int stop_mode : {0, 1, 2})
    {
        const bool as_signal = (stop_mode == 2);
        tracker.clear();
        const fs::path gate_file =
            peer_dir / (stop_mode == 0 ? "connect_op.go" : (stop_mode == 1 ? "connect_time.go" : "connect_sig.go"));
        fs::remove(gate_file);
        write_file_atomic(peer_dir / "B.behaviour",
                          "wait-file-before-connect " + filename_utf8(gate_file) + "\npid\nvariables\n");

        std::atomic<bool> saw_running{false};
        EventCapture cap;
        EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) {
            if (p == runner::Phase::Running)
            {
                saw_running.store(true, std::memory_order_release);
            }
            stream.phase(p);
        };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/false, std::move(cobs), false);

        long spawned_pid = 0;
        std::thread driver([&] {
            const InvocationRecord rec = tracker.wait_for_spawn("B", 1);
            spawned_pid = rec.pid;
            if (stop_mode == 1)
            {
                require(controls.time().apply(runner::Command::make("stop"), "api").accepted,
                        "TimeCommands stop before connect rejected");
            }
            else
            {
                stops.request(as_signal ? SIGINT : runner::stop_source::kStopCommand);
                controls.publish();
            }
            write_file_atomic(gate_file, "go\n");
        });

        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        RunRequest rreq;
        rreq.intent.stop_at_ms = 20;
        RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers obs;
        if (as_signal)
        {
            obs.interrupt_name = [] { return std::string("SIGINT"); };
        }

        const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
        driver.join();
        require(stream.wait_written(scaled_timeout(20s)) && stream.shutdown(),
                "stop before connect: stream shutdown failed");
        wait_pid_gone(spawned_pid);

        require(!saw_running.load(std::memory_order_acquire),
                "stop before connect: Phase::Running must never be entered");
        require(res.report.run.has_value() &&
                    res.report.run->end.simulation == runner::SimulationEnd::NotStarted &&
                    res.report.run->participants.at(0).startup_connection_id == 0,
                "stop before connect: expected NotStarted and startup_connection_id == 0");
        if (as_signal)
        {
            require(res.report.result() == RunResult::Interrupted &&
                        res.report.exit_code() == kExitInterrupted,
                    "SIGINT before connect: expected Interrupted(130):\n" + format_run_text(res.report));
        }
        else
        {
            require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0,
                    "Operator/TimeCommands Stop before connect: expected Stopped(0):\n" +
                        format_run_text(res.report));
        }
    }

    // exit-before-start 0 and exit-before-start 7 on optional B -> startup failure!
    for (const int code : {0, 7})
    {
        tracker.clear();
        write_file_atomic(peer_dir / "B.behaviour",
                          "exit-before-start " + std::to_string(code) + "\npid\nvariables\n");

        std::atomic<bool> saw_running{false};
        EventCapture cap;
        EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) {
            if (p == runner::Phase::Running)
            {
                saw_running.store(true, std::memory_order_release);
            }
            stream.phase(p);
        };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/false, std::move(cobs), false);

        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        RunRequest rreq;
        rreq.intent.stop_at_ms = 20;
        RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;

        const auto res = detail::run_initial_individual_peer(sreq, rreq, {}, lent);
        require(stream.wait_written(scaled_timeout(20s)) && stream.shutdown(),
                "exit-before-start: stream shutdown failed");
        const auto spawns = tracker.spawns_of("B");
        require(spawns.size() == 1, "exit-before-start: expected 1 spawn");
        wait_pid_gone(spawns[0].pid);

        require(!saw_running.load(std::memory_order_acquire),
                "exit-before-start " + std::to_string(code) + ": Phase::Running must not be entered");
        require(res.report.result() == RunResult::Failed && res.report.exit_code() == 1,
                "exit-before-start " + std::to_string(code) + ": expected startup failure:\n" +
                    format_run_text(res.report));
        require(res.report.run.has_value() && res.report.run->participants.at(0).startup_connection_id == 0,
                "exit-before-start " + std::to_string(code) + ": startup_connection_id must remain 0");
    }

    // Disconnect AFTER first sample (0 ns, seq 1) is accepted by Hub, BEFORE startup confirmation!
    //      Both exit 0 and exit 7 must fail startup without publishing Phase::Running, AND must NOT
    //      misreport already-recorded samples as 0!
    for (const int code : {7, 0})
    {
        tracker.clear();
        const fs::path die_file = peer_dir / ("die_after_sample_" + std::to_string(code) + ".go");
        fs::remove(die_file);
        fs::remove(peer_dir / "B.pid");
        write_file_atomic(peer_dir / "B.behaviour",
                          "pid\nrange-variables\nexit-on-file " + filename_utf8(die_file) + " " +
                              std::to_string(code) + "\n");

        std::atomic<bool> saw_running{false};
        std::atomic<bool> hook_ran{false};
        EventCapture cap;
        EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) {
            if (p == runner::Phase::Running)
            {
                saw_running.store(true, std::memory_order_release);
            }
            stream.phase(p);
        };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};

        RunRequest rreq;
        rreq.intent.start_paused = true;
        RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;

        long pidB = 0;
        runner::RunObservers obs;
        obs.before_startup_commit = [&] {
            hook_ran.store(true, std::memory_order_release);
            pidB = read_pid_file(peer_dir / "B.pid");
            write_file_atomic(die_file, "die\n");
            wait_pid_exited_or_zombie(pidB);
        };

        const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
        require(stream.wait_written(scaled_timeout(20s)) && stream.shutdown(),
                "disconnect after first sample: stream shutdown failed");
        wait_pid_gone(pidB);

        const std::string text = format_run_text(res.report);
        require(hook_ran.load(std::memory_order_acquire),
                "disconnect after first sample: before_startup_commit hook did not run");
        require(!saw_running.load(std::memory_order_acquire),
                "disconnect after first sample: Phase::Running must NEVER be published");
        require(res.report.result() == RunResult::Failed && res.report.exit_code() == 1,
                "disconnect after first sample(" + std::to_string(code) + "): expected Failed(1):\n" + text);
        const runner::ParticipantRun& prun = res.report.run->participants.at(0);
        require(prun.startup_connection_id == 0,
                "disconnect after first sample: startup_connection_id must remain 0");
        require(prun.observed_samples >= 1 && prun.initial_sample.has_value() &&
                    to_ns(prun.initial_sample->time) == 0 && prun.initial_sample->sequence == 1,
                "disconnect after first sample: already-emitted 0 ns sample must NOT be reported as 0 (observed=" +
                    std::to_string(prun.observed_samples) + ")");
    }

    // before_start throw leaves startup_connection_id == 0 (Phase::Running never opened), and
    // multiple throwing observers during pre-commit child exit preserve first_error without leaking
    // child processes or --initial-inputs temp files.
    {
        tracker.clear();
        fs::remove(peer_dir / "B.pid");
        write_file_atomic(peer_dir / "B.behaviour", "pid\nrange-variables\n");

        std::atomic<bool> saw_running{false};
        EventCapture cap;
        EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) {
            if (p == runner::Phase::Running)
            {
                saw_running.store(true, std::memory_order_release);
            }
            stream.phase(p);
        };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/false, std::move(cobs), false);

        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
        RunRequest rreq;
        rreq.intent.stop_at_ms = 20;
        RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers obs;
        obs.before_start = [](const std::shared_ptr<control::Hub>&) {
            throw std::runtime_error("before_start_boom");
        };

        const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
        require(stream.wait_written(scaled_timeout(20s)) && stream.shutdown(),
                "before_start throw: stream shutdown failed");
        const auto spawns = tracker.spawns_of("B");
        require(spawns.size() == 1, "before_start throw: expected 1 spawn");
        wait_pid_gone(spawns[0].pid);
        require(!spawns[0].initial_inputs.empty() &&
                    !fs::exists(process::path_from_utf8(spawns[0].initial_inputs)),
                "before_start throw: --initial-inputs temp file not cleaned up");
        require(!saw_running.load(std::memory_order_acquire),
                "before_start throw: Phase::Running must never open");
        require(res.report.result() == RunResult::Failed && res.report.exit_code() == 1 &&
                    res.report.run.has_value() &&
                    res.report.run->participants.at(0).startup_connection_id == 0,
                "before_start throw: expected Failed(1) with startup_connection_id == 0:\n" +
                    format_run_text(res.report));
    }
    {
        tracker.clear();
        const fs::path die_file = peer_dir / "die_double_observer_throw.go";
        fs::remove(die_file);
        fs::remove(peer_dir / "B.pid");
        write_file_atomic(peer_dir / "B.behaviour",
                          "pid\nrange-variables\nexit-on-file " + filename_utf8(die_file) + " 7\n");

        ThrowingEventSink sink;
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { sink.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { sink.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { sink.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
        RunRequest rreq;
        rreq.intent.start_paused = true;
        RunLent lent;
        lent.controls = &controls;
        lent.events = &sink;

        long pidB = 0;
        runner::RunObservers obs;
        obs.before_startup_commit = [&] {
            pidB = read_pid_file(peer_dir / "B.pid");
            write_file_atomic(die_file, "die\n");
            wait_pid_exited_or_zombie(pidB);
        };

        std::string caught;
        try
        {
            static_cast<void>(detail::run_initial_individual_peer(sreq, rreq, obs, lent));
        }
        catch (const std::exception& e)
        {
            caught = e.what();
        }
        require(caught == "first_observer_boom_participant_ended",
                "double observer throw: expected first_error preserved, got '" + caught + "'");
        require(sink.ended_calls.load(std::memory_order_acquire) >= 1 &&
                    sink.failed_calls.load(std::memory_order_acquire) >= 1,
                "double observer throw: sibling participant_failed notification was skipped");
        require(!sink.saw_running.load(std::memory_order_acquire) &&
                    controls.phase() == runner::Phase::Ended,
                "double observer throw: expected Phase::Ended without entering Phase::Running");
        wait_pid_gone(pidB);
        const auto spawns = tracker.spawns_of("B");
        require(spawns.size() == 1 && !spawns[0].initial_inputs.empty() &&
                    !fs::exists(process::path_from_utf8(spawns[0].initial_inputs)),
                "double observer throw: --initial-inputs temp file not cleaned up");
    }

    // allow_scenarios = true (0-time scenario hold interaction + multi-variant `only:` preservation):
    // verify zero mutual deadlock on registered standby B (with multi-variant `only: [eu]` dynamic
    // scenario passing!) and unregistered standalone B (unregistered B rejected as external scenario
    // target, zero deadlock!).
    {
        const fs::path veh_dir = dir / "zero_hold_vehicle";
        const fs::path sim_cfg = veh_dir / "sim.yaml";
        fs::remove(peer_dir / "B.pid");
        write_file_atomic(peer_dir / "B.behaviour", "pid\nscenario-variables\n");
        write_file_atomic(sim_cfg,
                          "vehicle_sil_simulation: 3\n"
                          "networks: []\n"
                          "participants:\n"
                          "  - name: MissingA\n"
                          "    command: [./missing_unstarted_a]\n"
                          "    enabled: true\n"
                          "  - peer: ../opt_b/peer.yaml\n"
                          "    enabled: false\n"
                          "variants:\n"
                          "  eu: {}\n"
                          "  jp: {}\n");

        EventCapture cap;
        EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs),
                                     /*scenario=*/false, /*allow_scenarios=*/true);

        detail::IndividualStartRequest sreq;
        sreq.vehicle_config_path = process::utf8_from_path(sim_cfg);
        sreq.registered_name = "B";
        sreq.overrides.variant = "eu";

        RunRequest rreq;
        rreq.intent.variant = "eu";
        rreq.intent.start_paused = true;
        rreq.intent.allow_scenarios = true;

        std::thread driver([&] {
            const std::size_t p0 = cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,",
                                                 "\"paused_at_ns\":0,"});
            // Adjacent check: unknown variant in `only:` must be rejected as unknown variant (not
            // "configuration defines no variants").
            runner::DynamicScenarioRequest bad_only;
            bad_only.command_id = 1;
            bad_only.yaml = "vehicle_sil_scenario: 2\n"
                            "only: [us]\n"
                            "steps:\n"
                            "  - set: { B.level: 5 }\n";
            const runner::Command bad_cmd = controls.submit_dynamic_scenario(bad_only, "stdin");
            require(!bad_cmd.accepted &&
                        bad_cmd.message.find("defines no variants") == std::string::npos,
                    "multi-variant registered B: unexpected error on unknown variant: " + bad_cmd.message);

            runner::DynamicScenarioRequest dyn;
            dyn.command_id = 2;
            dyn.yaml = "vehicle_sil_scenario: 2\n"
                       "only: [eu]\n"
                       "steps:\n"
                       "  - set: { B.level: 9 }\n"
                       "  - at_ms: 20\n"
                       "    expect: { B.level: 9 }\n";
            const runner::Command sub_cmd = controls.submit_dynamic_scenario(dyn, "stdin");
            require(sub_cmd.accepted, "0-time hold multi-variant dynamic scenario rejected: " + sub_cmd.message);
            require(controls.time().apply(runner::Command::make("resume", 3), "stdin").accepted,
                    "0-time hold resume rejected");
            const std::size_t res_idx =
                cap.wait_for({"\"event\":\"scenario_result\"", "\"status\":\"passed\""}, p0 + 1);
            cap.wait_for({"\"event\":\"state\"", "\"scenario\":false,"}, res_idx + 1);
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        const auto res = detail::run_initial_individual_peer(sreq, rreq, {}, lent);
        driver.join();
        require(stream.wait_written(scaled_timeout(20s)) && stream.shutdown(),
                "0-time hold: stream shutdown failed");
        require((res.report.check.variants == std::vector<std::string>{"eu", "jp"}),
                "multi-variant registered B: expected CheckReport::variants == {eu, jp}");
        require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0,
                "0-time hold registered standby B failed:\n" + format_run_text(res.report));
    }

    // Also verify unregistered standalone B with allow_scenarios = true: reaches paused Running at 0 ns
    // without deadlock, and rejects external dynamic scenario targeting unregistered B.
    {
        fs::remove(peer_dir / "B.pid");
        write_file_atomic(peer_dir / "B.behaviour", "pid\nscenario-variables\n");

        EventCapture cap;
        EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs),
                                     /*scenario=*/false, /*allow_scenarios=*/true);

        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        RunRequest rreq;
        rreq.intent.start_paused = true;
        rreq.intent.allow_scenarios = true;

        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            runner::DynamicScenarioRequest dyn;
            dyn.command_id = 11;
            dyn.yaml = "vehicle_sil_scenario: 2\n"
                       "steps:\n"
                       "  - set: { B.level: 9 }\n";
            const runner::Command sub_cmd = controls.submit_dynamic_scenario(dyn, "stdin");
            require(!sub_cmd.accepted,
                    "unregistered diagnostic peer B must not be accepted as external dynamic scenario target");
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        const auto res = detail::run_initial_individual_peer(sreq, rreq, {}, lent);
        driver.join();
        require(stream.wait_written(scaled_timeout(20s)) && stream.shutdown(),
                "0-time hold unregistered B: stream shutdown failed");
        require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0,
                "0-time hold unregistered B failed:\n" + format_run_text(res.report));
    }
}

void individual_initial_start_post_running_optional_and_scenario_exits(const fs::path& ecu, const fs::path& helper,
                                                                       const fs::path& dir)
{
    // =========================================================================
    // Post-startup-confirmation (Running) exits and assessments on pure-SIL
    // =========================================================================

    // Optional diagnostic B alone + no test/scenario in progress + B exits abnormally (exit 7):
    //      confirm disconnect & reaping, record warning, close Run automatically!
    //      Normal exit_code == 0, --strict exit_code == 1; next Start begins fresh Run at 0 ms and succeeds!
    for (const bool strict_mode : {false, true})
    {
        const fs::path sub = dir / (strict_mode ? "solo_opt_exit7_strict" : "solo_opt_exit7_normal");
        const fs::path peer_dir = sub / "diag_b";
        const InvocationTracker tracker(sub / "invocations");
        const fs::path b_exe = copy_executable(ecu, peer_dir, "diag_b");
        tracker.enable_in(peer_dir);
        const fs::path die_file = peer_dir / "b.die7";
        write_file_atomic(peer_dir / "B.behaviour",
                          "pid\nrange-variables\nstep-variables\nexit-on-file b.die7 7\n");
        write_file_atomic(peer_dir / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(b_exe) + "]\n");

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/true);
        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;

        long pidB = 0;
        std::thread driver([&] {
            wait_for_paused_running_at_zero(controls);
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        "solo optional exit 7: hub missing");
                h = hub;
            }
            static_cast<void>(wait_for_live_first_sample(*h, "B"));
            pidB = read_pid_file(peer_dir / "B.pid");
            // Trigger abnormal exit 7 WITHOUT issuing any Stop command: Run must close automatically!
            write_file_atomic(die_file, "die\n");
        });

        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        sreq.strict = strict_mode;

        RunRequest rreq;
        rreq.intent.start_paused = true;
        rreq.intent.strict = strict_mode;
        RunLent lent;
        lent.controls = &controls;
        runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };

        const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
        driver.join();
        wait_pid_gone(pidB);

        const std::string text = format_run_text(res.report);
        require(res.report.run.has_value() && !res.report.run->participants.at(0).reap_unconfirmed,
                "solo optional exit 7: reaping must be confirmed:\n" + text);
        require(res.report.errors() == 0 && res.report.warnings() == 1 &&
                    has_finding_code(res.report.findings, "exit-code", config::Severity::Warning),
                "solo optional exit 7: expected 0 errors and 1 exit-code warning:\n" + text);
        if (!strict_mode)
        {
            require(res.report.ok() && res.report.exit_code() == 0,
                    "solo optional exit 7 (normal): expected exit_code == 0:\n" + text);
        }
        else
        {
            require(!res.report.ok() && res.report.result() == RunResult::Failed && res.report.exit_code() == 1,
                    "solo optional exit 7 (--strict): expected Failed(1):\n" + text);
        }
    }

    // Next Start after solo optional B abnormal exit begins a fresh Run at 0 ms and succeeds!
    {
        const fs::path peer_dir = dir / "solo_opt_exit7_normal" / "diag_b";
        fs::remove(peer_dir / "b.die7");
        fs::remove(peer_dir / "B.pid");
        write_file_atomic(peer_dir / "B.behaviour", "pid\nrange-variables\nstep-variables\n");

        std::shared_ptr<control::Hub> hub;
        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        sreq.initial_inputs = {control::Write{"u", std::int64_t{19}}};
        RunRequest rreq;
        rreq.intent.stop_at_ms = 20;
        runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub = h; };

        const auto next_res = detail::run_initial_individual_peer(sreq, rreq, obs);
        require(next_res.report.result() == RunResult::Passed && next_res.report.exit_code() == 0,
                "next fresh Run after solo optional exit 7 failed:\n" + format_run_text(next_res.report));
        const auto& prun = next_res.report.run->participants.at(0);
        require(prun.startup_connection_id != 0 && prun.initial_sample.has_value() &&
                    to_ns(prun.initial_sample->time) == 0 && prun.initial_sample->sequence == 1 &&
                    sample_int_of(*hub, "B", *prun.initial_sample, "first_step_ms") == 0 &&
                    sample_int_of(*hub, "B", *prun.initial_sample, "u") == 19,
                "next fresh Run after solo optional exit 7 did not begin cleanly at 0 ms");
    }

    // Sole optional B unexpected exit 0 (both voluntary clean SIL Kit Shutdown + exit 0 via
    // clean-stop-on-file and abrupt _Exit(0) without SIL Kit Shutdown): closes Run automatically
    // with an exit-code warning (normal exit_code == 0, --strict exit_code == 1).
    for (const bool clean_shutdown : {true, false})
    {
        for (const bool strict_mode : {false, true})
        {
            const std::string tag = std::string(clean_shutdown ? "clean_exit0_" : "abrupt_exit0_") +
                                    (strict_mode ? "strict" : "normal");
            const fs::path sub = dir / ("solo_opt_" + tag);
            const fs::path peer_dir = sub / "diag_b";
            const fs::path b_exe = copy_executable(ecu, peer_dir, "diag_b");
            const fs::path trig_file = peer_dir / "b.exit0";
            write_file_atomic(peer_dir / "B.behaviour",
                              clean_shutdown ? "pid\nvariables\nclean-exit0-on-file b.exit0\n"
                                             : "pid\nvariables\nexit-on-file b.exit0 0\n");
            write_file_atomic(peer_dir / "peer.yaml",
                              "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(b_exe) + "]\n");

            runner::StopRequests stops;
            runner::RunControls controls(stops, /*start_paused=*/false);
            std::shared_ptr<control::Hub> hub;
            std::mutex hub_mu;
            std::condition_variable hub_cv;

            long pidB = 0;
            std::thread driver([&] {
                std::shared_ptr<control::Hub> h;
                {
                    std::unique_lock lock(hub_mu);
                    require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                            tag + ": hub missing");
                    h = hub;
                }
                static_cast<void>(wait_for_live_first_sample(*h, "B"));
                const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
                while (controls.phase() != runner::Phase::Running && std::chrono::steady_clock::now() < deadline)
                {
                    std::this_thread::sleep_for(2ms);
                }
                require(controls.phase() == runner::Phase::Running, tag + ": never reached Phase::Running");
                pidB = read_pid_file(peer_dir / "B.pid");
                write_file_atomic(trig_file, "exit0\n");
            });

            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            sreq.strict = strict_mode;
            RunRequest rreq;
            rreq.intent.strict = strict_mode;
            RunLent lent;
            lent.controls = &controls;
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            obs.before_start = [&](const std::shared_ptr<control::Hub>& h) {
                {
                    const std::lock_guard lock(hub_mu);
                    hub = h;
                }
                hub_cv.notify_all();
            };

            const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
            driver.join();
            wait_pid_gone(pidB);

            const std::string text = format_run_text(res.report);
            require(res.report.run.has_value() && !res.report.run->participants.at(0).reap_unconfirmed,
                    tag + ": reaping must be confirmed:\n" + text);
            require(res.report.run->participants.at(0).optional_exit_warning ==
                        (clean_shutdown ? runner::OptionalExitWarning::CleanShutdown
                                        : runner::OptionalExitWarning::WithoutShutdown),
                    tag + ": unexpected OptionalExitWarning classification:\n" + text);
            require(res.report.errors() == 0 && res.report.warnings() == 1 &&
                        has_finding_code(res.report.findings, "exit-code", config::Severity::Warning),
                    tag + ": expected 0 errors and 1 exit-code warning:\n" + text);
            if (!strict_mode)
            {
                require(res.report.ok() && res.report.exit_code() == 0,
                        tag + ": expected normal exit_code == 0:\n" + text);
            }
            else
            {
                require(!res.report.ok() && res.report.result() == RunResult::Failed &&
                            res.report.exit_code() == 1,
                        tag + ": expected --strict Failed(1):\n" + text);
            }
        }
    }

    // Multi-peer autonomous_batch_start == true:
    //  (a) Optional B exits abnormally (exit 7) while required virtual ECU A remains running ->
    //      A continues uninterrupted across virtual time; and when A is later paused and stopped
    //      via intentional request_peer_stop, the paused Run stays open in Phase::Running (allows
    //      further paused stepping without premature auto-close) until global Stop!
    {
        const fs::path sub = dir / "autonomous_batch_a_req_b_opt_exit7";
        fs::create_directories(sub);
        write_file_atomic(sub / "A.behaviour", "pid\nvariables\nstep-variables\n");
        write_file_atomic(sub / "B.behaviour", "pid\nvariables\nexit-on-file b.die7 7\n");
        write_file_atomic(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\n"
                          "networks: []\n"
                          "participants:\n"
                          "  - name: A\n"
                          "    required: true\n"
                          "    command: [" +
                              yaml_quote(process::shown_path(ecu)) +
                              "]\n"
                              "  - name: B\n"
                              "    required: true\n"
                              "    command: [" +
                              yaml_quote(process::shown_path(ecu)) + "]\n");

        RunRequest check_req;
        check_req.host.config = process::utf8_from_path(sub / "sim.yaml");
        check_req.intent.start_paused = true;
        Checked checked = check_file(check_req);
        require(checked.passed() && checked.config.has_value(),
                "autonomous multi-peer check failed:\n" + format_text(checked));
        checked.config->participants.at(1).required = false;

        runner::RunChoices choices = run_choices(check_req);
        runner::RunPlan plan = runner::plan_run(checked, nullptr, sub, choices, {}, /*control_server=*/false);
        require(plan.autonomous_batch_start,
                "multi-peer optional-exit test must run with plan.autonomous_batch_start == true");

        EventCapture cap;
        EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;

        std::thread driver([&] {
            const std::size_t p0 = cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,",
                                                 "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "hub missing");
                h = hub;
            }
            const auto lvA0 = wait_for_live_first_sample(*h, "A");
            static_cast<void>(wait_for_live_first_sample(*h, "B"));
            const long pidA = read_pid_file(sub / "A.pid");
            const long pidB = read_pid_file(sub / "B.pid");

            // B exits 7 abnormally while A stays running!
            write_file_atomic(sub / "b.die7", "die\n");
            wait_pid_gone(pidB);
            cap.wait_for({"\"event\":\"participant\"", "\"name\":\"B\"", "\"state\":\"ended\""});
            cap.wait_for({"\"event\":\"finding\"", "\"code\":\"exit-code\""});

            // Step A forward to 20 ms and 40 ms: A must continue uninterrupted with same PID & connection!
            auto stp20 = runner::Command::make("step");
            stp20.ms = 20;
            require(controls.time().apply(stp20, "stdin").accepted, "step 20ms after B exit 7 rejected");
            const std::size_t p20 =
                cap.wait_for({"\"event\":\"state\"", "\"paused\":true,", "\"paused_at_ns\":20000000,"}, p0 + 1);
            require(h->wait_settled({"A"}, SimTime{} + 20ms, scaled_timeout(30s)), "A not settled at 20ms");

            require(controls.time().apply(stp20, "stdin").accepted, "step 40ms after B exit 7 rejected");
            const std::size_t p40 =
                cap.wait_for({"\"event\":\"state\"", "\"paused\":true,", "\"paused_at_ns\":40000000,"}, p20 + 1);
            require(h->wait_settled({"A"}, SimTime{} + 40ms, scaled_timeout(30s)), "A not settled at 40ms");

            const auto lvA40 = h->latest_of({"A"}).front();
            require(lvA40.connected && lvA40.connection_id == lvA0.connection_id &&
                        lvA40.incarnation == lvA0.incarnation,
                    "surviving A connection changed after optional B exited 7");
#ifndef _WIN32
            require(process_alive_posix(pidA), "surviving A PID died");
#endif
            require(sample_int_of(*h, "A", *lvA40.snapshot, "step_count") == 5 &&
                        sample_int_of(*h, "A", *lvA40.snapshot, "last_step_ms") == 40,
                    "surviving A step_count/last_step_ms discontinuous");

            // Now intentionally stop A via cooperative individual Stop while paused at 40 ms:
            // the paused Run MUST stay open in Phase::Running (never auto-close from B's earlier exit 7)
            // and continue accepting paused time steps!
            const auto stop_a = stop_peer_and_wait(controls, "A", lvA40.connection_id, lvA40.incarnation);
            require(stop_a.completion == runner::PeerStopCompletion::Stopped && !stop_a.forced &&
                        !stop_a.reap_unconfirmed,
                    "paused individual stop of A after B exit 7 failed: " + stop_a.detail);
            wait_pid_gone(pidA);
            require(controls.phase() == runner::Phase::Running,
                    "paused Run prematurely auto-closed after intentional individual stop of last remaining ECU A");

            require(controls.time().apply(stp20, "stdin").accepted,
                    "paused 0-ECU Run rejected step(20ms) after intentional individual stop of A");
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,",
                          "\"paused_at_ns\":60000000,"},
                         p40 + 1);
            require(controls.phase() == runner::Phase::Running,
                    "paused 0-ECU Run left Phase::Running before global Stop");

            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };

        controls.set_phase(runner::Phase::Checking);
        controls.set_time_lock(config::TimeLock{});
        stream.check(checked);
        runner::detail::Runner runner_ab(std::move(plan), std::move(obs), &stream, controls);
        require(runner_ab.prepare() != nullptr, "Runner::prepare returned null");
        RunReport rep;
        rep.check = std::move(checked);
        rep.run = runner_ab.run({});
        rep.findings = runner::assess_run(*rep.run);
        runner_ab.publish_findings(true);
        controls.set_phase(runner::Phase::Ended);
        driver.join();
        require(stream.wait_written(scaled_timeout(20s)) && stream.shutdown(), "batch A+B stream shutdown failed");

        const auto lines = cap.snapshot();
        const std::size_t exit_code_events = static_cast<std::size_t>(std::count_if(
            lines.begin(), lines.end(), [](const std::string& l) {
                return l.find("\"event\":\"finding\"") != std::string::npos &&
                       l.find("\"code\":\"exit-code\"") != std::string::npos;
            }));
        require(exit_code_events == 1,
                "expected exit-code finding published once, got " + std::to_string(exit_code_events));

        const std::string text = format_run_text(rep);
        require(rep.errors() == 0 && rep.warnings() == 1 &&
                    has_finding_code(rep.findings, "exit-code", config::Severity::Warning),
                "autonomous batch A+B optional exit 7: expected 0 errors and 1 warning:\n" + text);
        require(rep.result() == RunResult::Stopped && rep.exit_code() == 0,
                "autonomous batch A+B optional exit 7 (normal): expected Stopped(0):\n" + text);
        RunReport strict_rep = rep;
        strict_rep.strict = true;
        require(strict_rep.result() == RunResult::Failed && strict_rep.exit_code() == 1,
                "autonomous batch A+B optional exit 7 (--strict): expected Failed(1)");
    }

    //  (b) Multi-peer autonomous_batch_start == true with pre-start optional exit (A required +
    //      B optional exit-before-start 7 + C optional exit-on-file 7): A is individually stopped,
    //      then C exits 7 -> Run closes automatically without hanging on pre-start-exited B!
    {
        const fs::path sub = dir / "autonomous_batch_prestart_opt_b_and_c_exit7";
        fs::create_directories(sub);
        const InvocationTracker tracker_abc(sub / "invocations");
        tracker_abc.enable_in(sub);
        write_file_atomic(sub / "A.behaviour", "wait-file-before-connect a_connect.go\npid\nvariables\n");
        write_file_atomic(sub / "B.behaviour", "exit-before-start 7\npid\nvariables\n");
        write_file_atomic(sub / "C.behaviour", "pid\nvariables\nexit-on-file c.die7 7\n");
        write_file_atomic(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\n"
                          "networks: []\n"
                          "participants:\n"
                          "  - name: A\n"
                          "    required: true\n"
                          "    command: [" +
                              yaml_quote(process::shown_path(ecu)) +
                              "]\n"
                              "  - name: B\n"
                              "    required: true\n"
                              "    command: [" +
                              yaml_quote(process::shown_path(ecu)) +
                              "]\n"
                              "  - name: C\n"
                              "    required: true\n"
                              "    command: [" +
                              yaml_quote(process::shown_path(ecu)) + "]\n");

        RunRequest check_req;
        check_req.host.config = process::utf8_from_path(sub / "sim.yaml");
        check_req.intent.start_paused = true;
        Checked checked = check_file(check_req);
        require(checked.passed() && checked.config.has_value(),
                "autonomous 3-peer check failed:\n" + format_text(checked));
        checked.config->participants.at(1).required = false;
        checked.config->participants.at(2).required = false;
        tracker_abc.clear();

        runner::RunChoices choices = run_choices(check_req);
        runner::RunPlan plan = runner::plan_run(checked, nullptr, sub, choices, {}, /*control_server=*/false);
        require(plan.autonomous_batch_start,
                "3-peer prestart-optional-exit test must run with plan.autonomous_batch_start == true");

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/true);
        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;

        long pidA = 0;
        long pidB = 0;
        long pidC = 0;
        std::thread driver([&] {
            // Deterministically ensure optional B exits before required A joins SIL Kit, even under TSan.
            const InvocationRecord recB = tracker_abc.wait_for_spawn("B", 1);
            pidB = recB.pid;
            wait_pid_exited_or_zombie(pidB);
            write_file_atomic(sub / "a_connect.go", "go\n");

            wait_for_paused_running_at_zero(controls);
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "hub missing");
                h = hub;
            }
            const auto lvA = wait_for_live_first_sample(*h, "A");
            static_cast<void>(wait_for_live_first_sample(*h, "C"));
            pidA = read_pid_file(sub / "A.pid");
            pidC = read_pid_file(sub / "C.pid");

            const auto stop_a = stop_peer_and_wait(controls, "A", lvA.connection_id, lvA.incarnation);
            require(stop_a.completion == runner::PeerStopCompletion::Stopped && !stop_a.forced &&
                        !stop_a.reap_unconfirmed,
                    "3-peer individual stop of A failed: " + stop_a.detail);
            wait_pid_gone(pidA);
            require(controls.phase() == runner::Phase::Running,
                    "3-peer Run closed while optional C was still active");

            // Trigger C abnormal exit 7 WITHOUT global Stop: Run must close automatically!
            write_file_atomic(sub / "c.die7", "die\n");
        });

        runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };

        controls.set_phase(runner::Phase::Checking);
        controls.set_time_lock(config::TimeLock{});
        runner::detail::Runner runner_abc(std::move(plan), std::move(obs), nullptr, controls);
        require(runner_abc.prepare() != nullptr, "Runner::prepare returned null");
        RunReport rep;
        rep.check = std::move(checked);
        rep.run = runner_abc.run({});
        rep.findings = runner::assess_run(*rep.run);
        controls.set_phase(runner::Phase::Ended);
        driver.join();
        wait_pid_gone(pidB);
        wait_pid_gone(pidC);

        const std::string text = format_run_text(rep);
        require(rep.run.has_value() && rep.run->end.simulation == runner::SimulationEnd::Ended,
                "3-peer pre-start optional B + C exit 7 must close automatically as Ended:\n" + text);
        require(rep.run->participants.at(1).ending == runner::Ending::ExitedBeforeStart &&
                    rep.run->participants.at(2).ending == runner::Ending::Exited,
                "3-peer unexpected participant endings:\n" + text);
        require(rep.ok() && rep.exit_code() == 0 && rep.errors() == 0 && rep.warnings() >= 1,
                "3-peer pre-start optional B + C exit 7 expected warning-only exit 0:\n" + text);
    }

    // Active expect_can dynamic scenario on VehicleCAN with vehicle-present UNREGISTERED optional B
    // (required == false) + zero driver stops.request:
    //  (a) B exits 7 at 10 ms mid-scenario -> scenario fails at 40 ms and Run closes automatically
    //      with RunResult::Failed (exit 1);
    //  (b) Concurrent submit_dynamic_scenario vs B exit 7 boundary -> strictly serialized (every
    //      accepted scenario emits scenario_start + scenario_result and fails the Run with exit 1;
    //      every refused scenario emits neither and closes cleanly with exit 0 + 1 warning).
    {
        const fs::path sub = dir / "active_scenario_unregistered_optional_can";
        const fs::path dir_a = sub / "peer_a";
        const fs::path peer_dir = sub / "diag_b";
        const fs::path veh_dir = sub / "vehicle";
        const fs::path a_exe = copy_executable(ecu, dir_a, "ecu_a");
        const fs::path b_exe = copy_executable(ecu, peer_dir, "diag_b");

        write_file_atomic(dir_a / "A.behaviour", "pid\nvariables\n");
        write_file_atomic(dir_a / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: A\ncommand: [./" + filename_utf8(a_exe) + "]\n");
        write_file_atomic(peer_dir / "B.behaviour", "pid\nj1939 CAN0 16\nexit-at-ms 10 7\n");
        write_file_atomic(peer_dir / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(b_exe) + "]\n");
        write_file_atomic(veh_dir / "bus.yaml",
                          "vehicle_sil_codec: 1\n"
                          "messages:\n"
                          "  - name: TickMsg\n"
                          "    pgn: 0xFF20\n"
                          "    length: 1\n"
                          "    signals:\n"
                          "      - name: Tick\n"
                          "        start_bit: 0\n"
                          "        length: 8\n");
        const fs::path sim_cfg = veh_dir / "sim.yaml";
        write_file_atomic(sim_cfg,
                          "vehicle_sil_simulation: 3\n"
                          "networks:\n"
                          "  - name: VehicleCAN\n"
                          "    kind: can\n"
                          "    codecs: [bus.yaml]\n"
                          "participants:\n"
                          "  - peer: ../peer_a/peer.yaml\n"
                          "    enabled: false\n");

        const std::string expect_can_yaml =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    within_ms: 40\n"
            "    expect_can:\n"
            "      network: VehicleCAN\n"
            "      j1939: { message: TickMsg, sa: 0x10 }\n"
            "      match: any\n"
            "      expect:\n"
            "        Tick: 99\n";

        {
            EventCapture cap;
            EventStreamOptions eopts;
            eopts.heartbeat = 0ms;
            EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
            runner::StopRequests stops;
            runner::RunControls::Observers cobs;
            cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
            cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
            cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs),
                                         /*scenario=*/false, /*allow_scenarios=*/true);

            long pidB = 0;
            std::thread driver([&] {
                cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,",
                              "\"paused_at_ns\":0,"});
                pidB = read_pid_file(peer_dir / "B.pid");
                runner::DynamicScenarioRequest dyn;
                dyn.command_id = 1;
                dyn.yaml = expect_can_yaml;
                const runner::Command sub_cmd = controls.submit_dynamic_scenario(dyn, "stdin");
                require(sub_cmd.accepted,
                        "unregistered optional B active expect_can scenario rejected: " + sub_cmd.message);
                require(controls.time().apply(runner::Command::make("resume", 2), "stdin").accepted,
                        "unregistered optional B active expect_can resume rejected");
                // Zero stops.request from driver: Run MUST fail and close automatically when the
                // active expect_can scenario fails after sole optional B exited 7 at 10 ms!
            });

            detail::IndividualStartRequest sreq;
            sreq.vehicle_config_path = process::utf8_from_path(sim_cfg);
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            RunRequest rreq;
            rreq.intent.start_paused = true;
            rreq.intent.allow_scenarios = true;
            rreq.intent.record_can = true;
            RunLent lent;
            lent.controls = &controls;
            lent.events = &stream;

            const auto res = detail::run_initial_individual_peer(sreq, rreq, {}, lent);
            driver.join();
            require(stream.wait_written(scaled_timeout(20s)) && stream.shutdown(),
                    "unregistered optional B active expect_can: stream shutdown failed");
            wait_pid_gone(pidB);
            const std::string text = format_run_text(res.report);
            require(res.report.run.has_value() && !res.report.run->participants.at(0).required,
                    "expected unregistered peer B to have required == false");
            require(!res.report.ok() && res.report.result() == RunResult::Failed &&
                        res.report.exit_code() == 1 && res.report.errors() >= 1,
                    "unregistered optional B exit 7 during active expect_can MUST fail Run automatically:\n" + text);
        }

        // Concurrent submit_dynamic_scenario vs sole optional B exit 7 boundary (zero stops.request).
        for (int iter = 0; iter < 6; ++iter)
        {
            const fs::path die_file = peer_dir / ("b_race_" + std::to_string(iter) + ".die7");
            fs::remove(die_file);
            fs::remove(peer_dir / "B.pid");
            write_file_atomic(peer_dir / "B.behaviour",
                              "pid\nj1939 CAN0 16\nexit-on-file " + filename_utf8(die_file) + " 7\n");

            EventCapture cap;
            EventStreamOptions eopts;
            eopts.heartbeat = 0ms;
            EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
            runner::StopRequests stops;
            runner::RunControls::Observers cobs;
            cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
            cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
            cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs),
                                         /*scenario=*/false, /*allow_scenarios=*/true);

            std::atomic<bool> accepted{false};
            long pidB = 0;
            std::thread driver([&] {
                cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,",
                              "\"paused_at_ns\":0,"});
                pidB = read_pid_file(peer_dir / "B.pid");
                std::promise<void> go;
                const std::shared_future<void> ready = go.get_future().share();
                std::thread killer([&] {
                    ready.wait();
                    write_file_atomic(die_file, "die\n");
                    if ((iter % 2) == 1)
                    {
                        wait_pid_gone(pidB);
                    }
                });
                std::thread submitter([&] {
                    ready.wait();
                    if ((iter % 3) == 1)
                    {
                        wait_pid_gone(pidB);
                    }
                    runner::DynamicScenarioRequest dyn;
                    dyn.command_id = 10 + iter;
                    dyn.yaml = expect_can_yaml;
                    const runner::Command sub_cmd = controls.submit_dynamic_scenario(dyn, "stdin");
                    accepted.store(sub_cmd.accepted, std::memory_order_release);
                    if (sub_cmd.accepted)
                    {
                        static_cast<void>(
                            controls.time().apply(runner::Command::make("resume", 20 + iter), "stdin"));
                    }
                });
                go.set_value();
                killer.join();
                submitter.join();
            });

            detail::IndividualStartRequest sreq;
            sreq.vehicle_config_path = process::utf8_from_path(sim_cfg);
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            RunRequest rreq;
            rreq.intent.start_paused = true;
            rreq.intent.allow_scenarios = true;
            rreq.intent.record_can = true;
            RunLent lent;
            lent.controls = &controls;
            lent.events = &stream;

            const auto res = detail::run_initial_individual_peer(sreq, rreq, {}, lent);
            driver.join();
            require(stream.wait_written(scaled_timeout(20s)) && stream.shutdown(),
                    "concurrent scenario vs optional exit: stream shutdown failed");
            wait_pid_gone(pidB);

            const auto lines = cap.snapshot();
            const std::size_t starts = static_cast<std::size_t>(std::count_if(
                lines.begin(), lines.end(),
                [](const std::string& l) { return l.find("\"event\":\"scenario_start\"") != std::string::npos; }));
            const std::size_t results = static_cast<std::size_t>(std::count_if(
                lines.begin(), lines.end(),
                [](const std::string& l) { return l.find("\"event\":\"scenario_result\"") != std::string::npos; }));
            const std::string text = format_run_text(res.report);
            if (accepted.load(std::memory_order_acquire))
            {
                require(starts == 1 && results == 1 && res.report.result() == RunResult::Failed &&
                            res.report.exit_code() == 1,
                        "concurrent accepted scenario must complete with scenario_result and fail Run:\n" + text);
            }
            else
            {
                require(starts == 0 && results == 0 && res.report.ok() && res.report.exit_code() == 0 &&
                            res.report.warnings() == 1,
                        "concurrent refused scenario must emit 0 scenario events and close cleanly:\n" + text);
            }
        }
    }

    // Required peer unexpected exit 0 -> fails Run; unconfirmed reaping on optional B -> fails Run!
    {
        // Required A unexpected exit 0 (without cooperative individual Stop):
        const fs::path sub_req = dir / "required_unexpected_exit0";
        const fs::path dir_a = sub_req / "peer_a";
        const fs::path veh_dir = sub_req / "vehicle";
        const fs::path a_exe = copy_executable(ecu, dir_a, "ecu_a");
        write_file_atomic(dir_a / "A.behaviour", "pid\nvariables\nexit-on-file a.exit0 0\n");
        write_file_atomic(dir_a / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: A\ncommand: [./" + filename_utf8(a_exe) + "]\n");
        const fs::path sim_cfg = veh_dir / "sim.yaml";
        write_file_atomic(sim_cfg,
                          "vehicle_sil_simulation: 3\n"
                          "networks: []\n"
                          "participants:\n"
                          "  - peer: ../peer_a/peer.yaml\n"
                          "    required: true\n");

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/true);
        std::thread driver([&] {
            wait_for_paused_running_at_zero(controls);
            const long pidA = read_pid_file(dir_a / "A.pid");
            write_file_atomic(dir_a / "a.exit0", "exit0\n");
            wait_pid_gone(pidA);
        });

        detail::IndividualStartRequest sreq;
        sreq.vehicle_config_path = process::utf8_from_path(sim_cfg);
        sreq.registered_name = "A";
        RunRequest rreq;
        rreq.intent.start_paused = true;
        RunLent lent;
        lent.controls = &controls;
        runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};

        const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
        driver.join();
        require(res.report.result() == RunResult::Failed && res.report.exit_code() == 1,
                "required peer unexpected exit 0 must fail Run:\n" + format_run_text(res.report));
    }

#ifndef _WIN32
    {
        // Optional B abnormal exit 7 with detached descendant holding stdout -> reap_unconfirmed -> fails Run!
        const fs::path sub_unconf = dir / "optional_unconfirmed_reap";
        const fs::path peer_dir = sub_unconf / "diag_b";
        const fs::path b_exe = copy_executable(ecu, peer_dir, "diag_b");
        write_file_atomic(peer_dir / "B.behaviour",
                          "pid\nvariables\ndetached-stdout-holder " + process::shown_path(helper) +
                              "\nexit-on-file b.die7 7\n");
        write_file_atomic(peer_dir / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(b_exe) + "]\n");

        std::atomic<long> holder_pid{0};
        struct HolderCleanup
        {
            std::atomic<long>& pid;
            ~HolderCleanup()
            {
                const long p = pid.load(std::memory_order_acquire);
                if (p > 0)
                {
                    ::kill(static_cast<pid_t>(p), SIGKILL);
                }
            }
        } const cleanup{holder_pid};

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/true);
        std::thread driver([&] {
            wait_for_paused_running_at_zero(controls);
            const long pidB = read_pid_file(peer_dir / "B.pid");
            holder_pid.store(read_pid_file(peer_dir / "B-stdout-holder.pid"), std::memory_order_release);
            write_file_atomic(peer_dir / "b.die7", "die\n");
            wait_pid_gone(pidB);
        });

        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        RunRequest rreq;
        rreq.intent.start_paused = true;
        rreq.host.stop_timeout_ms = scaled_timeout(300ms).count();
        RunLent lent;
        lent.controls = &controls;
        runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};

        const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
        driver.join();
        const std::string text = format_run_text(res.report);
        require(!res.report.ok() && res.report.result() == RunResult::Failed && res.report.exit_code() == 1 &&
                    res.report.errors() >= 1 && res.report.run->participants.at(0).reap_unconfirmed,
                "optional B with unconfirmed stdout/tree reaping MUST fail Run (never pass as warning-only):\n" +
                    text);
    }
#endif
}

void individual_initial_start_stop_reaping_and_ordinary_stdin(const fs::path& ecu, const fs::path& helper,
                                                              const fs::path& dir)
{
    // =========================================================================
    // Stop and reaping (stale connection_id, individual vs global Stop while start-paused,
    //              descendants, output EOF, --initial-inputs cleanup, ordinary stdin pipe preservation)
    // =========================================================================
    const fs::path peer_dir = dir / "stop_reap_b";
    const InvocationTracker tracker(dir / "invocations");
    const fs::path b_exe = copy_executable(ecu, peer_dir, "stop_reap_b");
    tracker.enable_in(peer_dir);
    write_file_atomic(peer_dir / "peer.yaml",
                      "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(b_exe) + "]\n");

    // Individual Stop while start-paused: stale connection_id rejected -> current connection_id succeeds!
    control::ConnectionId stale_conn_id = 999991;
    {
        fs::remove(peer_dir / "B.pid");
        write_file_atomic(peer_dir / "B.behaviour", "pid\nrange-variables\nchatter 2\n");
        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/true);
        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        std::mutex lines_mu;
        std::vector<std::string> lines;

        long pidB = 0;
        control::ConnectionId confirmed_conn = 0;
        std::thread driver([&] {
            wait_for_paused_running_at_zero(controls);
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "hub missing");
                h = hub;
            }
            const auto lv = wait_for_live_first_sample(*h, "B");
            confirmed_conn = lv.connection_id;
            pidB = read_pid_file(peer_dir / "B.pid");

            // Stale connection_id rejected with ConnectionMismatch; B stays alive & connected!
            const auto stale_out = stop_peer_and_wait(controls, "B", stale_conn_id, lv.incarnation);
            require(stale_out.completion == runner::PeerStopCompletion::Rejected &&
                        stale_out.decision.rejection == runner::PeerStopRejection::ConnectionMismatch,
                    "stale connection_id must reject with ConnectionMismatch");
            require(h->latest_of({"B"}).front().connected, "B disconnected after rejected stale stop");

            // Current connection_id succeeds!
            const auto ok_out = stop_peer_and_wait(controls, "B", lv.connection_id, lv.incarnation);
            require(ok_out.completion == runner::PeerStopCompletion::Stopped && !ok_out.forced &&
                        !ok_out.reap_unconfirmed,
                    "current connection_id individual stop failed: " + ok_out.detail);
            wait_pid_gone(pidB);

            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        sreq.initial_inputs = {control::Write{"u", std::int64_t{55}}};
        RunRequest rreq;
        rreq.intent.start_paused = true;
        RunLent lent;
        lent.controls = &controls;
        runner::RunObservers obs;
        obs.write_line = [&](std::string_view line) {
            const std::lock_guard lock(lines_mu);
            lines.emplace_back(line);
        };
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };

        const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
        driver.join();
        stale_conn_id = confirmed_conn;

        require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0,
                "individual stop while start-paused failed:\n" + format_run_text(res.report));
        require(res.report.run->participants.at(0).startup_connection_id == confirmed_conn &&
                    !res.report.run->participants.at(0).reap_unconfirmed,
                "individual stop startup_connection_id or reaping confirmation mismatch:\n" + format_run_text(res.report));
        const auto spawns = tracker.spawns_of("B");
        require(spawns.size() == 1 && !spawns[0].initial_inputs.empty() &&
                    !fs::exists(process::path_from_utf8(spawns[0].initial_inputs)),
                "individual stop --initial-inputs temp file not cleaned up");
        const bool saw_chatter_0 = std::any_of(lines.begin(), lines.end(), [](const std::string& l) {
            return l.find("[B] chatter 0.0") != std::string::npos;
        });
        const bool saw_chatter_1 = std::any_of(lines.begin(), lines.end(), [](const std::string& l) {
            return l.find("[B] chatter 0.1") != std::string::npos;
        });
        require(saw_chatter_0 && saw_chatter_1, "individual stop output lines before EOF were not delivered completely");
    }

    // Global Stop while start-paused (verified separately from individual Stop!), plus descendant
    //      reaping during global Stop (grandchild spawned at step 0 is reaped with left-processes warning).
    {
        tracker.clear();
        fs::remove(peer_dir / "B.pid");
        fs::remove(peer_dir / "B-grandchild.pid");
        write_file_atomic(peer_dir / "B.behaviour",
                          "pid\nrange-variables\nchatter 2\ngrandchild " + process::shown_path(helper) + "\n");

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/true);
        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        std::mutex lines_mu;
        std::vector<std::string> lines;

        long pidB = 0;
        long grandchild_pid = 0;
        std::thread driver([&] {
            wait_for_paused_running_at_zero(controls);
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "hub missing");
                h = hub;
            }
            const auto lv = wait_for_live_first_sample(*h, "B");
            // Previous Run's connection_id (if distinct) or wrong ID must not match; here we test
            // direct global Stop while start-paused WITHOUT individual Stop!
            (void)lv;
            pidB = read_pid_file(peer_dir / "B.pid");
            grandchild_pid = read_pid_file(peer_dir / "B-grandchild.pid");

            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        sreq.initial_inputs = {control::Write{"u", std::int64_t{88}}};
        RunRequest rreq;
        rreq.intent.start_paused = true;
        RunLent lent;
        lent.controls = &controls;
        runner::RunObservers obs;
        obs.write_line = [&](std::string_view line) {
            const std::lock_guard lock(lines_mu);
            lines.emplace_back(line);
        };
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };

        const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
        driver.join();
        wait_pid_gone(pidB);
        wait_pid_gone(grandchild_pid);

        const std::string text = format_run_text(res.report);
        require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0 &&
                    !res.report.run->participants.at(0).reap_unconfirmed,
                "global stop while start-paused must reap B and its grandchild:\n" + text);
        const auto spawns = tracker.spawns_of("B");
        require(spawns.size() == 1 && !spawns[0].initial_inputs.empty() &&
                    !fs::exists(process::path_from_utf8(spawns[0].initial_inputs)),
                "global stop --initial-inputs temp file not cleaned up after global stop");
        const bool saw_chatter_1 = std::any_of(lines.begin(), lines.end(), [](const std::string& l) {
            return l.find("[B] chatter 0.1") != std::string::npos;
        });
        require(saw_chatter_1, "global stop stdout lines not delivered before global stop");
    }

    // Ordinary stdin pipe EOF on non-managed ecu_main / Simulation remains completely unaffected!
    {
        const fs::path sub = dir / "ordinary_stdin_eof";
        fs::create_directories(sub);
        write_file_atomic(sub / "Plain.behaviour",
                          "pid\ngate-at-ms 10 step10.in step10.go\nmark-at-ms 30 step30.mark\n");

        auto registry = SilKit::Vendor::Vector::CreateSilKitRegistry(
            SilKit::Config::ParticipantConfigurationFromString(std::string(default_registry_configuration())));
        const std::string listened = registry->StartListening("silkit://127.0.0.1:0");

        SimulationControllerOptions copts;
        copts.registry_uri = listened;
        copts.required_participants = {"Plain"};
        copts.autonomous_participants = true;
        copts.stop_at = 40ms;
        TimeControlOptions tctrl;
        tctrl.step = 10ms;
        copts.time_control = tctrl;
        SimulationController controller(std::move(copts));

        process::ProcessOptions popts;
        popts.working_directory = sub;
        popts.input = true; // Ordinary stdin pipe WITHOUT VEHICLE_SIL_COOPERATIVE_STOP_STDIN=1!
        popts.on_line = [](process::Stream, std::string_view) {};
        process::Process child(
            ecu,
            {"--name", "Plain", "--registry-uri", listened, "--autonomous-batch-start", "--start-timeout-ms", "60000"},
            std::move(popts));

        controller.start(scaled_timeout(30s));
        wait_for_file_exists(sub / "step10.in");

        // Close ordinary stdin pipe while Plain is gated at 10 ms, then release gate: Plain must NOT
        // treat ordinary stdin EOF as cooperative stop, and must continue stepping cleanly to 30 ms & 40 ms!
        child.close_input();
        write_file_atomic(sub / "step10.go", "go\n");
        wait_for_file_exists(sub / "step30.mark");

        const auto end_state = controller.wait_until_finished(scaled_timeout(30s));
        require(end_state == SilKit::Services::Orchestration::ParticipantState::Shutdown,
                "ordinary stdin EOF controller did not reach clean Shutdown at stop_at=40ms");
        const auto exit_st = child.wait_for(scaled_timeout(30s));
        require(exit_st.has_value() && !exit_st->signal && exit_st->code == 0,
                "ordinary stdin EOF non-managed ecu_main with ordinary stdin EOF did not exit 0 at simulation end");
        require(child.finish_output(scaled_timeout(5s)), "ordinary stdin EOF child output did not reach clean EOF");
    }
}

} // namespace vehicle_sil::launch::test_individual_start
