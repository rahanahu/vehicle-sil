// SPDX-License-Identifier: MIT
#include "launch_individual_start_test.hpp"

#include "launch_control_test_support.hpp"
#include "test_timeout_scale.hpp"
#include "usecases/peer_start.hpp"

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/scenario/timeline.hpp"
#include "vehicle_sil/control/wire.hpp"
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
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <csignal>
#include <cstdint>
#include <cstdlib>
#include <exception>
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
#include <type_traits>
#include <utility>
#include <vector>

namespace vehicle_sil::launch::test_individual_start {

namespace {

using namespace std::chrono_literals;
using vehicle_sil::test::scaled_timeout;
namespace fs = std::filesystem;

using test_control_support::require;
using test_control_support::wait_pid_gone;
using test_control_support::yaml_quote;
#ifndef _WIN32
using test_control_support::process_alive_posix;
#endif

std::string filename_utf8(const fs::path& path)
{
    return process::utf8_from_path(path.filename());
}

void replace_path_atomic(const fs::path& tmp, const fs::path& dst)
{
#ifdef _WIN32
    if (::MoveFileExW(tmp.c_str(), dst.c_str(), MOVEFILE_REPLACE_EXISTING))
    {
        return;
    }
    const DWORD err = ::GetLastError();
    if (err == ERROR_ACCESS_DENIED || err == ERROR_SHARING_VIOLATION)
    {
        static std::atomic<std::uint64_t> disp_seq{0};
        fs::path displaced = dst;
        displaced += ".displaced." + std::to_string(++disp_seq) + ".tmp";
        if (::MoveFileExW(dst.c_str(), displaced.c_str(), MOVEFILE_REPLACE_EXISTING))
        {
            if (::MoveFileExW(tmp.c_str(), dst.c_str(), MOVEFILE_REPLACE_EXISTING))
            {
                (void)::DeleteFileW(displaced.c_str());
                return;
            }
            const DWORD err2 = ::GetLastError();
            (void)::MoveFileExW(displaced.c_str(), dst.c_str(), MOVEFILE_REPLACE_EXISTING);
            throw std::runtime_error("MoveFileExW failed after displacing " + process::utf8_from_path(dst) +
                                     " (Win32 error " + std::to_string(err2) + ")");
        }
    }
    throw std::runtime_error("MoveFileExW failed for " + process::utf8_from_path(dst) +
                             " (Win32 error " + std::to_string(err) + ")");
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
    static std::atomic<std::uint64_t> copy_seq{0};
    fs::create_directories(dst_dir);
    fs::path dst = dst_dir / process::path_from_utf8(stem);
    dst += src.extension();
    fs::path tmp = dst;
    tmp += ".copy." + std::to_string(++copy_seq) + ".tmp";
    fs::copy_file(src, tmp, fs::copy_options::overwrite_existing);
#ifndef _WIN32
    fs::permissions(tmp, fs::perms::owner_all);
#endif
    replace_path_atomic(tmp, dst);
#ifdef _WIN32
    std::error_code dir_ec;
    const fs::path src_dir = src.parent_path();
    if (!src_dir.empty())
    {
        for (const fs::directory_entry& entry : fs::directory_iterator(src_dir, dir_ec))
        {
            if (dir_ec)
            {
                break;
            }
            std::error_code file_ec;
            if (!entry.is_regular_file(file_ec) || file_ec)
            {
                continue;
            }
            std::string ext = process::utf8_from_path(entry.path().extension());
            std::transform(ext.begin(), ext.end(), ext.begin(),
                           [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
            if (ext != ".dll")
            {
                continue;
            }
            const fs::path dll_dst = dst_dir / entry.path().filename();
            if (fs::exists(dll_dst, file_ec) && !file_ec)
            {
                continue;
            }
            std::error_code link_ec;
            fs::create_hard_link(entry.path(), dll_dst, link_ec);
            if (link_ec)
            {
                fs::copy_file(entry.path(), dll_dst, fs::copy_options::overwrite_existing);
            }
        }
    }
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

    InvocationRecord wait_for_spawn(std::string_view name, std::size_t min_count = 1,
                                    const std::atomic<bool>* stop_waiting = nullptr) const
    {
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
        while (std::chrono::steady_clock::now() < deadline)
        {
            const auto s = spawns_of(name);
            if (s.size() >= min_count)
            {
                return s.back();
            }
            if (stop_waiting != nullptr && stop_waiting->load(std::memory_order_acquire))
            {
                throw std::runtime_error("run ended before spawn invocation record of '" + std::string(name) + "'");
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
                    return closed_;
                }) ||
                closed_)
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
                std::string dump;
                for (const std::string& l : lines_)
                {
                    dump += l + "\n";
                }
                throw std::runtime_error("EventCapture stopped/timed out waiting for pattern; captured:\n" + dump);
            }
        }
    }

    void close() noexcept
    {
        {
            const std::lock_guard lock(mutex_);
            closed_ = true;
        }
        cv_.notify_all();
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
    bool closed_ = false;
};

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
    std::optional<std::chrono::steady_clock::time_point> echild_deadline;
    while (true)
    {
        // Use waitid(..., WNOWAIT) rather than /proc/<pid>/stat + /proc/<pid>/task: during a
        // multithreaded exit_group(), Linux can expose state 'Z' and <= 1 task before
        // delay_group_leader() clears, while ::waitpid(pid, ..., WNOHANG) still returns 0.
        // waitid(WEXITED | WNOHANG | WNOWAIT) succeeds only once Process::poll() is guaranteed
        // to reap the child immediately, without consuming the zombie.
        siginfo_t info{};
        const int rc = ::waitid(P_PID, static_cast<id_t>(pid), &info, WEXITED | WNOHANG | WNOWAIT);
        if (rc == 0)
        {
            if (info.si_pid == static_cast<pid_t>(pid))
            {
                return;
            }
            echild_deadline.reset();
        }
        else if (errno == EINTR)
        {
            continue;
        }
        else if (errno == ECHILD)
        {
            if (!process_alive_posix(pid))
            {
                return;
            }
            // Concurrent ::waitpid() by Runner can transition the child to EXIT_DEAD (waitid ->
            // ECHILD) briefly before release_task() unhashes its PID (kill(pid, 0) -> ESRCH).
            // Retry briefly before rejecting an alive non-child PID.
            const auto now = std::chrono::steady_clock::now();
            if (!echild_deadline)
            {
                echild_deadline = std::min(deadline, now + scaled_timeout(500ms));
            }
            if (now >= *echild_deadline)
            {
                throw std::runtime_error("waitid(P_PID, " + std::to_string(pid) +
                                         ") returned ECHILD while process is still alive");
            }
        }
        else
        {
            throw std::runtime_error("waitid(P_PID, " + std::to_string(pid) +
                                     ") failed: errno=" + std::to_string(errno));
        }
        if (std::chrono::steady_clock::now() >= deadline)
        {
            throw std::runtime_error("process " + std::to_string(pid) + " did not exit before timeout");
        }
        std::this_thread::sleep_for(5ms);
    }
#endif
}

long read_pid_file(const fs::path& path, const std::atomic<bool>* stop_waiting = nullptr)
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
        if (stop_waiting != nullptr && stop_waiting->load(std::memory_order_acquire))
        {
            throw std::runtime_error("run ended before PID file " + process::utf8_from_path(path));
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

std::size_t count_regular_files_in(const fs::path& dir)
{
    std::error_code ec;
    if (!fs::exists(dir, ec) || ec)
    {
        return 0;
    }
    std::size_t n = 0;
    for (const fs::directory_entry& entry : fs::directory_iterator(dir, ec))
    {
        if (!ec && entry.is_regular_file(ec) && !ec)
        {
            ++n;
        }
    }
    return n;
}

class ScopedCurrentPath
{
public:
    explicit ScopedCurrentPath(const fs::path& target) : saved_(fs::current_path())
    {
        fs::current_path(target);
    }
    ScopedCurrentPath(const ScopedCurrentPath&) = delete;
    ScopedCurrentPath& operator=(const ScopedCurrentPath&) = delete;
    ~ScopedCurrentPath() noexcept
    {
        std::error_code ec;
        fs::current_path(saved_, ec);
    }

private:
    fs::path saved_;
};

class ScopedTempDirEnv
{
public:
    explicit ScopedTempDirEnv(const std::string& utf8_value)
    {
#ifdef _WIN32
        save_var(L"TMP", saved_tmp_);
        save_var(L"TEMP", saved_temp_);
        save_var(L"TMPDIR", saved_tmpdir_);
        const std::wstring wide = process::path_from_utf8(utf8_value).wstring();
        set_var(L"TMP", wide);
        set_var(L"TEMP", wide);
        set_var(L"TMPDIR", wide);
#else
        if (const char* v = std::getenv("TMPDIR"); v != nullptr)
        {
            saved_tmpdir_ = std::string(v);
        }
        ::setenv("TMPDIR", utf8_value.c_str(), 1);
#endif
    }
    ScopedTempDirEnv(const ScopedTempDirEnv&) = delete;
    ScopedTempDirEnv& operator=(const ScopedTempDirEnv&) = delete;
    ~ScopedTempDirEnv() noexcept
    {
#ifdef _WIN32
        restore_var(L"TMP", saved_tmp_);
        restore_var(L"TEMP", saved_temp_);
        restore_var(L"TMPDIR", saved_tmpdir_);
#else
        if (saved_tmpdir_.has_value())
        {
            ::setenv("TMPDIR", saved_tmpdir_->c_str(), 1);
        }
        else
        {
            ::unsetenv("TMPDIR");
        }
#endif
    }

private:
#ifdef _WIN32
    static void save_var(const wchar_t* name, std::optional<std::wstring>& slot)
    {
        const DWORD needed = ::GetEnvironmentVariableW(name, nullptr, 0);
        if (needed == 0 && ::GetLastError() == ERROR_ENVVAR_NOT_FOUND)
        {
            slot.reset();
            return;
        }
        std::wstring buf(needed, L'\0');
        const DWORD len = ::GetEnvironmentVariableW(name, buf.data(), needed);
        buf.resize(len);
        slot = std::move(buf);
    }
    static void set_var(const wchar_t* name, const std::wstring& val) noexcept
    {
        (void)::_wputenv_s(name, val.c_str());
        (void)::SetEnvironmentVariableW(name, val.c_str());
    }
    static void restore_var(const wchar_t* name, const std::optional<std::wstring>& saved) noexcept
    {
        if (saved.has_value())
        {
            (void)::_wputenv_s(name, saved->c_str());
            (void)::SetEnvironmentVariableW(name, saved->c_str());
        }
        else
        {
            (void)::_wputenv_s(name, L"");
            (void)::SetEnvironmentVariableW(name, nullptr);
        }
    }
    std::optional<std::wstring> saved_tmp_;
    std::optional<std::wstring> saved_temp_;
    std::optional<std::wstring> saved_tmpdir_;
#else
    std::optional<std::string> saved_tmpdir_;
#endif
};

#ifndef _WIN32
class ScopedDirPermissions
{
public:
    ScopedDirPermissions(fs::path dir, fs::perms perms) : dir_(std::move(dir))
    {
        fs::permissions(dir_, perms);
    }
    ScopedDirPermissions(const ScopedDirPermissions&) = delete;
    ScopedDirPermissions& operator=(const ScopedDirPermissions&) = delete;
    void restore() noexcept
    {
        if (!restored_)
        {
            std::error_code ec;
            fs::permissions(dir_, fs::perms::owner_all, ec);
            restored_ = true;
        }
    }
    ~ScopedDirPermissions() noexcept
    {
        restore();
    }

private:
    fs::path dir_;
    bool restored_ = false;
};
#endif

#ifdef _WIN32
class ScopedWindowsShareLock
{
public:
    explicit ScopedWindowsShareLock(const fs::path& path)
      : handle_(::CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
                              FILE_ATTRIBUTE_NORMAL, nullptr))
    {
        require(handle_ != INVALID_HANDLE_VALUE && handle_ != nullptr,
                "CreateFileW share lock failed for " + process::utf8_from_path(path) + " (Win32 error " +
                    std::to_string(::GetLastError()) + ")");
    }
    ScopedWindowsShareLock(const ScopedWindowsShareLock&) = delete;
    ScopedWindowsShareLock& operator=(const ScopedWindowsShareLock&) = delete;
    void close() noexcept
    {
        if (handle_ != INVALID_HANDLE_VALUE && handle_ != nullptr)
        {
            (void)::CloseHandle(handle_);
            handle_ = INVALID_HANDLE_VALUE;
        }
    }
    ~ScopedWindowsShareLock() noexcept
    {
        close();
    }

private:
    HANDLE handle_ = INVALID_HANDLE_VALUE;
};
#endif

class TestThread
{
    struct State
    {
        explicit State(std::function<void()> abort_fn) : on_abort(std::move(abort_fn)) {}

        void run_abort() noexcept
        {
            if (on_abort && !aborted.exchange(true, std::memory_order_acq_rel))
            {
                try
                {
                    on_abort();
                }
                catch (...)
                {
                }
            }
        }

        std::function<void()> on_abort{};
        std::mutex err_mu{};
        std::exception_ptr error{};
        std::atomic<bool> aborted{false};
    };

public:
    TestThread() = default;

    template <class Fn, std::enable_if_t<!std::is_same_v<std::remove_cvref_t<Fn>, TestThread>, int> = 0>
    explicit TestThread(Fn&& fn, std::function<void()> on_abort = {})
      : state_(std::make_shared<State>(std::move(on_abort))),
        thread_([state = state_, body = std::forward<Fn>(fn)]() mutable {
            try
            {
                body();
            }
            catch (...)
            {
                {
                    const std::lock_guard lock(state->err_mu);
                    state->error = std::current_exception();
                }
                state->run_abort();
            }
        })
    {
    }

    TestThread(const TestThread&) = delete;
    TestThread& operator=(const TestThread&) = delete;

    TestThread(TestThread&& other) noexcept : state_(std::move(other.state_)), thread_(std::move(other.thread_)) {}

    TestThread& operator=(TestThread&& other) noexcept
    {
        if (this != &other)
        {
            cleanup();
            state_ = std::move(other.state_);
            thread_ = std::move(other.thread_);
        }
        return *this;
    }

    ~TestThread() noexcept
    {
        cleanup();
    }

    void join(std::string_view context_on_error = {})
    {
        if (thread_.joinable())
        {
            thread_.join();
        }
        std::exception_ptr ep;
        if (state_ != nullptr)
        {
            const std::lock_guard lock(state_->err_mu);
            ep = std::exchange(state_->error, nullptr);
        }
        if (ep)
        {
            if (context_on_error.empty())
            {
                std::rethrow_exception(ep);
            }
            try
            {
                std::rethrow_exception(ep);
            }
            catch (const std::exception& e)
            {
                throw std::runtime_error(std::string(e.what()) + "\n" + std::string(context_on_error));
            }
        }
    }

private:
    void cleanup() noexcept
    {
        if (thread_.joinable())
        {
            if (state_ != nullptr)
            {
                state_->run_abort();
            }
            try
            {
                thread_.join();
            }
            catch (...)
            {
            }
        }
    }

    std::shared_ptr<State> state_{};
    std::thread thread_{};
};

class StubControlEndpoint final : public ControlEndpoint
{
public:
    ~StubControlEndpoint() noexcept override
    {
        close();
    }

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
        {
            const std::lock_guard lock(mu_);
            ended_ = true;
            closed_ = true;
        }
        cv_.notify_all();
    }

    void close() noexcept
    {
        {
            const std::lock_guard lock(mu_);
            closed_ = true;
        }
        cv_.notify_all();
    }

    std::shared_ptr<control::Hub> wait_hub()
    {
        std::unique_lock lock(mu_);
        require(cv_.wait_for(lock, scaled_timeout(30s), [&] { return hub_ != nullptr || closed_; }) && hub_ != nullptr,
                "StubControlEndpoint::start was not called");
        return hub_;
    }

private:
    std::mutex mu_;
    std::condition_variable cv_;
    std::shared_ptr<control::Hub> hub_;
    bool ended_ = false;
    bool closed_ = false;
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

        // Pre-start hold (--start-paused with a control endpoint):
        //   (a) Separate Resume (to stop_at_ms=50), Step(10ms), and run_until(0) releases from hold:
        //       verify live OS PID from participant_started while holding, 0 steps/0 samples before
        //       release, exact (t=0, seq=1) initial sample (not just latest_of after progression)
        //       with u=42 and u_writes=1, and repeatable ordinary post-start writes.
        for (const int release_mode : {0, 1, 2}) // 0=Resume, 1=Step(10ms), 2=run_until(0)
        {
            const std::string mode_label =
                release_mode == 0 ? "pre-start hold Resume"
                                  : (release_mode == 1 ? "pre-start hold Step" : "pre-start hold run_until(0)");
            fs::remove(peer_dir / "B.pid");
            tracker.clear();

            StubControlEndpoint endpoint;
            std::mutex pid_mu;
            std::condition_variable pid_cv;
            long started_pid_b = 0;
            bool holding_notified = false;
            struct PidCaptureSink final : RunEventSink
            {
                std::mutex& mu;
                std::condition_variable& cv;
                long& pid_slot;
                bool& holding_slot;
                std::atomic<bool> saw_running{false};
                PidCaptureSink(std::mutex& m, std::condition_variable& c, long& p, bool& h)
                  : mu(m), cv(c), pid_slot(p), holding_slot(h)
                {
                }
                void phase(runner::Phase p) override
                {
                    if (p == runner::Phase::Running)
                    {
                        {
                            const std::lock_guard lock(mu);
                            saw_running.store(true, std::memory_order_release);
                        }
                        cv.notify_all();
                    }
                }
                void check(const Checked&) override {}
                void command(const runner::Command&, std::string_view) override {}
                void state(const runner::RunState& st) override
                {
                    if (st.holding)
                    {
                        {
                            const std::lock_guard lock(mu);
                            holding_slot = true;
                        }
                        cv.notify_all();
                    }
                }
                void registry(const std::string&) override {}
                void control_server(const std::string&, bool, bool) override {}
                void participant(const std::string&, runner::ParticipantState) override {}
                void participant_not_started(const std::string&, const std::string&) override {}
                void participant_failed(const std::string&, std::string_view, const std::string&) override {}
                void participant_started(const std::string& name, long pid, const std::vector<std::string>&,
                                         const std::string&) override
                {
                    if (name == "B")
                    {
                        {
                            const std::lock_guard lock(mu);
                            pid_slot = pid;
                        }
                        cv.notify_all();
                    }
                }
                void participant_ended(const std::string&, const process::ExitStatus&) override {}
                void participant_manual(const std::string&, const std::vector<std::string>&, const std::string&,
                                        const std::string&, const std::vector<std::pair<std::string, std::string>>&) override {}
                void control_link(const std::string&, std::string_view, std::optional<std::size_t>, std::optional<int>) override {}
                void scenario_step(const scenario::ScenarioStepRun&) override {}
                void log(const std::string&, const std::string&) override {}
                void can_status(std::string_view, const std::vector<std::string>&) override {}
                void can_batch(const std::vector<std::string>&, std::span<const runner::CapturedCanFrame>) override {}
                void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>&,
                                 const std::vector<std::pair<std::string, std::uint64_t>>&) override {}
                void outside(const std::string&, std::uint64_t, std::uint64_t) override {}
                void finding(const std::string&, const config::Finding&) override {}
                void time(const runner::TimeEvent&) override {}
                [[nodiscard]] std::size_t waiting_events() const override { return 0; }
            } pid_sink{pid_mu, pid_cv, started_pid_b, holding_notified};

            runner::StopRequests stops;
            runner::RunControls::Observers cobs;
            cobs.on_phase = [&](runner::Phase p) { pid_sink.phase(p); };
            cobs.on_state = [&](const runner::RunState& st) { pid_sink.state(st); };
            cobs.on_command = [&](const runner::Command& c, std::string_view src) { pid_sink.command(c, src); };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
            controls.set_control_server(true);

            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};

            RunRequest rreq;
            rreq.intent.start_paused = true;
            if (release_mode == 0)
            {
                rreq.intent.stop_at_ms = 50;
            }

            std::shared_ptr<control::Hub> kept_hub;
            const auto stop_run = [&] {
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
            };
            TestThread driver([&] {
                kept_hub = endpoint.wait_hub();
                {
                    std::unique_lock lock(pid_mu);
                    require(pid_cv.wait_for(lock, scaled_timeout(30s),
                                            [&] { return holding_notified && started_pid_b > 0; }),
                            mode_label + ": timed out waiting for holding and participant_started PID");
                }
                require(controls.state().holding, mode_label + ": expected RunState::holding == true");
#ifndef _WIN32
                require(process_alive_posix(started_pid_b),
                        mode_label + ": target OS process must be alive while holding");
#endif
                // While held before step 0, B must NOT have executed step 0 or emitted any live sample.
                std::error_code ec;
                require(!fs::exists(peer_dir / "B.pid", ec), mode_label + ": B.pid written before hold release");
                const auto pre_latest = kept_hub->latest_of({"B"});
                require(pre_latest.empty() || pre_latest.front().snapshot == nullptr,
                        mode_label + ": live sample emitted before hold release");

                if (release_mode == 0)
                {
                    require(controls.time().apply(runner::Command::make("resume"), "api").accepted,
                            mode_label + ": resume accepted");
                }
                else if (release_mode == 1)
                {
                    auto step_cmd = runner::Command::make("step");
                    step_cmd.ms = 10;
                    require(controls.time().apply(step_cmd, "api").accepted, mode_label + ": step(10ms) accepted");
                    require(controls.time().wait_paused(scaled_timeout(30s)) == std::optional<SimTime>(SimTime{} + 10ms),
                            mode_label + ": did not pause at 10ms");
                    // Ordinary post-start writes remain repeatable.
                    control::OperationRequest ord;
                    ord.writes.push_back({"B", "u", control::Value{std::int64_t{43}}});
                    const std::uint64_t wseq = kept_hub->write(std::move(ord));
                    const auto wq = kept_hub->wait_queued(wseq, scaled_timeout(20s));
                    require(wq.has_value() && !wq->targets.empty() &&
                                wq->targets[0].status == control::TargetStatus::Queued,
                            mode_label + ": post-start write not queued");
                    require(controls.time().apply(step_cmd, "api").accepted, mode_label + ": second step accepted");
                    const SimTime target_t = SimTime{} + 20ms;
                    require(controls.time().wait_paused(scaled_timeout(30s)) == std::optional<SimTime>(target_t),
                            mode_label + ": did not pause at 20ms");
                    // Wait for the agent's control snapshot at 20ms to reach the Hub.
                    control::SubscriptionOptions sopt;
                    sopt.peers = {"B"};
                    sopt.events = false;
                    sopt.operations = false;
                    auto sub_b = kept_hub->subscribe(sopt);
                    std::shared_ptr<const control::Snapshot> latest = kept_hub->latest("B");
                    const auto snap_dl = std::chrono::steady_clock::now() + scaled_timeout(20s);
                    while ((latest == nullptr || latest->time < target_t) &&
                           std::chrono::steady_clock::now() < snap_dl)
                    {
                        static_cast<void>(sub_b->poll(0, 100ms));
                        latest = kept_hub->latest("B");
                    }
                    sub_b->close();
                    require(latest != nullptr && latest->time >= target_t &&
                                sample_int_of(*kept_hub, "B", *latest, "u") == 43 &&
                                sample_int_of(*kept_hub, "B", *latest, "u_writes") == 2,
                            mode_label + ": post-start ordinary write expected u=43, u_writes=2 at 20ms (got time_ns=" +
                                (latest ? std::to_string(to_ns(latest->time)) : std::string("null")) +
                                ", u=" + (latest ? std::to_string(sample_int_of(*kept_hub, "B", *latest, "u")) : std::string("?")) +
                                ", u_writes=" + (latest ? std::to_string(sample_int_of(*kept_hub, "B", *latest, "u_writes")) : std::string("?")) + ")");
                    stop_run();
                }
                else
                {
                    auto until0 = runner::Command::make("run_until");
                    until0.at_ms = 0;
                    require(controls.time().apply(until0, "api").accepted, mode_label + ": run_until(0) accepted");
                    require(controls.time().wait_paused(scaled_timeout(30s)) == std::optional<SimTime>(SimTime{}),
                            mode_label + ": did not pause at 0ms");
                    const auto lv = wait_for_live_first_sample(*kept_hub, "B");
                    require(to_ns(lv.snapshot->time) == 0 && lv.snapshot->sequence == 1,
                            mode_label + ": expected exact (0 ns, seq 1) sample");
                    require(sample_int_of(*kept_hub, "B", *lv.snapshot, "u") == 42 &&
                                sample_int_of(*kept_hub, "B", *lv.snapshot, "u_writes") == 1 &&
                                sample_int_of(*kept_hub, "B", *lv.snapshot, "step_count") == 1,
                            mode_label + ": expected u=42, u_writes=1, step_count=1 at t=0");
                    {
                        std::unique_lock lock(pid_mu);
                        require(pid_cv.wait_for(lock, scaled_timeout(30s),
                                                [&] { return pid_sink.saw_running.load(std::memory_order_acquire); }),
                                mode_label + ": timed out waiting for Phase::Running startup commit");
                    }
                    stop_run();
                }
            }, stop_run);

            RunLent lent;
            lent.controls = &controls;
            lent.events = &pid_sink;
            lent.control_endpoint = &endpoint;
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            const detail::IndividualInitialRunResult res =
                detail::run_initial_individual_peer(sreq, rreq, obs, lent);
            endpoint.close();
            driver.join(format_run_text(res.report));
            wait_pid_gone(started_pid_b);

            require(res.preparation.ready(), mode_label + ": preparation not ready");
            if (release_mode == 0)
            {
                require(res.report.result() == RunResult::Passed && res.report.exit_code() == 0,
                        mode_label + ": expected clean Passed(0):\n" + format_run_text(res.report));
                require(kept_hub != nullptr && kept_hub->latest("B") != nullptr &&
                            kept_hub->latest("B")->sequence > 1,
                        mode_label + ": Resume should advance past seq 1");
            }
            else
            {
                require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0,
                        mode_label + ": expected clean Stopped(0):\n" + format_run_text(res.report));
            }
            require(res.report.run.has_value() && res.report.run->participants.size() == 1,
                    mode_label + ": missing ParticipantRun");
            const runner::ParticipantRun& prun = res.report.run->participants[0];
            require(prun.startup_connection_id != 0 && prun.initial_sample.has_value() &&
                        to_ns(prun.initial_sample->time) == 0 && prun.initial_sample->sequence == 1,
                    mode_label + ": ParticipantRun::initial_sample must be exact (0 ns, seq 1)");
            require(sample_int_of(*kept_hub, "B", *prun.initial_sample, "u") == 42 &&
                        sample_int_of(*kept_hub, "B", *prun.initial_sample, "u_writes") == 1 &&
                        sample_int_of(*kept_hub, "B", *prun.initial_sample, "first_step_ms") == 0 &&
                        sample_int_of(*kept_hub, "B", *prun.initial_sample, "step_count") == 1,
                    mode_label + ": exact (0 ns, seq 1) sample must have u=42, u_writes=1, first_step_ms=0, step_count=1");
            const auto spawns = tracker.spawns_of("B");
            require(spawns.size() == 1 && !spawns[0].initial_inputs.empty() &&
                        !fs::exists(process::path_from_utf8(spawns[0].initial_inputs)),
                    mode_label + ": --initial-inputs passed once and cleaned up");
        }

        //   (b) Global Stop while holding on individual initial start (operator stop -> Stopped(0)
        //       and SIGINT -> Interrupted(130)): 0 steps, 0 samples, Phase::Running never entered,
        //       startup_connection_id == 0, child PID reaped, --initial-inputs temp file removed.
        for (const bool as_signal : {false, true})
        {
            const std::string mode_label = as_signal ? "pre-start hold SIGINT" : "pre-start hold operator Stop";
            fs::remove(peer_dir / "B.pid");
            tracker.clear();

            StubControlEndpoint endpoint;
            std::atomic<bool> saw_running{false};
            runner::StopRequests stops;
            runner::RunControls::Observers cobs;
            cobs.on_phase = [&](runner::Phase p) {
                if (p == runner::Phase::Running)
                {
                    saw_running.store(true, std::memory_order_release);
                }
            };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
            controls.set_control_server(true);

            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
            RunRequest rreq;
            rreq.intent.start_paused = true;

            const auto stop_run = [&] {
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
            };
            TestThread driver([&] {
                const auto hub = endpoint.wait_hub();
                const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
                while (std::chrono::steady_clock::now() < deadline && !controls.state().holding)
                {
                    std::this_thread::sleep_for(5ms);
                }
                require(controls.state().holding, mode_label + ": expected holding == true");
                std::error_code ec;
                require(!fs::exists(peer_dir / "B.pid", ec), mode_label + ": B.pid exists before stop");
                if (as_signal)
                {
                    stops.request(SIGINT);
                    controls.publish();
                }
                else
                {
                    require(controls.time().apply(runner::Command::make("stop"), "control_server", [&] {
                        stops.request(runner::stop_source::kStopCommand);
                    }).accepted, mode_label + ": stop command refused");
                }
            }, stop_run);

            RunLent lent;
            lent.controls = &controls;
            lent.control_endpoint = &endpoint;
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            if (as_signal)
            {
                obs.interrupt_name = [] { return std::string("SIGINT"); };
            }
            const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
            endpoint.close();
            driver.join(format_run_text(res.report));

            const auto spawns = tracker.spawns_of("B");
            require(spawns.size() == 1, mode_label + ": expected 1 spawn");
            wait_pid_gone(spawns[0].pid);
            require(!fs::exists(process::path_from_utf8(spawns[0].initial_inputs)),
                    mode_label + ": --initial-inputs temp file not cleaned up");
            require(!saw_running.load(std::memory_order_acquire),
                    mode_label + ": Phase::Running must never open");
            std::error_code ec;
            require(!fs::exists(peer_dir / "B.pid", ec), mode_label + ": step 0 ran despite Stop while holding");
            require(res.report.run.has_value() &&
                        res.report.run->end.simulation == runner::SimulationEnd::NotStarted &&
                        res.report.run->participants.at(0).startup_connection_id == 0 &&
                        res.report.run->participants.at(0).observed_samples == 0,
                    mode_label + ": expected NotStarted, conn_id=0, observed_samples=0:\n" +
                        format_run_text(res.report));
            if (as_signal)
            {
                require(res.report.result() == RunResult::Interrupted &&
                            res.report.exit_code() == kExitInterrupted,
                        mode_label + ": expected Interrupted(130):\n" + format_run_text(res.report));
            }
            else
            {
                require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0,
                        mode_label + ": expected Stopped(0):\n" + format_run_text(res.report));
            }
        }

        //   (c) Invalid initial input with start_paused + control endpoint: rejected before spawn.
        {
            tracker.clear();
            StubControlEndpoint endpoint;
            runner::StopRequests stops;
            runner::RunControls controls(stops, /*start_paused=*/true);
            controls.set_control_server(true);
            detail::IndividualStartRequest bad_sreq;
            bad_sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            bad_sreq.initial_inputs = {control::Write{"cap", std::int64_t{999}}}; // out of [0, 100]
            RunRequest rreq;
            rreq.intent.start_paused = true;
            RunLent lent;
            lent.controls = &controls;
            lent.control_endpoint = &endpoint;
            const auto bad_res = detail::run_initial_individual_peer(bad_sreq, rreq, {}, lent);
            endpoint.close();
            require(bad_res.preparation.status == config::detail::IndividualStartStatus::Rejected &&
                        bad_res.report.result() == RunResult::CheckFailed &&
                        tracker.count("B", "spawn") == 0,
                    "invalid initial input under pre-start hold must reject with 0 spawns:\n" +
                        format_run_text(bad_res.report));
        }

        //   (d) Child exit during pre-start hold followed by Stop: preserves Failed(1) + ended-before-start.
        {
            const fs::path hold_die = peer_dir / "hold_die.go";
            fs::remove(hold_die);
            fs::remove(peer_dir / "B.pid");
            tracker.clear();
            write_file_atomic(peer_dir / "B.behaviour",
                              "pid\nrange-variables\nstep-variables\nexit-on-file-before-start hold_die.go 7\n");
            StubControlEndpoint endpoint;
            std::atomic<bool> saw_running{false};
            runner::StopRequests stops;
            runner::RunControls::Observers cobs;
            cobs.on_phase = [&](runner::Phase p) {
                if (p == runner::Phase::Running)
                {
                    saw_running.store(true, std::memory_order_release);
                }
            };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
            controls.set_control_server(true);

            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
            RunRequest rreq;
            rreq.intent.start_paused = true;

            const auto stop_run = [&] {
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
            };
            TestThread driver([&] {
                const auto hub = endpoint.wait_hub();
                const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
                while (std::chrono::steady_clock::now() < deadline && !controls.state().holding)
                {
                    std::this_thread::sleep_for(5ms);
                }
                require(controls.state().holding, "hold exit+Stop: expected holding == true");
                write_file_atomic(hold_die, "die\n");
                while (std::chrono::steady_clock::now() < deadline)
                {
                    const auto lv = hub->latest_of({"B"});
                    if (lv.empty() || !lv.front().connected)
                    {
                        break;
                    }
                    std::this_thread::sleep_for(5ms);
                }
                stop_run();
            }, stop_run);

            RunLent lent;
            lent.controls = &controls;
            lent.control_endpoint = &endpoint;
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
            endpoint.close();
            driver.join(format_run_text(res.report));
            const auto spawns = tracker.spawns_of("B");
            require(spawns.size() == 1, "hold exit+Stop: expected 1 spawn");
            wait_pid_gone(spawns[0].pid);
            require(!saw_running.load(std::memory_order_acquire),
                    "hold exit+Stop: Phase::Running must never open");
            require(res.report.result() == RunResult::Failed && res.report.exit_code() == 1 &&
                        res.report.run.has_value() && res.report.run->end.failed_participant == "B" &&
                        res.report.run->end.interrupted_by.empty() &&
                        res.report.run->participants.at(0).observed_samples == 0 &&
                        has_finding_code(res.report.findings, "ended-before-start", config::Severity::Error),
                    "hold exit+Stop must preserve Failed(1) and ended-before-start:\n" +
                        format_run_text(res.report));
            write_file_atomic(peer_dir / "B.behaviour", "pid\nrange-variables\nstep-variables\n");
            fs::remove(hold_die);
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
            bool run_ended = false;
            TestThread driver([&] {
                {
                    std::unique_lock lock(state_mu);
                    require(state_cv.wait_for(lock, scaled_timeout(30s),
                                              [&] { return settled_zero_state.has_value() || run_ended; }) &&
                                settled_zero_state.has_value(),
                            "standalone start_paused: on_state did not publish settled 0 ms paused Running without events");
                }
                wait_for_paused_running_at_zero(controls);
                std::shared_ptr<control::Hub> h;
                {
                    std::unique_lock lock(hub_mu);
                    require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr || run_ended; }) &&
                                hub != nullptr,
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
            }, [&] {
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
            {
                const std::lock_guard lock(state_mu);
                const std::lock_guard hlock(hub_mu);
                run_ended = true;
            }
            state_cv.notify_all();
            hub_cv.notify_all();
            driver.join(format_run_text(res.report));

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
        // Records are sorted by filename (PID first), which need not follow launch order.
        tracker.clear();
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

            require(tracker.count("B", "describe") == 1 && tracker.count("B", "spawn") == 1,
                    "standalone omitted inputs: expected describe=1, spawn=1");
            const auto spawns = tracker.spawns_of("B");
            require(spawns.size() == 1 && spawns[0].initial_inputs.empty(),
                    "standalone omitted inputs: --initial-inputs must not be passed when omitted");
            wait_pid_gone(spawns[0].pid);
        }

        // Real child executable advertising autonomous-batch-start without control offer (--no-control)
        // or with incompatible wire_version / non-silkit transport: rejected during preparation with
        // describe == 1, spawn == 0 even when initial_inputs is omitted and allow_scenarios == false,
        // followed immediately by a succeeding normal start with initial_inputs omitted (u=0, u_writes=0)
        // and unchanged batch run_file behavior on non-control batch ECUs.
        {
            const fs::path nc_dir = sub / "no_control_and_bad_wire";
            const InvocationTracker nc_tracker(sub / "nc_invocations");
            const fs::path nc_exe = copy_executable(ecu, nc_dir, "nc_ecu");
            nc_tracker.enable_in(nc_dir);
            write_file_atomic(nc_dir / "B.behaviour", "pid\nrange-variables\nstep-variables\n");

            // (a) Real ecu_main --no-control (describes autonomous-batch-start with control: null).
            write_file_atomic(nc_dir / "peer.yaml",
                              "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(nc_exe) +
                                  ", --no-control]\n");
            {
                detail::IndividualStartRequest sreq;
                sreq.unregistered_peer_path = process::utf8_from_path(nc_dir / "peer.yaml");
                RunRequest rreq;
                rreq.intent.allow_scenarios = false;
                rreq.intent.stop_at_ms = 10;
                const auto rej = detail::run_initial_individual_peer(sreq, rreq);
                require(rej.preparation.status == config::detail::IndividualStartStatus::Rejected &&
                            has_finding_code(rej.preparation.findings, "control-link-unsupported",
                                             config::Severity::Error) &&
                            rej.report.result() == RunResult::CheckFailed && rej.report.exit_code() == 1,
                        "real --no-control ECU must be rejected on individual start:\n" +
                            format_run_text(rej.report));
                require(nc_tracker.count("B", "describe") == 1 && nc_tracker.count("B", "spawn") == 0,
                        "real --no-control ECU expected describe=1, spawn=0");
            }

            // (b) Real child executable advertising autonomous-batch-start with incompatible control
            //     wire_version (older & newer) or non-silkit transport, with initial_inputs omitted.
            write_file_atomic(nc_dir / "peer.yaml",
                              "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(nc_exe) + "]\n");
            for (const std::string& spec : {
                     "silkit " + std::to_string(control::wire::kVersion - 1),
                     "silkit " + std::to_string(control::wire::kVersion + 1),
                     "custom " + std::to_string(control::wire::kVersion),
                 })
            {
                nc_tracker.clear();
                write_file_atomic(nc_dir / "test-ecu-describe-control", spec + "\n");
                detail::IndividualStartRequest sreq;
                sreq.unregistered_peer_path = process::utf8_from_path(nc_dir / "peer.yaml");
                RunRequest rreq;
                rreq.intent.allow_scenarios = false;
                rreq.intent.stop_at_ms = 10;
                const auto rej = detail::run_initial_individual_peer(sreq, rreq);
                require(rej.preparation.status == config::detail::IndividualStartStatus::Rejected &&
                            has_finding_code(rej.preparation.findings, "control-link-unsupported",
                                             config::Severity::Error) &&
                            rej.report.result() == RunResult::CheckFailed && rej.report.exit_code() == 1,
                        "incompatible control (" + spec + ") must be rejected before spawn:\n" +
                            format_run_text(rej.report));
                require(nc_tracker.count("B", "describe") == 1 && nc_tracker.count("B", "spawn") == 0,
                        "incompatible control (" + spec + ") expected describe=1, spawn=0");
            }

            // (c) Immediate recovery: normal compatible ECU with initial_inputs omitted & allow_scenarios=false
            //     succeeds with spawn=1, startup_connection_id != 0, and (0 ns, seq 1) u=0, u_writes=0.
            fs::remove(nc_dir / "test-ecu-describe-control");
            nc_tracker.clear();
            {
                std::shared_ptr<control::Hub> hub;
                detail::IndividualStartRequest sreq;
                sreq.unregistered_peer_path = process::utf8_from_path(nc_dir / "peer.yaml");
                RunRequest rreq;
                rreq.intent.allow_scenarios = false;
                rreq.intent.stop_at_ms = 10;
                runner::RunObservers obs;
                obs.write_line = [](std::string_view) {};
                obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub = h; };
                const auto ok = detail::run_initial_individual_peer(sreq, rreq, obs);
                require(ok.preparation.ready() && ok.report.result() == RunResult::Passed &&
                            ok.report.exit_code() == 0,
                        "normal recovery after control-link rejection failed:\n" + format_run_text(ok.report));
                require(nc_tracker.count("B", "describe") == 1 && nc_tracker.count("B", "spawn") == 1,
                        "normal recovery expected describe=1, spawn=1");
                const auto& prun = ok.report.run->participants.at(0);
                require(prun.startup_connection_id != 0 && prun.initial_sample.has_value() &&
                            to_ns(prun.initial_sample->time) == 0 && prun.initial_sample->sequence == 1 &&
                            hub != nullptr && sample_int_of(*hub, "B", *prun.initial_sample, "u") == 0 &&
                            sample_int_of(*hub, "B", *prun.initial_sample, "u_writes") == 0,
                        "normal recovery with omitted initial_inputs expected u=0, u_writes=0 at (0 ns, seq 1)");
                wait_pid_gone(nc_tracker.spawns_of("B").at(0).pid);
            }

            // (d) Batch check_file and run_file on non-control batch ECU (--no-control) remain unchanged!
            nc_tracker.clear();
            fs::remove(nc_dir / "B.pid");
            const fs::path batch_nc_cfg = nc_dir / "batch_no_control.yaml";
            write_file_atomic(batch_nc_cfg,
                              "vehicle_sil_simulation: 3\n"
                              "networks: []\n"
                              "participants:\n"
                              "  - name: B\n"
                              "    required: true\n"
                              "    command: [./" +
                                  filename_utf8(nc_exe) + ", --no-control]\n");
            {
                RunRequest breq;
                breq.host.config = process::utf8_from_path(batch_nc_cfg);
                breq.intent.stop_at_ms = 20;
                breq.intent.strict = true;
                const Checked bchk = check_file(breq);
                require(bchk.passed(), "batch check_file on --no-control ECU failed:\n" + format_text(bchk));
                nc_tracker.clear();
                runner::RunObservers bobs;
                bobs.write_line = [](std::string_view) {};
                const RunReport brep = run_file(breq, bobs);
                require(brep.result() == RunResult::Passed && brep.exit_code() == 0,
                        "batch run_file on --no-control ECU failed:\n" + format_run_text(brep));
                require(nc_tracker.count("B", "describe") == 1 && nc_tracker.count("B", "spawn") == 1,
                        "batch run_file on --no-control ECU expected describe=1, spawn=1");
                wait_pid_gone(nc_tracker.spawns_of("B").at(0).pid);
            }
        }

        // Start-paused early resume / step timing non-negativity (running_for >= 0, wall_ms >= paused_ms)
        // and settled pause notifications without RunLent::events across both allow_scenarios modes.
        for (const bool allow_sc : {false, true})
        {
            for (const bool use_step_cmd : {false, true})
            {
                fs::remove(peer_dir / "B.pid");
                tracker.clear();

                std::mutex sync_mu;
                std::condition_variable sync_cv;
                bool before_commit_entered = false;
                bool early_cmd_applied = false;
                bool saw_settled_ten = false;

                runner::StopRequests stops;
                runner::RunControls::Observers control_obs;
                control_obs.on_state = [&](const runner::RunState& st) {
                    if (st.phase == runner::Phase::Running && st.paused)
                    {
                        const std::lock_guard lock(sync_mu);
                        if (st.paused_at_ms == std::int64_t{10} && st.paused_at_ns == std::int64_t{10'000'000})
                        {
                            saw_settled_ten = true;
                        }
                        sync_cv.notify_all();
                    }
                };
                runner::RunControls controls(stops, /*start_paused=*/true, std::move(control_obs),
                                             /*scenario=*/false, /*allow_scenarios=*/allow_sc);

                detail::IndividualStartRequest sreq;
                sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
                RunRequest rreq;
                rreq.intent.start_paused = true;
                rreq.intent.allow_scenarios = allow_sc;
                rreq.intent.speed = std::optional<double>{}; // unlimited speed maximizes paused_for vs step duration
                if (!use_step_cmd)
                {
                    rreq.intent.stop_at_ms = 20;
                }

                bool run_ended = false;
                TestThread driver([&] {
                    {
                        std::unique_lock lock(sync_mu);
                        require(sync_cv.wait_for(lock, scaled_timeout(30s),
                                                 [&] { return before_commit_entered || run_ended; }) &&
                                    before_commit_entered,
                                "early unpause test: before_startup_commit did not fire");
                    }
                    if (use_step_cmd)
                    {
                        auto step_cmd = runner::Command::make("step");
                        step_cmd.ms = 10;
                        require(controls.time().apply(step_cmd, "api").accepted,
                                "early step(10ms) during startup guard rejected");
                    }
                    else
                    {
                        require(controls.time().apply(runner::Command::make("resume"), "api").accepted,
                                "early resume during startup guard rejected");
                    }
                    {
                        const std::lock_guard lock(sync_mu);
                        early_cmd_applied = true;
                    }
                    sync_cv.notify_all();

                    if (use_step_cmd)
                    {
                        std::unique_lock lock(sync_mu);
                        require(sync_cv.wait_for(lock, scaled_timeout(30s),
                                                 [&] { return saw_settled_ten || run_ended; }) &&
                                    saw_settled_ten,
                                "early step(10ms) without RunLent::events did not publish settled 10 ms pause via on_state");
                        lock.unlock();
                        stops.request(runner::stop_source::kStopCommand);
                        controls.publish();
                    }
                }, [&] {
                    {
                        const std::lock_guard lock(sync_mu);
                        early_cmd_applied = true;
                    }
                    sync_cv.notify_all();
                    stops.request(runner::stop_source::kStopCommand);
                    controls.publish();
                });

                RunLent lent;
                lent.controls = &controls; // lent.events intentionally nullptr
                runner::RunObservers obs;
                obs.write_line = [](std::string_view) {};
                obs.before_startup_commit = [&] {
                    // TimeCommands is attached and TimeGate is paused at 0 ns under startup_guard;
                    // let driver issue resume or step(10ms) before release_startup_guard() runs!
                    std::unique_lock lock(sync_mu);
                    before_commit_entered = true;
                    sync_cv.notify_all();
                    require(sync_cv.wait_for(lock, scaled_timeout(30s), [&] { return early_cmd_applied; }),
                            "early unpause test: driver did not apply command while startup_guard was active");
                };
                const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
                {
                    const std::lock_guard lock(sync_mu);
                    run_ended = true;
                }
                sync_cv.notify_all();
                driver.join(format_run_text(res.report));

                const std::string tag = std::string("early ") + (use_step_cmd ? "step" : "resume") +
                                        " (allow_scenarios=" + (allow_sc ? "true" : "false") + ")";
                require(res.report.run.has_value(), tag + ": missing RunOutcome");
                if (use_step_cmd)
                {
                    require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0,
                            tag + ": expected Stopped(0):\n" + format_run_text(res.report));
                }
                else
                {
                    require(res.report.result() == RunResult::Passed && res.report.exit_code() == 0,
                            tag + ": expected Passed(0):\n" + format_run_text(res.report));
                }
                const config::RunTiming& timing = res.report.run->timing;
                require(timing.paused_ms >= 0 && timing.wall_ms >= timing.paused_ms,
                        tag + ": negative running time (wall_ms=" + std::to_string(timing.wall_ms) +
                            ", paused_ms=" + std::to_string(timing.paused_ms) + ")");
                wait_pid_gone(tracker.spawns_of("B").at(0).pid);
            }
        }

        // Settled 0 ms pause notification via on_state without RunLent::events -> subsequent step(10ms)
        // -> settled 10 ms pause notification -> resume to stop_at_ms=20 with non-negative timing.
        {
            fs::remove(peer_dir / "B.pid");
            tracker.clear();
            std::mutex st_mu;
            std::condition_variable st_cv;
            bool settled_0 = false;
            bool settled_10 = false;
            runner::StopRequests stops;
            runner::RunControls::Observers control_obs;
            control_obs.on_state = [&](const runner::RunState& st) {
                if (st.phase == runner::Phase::Running && st.paused)
                {
                    const std::lock_guard lock(st_mu);
                    if (st.paused_at_ms == std::int64_t{0} && st.paused_at_ns == std::int64_t{0})
                    {
                        settled_0 = true;
                    }
                    if (st.paused_at_ms == std::int64_t{10} && st.paused_at_ns == std::int64_t{10'000'000})
                    {
                        settled_10 = true;
                    }
                    st_cv.notify_all();
                }
            };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(control_obs), false, false);
            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            RunRequest rreq;
            rreq.intent.start_paused = true;
            rreq.intent.stop_at_ms = 20;

            bool run_ended = false;
            TestThread driver([&] {
                {
                    std::unique_lock lock(st_mu);
                    require(st_cv.wait_for(lock, scaled_timeout(30s), [&] { return settled_0 || run_ended; }) &&
                                settled_0,
                            "start-paused without events: settled 0 ms on_state did not fire");
                }
                auto step_cmd = runner::Command::make("step");
                step_cmd.ms = 10;
                require(controls.time().apply(step_cmd, "api").accepted, "step(10ms) after settled 0 ms rejected");
                {
                    std::unique_lock lock(st_mu);
                    require(st_cv.wait_for(lock, scaled_timeout(30s), [&] { return settled_10 || run_ended; }) &&
                                settled_10,
                            "start-paused without events: settled 10 ms on_state did not fire");
                }
                require(controls.time().apply(runner::Command::make("resume"), "api").accepted,
                        "resume after settled 10 ms rejected");
            }, [&] {
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
            });

            RunLent lent;
            lent.controls = &controls;
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
            {
                const std::lock_guard lock(st_mu);
                run_ended = true;
            }
            st_cv.notify_all();
            driver.join(format_run_text(res.report));
            require(res.report.result() == RunResult::Passed && res.report.exit_code() == 0,
                    "settled 0ms->10ms->resume without events failed:\n" + format_run_text(res.report));
            const config::RunTiming& timing = res.report.run->timing;
            require(timing.paused_ms >= 0 && timing.wall_ms >= timing.paused_ms,
                    "settled 0ms->10ms->resume negative running time");
            wait_pid_gone(tracker.spawns_of("B").at(0).pid);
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

    // =========================================================================
    // Post-staging pre-spawn window (initial_inputs u=42): Stop & binary replacement right before
    // spawn (0 spawns, 0 leftover temp files), reverse order (after spawn acceptance -> owned and
    // reaped cleanly), and immediate normal start recovery (u=42, u_writes=1)
    // =========================================================================
    {
        const fs::path sub = dir / "post_stage_pre_spawn_and_reverse";
        const fs::path peer_dir = sub / "ecu_b";
        const fs::path staged_tmp = sub / "staged_tmp";
        fs::create_directories(staged_tmp);
        const InvocationTracker tracker(sub / "invocations");
        const fs::path b_exe = copy_executable(ecu, peer_dir, "ecu_b");
        tracker.enable_in(peer_dir);
        write_file_atomic(peer_dir / "B.behaviour", "pid\nrange-variables\n");
        write_file_atomic(peer_dir / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(b_exe) + "]\n");

        const ScopedTempDirEnv tmp_env(process::utf8_from_path(staged_tmp));

        // Modes 0..2: StopRequests, TimeCommands("stop"), and binary replacement injected in
        // before_revalidate AFTER --initial-inputs temp file is already staged on disk ->
        // spawn == 0, 0 leftover temp files in staged_tmp!
        // Modes 3..5: Binary replacement (with and without --initial-inputs) and operator Stop
        // injected during scoped bus re-evaluation inside revalidate_prepared_individual_start ->
        // final executable/stop checks run after bus re-evaluation so spawn == 0 and 0 leftovers!
        for (const int mode : {0, 1, 2, 3, 4, 5})
        {
            tracker.clear();
            copy_executable(ecu, peer_dir, "ecu_b");
            require(count_regular_files_in(staged_tmp) == 0, "staged_tmp not clean before mode " + std::to_string(mode));

            const bool use_inputs = (mode != 4);
            std::size_t staged_files_at_hook = 0;
            runner::StopRequests stops;
            runner::RunControls controls(stops, /*start_paused=*/false);
            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            if (use_inputs)
            {
                sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
            }
            RunRequest rreq;
            rreq.intent.stop_at_ms = 10;
            RunLent lent;
            lent.controls = &controls;
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            detail::IndividualInitialRunOptions opts;
            if (mode <= 2)
            {
                opts.before_revalidate = [&](const detail::PreparedIndividualPeer&) {
                    staged_files_at_hook = count_regular_files_in(staged_tmp);
                    if (mode == 0)
                    {
                        stops.request(runner::stop_source::kStopCommand);
                        controls.publish();
                    }
                    else if (mode == 1)
                    {
                        require(controls.time().apply(runner::Command::make("stop"), "api").accepted,
                                "post-stage TimeCommands stop rejected");
                    }
                    else
                    {
                        replace_executable_same_size_same_mtime(b_exe);
                    }
                };
            }
            else
            {
                opts.during_bus_revalidation = [&](const detail::PreparedIndividualPeer&) {
                    staged_files_at_hook = count_regular_files_in(staged_tmp);
                    if (mode == 5)
                    {
                        stops.request(runner::stop_source::kStopCommand);
                        controls.publish();
                    }
                    else
                    {
                        replace_executable_same_size_same_mtime(b_exe);
                    }
                };
            }

            const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent, {}, opts);
            require(staged_files_at_hook == (use_inputs ? std::size_t{1} : std::size_t{0}),
                    "unexpected staged --initial-inputs temp file count during pre-spawn revalidation (got " +
                        std::to_string(staged_files_at_hook) + ")");
            require(tracker.count("B", "describe") == 1 && tracker.count("B", "spawn") == 0,
                    "post-stage mode " + std::to_string(mode) + ": expected describe=1, spawn=0");
            require(count_regular_files_in(staged_tmp) == 0,
                    "post-stage mode " + std::to_string(mode) + ": leaked staged --initial-inputs temp file");
            if (mode == 0 || mode == 1 || mode == 5)
            {
                require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0 &&
                            res.report.errors() == 0,
                        "post-stage stop mode " + std::to_string(mode) + " expected Stopped(0):\n" +
                            format_run_text(res.report));
            }
            else
            {
                require(res.revalidation.has_value() && !res.revalidation->ok &&
                            has_finding_code(res.revalidation->findings, "executable-changed",
                                             config::Severity::Error) &&
                            res.report.result() == RunResult::Failed && res.report.exit_code() == 1,
                        "post-stage binary replacement mode " + std::to_string(mode) +
                            " expected executable-changed Failed(1):\n" + format_run_text(res.report));
            }
        }
        copy_executable(ecu, peer_dir, "ecu_b");

        // Immediate recovery after pre-spawn rejections: normal start applies u=42, u_writes=1 and cleans up.
        {
            tracker.clear();
            fs::remove(peer_dir / "B.pid");
            std::shared_ptr<control::Hub> hub;
            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
            RunRequest rreq;
            rreq.intent.stop_at_ms = 10;
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub = h; };

            const auto ok = detail::run_initial_individual_peer(sreq, rreq, obs);
            require(ok.report.result() == RunResult::Passed && ok.report.exit_code() == 0,
                    "post-stage recovery start failed:\n" + format_run_text(ok.report));
            require(tracker.count("B", "describe") == 1 && tracker.count("B", "spawn") == 1,
                    "post-stage recovery expected describe=1, spawn=1");
            const auto& snap = *ok.report.run->participants.at(0).initial_sample;
            require(to_ns(snap.time) == 0 && snap.sequence == 1 && hub != nullptr &&
                        sample_int_of(*hub, "B", snap, "u") == 42 &&
                        sample_int_of(*hub, "B", snap, "u_writes") == 1,
                    "post-stage recovery expected u=42, u_writes=1 at (0 ns, seq 1)");
            require(count_regular_files_in(staged_tmp) == 0,
                    "post-stage recovery leaked staged --initial-inputs temp file");
            wait_pid_gone(tracker.spawns_of("B").at(0).pid);
        }

#ifndef _WIN32
        // Bare command on PATH shadowed by peer_dir/<cmd> symlink to the same described binary while
        // the originally resolved PATH/<cmd> used by StartTask.executable is replaced before
        // revalidation -> rejected with executable-changed (spawn == 0, replacement never executed),
        // followed by restoring and succeeding cleanly.
        {
            const fs::path shadow_sub = sub / "bare_path_shadow_swap";
            const fs::path good_bin_dir = shadow_sub / "target_bin";
            const fs::path path_bin_dir = shadow_sub / "path_bin";
            const fs::path bare_peer_dir = shadow_sub / "peer_work";
            const std::string bare_cmd = "vsil_bare_reval_shadow_ecu";
            const fs::path good_bin = copy_executable(ecu, good_bin_dir, "good_ecu");
            fs::create_directories(path_bin_dir);
            fs::create_directories(bare_peer_dir);
            tracker.enable_in(bare_peer_dir);

            const fs::path path_cmd = path_bin_dir / bare_cmd;
            fs::create_symlink(good_bin, path_cmd);
            const fs::path bad_marker = shadow_sub / "replaced_ran.marker";
            write_file_atomic(bare_peer_dir / "B.behaviour", "pid\nrange-variables\n");
            write_file_atomic(bare_peer_dir / "peer.yaml",
                              "vehicle_sil_peer: 1\nname: B\ncommand: [" + bare_cmd + "]\n");

            struct ScopedPosixPath
            {
                std::optional<std::string> saved;
                explicit ScopedPosixPath(const fs::path& prepend_dir)
                {
                    if (const char* old = std::getenv("PATH"); old != nullptr)
                    {
                        saved = std::string(old);
                    }
                    const std::string next = process::utf8_from_path(prepend_dir) +
                                             (saved && !saved->empty() ? ":" + *saved : std::string{});
                    ::setenv("PATH", next.c_str(), 1);
                }
                ~ScopedPosixPath() noexcept
                {
                    if (saved.has_value())
                    {
                        ::setenv("PATH", saved->c_str(), 1);
                    }
                    else
                    {
                        ::unsetenv("PATH");
                    }
                }
            } const path_guard(path_bin_dir);

            tracker.clear();
            std::size_t staged_at_shadow = 0;
            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(bare_peer_dir / "peer.yaml");
            sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
            RunRequest rreq;
            rreq.intent.stop_at_ms = 10;
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            detail::IndividualInitialRunOptions opts;
            opts.before_revalidate = [&](const detail::PreparedIndividualPeer&) {
                staged_at_shadow = count_regular_files_in(staged_tmp);
                fs::create_symlink(good_bin, bare_peer_dir / bare_cmd);
                fs::remove(path_cmd);
                write_file_atomic(path_cmd, "#!/bin/sh\nprintf 'ran\\n' > '" +
                                                process::utf8_from_path(bad_marker) + "'\nexit 77\n");
                fs::permissions(path_cmd, fs::perms::owner_all);
            };

            const auto rejected = detail::run_initial_individual_peer(sreq, rreq, obs, {}, {}, opts);
            require(staged_at_shadow == 1,
                    "bare-command shadow: expected staged --initial-inputs file at before_revalidate");
            require(!fs::exists(bad_marker),
                    "bare-command shadow: replacement binary at stale StartTask.executable must NOT execute");
            require(tracker.count("B", "describe") == 1 && tracker.count("B", "spawn") == 0,
                    "bare-command shadow: expected describe=1, spawn=0");
            require(rejected.revalidation.has_value() && !rejected.revalidation->ok &&
                        has_finding_code(rejected.revalidation->findings, "executable-changed",
                                         config::Severity::Error) &&
                        rejected.report.result() == RunResult::Failed && rejected.report.exit_code() == 1,
                    "bare-command shadow: expected executable-changed Failed(1):\n" +
                        format_run_text(rejected.report));
            require(count_regular_files_in(staged_tmp) == 0,
                    "bare-command shadow: leaked staged --initial-inputs temp file");

            // Restore original search-path symlink and verify immediate clean recovery.
            fs::remove(bare_peer_dir / bare_cmd);
            fs::remove(path_cmd);
            fs::create_symlink(good_bin, path_cmd);
            tracker.clear();

            std::shared_ptr<control::Hub> hub;
            obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub = h; };
            const auto recovered = detail::run_initial_individual_peer(sreq, rreq, obs);
            require(!fs::exists(bad_marker) && recovered.report.result() == RunResult::Passed &&
                        recovered.report.exit_code() == 0,
                    "bare-command shadow recovery failed:\n" + format_run_text(recovered.report));
            require(tracker.count("B", "describe") == 1 && tracker.count("B", "spawn") == 1,
                    "bare-command shadow recovery: expected describe=1, spawn=1");
            const auto& snap = *recovered.report.run->participants.at(0).initial_sample;
            require(to_ns(snap.time) == 0 && snap.sequence == 1 && hub != nullptr &&
                        sample_int_of(*hub, "B", snap, "u") == 42 &&
                        sample_int_of(*hub, "B", snap, "u_writes") == 1,
                    "bare-command shadow recovery: expected u=42, u_writes=1 at (0 ns, seq 1)");
            require(count_regular_files_in(staged_tmp) == 0,
                    "bare-command shadow recovery: leaked staged --initial-inputs temp file");
            wait_pid_gone(tracker.spawns_of("B").at(0).pid);
        }
#endif

        // Reverse order: binary replacement and Stop arriving immediately AFTER spawn acceptance ->
        // spawned child (spawn == 1) remains owned and is reaped cleanly with 0 leftover temp files.
        {
            tracker.clear();
            fs::remove(peer_dir / "B.pid");
            const fs::path gate_file = peer_dir / "after_spawn.go";
            fs::remove(gate_file);
            write_file_atomic(peer_dir / "B.behaviour",
                              "wait-file-before-connect " + filename_utf8(gate_file) + "\npid\nrange-variables\n");

            runner::StopRequests stops;
            runner::RunControls controls(stops, /*start_paused=*/false);
            long spawned_pid = 0;
            std::atomic<bool> run_ended{false};
            TestThread driver([&] {
                const InvocationRecord rec = tracker.wait_for_spawn("B", 1, &run_ended);
                spawned_pid = rec.pid;
                replace_executable_same_size_same_mtime(b_exe);
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
                write_file_atomic(gate_file, "go\n");
            }, [&] {
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
                write_file_atomic(gate_file, "go\n");
            });

            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
            RunRequest rreq;
            rreq.intent.stop_at_ms = 20;
            RunLent lent;
            lent.controls = &controls;
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};

            const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
            run_ended.store(true, std::memory_order_release);
            driver.join(format_run_text(res.report));
            wait_pid_gone(spawned_pid);
            require(tracker.count("B", "describe") == 1 && tracker.count("B", "spawn") == 1,
                    "reverse-order post-spawn stop/swap: expected describe=1, spawn=1");
            require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0 &&
                        res.report.run.has_value() && !res.report.run->participants.at(0).reap_unconfirmed,
                    "reverse-order post-spawn stop/swap must own and reap child cleanly:\n" +
                        format_run_text(res.report));
            require(count_regular_files_in(staged_tmp) == 0,
                    "reverse-order post-spawn stop/swap leaked staged --initial-inputs temp file");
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
        std::atomic<bool> desc_ended{false};
        TestThread killer([&] {
            desc_pid = read_pid_file(desc_pid_file, &desc_ended);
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
        desc_ended.store(true, std::memory_order_release);
        killer.join(format_run_text(res.report));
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
        std::atomic<bool> run_ended{false};
        TestThread driver([&] {
            const InvocationRecord rec = tracker.wait_for_spawn("B", 1, &run_ended);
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
        }, [&] {
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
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
        run_ended.store(true, std::memory_order_release);
        driver.join(format_run_text(res.report));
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

    // Real Hub + HubTransport + real SIL Kit control-link disconnect (while child OS process and
    // SIL Kit participant remain Running!) after (0 ns, seq 1) sample and right before startup
    // obligation commit -> startup MUST fail (RunResult::Failed, Phase::Running never entered,
    // startup_connection_id == 0), followed immediately by a succeeding normal Run!
    {
        tracker.clear();
        const fs::path drop_trig = peer_dir / "drop_before_commit.go";
        const fs::path drop_done = peer_dir / "drop_before_commit.done";
        fs::remove(drop_trig);
        fs::remove(drop_done);
        fs::remove(peer_dir / "B.pid");
        write_file_atomic(peer_dir / "B.behaviour",
                          "pid\nrange-variables\ndrop-control-on-file " + filename_utf8(drop_trig) + " " +
                              filename_utf8(drop_done) + "\n");

        std::atomic<bool> saw_running{false};
        std::atomic<bool> hook_ran{false};
        std::shared_ptr<control::Hub> hub;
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
        RunRequest rreq;
        rreq.intent.start_paused = true;
        RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;

        long pidB = 0;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub = h; };
        obs.before_startup_commit = [&] {
            hook_ran.store(true, std::memory_order_release);
            pidB = read_pid_file(peer_dir / "B.pid");
            write_file_atomic(drop_trig, "drop\n");
            wait_for_file_exists(drop_done);
            require(hub != nullptr && !hub->latest_of({"B"}).empty() &&
                        !hub->latest_of({"B"}).front().connected,
                    "real Hub control disconnect before commit: expected Hub connection already closed");
#ifndef _WIN32
            require(process_alive_posix(pidB),
                    "real Hub control disconnect before commit: child OS process should still be alive at commit check");
#endif
        };

        const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
        require(stream.wait_written(scaled_timeout(20s)) && stream.shutdown(),
                "real Hub control disconnect before commit: stream shutdown failed");
        wait_pid_gone(pidB);

        const std::string text = format_run_text(res.report);
        require(hook_ran.load(std::memory_order_acquire),
                "real Hub control disconnect before commit: hook did not run");
        require(!saw_running.load(std::memory_order_acquire),
                "real Hub control disconnect before commit: Phase::Running must never be entered");
        require(res.report.result() == RunResult::Failed && res.report.exit_code() == 1,
                "real Hub control disconnect before commit: expected Failed(1):\n" + text);
        const runner::ParticipantRun& prun = res.report.run->participants.at(0);
        require(prun.startup_connection_id == 0 && !prun.reap_unconfirmed,
                "real Hub control disconnect before commit: expected startup_connection_id == 0 and clean reap");
        require(prun.observed_samples >= 1 && prun.initial_sample.has_value() &&
                    to_ns(prun.initial_sample->time) == 0 && prun.initial_sample->sequence == 1,
                "real Hub control disconnect before commit: expected 0 ns seq 1 sample preserved");

        // Concurrent child AgentTransport final-word teardown while Hub::mutex_ is held across the
        // pre-commit -> commit transition (so HubTransport::State::end closes the link and publishes
        // LinkState::Ended before Hub::agent_ended can acquire Hub::mutex_) -> handler_mutex
        // serialization still rejects startup commitment (startup_connection_id == 0, Phase::Running
        // never entered).
        {
            tracker.clear();
            const fs::path race_trig = peer_dir / "drop_during_hub_hold.go";
            const fs::path race_done = peer_dir / "drop_during_hub_hold.done";
            fs::remove(race_trig);
            fs::remove(race_done);
            fs::remove(peer_dir / "B.pid");
            write_file_atomic(peer_dir / "B.behaviour",
                              "pid\nrange-variables\ndrop-control-on-file " + filename_utf8(race_trig) + " " +
                                  filename_utf8(race_done) + "\n");

            std::atomic<bool> race_saw_running{false};
            std::shared_ptr<control::Hub> race_hub;
            std::mutex hold_mu;
            std::condition_variable hold_cv;
            bool hub_locked = false;
            bool release_hub = false;
            TestThread hub_holder;

            runner::StopRequests race_stops;
            runner::RunControls::Observers race_cobs;
            race_cobs.on_phase = [&](runner::Phase p) {
                if (p == runner::Phase::Running)
                {
                    race_saw_running.store(true, std::memory_order_release);
                }
            };
            runner::RunControls race_controls(race_stops, /*start_paused=*/true, std::move(race_cobs), false);
            detail::IndividualStartRequest race_sreq;
            race_sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            RunRequest race_rreq;
            race_rreq.intent.start_paused = true;
            RunLent race_lent;
            race_lent.controls = &race_controls;

            long race_pid = 0;
            runner::RunObservers race_obs;
            race_obs.write_line = [](std::string_view) {};
            race_obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { race_hub = h; };
            race_obs.before_startup_commit = [&] {
                race_pid = read_pid_file(peer_dir / "B.pid");
                require(race_hub != nullptr, "concurrent HubTransport end race: missing hub");
                const auto lv_vec = race_hub->latest_of({"B"});
                require(!lv_vec.empty() && lv_vec.front().connected && lv_vec.front().connection_id != 0,
                        "concurrent HubTransport end race: expected live Hub connection");
                const control::ConnectionId live_h = lv_vec.front().connection_id;
                const std::string live_inc = lv_vec.front().incarnation;

                struct ReleaseHubOnExit
                {
                    std::mutex& mu;
                    std::condition_variable& cv;
                    bool& release;
                    ~ReleaseHubOnExit()
                    {
                        {
                            const std::lock_guard lk(mu);
                            release = true;
                        }
                        cv.notify_all();
                    }
                } const release_on_exit{hold_mu, hold_cv, release_hub};

                hub_holder = TestThread(
                    [&, live_h, live_inc] {
                        bool released = false;
                        const bool held = race_hub->with_live_connection("B", live_h, live_inc, [&] {
                            std::unique_lock lk(hold_mu);
                            hub_locked = true;
                            hold_cv.notify_all();
                            released = hold_cv.wait_for(lk, scaled_timeout(35s), [&] { return release_hub; });
                        });
                        require(held, "concurrent HubTransport end race: expected with_live_connection true");
                        require(released, "concurrent HubTransport end race: hub_holder timed out before release_hub");
                    },
                    [&] {
                        {
                            const std::lock_guard lk2(hold_mu);
                            release_hub = true;
                        }
                        hold_cv.notify_all();
                    });
                {
                    std::unique_lock lk(hold_mu);
                    const bool ready = hold_cv.wait_for(lk, scaled_timeout(10s),
                                                        [&] { return hub_locked || release_hub; });
                    require(ready && hub_locked,
                            "concurrent HubTransport end race: hub_holder did not lock Hub::mutex_");
                }
                // Trigger real child ~AgentTransport() final-word message while Hub::mutex_ is held;
                // child last_word_wait (~200 ms) finishes once drop_done appears, meaning SIL Kit
                // has already delivered the final message into HubTransport::State::end (which
                // published LinkState::Ended and is now waiting on Hub::mutex_).
                write_file_atomic(race_trig, "drop\n");
                wait_for_file_exists(race_done);
            };

            const auto race_res = detail::run_initial_individual_peer(race_sreq, race_rreq, race_obs, race_lent);
            {
                const std::lock_guard lk(hold_mu);
                release_hub = true;
            }
            hold_cv.notify_all();
            hub_holder.join(format_run_text(race_res.report));
            wait_pid_gone(race_pid);

            require(!race_saw_running.load(std::memory_order_acquire) &&
                        race_res.report.result() == RunResult::Failed && race_res.report.exit_code() == 1 &&
                        race_res.report.run.has_value() &&
                        race_res.report.run->participants.at(0).startup_connection_id == 0,
                    "concurrent HubTransport end race must reject startup commit:\n" +
                        format_run_text(race_res.report));
        }

        // Already-observed startup failure (real-child control disconnect OR real-child exit 7)
        // followed by late global Stop arriving before confirm_initial_peer_startup returns ->
        // MUST preserve RunResult::Failed(1), failed_participant == "B", error finding, and
        // participant_failed event (never erased into Stopped(0) by the late Stop!).
        for (const bool child_exit_fault : {false, true})
        {
            tracker.clear();
            const fs::path late_trig = peer_dir / (child_exit_fault ? "late_stop_die.go" : "late_stop_drop.go");
            const fs::path late_done = peer_dir / "late_stop_drop.done";
            fs::remove(late_trig);
            fs::remove(late_done);
            fs::remove(peer_dir / "B.pid");
            write_file_atomic(peer_dir / "B.behaviour",
                              child_exit_fault
                                  ? ("pid\nrange-variables\nexit-on-file " + filename_utf8(late_trig) + " 7\n")
                                  : ("pid\nrange-variables\ndrop-control-on-file " + filename_utf8(late_trig) + " " +
                                     filename_utf8(late_done) + "\n"));

            std::shared_ptr<control::Hub> late_hub;
            std::mutex hold_mu;
            std::condition_variable hold_cv;
            bool hub_locked = false;
            bool release_hub = false;
            bool hook_left = false;
            TestThread hub_holder;
            TestThread fault_then_stopper;

            EventCapture late_cap;
            EventStreamOptions late_eopts;
            late_eopts.heartbeat = 0ms;
            EventStream late_stream([&](std::string_view b) { return late_cap.write(b); }, {}, late_eopts);
            runner::StopRequests late_stops;
            runner::RunControls::Observers late_cobs;
            late_cobs.on_command = [&](const runner::Command& c, std::string_view s) { late_stream.command(c, s); };
            late_cobs.on_phase = [&](runner::Phase p) { late_stream.phase(p); };
            late_cobs.on_state = [&](const runner::RunState& st) { late_stream.state(st); };
            runner::RunControls late_controls(late_stops, /*start_paused=*/true, std::move(late_cobs), false);

            detail::IndividualStartRequest late_sreq;
            late_sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            RunRequest late_rreq;
            late_rreq.intent.start_paused = true;
            RunLent late_lent;
            late_lent.controls = &late_controls;
            late_lent.events = &late_stream;

            long late_pid = 0;
            runner::RunObservers late_obs;
            late_obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { late_hub = h; };
            late_obs.before_startup_commit = [&] {
                late_pid = read_pid_file(peer_dir / "B.pid");
                require(late_hub != nullptr, "fault-then-Stop: missing hub");
                const auto lv_vec = late_hub->latest_of({"B"});
                require(!lv_vec.empty() && lv_vec.front().connected && lv_vec.front().connection_id != 0,
                        "fault-then-Stop: expected live Hub connection");
                const control::ConnectionId live_h = lv_vec.front().connection_id;
                const std::string live_inc = lv_vec.front().incarnation;

                if (!child_exit_fault)
                {
                    write_file_atomic(late_trig, "go\n");
                    wait_for_file_exists(late_done);
                    return;
                }
                struct ReleaseHubOnThrow
                {
                    std::mutex& mu;
                    std::condition_variable& cv;
                    bool& release;
                    bool armed = true;
                    ~ReleaseHubOnThrow()
                    {
                        if (!armed)
                        {
                            return;
                        }
                        {
                            const std::lock_guard lk(mu);
                            release = true;
                        }
                        cv.notify_all();
                    }
                } release_on_throw{hold_mu, hold_cv, release_hub};

                hub_holder = TestThread(
                    [&, live_h, live_inc] {
                        bool released = false;
                        const bool held = late_hub->with_live_connection("B", live_h, live_inc, [&] {
                            std::unique_lock lk(hold_mu);
                            hub_locked = true;
                            hold_cv.notify_all();
                            released = hold_cv.wait_for(lk, scaled_timeout(35s), [&] { return release_hub; });
                        });
                        require(held, "fault-then-Stop: expected with_live_connection true");
                        require(released, "fault-then-Stop: hub_holder timed out before release_hub");
                    },
                    [&] {
                        {
                            const std::lock_guard lk2(hold_mu);
                            release_hub = true;
                        }
                        hold_cv.notify_all();
                    });
                {
                    std::unique_lock lk(hold_mu);
                    const bool ready = hold_cv.wait_for(lk, scaled_timeout(10s),
                                                        [&] { return hub_locked || release_hub; });
                    require(ready && hub_locked, "fault-then-Stop: hub_holder did not lock Hub::mutex_");
                }
                fault_then_stopper = TestThread(
                    [&, late_pid] {
                        {
                            std::unique_lock lk(hold_mu);
                            require(hold_cv.wait_for(lk, scaled_timeout(30s), [&] { return hook_left || release_hub; }),
                                    "fault-then-Stop: timed out waiting for before_startup_commit to return");
                            if (release_hub)
                            {
                                return;
                            }
                        }
                        write_file_atomic(late_trig, "go\n");
                        wait_pid_exited_or_zombie(late_pid);
                        {
                            const std::lock_guard lk2(hold_mu);
                            release_hub = true;
                        }
                        hold_cv.notify_all();
                    },
                    [&] {
                        {
                            const std::lock_guard lk2(hold_mu);
                            release_hub = true;
                        }
                        hold_cv.notify_all();
                    });
                {
                    const std::lock_guard lk(hold_mu);
                    hook_left = true;
                }
                hold_cv.notify_all();
                release_on_throw.armed = false;
            };
            struct LateStopTapSink final : RunEventSink
            {
                RunEventSink& inner;
                runner::StopRequests& stops;
                runner::RunControls& controls;
                bool arm_on_ended = false;
                LateStopTapSink(RunEventSink& i, runner::StopRequests& st, runner::RunControls& c, bool arm)
                  : inner(i), stops(st), controls(c), arm_on_ended(arm)
                {
                }
                void phase(runner::Phase p) override { inner.phase(p); }
                void check(const Checked& c) override { inner.check(c); }
                void command(const runner::Command& c, std::string_view s) override { inner.command(c, s); }
                void state(const runner::RunState& s) override { inner.state(s); }
                void registry(const std::string& u) override { inner.registry(u); }
                void control_server(const std::string& a, bool t, bool c) override { inner.control_server(a, t, c); }
                void participant(const std::string& n, runner::ParticipantState s) override { inner.participant(n, s); }
                void participant_not_started(const std::string& n, const std::string& m) override
                {
                    inner.participant_not_started(n, m);
                }
                void participant_failed(const std::string& n, std::string_view r, const std::string& m) override
                {
                    stops.request(runner::stop_source::kStopCommand);
                    controls.publish();
                    inner.participant_failed(n, r, m);
                }
                void participant_started(const std::string& n, long p, const std::vector<std::string>& c,
                                         const std::string& l) override
                {
                    inner.participant_started(n, p, c, l);
                }
                void participant_ended(const std::string& n, const process::ExitStatus& s) override
                {
                    if (arm_on_ended)
                    {
                        stops.request(runner::stop_source::kStopCommand);
                        controls.publish();
                    }
                    inner.participant_ended(n, s);
                }
                void participant_manual(const std::string& n, const std::vector<std::string>& c, const std::string& w,
                                        const std::string& cl,
                                        const std::vector<std::pair<std::string, std::string>>& e) override
                {
                    inner.participant_manual(n, c, w, cl, e);
                }
                void control_link(const std::string& n, std::string_view s, std::optional<std::size_t> v,
                                  std::optional<int> ver) override
                {
                    inner.control_link(n, s, v, ver);
                }
                void scenario_step(const scenario::ScenarioStepRun& s) override { inner.scenario_step(s); }
                void log(const std::string& src, const std::string& line) override { inner.log(src, line); }
                void can_status(std::string_view s, const std::vector<std::string>& n) override
                {
                    inner.can_status(s, n);
                }
                void can_batch(const std::vector<std::string>& n,
                               std::span<const runner::CapturedCanFrame> f) override
                {
                    inner.can_batch(n, f);
                }
                void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>& q,
                                 const std::vector<std::pair<std::string, std::uint64_t>>& u) override
                {
                    inner.can_dropped(q, u);
                }
                void outside(const std::string& n, std::uint64_t t, std::uint64_t f) override { inner.outside(n, t, f); }
                void finding(const std::string& file, const config::Finding& f) override { inner.finding(file, f); }
                void time(const runner::TimeEvent& t) override { inner.time(t); }
                std::size_t waiting_events() const override { return inner.waiting_events(); }
            } tap_sink{late_stream, late_stops, late_controls, child_exit_fault};
            late_lent.events = &tap_sink;

            const auto late_res = detail::run_initial_individual_peer(late_sreq, late_rreq, late_obs, late_lent);
            {
                const std::lock_guard lk(hold_mu);
                release_hub = true;
            }
            hold_cv.notify_all();
            fault_then_stopper.join(format_run_text(late_res.report));
            hub_holder.join(format_run_text(late_res.report));
            require(late_stream.wait_written(scaled_timeout(20s)) && late_stream.shutdown(),
                    "fault-then-Stop: stream shutdown failed");
            late_cap.close();
            wait_pid_gone(late_pid);

            const std::string late_text = format_run_text(late_res.report);
            require(late_res.report.result() == RunResult::Failed && late_res.report.exit_code() == 1 &&
                        late_res.report.run.has_value() &&
                        late_res.report.run->end.failed_participant == "B" &&
                        late_res.report.run->end.interrupted_by.empty() &&
                        late_res.report.run->participants.at(0).startup_connection_id == 0,
                    "fault-then-Stop must preserve Failed(1) and failed_participant=='B':\n" + late_text);
            require(has_finding_code(late_res.report.findings,
                                     child_exit_fault ? "ended-before-start" : "participant-failed",
                                     config::Severity::Error),
                    "fault-then-Stop missing expected Error finding:\n" + late_text);
            const auto late_lines = late_cap.snapshot();
            require(std::any_of(late_lines.begin(), late_lines.end(), [](const std::string& l) {
                        return l.find("\"event\":\"participant\"") != std::string::npos &&
                               l.find("\"name\":\"B\"") != std::string::npos &&
                               l.find("\"state\":\"failed\"") != std::string::npos;
                    }),
                    "fault-then-Stop missing participant failed event for B");
        }

        // Opposite order: real child AgentTransport final-word teardown AFTER startup commitment
        // (Phase::Running already entered while --start-paused at 0 ms) -> startup_connection_id != 0
        // remains committed and optional peer departure does not fail the Run on operator Stop.
        {
            tracker.clear();
            const fs::path post_trig = peer_dir / "drop_after_commit.go";
            const fs::path post_done = peer_dir / "drop_after_commit.done";
            fs::remove(post_trig);
            fs::remove(post_done);
            fs::remove(peer_dir / "B.pid");
            write_file_atomic(peer_dir / "B.behaviour",
                              "pid\nrange-variables\ndrop-control-on-file " + filename_utf8(post_trig) + " " +
                                  filename_utf8(post_done) + "\n");

            std::shared_ptr<control::Hub> post_hub;
            std::mutex post_mu;
            std::condition_variable post_cv;
            runner::StopRequests post_stops;
            runner::RunControls post_controls(post_stops, /*start_paused=*/true);
            long post_pid = 0;
            TestThread driver([&] {
                wait_for_paused_running_at_zero(post_controls);
                std::shared_ptr<control::Hub> h;
                {
                    std::unique_lock lk(post_mu);
                    require(post_cv.wait_for(lk, scaled_timeout(30s), [&] { return post_hub != nullptr; }),
                            "post-commit control end: hub missing");
                    h = post_hub;
                }
                post_pid = read_pid_file(peer_dir / "B.pid");
                auto sub = h->subscribe();
                write_file_atomic(post_trig, "drop\n");
                wait_for_file_exists(post_done);
                const auto disc_deadline = std::chrono::steady_clock::now() + scaled_timeout(10s);
                while (true)
                {
                    const auto lv = h->latest_of({"B"});
                    if (!lv.empty() && !lv.front().connected)
                    {
                        break;
                    }
                    const auto now = std::chrono::steady_clock::now();
                    require(now < disc_deadline, "post-commit control end: timed out waiting for Hub disconnect");
                    static_cast<void>(sub->poll(
                        0, std::chrono::duration_cast<std::chrono::milliseconds>(disc_deadline - now) + 1ms));
                }
                sub->close();
                post_stops.request(runner::stop_source::kStopCommand);
                post_controls.publish();
            }, [&] {
                post_stops.request(runner::stop_source::kStopCommand);
                post_controls.publish();
            });

            detail::IndividualStartRequest post_sreq;
            post_sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            RunRequest post_rreq;
            post_rreq.intent.start_paused = true;
            RunLent post_lent;
            post_lent.controls = &post_controls;
            runner::RunObservers post_obs;
            post_obs.write_line = [](std::string_view) {};
            post_obs.before_start = [&](const std::shared_ptr<control::Hub>& h) {
                {
                    const std::lock_guard lk(post_mu);
                    post_hub = h;
                }
                post_cv.notify_all();
            };

            const auto post_res = detail::run_initial_individual_peer(post_sreq, post_rreq, post_obs, post_lent);
            post_cv.notify_all();
            driver.join(format_run_text(post_res.report));
            wait_pid_gone(post_pid);
            require(post_res.report.result() == RunResult::Stopped && post_res.report.exit_code() == 0 &&
                        post_res.report.run.has_value() &&
                        post_res.report.run->participants.at(0).startup_connection_id != 0,
                    "post-commit AgentTransport teardown must preserve committed startup_connection_id and Stopped(0):\n" +
                        format_run_text(post_res.report));
        }

        // Immediately following normal Run succeeds cleanly!
        tracker.clear();
        fs::remove(peer_dir / "B.pid");
        write_file_atomic(peer_dir / "B.behaviour", "pid\nrange-variables\n");
        std::shared_ptr<control::Hub> rec_hub;
        detail::IndividualStartRequest ok_sreq;
        ok_sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        ok_sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
        RunRequest ok_rreq;
        ok_rreq.intent.stop_at_ms = 10;
        runner::RunObservers ok_obs;
        ok_obs.write_line = [](std::string_view) {};
        ok_obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { rec_hub = h; };
        const auto ok_res = detail::run_initial_individual_peer(ok_sreq, ok_rreq, ok_obs);
        require(ok_res.report.result() == RunResult::Passed && ok_res.report.exit_code() == 0 &&
                    ok_res.report.run->participants.at(0).startup_connection_id != 0 &&
                    rec_hub != nullptr &&
                    sample_int_of(*rec_hub, "B", *ok_res.report.run->participants.at(0).initial_sample, "u") == 42,
                "recovery Run after pre-commit control disconnect failed:\n" + format_run_text(ok_res.report));
        wait_pid_gone(tracker.spawns_of("B").at(0).pid);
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

        TestThread driver([&] {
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
        }, [&] {
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        const auto res = detail::run_initial_individual_peer(sreq, rreq, {}, lent);
        cap.close();
        driver.join(format_run_text(res.report));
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

        TestThread driver([&] {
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
        }, [&] {
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        const auto res = detail::run_initial_individual_peer(sreq, rreq, {}, lent);
        cap.close();
        driver.join(format_run_text(res.report));
        require(stream.wait_written(scaled_timeout(20s)) && stream.shutdown(),
                "0-time hold unregistered B: stream shutdown failed");
        require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0,
                "0-time hold unregistered B failed:\n" + format_run_text(res.report));
    }
}

void individual_initial_start_post_running_optional_and_scenario_exits(const fs::path& ecu,
                                                                       [[maybe_unused]] const fs::path& helper,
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
        TestThread driver([&] {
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
        }, [&] {
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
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
        hub_cv.notify_all();
        driver.join(format_run_text(res.report));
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

    // Reverse order of startup commitment vs real Hub + HubTransport control-link disconnect:
    // optional sole B disconnects its real SIL Kit control link and exits 7 immediately AFTER
    // startup commitment (Phase::Running opened, startup_connection_id != 0) -> reaps B, records
    // exit-code warning, closes Run cleanly (0 normally, 1 under --strict), followed by fresh 0 ms Run!
    for (const bool strict_mode : {false, true})
    {
        const fs::path sub = dir / (strict_mode ? "post_commit_ctrl_drop_exit7_strict"
                                                : "post_commit_ctrl_drop_exit7_normal");
        const fs::path peer_dir = sub / "diag_b";
        const fs::path b_exe = copy_executable(ecu, peer_dir, "diag_b");
        write_file_atomic(peer_dir / "B.behaviour",
                          "pid\nrange-variables\nstep-variables\n"
                          "drop-control-on-file b.drop b.dropped\n"
                          "exit-on-file b.die7 7\n");
        write_file_atomic(peer_dir / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(b_exe) + "]\n");

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/true);
        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;

        long pidB = 0;
        control::ConnectionId committed_conn = 0;
        TestThread driver([&] {
            wait_for_paused_running_at_zero(controls);
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        "post-commit control drop: hub missing");
                h = hub;
            }
            const auto lv = wait_for_live_first_sample(*h, "B");
            committed_conn = lv.connection_id;
            pidB = read_pid_file(peer_dir / "B.pid");
            // First drop the real SIL Kit control link while Phase::Running is active, then exit 7.
            write_file_atomic(peer_dir / "b.drop", "drop\n");
            wait_for_file_exists(peer_dir / "b.dropped");
            require(!h->latest_of({"B"}).empty() && !h->latest_of({"B"}).front().connected,
                    "post-commit control drop: Hub did not observe control disconnect");
            write_file_atomic(peer_dir / "b.die7", "die\n");
        }, [&] {
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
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
        hub_cv.notify_all();
        driver.join(format_run_text(res.report));
        wait_pid_gone(pidB);

        const std::string text = format_run_text(res.report);
        require(res.report.run.has_value() &&
                    res.report.run->participants.at(0).startup_connection_id == committed_conn &&
                    committed_conn != 0 && !res.report.run->participants.at(0).reap_unconfirmed,
                "post-commit control drop + exit 7: startup_connection_id or reap mismatch:\n" + text);
        require(res.report.errors() == 0 && res.report.warnings() == 1 &&
                    has_finding_code(res.report.findings, "exit-code", config::Severity::Warning),
                "post-commit control drop + exit 7: expected exit-code warning:\n" + text);
        if (!strict_mode)
        {
            require(res.report.ok() && res.report.exit_code() == 0,
                    "post-commit control drop + exit 7 (normal): expected exit_code == 0:\n" + text);
        }
        else
        {
            require(!res.report.ok() && res.report.result() == RunResult::Failed && res.report.exit_code() == 1,
                    "post-commit control drop + exit 7 (--strict): expected Failed(1):\n" + text);
        }
    }
    {
        const fs::path peer_dir = dir / "post_commit_ctrl_drop_exit7_normal" / "diag_b";
        fs::remove(peer_dir / "b.drop");
        fs::remove(peer_dir / "b.dropped");
        fs::remove(peer_dir / "b.die7");
        fs::remove(peer_dir / "B.pid");
        write_file_atomic(peer_dir / "B.behaviour", "pid\nrange-variables\nstep-variables\n");
        std::shared_ptr<control::Hub> hub;
        detail::IndividualStartRequest sreq;
        sreq.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        sreq.initial_inputs = {control::Write{"u", std::int64_t{23}}};
        RunRequest rreq;
        rreq.intent.stop_at_ms = 10;
        runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub = h; };
        const auto fresh = detail::run_initial_individual_peer(sreq, rreq, obs);
        require(fresh.report.result() == RunResult::Passed && fresh.report.exit_code() == 0 &&
                    fresh.report.run->participants.at(0).startup_connection_id != 0 &&
                    hub != nullptr &&
                    sample_int_of(*hub, "B", *fresh.report.run->participants.at(0).initial_sample,
                                  "first_step_ms") == 0 &&
                    sample_int_of(*hub, "B", *fresh.report.run->participants.at(0).initial_sample, "u") == 23,
                "fresh 0 ms Run after post-commit control drop + exit 7 failed:\n" +
                    format_run_text(fresh.report));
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
            bool run_ended = false;
            TestThread driver([&] {
                std::shared_ptr<control::Hub> h;
                {
                    std::unique_lock lock(hub_mu);
                    require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr || run_ended; }) &&
                                hub != nullptr,
                            tag + ": hub missing");
                    h = hub;
                }
                static_cast<void>(wait_for_live_first_sample(*h, "B"));
                const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
                while (controls.phase() != runner::Phase::Running && std::chrono::steady_clock::now() < deadline)
                {
                    const runner::Phase cur = controls.phase();
                    if (cur == runner::Phase::Stopping || cur == runner::Phase::Ended)
                    {
                        break;
                    }
                    std::this_thread::sleep_for(2ms);
                }
                require(controls.phase() == runner::Phase::Running, tag + ": never reached Phase::Running");
                pidB = read_pid_file(peer_dir / "B.pid");
                write_file_atomic(trig_file, "exit0\n");
            }, [&] {
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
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
            {
                const std::lock_guard lock(hub_mu);
                run_ended = true;
            }
            hub_cv.notify_all();
            driver.join(format_run_text(res.report));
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
        choices.record_events = true;
        choices.timeline = process::utf8_from_path(sub / "optional.timeline.json");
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

        TestThread driver([&] {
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
        }, [&] {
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
        cap.close();
        hub_cv.notify_all();
        driver.join(format_run_text(rep));
        require(stream.wait_written(scaled_timeout(20s)) && stream.shutdown(), "batch A+B stream shutdown failed");
        require(rep.run->scenario.timeline_record != nullptr, "missing optional-exit timeline");
        const auto& events = rep.run->scenario.timeline_record->events();
        require(std::count_if(events.begin(), events.end(), [](const auto& e) {
                    return e.participant == "B" && e.level == control::EventLevel::Warning &&
                           e.text == "Runner: ECU process failed";
                }) == 1, "expected one warning for B's confirmed process failure");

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
        std::string output;
        runner::RunObservers obs;
        obs.write_line = [&](std::string_view line) { output.append(line).push_back('\n'); };
        controls.set_phase(runner::Phase::Checking);
        controls.set_time_lock(config::TimeLock{});
        runner::detail::Runner runner_abc(std::move(plan), std::move(obs), nullptr, controls);
        const auto hub = runner_abc.prepare();
        require(hub != nullptr, "Runner::prepare returned null");

        long pidA = 0;
        long pidB = 0;
        long pidC = 0;
        std::atomic<bool> run_ended{false};
        TestThread driver([&] {
            const InvocationRecord recB = tracker_abc.wait_for_spawn("B", 1, &run_ended);
            pidB = recB.pid;

            // Only A waits for B to exit. C can be joining SIL Kit as B leaves.
            wait_pid_exited_or_zombie(pidB);
            write_file_atomic(sub / "a_connect.go", "go\n");

            wait_for_paused_running_at_zero(controls);
            const auto lvA = wait_for_live_first_sample(*hub, "A");
            const auto lvC = wait_for_live_first_sample(*hub, "C");
            require(lvC.snapshot->sequence == 1 && to_ns(lvC.snapshot->time) == 0,
                    "expected C's first sample at step 0");
            pidA = read_pid_file(sub / "A.pid");
            pidC = read_pid_file(sub / "C.pid");

            const auto stop_a = stop_peer_and_wait(controls, "A", lvA.connection_id, lvA.incarnation);
            require(stop_a.completion == runner::PeerStopCompletion::Stopped && !stop_a.forced &&
                        !stop_a.reap_unconfirmed,
                    "3-peer individual stop of A failed: " + stop_a.detail);
            wait_pid_gone(pidA);
            require(controls.phase() == runner::Phase::Running,
                    "3-peer Run closed while optional C was still active");

            const auto after_stop = hub->latest_of({"C"});
            require(!after_stop.empty() && after_stop.front().connected &&
                        after_stop.front().connection_id == lvC.connection_id &&
                        after_stop.front().incarnation == lvC.incarnation,
                    "C did not stay connected through A's individual stop");

            // Trigger C abnormal exit 7 WITHOUT global Stop: Run must close automatically!
            write_file_atomic(sub / "c.die7", "die\n");
        }, [&] {
            write_file_atomic(sub / "a_connect.go", "go\n");
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        RunReport rep;
        rep.check = std::move(checked);
        rep.run = runner_abc.run({});
        rep.findings = runner::assess_run(*rep.run);
        controls.set_phase(runner::Phase::Ended);
        run_ended.store(true, std::memory_order_release);
        const std::string text = output + format_run_text(rep);
        driver.join(text);
        wait_pid_gone(pidB);
        wait_pid_gone(pidC);

        require(rep.run.has_value() && rep.run->end.simulation == runner::SimulationEnd::Ended,
                "3-peer pre-start optional B + C exit 7 must close automatically as Ended:\n" + text);
        require(rep.run->participants.at(1).ending == runner::Ending::ExitedBeforeStart &&
                    rep.run->participants.at(1).exit == process::ExitStatus{7} &&
                    rep.run->participants.at(2).ending == runner::Ending::Exited &&
                    rep.run->participants.at(2).exit == process::ExitStatus{7},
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
            TestThread driver([&] {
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
            }, [&] {
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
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
            cap.close();
            driver.join(format_run_text(res.report));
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
            TestThread driver([&] {
                cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,",
                              "\"paused_at_ns\":0,"});
                pidB = read_pid_file(peer_dir / "B.pid");
                // If submitter construction throws, destroy go before joining killer.
                // A broken promise makes get() throw without triggering the child exit.
                TestThread killer;
                std::promise<void> go;
                const std::shared_future<void> ready = go.get_future().share();
                killer = TestThread([&, ready] {
                    ready.get();
                    write_file_atomic(die_file, "die\n");
                    if ((iter % 2) == 1)
                    {
                        wait_pid_gone(pidB);
                    }
                });
                TestThread submitter([&] {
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
            }, [&] {
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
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
            cap.close();
            driver.join(format_run_text(res.report));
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
        TestThread driver([&] {
            wait_for_paused_running_at_zero(controls);
            const long pidA = read_pid_file(dir_a / "A.pid");
            write_file_atomic(dir_a / "a.exit0", "exit0\n");
            wait_pid_gone(pidA);
        }, [&] {
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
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
        driver.join(format_run_text(res.report));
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
        TestThread driver([&] {
            wait_for_paused_running_at_zero(controls);
            const long pidB = read_pid_file(peer_dir / "B.pid");
            holder_pid.store(read_pid_file(peer_dir / "B-stdout-holder.pid"), std::memory_order_release);
            write_file_atomic(peer_dir / "b.die7", "die\n");
            wait_pid_gone(pidB);
        }, [&] {
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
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
        driver.join(format_run_text(res.report));
        const std::string text = format_run_text(res.report);
        const std::string json = format_run_json(res.report);
        require(!res.report.ok() && res.report.result() == RunResult::Failed && res.report.exit_code() == 1 &&
                    res.report.errors() >= 1 && res.report.run->participants.at(0).reap_unconfirmed &&
                    json.find("\"reap_unconfirmed\": true") != std::string::npos,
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
        TestThread driver([&] {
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
        }, [&] {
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
        hub_cv.notify_all();
        driver.join(format_run_text(res.report));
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
        TestThread driver([&] {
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
        }, [&] {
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
        hub_cv.notify_all();
        driver.join(format_run_text(res.report));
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

    // Real-child launch with relative TMPDIR ("staged_rel_tmp") and child in a separate nested
    // working directory, plus transient 0500 -> 0700 directory permission cleanup retry on POSIX non-root.
    {
        const fs::path rel_root = dir / "relative_tmpdir_and_chmod_retry";
        const fs::path rel_tmp_abs = rel_root / "staged_rel_tmp";
        const fs::path nested_peer_dir = rel_root / "nested" / "child_peer";
        fs::create_directories(rel_tmp_abs);
        const InvocationTracker rel_tracker(rel_root / "invocations");
        const fs::path nested_exe = copy_executable(ecu, nested_peer_dir, "nested_b");
        rel_tracker.enable_in(nested_peer_dir);
        write_file_atomic(nested_peer_dir / "B.behaviour", "pid\nrange-variables\n");
        write_file_atomic(nested_peer_dir / "peer.yaml",
                          "vehicle_sil_peer: 1\nname: B\ncommand: [./" + filename_utf8(nested_exe) + "]\n");

        {
            const ScopedCurrentPath cwd_guard(rel_root);
            const ScopedTempDirEnv rel_env("staged_rel_tmp");

            std::shared_ptr<control::Hub> hub;
            detail::IndividualStartRequest sreq;
            sreq.unregistered_peer_path = process::utf8_from_path(nested_peer_dir / "peer.yaml");
            sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
            RunRequest rreq;
            rreq.intent.stop_at_ms = 10;
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub = h; };

            const auto res = detail::run_initial_individual_peer(sreq, rreq, obs);
            require(res.report.result() == RunResult::Passed && res.report.exit_code() == 0,
                    "relative TMPDIR real-child start failed:\n" + format_run_text(res.report));

            const auto spawns = rel_tracker.spawns_of("B");
            require(spawns.size() == 1 && !spawns[0].initial_inputs.empty(),
                    "relative TMPDIR: expected 1 child spawn with --initial-inputs");
            const fs::path passed_inputs_path = process::path_from_utf8(spawns[0].initial_inputs);
            require(passed_inputs_path.is_absolute(),
                    "relative TMPDIR: parent must pass an absolute --initial-inputs path to child, got '" +
                        spawns[0].initial_inputs + "'");
            require(fs::equivalent(process::path_from_utf8(spawns[0].cwd), nested_peer_dir),
                    "relative TMPDIR: child cwd mismatch (" + spawns[0].cwd + ")");

            const auto& snap = *res.report.run->participants.at(0).initial_sample;
            require(to_ns(snap.time) == 0 && snap.sequence == 1 && hub != nullptr &&
                        sample_int_of(*hub, "B", snap, "u") == 42 &&
                        sample_int_of(*hub, "B", snap, "u_writes") == 1,
                    "relative TMPDIR: expected u=42, u_writes=1 at (0 ns, seq 1)");
            require(!fs::exists(passed_inputs_path) && count_regular_files_in(rel_tmp_abs) == 0,
                    "relative TMPDIR: expected 0 leftover files in staged_rel_tmp");
            wait_pid_gone(spawns[0].pid);
        }

#ifndef _WIN32
        if (::geteuid() != 0)
        {
            // (a) Transient 0500 and 0000 during initial post-individual-stop cleanup, restored to
            //     0700 before Run teardown -> retry removes the temp file cleanly (0 leaked files)!
            const fs::path chmod_tmp = rel_root / "chmod_retry_tmp";
            fs::create_directories(chmod_tmp);
            fs::permissions(chmod_tmp, fs::perms::owner_all);

            for (const fs::perms blocked_perms :
                 {fs::perms::owner_read | fs::perms::owner_exec, fs::perms::none})
            {
                rel_tracker.clear();
                fs::remove(nested_peer_dir / "B.pid");
                const ScopedTempDirEnv chmod_env(process::utf8_from_path(chmod_tmp));
                runner::StopRequests stops;
                runner::RunControls controls(stops, /*start_paused=*/true);
                std::shared_ptr<control::Hub> hub;
                std::mutex hub_mu;
                std::condition_variable hub_cv;

                long pidB = 0;
                fs::path staged_file;
                TestThread driver([&] {
                    wait_for_paused_running_at_zero(controls);
                    std::shared_ptr<control::Hub> h;
                    {
                        std::unique_lock lock(hub_mu);
                        require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                                "chmod retry: hub missing");
                        h = hub;
                    }
                    const auto lv = wait_for_live_first_sample(*h, "B");
                    pidB = read_pid_file(nested_peer_dir / "B.pid");
                    const InvocationRecord rec = rel_tracker.wait_for_spawn("B", 1);
                    staged_file = process::path_from_utf8(rec.initial_inputs);
                    require(fs::exists(staged_file), "chmod retry: staged --initial-inputs file missing while paused");

                    ScopedDirPermissions ro_guard(chmod_tmp, blocked_perms);
                    const auto stop_out = stop_peer_and_wait(controls, "B", lv.connection_id, lv.incarnation);
                    require(stop_out.completion == runner::PeerStopCompletion::Stopped && !stop_out.forced &&
                                !stop_out.reap_unconfirmed,
                            "chmod retry: individual stop failed: " + stop_out.detail);
                    wait_pid_gone(pidB);
                    // Restore 0700 after the blocked first cleanup attempt and verify the file is still
                    // present before global Stop triggers final Run teardown retry!
                    ro_guard.restore();
                    require(fs::exists(staged_file),
                            "chmod retry: expected restricted directory permissions to block first unlink attempt");

                    stops.request(runner::stop_source::kStopCommand);
                    controls.publish();
                }, [&] {
                    stops.request(runner::stop_source::kStopCommand);
                    controls.publish();
                });

                detail::IndividualStartRequest sreq;
                sreq.unregistered_peer_path = process::utf8_from_path(nested_peer_dir / "peer.yaml");
                sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
                RunRequest rreq;
                rreq.intent.start_paused = true;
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
                hub_cv.notify_all();
                driver.join(format_run_text(res.report));
                require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0,
                        "chmod retry Run failed:\n" + format_run_text(res.report));
                require(!fs::exists(staged_file) && count_regular_files_in(chmod_tmp) == 0,
                        "chmod retry: expected 0 leaked files after restoring 0700 before Run teardown");
            }

            // (b) Permanent 0500 across Run teardown too: teardown finishes cleanly without throwing or
            //     hanging, and reports non-zero Failed(1) because temporary initial-inputs file removal
            //     could not be confirmed; once permissions are restored, a subsequent Run succeeds cleanly.
            rel_tracker.clear();
            fs::remove(nested_peer_dir / "B.pid");
            {
                const ScopedTempDirEnv chmod_env(process::utf8_from_path(chmod_tmp));
                std::optional<ScopedDirPermissions> perm_guard;
                runner::StopRequests stops;
                runner::RunControls controls(stops, /*start_paused=*/true);
                long pidB = 0;
                TestThread driver([&] {
                    wait_for_paused_running_at_zero(controls);
                    pidB = read_pid_file(nested_peer_dir / "B.pid");
                    perm_guard.emplace(chmod_tmp, fs::perms::owner_read | fs::perms::owner_exec);
                    stops.request(runner::stop_source::kStopCommand);
                    controls.publish();
                }, [&] {
                    stops.request(runner::stop_source::kStopCommand);
                    controls.publish();
                });

                detail::IndividualStartRequest sreq;
                sreq.unregistered_peer_path = process::utf8_from_path(nested_peer_dir / "peer.yaml");
                sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
                RunRequest rreq;
                rreq.intent.start_paused = true;
                RunLent lent;
                lent.controls = &controls;
                runner::RunObservers obs;
                obs.write_line = [](std::string_view) {};

                const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
                driver.join(format_run_text(res.report));
                wait_pid_gone(pidB);
                const std::string text = format_run_text(res.report);
                const std::string json = format_run_json(res.report);
                require(!res.report.ok() && res.report.result() == RunResult::Failed &&
                            res.report.exit_code() == 1 && res.report.run.has_value() &&
                            !res.report.run->participants.at(0).reap_unconfirmed &&
                            res.report.run->participants.at(0).initial_inputs_cleanup_unconfirmed &&
                            has_finding_code(res.report.findings, "participant-failed", config::Severity::Error) &&
                            text.find("could not confirm temporary initial-inputs file removal") != std::string::npos &&
                            json.find("\"reap_unconfirmed\"") == std::string::npos &&
                            json.find("\"result\": \"failed\"") != std::string::npos,
                        "permanent 0500 teardown must report Failed(1) without JSON reap_unconfirmed when process reaping succeeded:\n" +
                            text + "\n" + json);
                if (perm_guard)
                {
                    perm_guard->restore();
                }
                for (const auto& entry : fs::directory_iterator(chmod_tmp))
                {
                    fs::remove_all(entry.path());
                }

                // Subsequent Run after restoring writable TMPDIR succeeds with exit_code() == 0 and 0 leftovers.
                rel_tracker.clear();
                fs::remove(nested_peer_dir / "B.pid");
                detail::IndividualStartRequest next_sreq;
                next_sreq.unregistered_peer_path = process::utf8_from_path(nested_peer_dir / "peer.yaml");
                next_sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
                RunRequest next_rreq;
                next_rreq.intent.stop_at_ms = 10;
                runner::RunObservers next_obs;
                next_obs.write_line = [](std::string_view) {};
                const auto next_res = detail::run_initial_individual_peer(next_sreq, next_rreq, next_obs);
                require(next_res.report.ok() && next_res.report.result() == RunResult::Passed &&
                            next_res.report.exit_code() == 0 && count_regular_files_in(chmod_tmp) == 0,
                        "recovery Run after permanent 0500 cleanup failed:\n" + format_run_text(next_res.report));
                fs::remove_all(chmod_tmp);
            }
        }
#else
        {
            // Windows NTFS share-lock unlink denial (CreateFileW without FILE_SHARE_DELETE):
            //  (a) transient lock during individual stop -> retry on Run teardown deletes cleanly;
            //  (b) persistent lock across Run teardown -> Failed(1) with participant-failed Error and
            //      JSON reap_unconfirmed omitted (process reaping succeeded), followed by clean recovery.
            const fs::path lock_tmp = rel_root / "share_lock_retry_tmp";
            fs::create_directories(lock_tmp);
            const ScopedTempDirEnv lock_env(process::utf8_from_path(lock_tmp));

            rel_tracker.clear();
            fs::remove(nested_peer_dir / "B.pid");
            {
                runner::StopRequests stops;
                runner::RunControls controls(stops, /*start_paused=*/true);
                std::shared_ptr<control::Hub> hub;
                std::mutex hub_mu;
                std::condition_variable hub_cv;
                long pidB = 0;
                fs::path staged_file;
                TestThread driver([&] {
                    wait_for_paused_running_at_zero(controls);
                    std::shared_ptr<control::Hub> h;
                    {
                        std::unique_lock lock(hub_mu);
                        require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                                "share-lock retry: hub missing");
                        h = hub;
                    }
                    const auto lv = wait_for_live_first_sample(*h, "B");
                    pidB = read_pid_file(nested_peer_dir / "B.pid");
                    const InvocationRecord rec = rel_tracker.wait_for_spawn("B", 1);
                    staged_file = process::path_from_utf8(rec.initial_inputs);
                    require(fs::exists(staged_file), "share-lock retry: staged file missing while paused");

                    ScopedWindowsShareLock lock_guard(staged_file);
                    const auto stop_out = stop_peer_and_wait(controls, "B", lv.connection_id, lv.incarnation);
                    require(stop_out.completion == runner::PeerStopCompletion::Stopped && !stop_out.forced &&
                                !stop_out.reap_unconfirmed,
                            "share-lock retry: individual stop failed: " + stop_out.detail);
                    wait_pid_gone(pidB);
                    lock_guard.close();
                    require(fs::exists(staged_file),
                            "share-lock retry: expected open handle without FILE_SHARE_DELETE to block first unlink");

                    stops.request(runner::stop_source::kStopCommand);
                    controls.publish();
                }, [&] {
                    stops.request(runner::stop_source::kStopCommand);
                    controls.publish();
                });

                detail::IndividualStartRequest sreq;
                sreq.unregistered_peer_path = process::utf8_from_path(nested_peer_dir / "peer.yaml");
                sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
                RunRequest rreq;
                rreq.intent.start_paused = true;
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
                hub_cv.notify_all();
                driver.join(format_run_text(res.report));
                require(res.report.result() == RunResult::Stopped && res.report.exit_code() == 0,
                        "share-lock retry Run failed:\n" + format_run_text(res.report));
                require(!fs::exists(staged_file) && count_regular_files_in(lock_tmp) == 0,
                        "share-lock retry: expected 0 leaked files after closing lock handle before Run teardown");
            }

            rel_tracker.clear();
            fs::remove(nested_peer_dir / "B.pid");
            {
                std::optional<ScopedWindowsShareLock> persistent_lock;
                runner::StopRequests stops;
                runner::RunControls controls(stops, /*start_paused=*/true);
                long pidB = 0;
                TestThread driver([&] {
                    wait_for_paused_running_at_zero(controls);
                    pidB = read_pid_file(nested_peer_dir / "B.pid");
                    const InvocationRecord rec = rel_tracker.wait_for_spawn("B", 1);
                    persistent_lock.emplace(process::path_from_utf8(rec.initial_inputs));
                    stops.request(runner::stop_source::kStopCommand);
                    controls.publish();
                }, [&] {
                    stops.request(runner::stop_source::kStopCommand);
                    controls.publish();
                });

                detail::IndividualStartRequest sreq;
                sreq.unregistered_peer_path = process::utf8_from_path(nested_peer_dir / "peer.yaml");
                sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
                RunRequest rreq;
                rreq.intent.start_paused = true;
                RunLent lent;
                lent.controls = &controls;
                runner::RunObservers obs;
                obs.write_line = [](std::string_view) {};

                const auto res = detail::run_initial_individual_peer(sreq, rreq, obs, lent);
                driver.join(format_run_text(res.report));
                wait_pid_gone(pidB);
                const std::string text = format_run_text(res.report);
                const std::string json = format_run_json(res.report);
                require(!res.report.ok() && res.report.result() == RunResult::Failed &&
                            res.report.exit_code() == 1 && res.report.run.has_value() &&
                            !res.report.run->participants.at(0).reap_unconfirmed &&
                            res.report.run->participants.at(0).initial_inputs_cleanup_unconfirmed &&
                            has_finding_code(res.report.findings, "participant-failed", config::Severity::Error) &&
                            text.find("could not confirm temporary initial-inputs file removal") != std::string::npos &&
                            json.find("\"reap_unconfirmed\"") == std::string::npos &&
                            json.find("\"result\": \"failed\"") != std::string::npos,
                        "persistent share-lock teardown must report Failed(1) without JSON reap_unconfirmed:\n" +
                            text + "\n" + json);
                persistent_lock.reset();
                for (const auto& entry : fs::directory_iterator(lock_tmp))
                {
                    fs::remove_all(entry.path());
                }

                rel_tracker.clear();
                fs::remove(nested_peer_dir / "B.pid");
                detail::IndividualStartRequest next_sreq;
                next_sreq.unregistered_peer_path = process::utf8_from_path(nested_peer_dir / "peer.yaml");
                next_sreq.initial_inputs = {control::Write{"u", std::int64_t{42}}};
                RunRequest next_rreq;
                next_rreq.intent.stop_at_ms = 10;
                runner::RunObservers next_obs;
                next_obs.write_line = [](std::string_view) {};
                const auto next_res = detail::run_initial_individual_peer(next_sreq, next_rreq, next_obs);
                require(next_res.report.ok() && next_res.report.result() == RunResult::Passed &&
                            next_res.report.exit_code() == 0 && count_regular_files_in(lock_tmp) == 0,
                        "recovery Run after persistent share-lock cleanup failed:\n" +
                            format_run_text(next_res.report));
            }
            fs::remove_all(lock_tmp);
        }
#endif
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
