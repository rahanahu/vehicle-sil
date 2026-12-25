// SPDX-License-Identifier: MIT
#include "run_participants.hpp"
#include "run_faults.hpp"

#include "vehicle_sil/runner/detail/run_words.hpp"
#include "vehicle_sil/runner/run_events.hpp"

#include "vehicle_sil/core/participant_runtime.hpp"

#include <silkit/services/orchestration/string_utils.hpp>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <exception>
#include <string_view>
#include <system_error>
#include <thread>
#include <utility>

#ifndef _WIN32
#include <csignal>
#include <cstdlib>
#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#endif

namespace vehicle_sil::runner {

bool detail::is_os_forced_exit(const process::ExitStatus& status, bool windows) noexcept
{
    if (windows)
    {
        return !status.signal.has_value() && status.code == process::Process::kWindowsForceStopExitCode;
    }
#ifndef _WIN32
    return status.signal.has_value() && *status.signal == SIGKILL;
#else
    return status.signal.has_value() && *status.signal == 9;
#endif
}

std::int64_t detail::ecu_start_timeout_ms(const config::SimulationConfig& config, bool stands_still_before_start,
                                              std::int64_t start_timeout_ms, std::int64_t stop_timeout_ms,
                                              std::int64_t margin_ms)
{
    // The launcher waits start_timeout_ms for the start and then stops the participants within
    // stop_timeout_ms; the ECU must not give up first (it would end, and the launcher would name it
    // instead of who did not join). 10 s more (default margin_ms) for a slow machine; never more than ecu_main accepts.
    // A start that waits for someone to start a participant by hand may take any time, and so may
    // one that stands still before the first step until a control client's command: the ECUs are
    // not Running before it, and a limit of theirs would end the run while it stands still.
    if (config::waits_for_manual(config) || stands_still_before_start)
    {
        return config::kMaxMillis;
    }
    return std::min(start_timeout_ms + stop_timeout_ms + margin_ms, config::kMaxMillis);
}

detail::StopRequest detail::record_stop_request(ParticipantRun& run, bool sent, const std::optional<process::ExitStatus>& status)
{
    if (sent)
    {
        return StopRequest::Sent;
    }
    if (status)
    {
        run.exit = status;
        run.ending = Ending::Exited;
        run.stopped_after_end = false;
        run.end_cut_short = false;
        return StopRequest::HadEnded;
    }
    run.stop_request_failed = true;
    return StopRequest::CannotSend;
}

bool detail::confirm_tree_reaped(const std::function<bool()>& is_reaped,
                                 const std::function<void()>& retry_kill,
                                 std::chrono::milliseconds timeout)
{
    if (is_reaped())
    {
        return true;
    }
    if (retry_kill)
    {
        retry_kill();
    }
    if (is_reaped())
    {
        return true;
    }
    const auto deadline = std::chrono::steady_clock::now() + std::max(timeout, std::chrono::milliseconds(0));
    std::chrono::milliseconds poll{1};
    constexpr std::chrono::milliseconds kMaxPoll{5};
    while (!is_reaped())
    {
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline)
        {
            return false;
        }
        std::this_thread::sleep_for(std::min<std::chrono::steady_clock::duration>(poll, deadline - now));
        poll = std::min(poll * 2, kMaxPoll);
    }
    return true;
}

std::string detail::shell_command_line(const std::string& executable, const std::vector<std::string>& arguments)
{
    const auto quoted = [](const std::string& word) {
#ifdef _WIN32
        // CommandLineToArgvW and the C runtimes: backslashes are literal unless before a quote.
        // Also in quotes: what cmd.exe would read as its own (&, |, <, >, ^), and what PowerShell
        // would (a,b unquoted is an array, given as two arguments; ';' ends a statement); cmd.exe's
        // %...% cannot be kept from it.
        if (!word.empty() && word.find_first_of(" \t\"&|<>^,;") == std::string::npos)
        {
            return word;
        }
        std::string out = "\"";
        std::size_t backslashes = 0;
        for (const char c : word)
        {
            if (c == '\\')
            {
                ++backslashes;
                continue;
            }
            out.append(c == '"' ? backslashes * 2 + 1 : backslashes, '\\');
            backslashes = 0;
            out += c;
        }
        out.append(backslashes * 2, '\\');
        return out + "\"";
#else
        const bool plain = !word.empty() && std::all_of(word.begin(), word.end(), [](unsigned char c) {
            return std::isalnum(c) != 0 || std::string_view("%+,-./:=@_").find(static_cast<char>(c)) != std::string_view::npos;
        });
        if (plain)
        {
            return word;
        }
        std::string out = "'";
        for (const char c : word)
        {
            out += c == '\'' ? std::string("'\\''") : std::string(1, c);
        }
        return out + "'";
#endif
    };
    std::string line = quoted(executable);
    for (const auto& argument : arguments)
    {
        line += ' ' + quoted(argument);
    }
    return line;
}

namespace detail {

namespace {

namespace orch = SilKit::Services::Orchestration;

/// `path` without its "." parts ("dir/./engine" as "dir/engine"); ".." stays (it may cross a
/// symbolic link).
std::filesystem::path without_dots(const std::filesystem::path& path)
{
    std::filesystem::path out;
    for (const auto& part : path)
    {
        if (part != ".")
        {
            out /= part;
        }
    }
    return out;
}

std::string command_text(const std::filesystem::path& executable, const std::vector<std::string>& arguments)
{
    std::string out = process::shown_path(executable);
    for (const auto& argument : arguments)
    {
        out += ' ';
        const bool plain = !argument.empty() && argument.find_first_of(" \t\"'") == std::string::npos;
        out += plain ? argument : "'" + argument + "'";
    }
    return out;
}

#ifndef _WIN32
constexpr std::size_t kSocketNameLen = 28; // "vsil-<16 lower hex>.silkit"
constexpr std::size_t kSocketDirSuffixLen = 11; // "vsil-XXXXXX"
constexpr std::size_t kMaxSunPath = sizeof(sockaddr_un::sun_path) - 1;

std::string trim_trailing_slashes(std::string path)
{
    while (path.size() > 1 && path.back() == '/')
    {
        path.pop_back();
    }
    return path;
}

bool base_fits_sun_path(const std::string& base)
{
    if (base.empty())
    {
        return false;
    }
    const std::size_t sep = base.back() == '/' ? 0 : 1;
    // "<base>/vsil-XXXXXX/vsil-<16hex>.silkit"
    return base.size() + sep + kSocketDirSuffixLen + 1 + kSocketNameLen <= kMaxSunPath;
}

bool is_vsil_socket_name(std::string_view name) noexcept
{
    if (name.size() != kSocketNameLen)
    {
        return false;
    }
    if (name.substr(0, 5) != "vsil-" || name.substr(21) != ".silkit")
    {
        return false;
    }
    for (std::size_t i = 5; i < 21; ++i)
    {
        const char c = name[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')))
        {
            return false;
        }
    }
    return true;
}
#endif

} // namespace

RunSocketDir::~RunSocketDir()
{
    cleanup();
}

void RunSocketDir::ensure_created()
{
#ifndef _WIN32
    if (attempted_)
    {
        return;
    }
    attempted_ = true;

    std::string base;
    std::error_code ec;
    const std::filesystem::path temp = std::filesystem::temp_directory_path(ec);
    if (!ec && !temp.empty() && temp.is_absolute() && std::filesystem::is_directory(temp, ec) && !ec)
    {
        std::string candidate = trim_trailing_slashes(temp.native());
        if (::access(candidate.c_str(), W_OK | X_OK) == 0 && base_fits_sun_path(candidate))
        {
            base = std::move(candidate);
        }
    }
    if (base.empty())
    {
        ec.clear();
        const std::filesystem::path fallback("/tmp");
        if (std::filesystem::is_directory(fallback, ec) && !ec && base_fits_sun_path("/tmp"))
        {
            base = "/tmp";
        }
    }
    if (base.empty())
    {
        return;
    }

    std::string tmpl = (base.back() == '/' ? base : base + "/") + "vsil-XXXXXX";
    if (::mkdtemp(tmpl.data()) == nullptr)
    {
        return;
    }
    struct stat st{};
    if (::lstat(tmpl.c_str(), &st) != 0 || !S_ISDIR(st.st_mode) || st.st_uid != ::getuid())
    {
        return;
    }
    dir_ = std::move(tmpl);
    dev_ = st.st_dev;
    ino_ = st.st_ino;
#endif
}

void RunSocketDir::cleanup() noexcept
{
#ifndef _WIN32
    if (dir_.empty())
    {
        return;
    }
    const std::string path = std::move(dir_);
    dir_.clear();

    const int dirfd = ::open(path.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (dirfd < 0)
    {
        return;
    }
    struct stat st{};
    if (::fstat(dirfd, &st) != 0 || !S_ISDIR(st.st_mode) || st.st_dev != dev_ || st.st_ino != ino_ || st.st_uid != ::getuid())
    {
        ::close(dirfd);
        return;
    }
    DIR* const dir = ::fdopendir(dirfd);
    if (dir == nullptr)
    {
        ::close(dirfd);
        return;
    }
    const int fd = ::dirfd(dir);
    if (fd >= 0)
    {
        while (const struct dirent* const entry = ::readdir(dir))
        {
            const std::string_view name(entry->d_name);
            if (!is_vsil_socket_name(name))
            {
                continue;
            }
            struct stat entry_st{};
            if (::fstatat(fd, entry->d_name, &entry_st, AT_SYMLINK_NOFOLLOW) == 0 && S_ISSOCK(entry_st.st_mode))
            {
                static_cast<void>(::unlinkat(fd, entry->d_name, 0));
            }
        }
    }
    ::closedir(dir);
    static_cast<void>(::rmdir(path.c_str()));
#endif
}

std::vector<std::string> participant_arguments(const config::SimulationConfig& config, const config::ParticipantConfig& participant,
                                               const std::string& registry_uri, bool stands_still_before_start,
                                               bool sample_every_step, std::int64_t start_timeout_ms,
                                               std::int64_t stop_timeout_ms, std::int64_t ecu_start_margin_ms,
                                               bool autonomous_batch_start)
{
    const std::vector<std::string> rest(participant.command.begin() + (participant.command.empty() ? 0 : 1),
                                        participant.command.end());
    std::vector<std::string> arguments;
    if (participant.describe)
    {
        arguments = config::expand_placeholders(rest, "", "");
        arguments.insert(arguments.end(), {"--name", participant.name, "--registry-uri", registry_uri, "--start-timeout-ms",
                                           std::to_string(ecu_start_timeout_ms(config, stands_still_before_start, start_timeout_ms,
                                                                               stop_timeout_ms, ecu_start_margin_ms))});
    }
    else
    {
        arguments = config::expand_placeholders(rest, registry_uri, participant.name);
    }
    // After the placeholders are replaced: a network's name with "{name}" in it stays as it is.
    const std::vector<std::string> renames = config::map_network_arguments(participant);
    arguments.insert(arguments.end(), renames.begin(), renames.end());
    const std::vector<std::string> nodes = config::j1939_node_arguments(participant);
    arguments.insert(arguments.end(), nodes.begin(), nodes.end());
    if (sample_every_step &&
        std::find(arguments.begin(), arguments.end(), ecu_executable::kSampleEveryStepArgument) == arguments.end())
    {
        arguments.emplace_back(ecu_executable::kSampleEveryStepArgument);
    }
    if (autonomous_batch_start && participant.describe &&
        std::find(arguments.begin(), arguments.end(), ecu_executable::kAutonomousBatchStartArgument) == arguments.end())
    {
        arguments.emplace_back(ecu_executable::kAutonomousBatchStartArgument);
    }
    return arguments;
}

std::size_t start_worker_count(std::size_t task_count, unsigned int hardware_threads) noexcept
{
    if (task_count <= 1)
    {
        return task_count;
    }
    const std::size_t cap = std::clamp<std::size_t>(hardware_threads, 1, kMaxStartConcurrency);
    return std::min(task_count, cap);
}

ChildOutputGate::ChildOutputGate(LineSink forward, std::size_t max_buffered_lines) :
  forward_(std::move(forward)), max_buffered_lines_(max_buffered_lines)
{
}

void ChildOutputGate::on_line(std::string_view line)
{
    {
        std::unique_lock<std::mutex> lock(mutex_);
        if (state_ == State::Buffering)
        {
            if (early_lines_.size() < max_buffered_lines_)
            {
                early_lines_.emplace_back(line);
                return;
            }
            cv_.wait(lock, [this] { return state_ != State::Buffering; });
        }
        if (state_ != State::Released)
        {
            return;
        }
    }
    if (forward_)
    {
        forward_(line);
    }
}

std::vector<std::string> ChildOutputGate::release()
{
    std::vector<std::string> buffered;
    {
        const std::lock_guard<std::mutex> lock(mutex_);
        state_ = State::Released;
        buffered = std::move(early_lines_);
    }
    cv_.notify_all();
    return buffered;
}

void ChildOutputGate::abandon() noexcept
{
    {
        const std::lock_guard<std::mutex> lock(mutex_);
        if (state_ != State::Buffering)
        {
            return;
        }
        state_ = State::Abandoned;
        early_lines_.clear();
    }
    cv_.notify_all();
}

std::vector<StartSlot> run_start_tasks(const std::vector<StartTask>& tasks, const StartTaskSpawner& spawn,
                                       bool allow_parallel, std::size_t max_workers_override)
{
    std::vector<StartSlot> slots(tasks.size());
    if (tasks.empty())
    {
        return slots;
    }

    struct AbandonOnException
    {
        const std::vector<StartTask>& task_list;
        bool completed = false;
        ~AbandonOnException()
        {
            if (completed)
            {
                return;
            }
            for (const StartTask& task : task_list)
            {
                if (task.gate)
                {
                    task.gate->abandon();
                }
            }
        }
    } guard{tasks};

    std::atomic<bool> stop_spawning{false};
    const auto run_one = [&](std::size_t task_index) {
        const StartTask& task = tasks[task_index];
        StartSlot& slot = slots[task_index];
        slot.skipped = false;
        try
        {
            slot.pid = spawn(task_index, task);
            slot.started = true;
        }
        catch (const process::StartError& e)
        {
            slot.start_error = one_line(e.what());
            if (task.stops_on_failure)
            {
                stop_spawning.store(true, std::memory_order_release);
            }
        }
    };

    const std::size_t worker_count = [&]() -> std::size_t {
        if (!allow_parallel || tasks.size() <= 1)
        {
            return 1;
        }
        if (max_workers_override > 0)
        {
            return std::min(tasks.size(), std::clamp<std::size_t>(max_workers_override, 1, kMaxStartConcurrency));
        }
        return start_worker_count(tasks.size(), std::thread::hardware_concurrency());
    }();

    if (worker_count <= 1)
    {
        for (std::size_t i = 0; i < tasks.size(); ++i)
        {
            if (stop_spawning.load(std::memory_order_acquire))
            {
                break;
            }
            run_one(i);
        }
        guard.completed = true;
        return slots;
    }

    std::atomic<std::size_t> next{0};
    std::mutex error_mutex;
    std::exception_ptr first_error;

    const auto worker = [&] {
        try
        {
            for (;;)
            {
                if (stop_spawning.load(std::memory_order_acquire))
                {
                    return;
                }
                const std::size_t index = next.fetch_add(1, std::memory_order_relaxed);
                if (index >= tasks.size() || stop_spawning.load(std::memory_order_acquire))
                {
                    return;
                }
                run_one(index);
            }
        }
        catch (...)
        {
            stop_spawning.store(true, std::memory_order_release);
            const std::lock_guard<std::mutex> lock(error_mutex);
            if (!first_error)
            {
                first_error = std::current_exception();
            }
        }
    };

    struct JoinAll
    {
        std::vector<std::thread> threads;
        ~JoinAll()
        {
            for (std::thread& t : threads)
            {
                if (t.joinable())
                {
                    t.join();
                }
            }
        }
    };

    {
        JoinAll pool;
        pool.threads.reserve(worker_count - 1);
        for (std::size_t w = 1; w < worker_count; ++w)
        {
            try
            {
                pool.threads.emplace_back(worker);
            }
            catch (...)
            {
                break;
            }
        }
        worker();
    }

    if (first_error)
    {
        std::rethrow_exception(first_error);
    }
    guard.completed = true;
    return slots;
}

RunParticipants::RunParticipants(const RunContext& ctx, RunOutput& out, RunOutcome& outcome, std::filesystem::path base) :
  ctx_(ctx), out_(out), outcome_(outcome), base_(std::move(base))
{
    gates_.resize(ctx.config.participants.size());
    children_.resize(ctx.config.participants.size());
}

template <class Done>
Waited RunParticipants::wait_until(std::chrono::milliseconds timeout, int interrupts_allowed, Done done)
{
    const auto deadline = std::chrono::steady_clock::now() + timeout;
    const auto interrupted = [this, interrupts_allowed] { return ctx_.interrupts() > interrupts_allowed; };
    std::chrono::milliseconds poll{1};
    constexpr std::chrono::milliseconds kMaxPoll{5};
    while (!done())
    {
        if (interrupted())
        {
            return done() ? Waited::Done : Waited::Interrupted;
        }
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline)
        {
            return Waited::TimedOut;
        }
        std::this_thread::sleep_for(std::min<std::chrono::steady_clock::duration>(poll, deadline - now));
        poll = std::min(poll * 2, kMaxPoll);
    }
    return Waited::Done;
}

bool RunParticipants::start_children(const std::string& uri, Which which)
{
    std::vector<std::unique_ptr<process::Process>> staged(ctx_.config.participants.size());
    const StartTaskSpawner spawn = [&staged](std::size_t /*task_index*/, const StartTask& task) -> long {
        process::ProcessOptions options;
        options.working_directory = task.working_directory;
        options.input = task.cooperative_stop_stdin;
        const std::shared_ptr<ChildOutputGate> gate = task.gate;
        options.on_line = [gate](process::Stream, std::string_view line) { gate->on_line(line); };
        options.environment = task.environment;
        try
        {
            auto proc = std::make_unique<process::Process>(task.executable, task.arguments, std::move(options));
            const long pid = proc->id();
            staged[task.participant_index] = std::move(proc);
            return pid;
        }
        catch (const process::StartError&)
        {
            throw;
        }
        catch (const std::system_error& e)
        {
            throw process::StartError(e.what(), process::StartError::Cause::System);
        }
    };
    const auto claim = [this, &staged](std::size_t /*task_index*/, std::size_t participant_index) {
        children_[participant_index] = std::move(staged[participant_index]);
    };
    return start_children_with(uri, which, spawn, claim, kPlatformAllowsParallelProcessStart);
}

bool RunParticipants::start_children_with(
    const std::string& uri, Which which, const StartTaskSpawner& spawn,
    const std::function<void(std::size_t task_index, std::size_t participant_index)>& claim,
    bool allow_parallel, std::size_t max_workers_override)
{
    enum class EntryKind
    {
        OtherPass,
        Disabled,
        Manual,
        Task,
    };
    struct EntryPlan
    {
        EntryKind kind = EntryKind::OtherPass;
        std::size_t task_index = 0;
        std::filesystem::path executable{};
        std::string written_executable{};
        std::vector<std::string> arguments{};
        std::filesystem::path working_directory{};
    };

    const auto workDir = without_dots(std::filesystem::absolute(base_));
#ifndef _WIN32
    if (!config::registry_on_network(ctx_.config))
    {
        for (std::size_t i = 0; i < ctx_.config.participants.size(); ++i)
        {
            const config::ParticipantConfig& p = ctx_.config.participants[i];
            if (ctx_.plan.members[i].outside.has_value() == (which == Which::Bridges) && p.enabled && !p.manual)
            {
                socket_dir_.ensure_created();
                break;
            }
        }
    }
#endif

    const auto normalize_participant_executable = [](const std::filesystem::path& path) {
#ifdef _WIN32
        return process::normalize_executable_path(path);
#else
        return without_dots(std::filesystem::absolute(path));
#endif
    };
    const std::string listen_value(config::listen_variable_value(ctx_.config));

    // Prepare (main thread, configuration order): classify participants and build StartTasks
    // without emitting events or holding RunOutput's lock.
    std::vector<EntryPlan> entries(ctx_.config.participants.size());
    std::vector<StartTask> tasks;
    tasks.reserve(ctx_.config.participants.size());
    for (std::size_t i = 0; i < ctx_.config.participants.size(); ++i)
    {
        const config::ParticipantConfig& p = ctx_.config.participants[i];
        const std::optional<config::NetworkOutside>& outside = ctx_.plan.members[i].outside;
        const bool bridge = outside.has_value();
        if (bridge != (which == Which::Bridges))
        {
            continue;
        }
        if (!p.enabled)
        {
            entries[i].kind = EntryKind::Disabled;
            continue;
        }
        // The one list for the process, the command to start it by hand and the events. A bridge's
        // as the check showed it (no placeholders: an adapter's name may have "{name}" in it).
        std::vector<std::string> arguments;
        if (bridge)
        {
            arguments = config::bridge_run_arguments(*outside, uri, ctx_.plan.start_timeout_ms);
        }
        else
        {
            arguments = participant_arguments(ctx_.config, p, uri, ctx_.holds(), ctx_.plan.members[i].sample_every_step,
                                              ctx_.plan.start_timeout_ms, ctx_.plan.stop_timeout_ms,
                                              ctx_.plan.ecu_start_margin.count(), ctx_.plan.autonomous_batch_start);
        }
        const std::filesystem::path& checked_executable = ctx_.check.participants[i].executable;
        const std::filesystem::path participantWorkDir =
            p.base_dir.empty() ? workDir : without_dots(std::filesystem::absolute(p.base_dir));
        if (p.manual)
        {
            entries[i].kind = EntryKind::Manual;
            entries[i].executable =
                checked_executable.empty() ? std::filesystem::path{} : normalize_participant_executable(checked_executable);
            entries[i].written_executable =
                p.command.empty() ? std::string{} : config::expand_placeholders({p.command.front()}, "", "").front();
            entries[i].arguments = std::move(arguments);
            entries[i].working_directory = participantWorkDir;
            continue;
        }

        const std::filesystem::path executable = normalize_participant_executable(checked_executable);
        StartTask task;
        task.participant_index = i;
        task.stops_on_failure = p.required || bridge;
        task.cooperative_stop_stdin = ctx_.plan.autonomous_batch_start && !bridge && p.describe;
        task.executable = executable;
        task.arguments = std::move(arguments);
        // A bridge in its own directory (bridge_working_directory()), a peer-referenced participant
        // in its peer definition file's directory, and a direct participant in the configuration
        // file's directory.
        task.working_directory = bridge ? config::bridge_working_directory(executable) : participantWorkDir;
        // Always, so that the value decides and not one that the launcher inherited: "1" if other
        // computers may reach the registry, although these participants connect to it at a loopback
        // address (uri_for_participants()), so that they do not listen on loopback only; else "0".
        task.environment.emplace_back(kListenOnNetworkVariable, listen_value);
        // Always set explicitly so ONLY a launcher-provisioned dedicated cooperative-stop stdin
        // pipe opts an autonomous managed standard ECU into stdin-EOF cooperative shutdown.
        task.environment.emplace_back("VEHICLE_SIL_COOPERATIVE_STOP_STDIN", task.cooperative_stop_stdin ? "1" : "0");
#ifndef _WIN32
        // Always, so that an inherited value does not leak into network runs or when no per-run
        // directory was created (an empty value clears any inherited one).
        task.environment.emplace_back(kSocketDirectoryVariable, socket_dir_.path());
#endif
        task.gate = std::make_shared<ChildOutputGate>([this, i](std::string_view line) { out_.on_line(i, line); });
        entries[i].kind = EntryKind::Task;
        entries[i].task_index = tasks.size();
        tasks.push_back(std::move(task));
    }

    struct AbandonUnclaimedGates
    {
        const std::vector<StartTask>& task_list;
        ~AbandonUnclaimedGates()
        {
            for (const StartTask& task : task_list)
            {
                if (task.gate)
                {
                    task.gate->abandon();
                }
            }
        }
    } abandon_unclaimed{tasks};

    // Execute child starts (bounded parallel on Windows, main-thread sequential on POSIX).
    const std::vector<StartSlot> slots = run_start_tasks(tasks, spawn, allow_parallel, max_workers_override);

    std::size_t first_fatal_index = ctx_.config.participants.size();
    for (std::size_t t = 0; t < tasks.size(); ++t)
    {
        if (!slots[t].start_error.empty() && tasks[t].stops_on_failure)
        {
            first_fatal_index = std::min(first_fatal_index, tasks[t].participant_index);
        }
    }

    // Fold in configuration order (main thread): emit disabled/manual/started/not_started in
    // file order, claim every started child so end_children() reaps it even on partial failure, and
    // drain each child's ChildOutputGate under RunOutput::hold() right after its `started` event.
    bool ok = true;
    for (std::size_t i = 0; i < entries.size(); ++i)
    {
        const config::ParticipantConfig& p = ctx_.config.participants[i];
        ParticipantRun& run = outcome_.participants[i];
        switch (entries[i].kind)
        {
        case EntryKind::OtherPass:
            break;
        case EntryKind::Disabled:
            if (i < first_fatal_index)
            {
                out_.say("not starting " + p.name + ": disabled");
            }
            break;
        case EntryKind::Manual:
            if (i < first_fatal_index)
            {
                show_manual(p, entries[i].executable, entries[i].written_executable, entries[i].arguments,
                            entries[i].working_directory);
            }
            break;
        case EntryKind::Task:
        {
            const std::size_t t = entries[i].task_index;
            const StartTask& task = tasks[t];
            const StartSlot& slot = slots[t];
            if (slot.skipped)
            {
                break;
            }
            out_.say("starting " + p.name + ": " + command_text(task.executable, task.arguments));
            if (slot.started)
            {
                const auto held = out_.hold();
                gates_[i] = task.gate;
                claim(t, i);
                out_.event([&](RunEvents& e) {
                    std::vector<std::string> command{process::shown_path(task.executable)};
                    command.insert(command.end(), task.arguments.begin(), task.arguments.end());
                    e.participant_started(p.name, slot.pid, command, run.log);
                });
                const std::vector<std::string> early_lines = task.gate->release();
                for (const std::string& line : early_lines)
                {
                    held.on_line(i, line);
                }
            }
            else
            {
                run.start_error = slot.start_error;
                out_.event([&](RunEvents& stream) { stream.participant_not_started(p.name, run.start_error); });
                out_.say(p.name + " could not be started: " + run.start_error);
                if (task.stops_on_failure)
                {
                    ok = false;
                }
            }
            break;
        }
        }
    }
    return ok;
}

void RunParticipants::show_manual(const config::ParticipantConfig& p, const std::filesystem::path& executable,
                                  const std::string& written_executable, const std::vector<std::string>& arguments,
                                  const std::filesystem::path& workDir)
{
    // As run gives the participants it starts; only if it is 1 (0 is what a participant does
    // without it), so that the command stays as it was for a simulation on this computer.
    std::vector<std::pair<std::string, std::string>> environment;
    if (config::registry_on_network(ctx_.config))
    {
        environment.emplace_back(kListenOnNetworkVariable, config::listen_variable_value(ctx_.config));
    }
    const auto held = out_.hold();
    if (executable.empty() && written_executable.empty())
    {
        out_.event([&](RunEvents& e) { e.participant_manual(p.name, {}, {}, {}, environment); });
        held.say("not starting " + p.name + ": start it yourself (manual: true, or --manual)" +
                 (p.required ? std::string("; the simulation waits for it to join") : std::string{}) +
                 ". No command is configured in the file; connect it to the simulation's registry as '" + p.name + "'");
        return;
    }
    std::string with;
    for (const auto& [name, value] : environment)
    {
        with += (with.empty() ? ", with " : " and ") + name + "=" + value;
    }
    if (executable.empty())
    {
        const std::string line = detail::shell_command_line(written_executable, arguments);
        out_.event([&](RunEvents& e) {
            std::vector<std::string> command{written_executable};
            command.insert(command.end(), arguments.begin(), arguments.end());
            e.participant_manual(p.name, command, {}, line, environment);
        });
        held.say("not starting " + p.name + ": start it yourself (manual: true, or --manual)" +
                 (p.required ? std::string("; the simulation waits for it to join") : std::string{}) +
                 " (executable not found on this computer)" + with + (with.empty() ? "" : " in its environment") + ". Run:");
        held.say("  " + line);
        return;
    }
    std::filesystem::path native = executable;
    native.make_preferred();
    std::filesystem::path nativeDir = workDir;
    nativeDir.make_preferred();
    const std::string line = detail::shell_command_line(process::utf8_from_path(native), arguments);
    out_.event([&](RunEvents& e) {
        std::vector<std::string> command{process::shown_path(executable)};
        command.insert(command.end(), arguments.begin(), arguments.end());
        e.participant_manual(p.name, command, process::shown_path(workDir), line, environment);
    });
    held.say("not starting " + p.name + ": start it yourself (manual: true, or --manual)" +
             (p.required ? std::string("; the simulation waits for it to join") : std::string{}) + ". In the directory " +
             process::utf8_from_path(nativeDir) + with + (with.empty() ? "" : " in its environment") + ", run:");
    held.say("  " + line);
}

std::vector<OutsideOwn> RunParticipants::own_bridges() const
{
    std::vector<OutsideOwn> out(outcome_.participants.size());
    for (std::size_t i = 0; i < out.size(); ++i)
    {
        const ParticipantRun& run = outcome_.participants[i];
        if (stops_run(run) && children_[i])
        {
            // A process that has ended may still be in another bridge's last report: its id counts as ours.
            out[i] = OutsideOwn{!run.exit.has_value(), children_[i]->id()};
        }
    }
    return out;
}

int RunParticipants::look_at_children(bool before_start, bool bridges_only)
{
    int ended = -1;
    for (std::size_t i = 0; i < children_.size(); ++i)
    {
        ParticipantRun& run = outcome_.participants[i];
        if (!children_[i] || run.exit || run.ending == Ending::Killed || (bridges_only && !stops_run(run)) ||
            (active_op_ && active_op_->slot == i))
        {
            continue;
        }
        if (auto status = children_[i]->poll())
        {
            run.exit = status;
            run.ending = before_start ? Ending::ExitedBeforeStart : Ending::Exited;
            out_.say(run.name + " " + exit_text(*status));
            out_.event([&](RunEvents& e) { e.participant_ended(run.name, *status); });
            if ((run.required || stops_run(run)) && ended < 0)
            {
                ended = static_cast<int>(i);
            }
        }
    }
    return ended;
}

std::optional<std::size_t> RunParticipants::find_participant_index(std::string_view name) const
{
    for (std::size_t i = 0; i < ctx_.config.participants.size(); ++i)
    {
        if (ctx_.config.participants[i].name == name)
        {
            return i;
        }
    }
    return std::nullopt;
}

bool RunParticipants::can_individually_stop(std::size_t i) const
{
    if (!ctx_.plan.autonomous_batch_start || i >= children_.size() || !children_[i])
    {
        return false;
    }
    const ParticipantRun& run = outcome_.participants[i];
    return run.enabled && !run.manual && run.describe && !stops_run(run) && !run.exit && !run.reap_unconfirmed &&
           children_[i]->has_open_input();
}

std::optional<process::ExitStatus> RunParticipants::poll_child_exit_now(std::size_t i)
{
    if (i >= children_.size() || !children_[i])
    {
        return std::nullopt;
    }
    ParticipantRun& run = outcome_.participants[i];
    if (run.exit)
    {
        return run.exit;
    }
    if (auto status = children_[i]->poll())
    {
        run.exit = status;
        run.ending = Ending::Exited;
        return status;
    }
    return std::nullopt;
}

void RunParticipants::emit_child_exit(std::size_t i)
{
    if (i >= outcome_.participants.size())
    {
        return;
    }
    const ParticipantRun& run = outcome_.participants[i];
    if (!run.exit)
    {
        return;
    }
    out_.say(run.name + " " + exit_text(*run.exit));
    out_.event([&](RunEvents& e) { e.participant_ended(run.name, *run.exit); });
}

std::optional<std::chrono::steady_clock::time_point> RunParticipants::active_peer_stop_deadline() const noexcept
{
    if (!active_op_ || active_op_->handed_over)
    {
        return std::nullopt;
    }
    if (active_op_->force_deadline != std::chrono::steady_clock::time_point{})
    {
        return active_op_->force_deadline;
    }
    return active_op_->deadline;
}

void RunParticipants::begin_individual_stop(std::size_t slot, PeerStopDecision decision,
                                            std::chrono::steady_clock::time_point deadline,
                                            std::function<void(const PeerStopOutcome&)> on_complete)
{
    ActivePeerOp op;
    op.kind = ActivePeerOp::Kind::Stop;
    op.slot = slot;
    op.connection_id = decision.connection_id;
    op.incarnation = decision.incarnation;
    op.deadline = deadline;
    op.decision = std::move(decision);
    op.on_complete = std::move(on_complete);
    active_op_ = std::move(op);
    static_cast<void>(children_[slot]->close_input());
}

RunParticipants::ActiveStopStep RunParticipants::step_active_peer_stop(
    SimulationController& controller, control::Hub& hub, std::chrono::steady_clock::time_point now,
    const std::function<bool()>& global_stop_pending)
{
    ActiveStopStep step;
    if (!active_op_ || active_op_->handed_over)
    {
        return step;
    }
    ActivePeerOp& op = *active_op_;
    const std::size_t i = op.slot;
    ParticipantRun& run = outcome_.participants[i];
    process::Process& proc = *children_[i];

    const auto hub_connection_gone = [&] {
        const std::vector<control::LatestValues> latest = hub.latest_of({run.name});
        if (latest.empty())
        {
            return true;
        }
        const control::LatestValues& v = latest.front();
        if (!v.connected)
        {
            return true;
        }
        // When incarnation (session) is known, a same-session reconnect under a new connection_id
        // (H) is still the same live process and must NOT be treated as disconnected.
        if (!op.incarnation.empty())
        {
            return v.incarnation != op.incarnation;
        }
        return v.connection_id != op.connection_id;
    };
    const auto monitor_disconnected = [&] {
        return controller.runtime().is_peer_disconnected_confirmed(run.name);
    };
    const auto fail_op = [&](std::string reason, bool reap_unconfirmed) {
        if (reap_unconfirmed)
        {
            run.reap_unconfirmed = true;
        }
        PeerStopOutcome out;
        out.completion = PeerStopCompletion::Failed;
        out.decision = std::move(op.decision);
        out.exit = op.observed_exit;
        out.forced = op.forced_requested;
        out.reap_unconfirmed = reap_unconfirmed;
        out.detail = reason;
        step.finished = true;
        step.run_failed = true;
        step.failure_participant = run.name;
        step.failure_reason = std::move(reason);
        step.completed_outcome = std::move(out);
        step.on_complete = std::move(op.on_complete);
        active_op_.reset();
        return step;
    };
    const auto fail_exited_op = [&](std::string reason, bool reap_unconfirmed) {
        run.exit = op.observed_exit;
        run.ending = Ending::Exited;
        ActiveStopStep failed = fail_op(std::move(reason), reap_unconfirmed);
        try
        {
            emit_child_exit(i);
        }
        catch (...)
        {
            failed.output_error = std::current_exception();
        }
        return failed;
    };

    if (!op.forced_requested)
    {
        if (!op.observed_exit)
        {
            if (auto st = proc.poll())
            {
                op.observed_exit = *st;
                if (!st->signal.has_value() && st->code == 0 &&
                    op.force_deadline == std::chrono::steady_clock::time_point{})
                {
                    op.force_deadline = std::max(op.deadline, now + std::chrono::milliseconds(ctx_.plan.stop_timeout_ms));
                }
            }
        }
        if (!op.observed_exit && now < op.deadline)
        {
            return step;
        }
        if (!op.observed_exit && now >= op.deadline)
        {
            // Re-poll leader inside request_force_stop() right before sending forced termination;
            // an already-exited child must never be classified as a forced-stop warning.
            const process::ForceStopResult forced = proc.request_force_stop();
            if (forced.outcome == process::ForceStopOutcome::AlreadyExited)
            {
                op.observed_exit = forced.exit ? forced.exit : proc.poll();
                if (op.observed_exit && !op.observed_exit->signal.has_value() && op.observed_exit->code == 0 &&
                    op.force_deadline == std::chrono::steady_clock::time_point{})
                {
                    op.force_deadline = std::max(op.deadline, now + std::chrono::milliseconds(ctx_.plan.stop_timeout_ms));
                }
            }
            else if (forced.outcome == process::ForceStopOutcome::Failed)
            {
                ActiveStopStep failed =
                    fail_op("could not be forcefully terminated after not responding to individual stop (os error " +
                                std::to_string(forced.os_error) + ")",
                            /*reap_unconfirmed=*/true);
                try
                {
                    out_.say("cannot force-stop " + run.name + " (os error " + std::to_string(forced.os_error) + ")");
                }
                catch (...)
                {
                    failed.output_error = std::current_exception();
                }
                return failed;
            }
            else
            {
                op.forced_requested = true;
                op.force_deadline = now + std::chrono::milliseconds(ctx_.plan.stop_timeout_ms);
                out_.say("ending " + run.name + " by force (it did not respond to individual stop)");
            }
        }
    }

    if (op.forced_requested)
    {
        // Forced-stop reap & disconnect confirmation phase.
        const process::TreeReapResult reaped = proc.wait_tree_reaped(std::chrono::milliseconds(0));
        if (reaped.exit && !op.observed_exit)
        {
            op.observed_exit = *reaped.exit;
        }
        // On POSIX, ::kill(-pid, SIGKILL) returns 0 on a zombie whose exit status was already set
        // before SIGKILL arrived. Never classify a non-SIGKILL exit (clean 0 or crash) as ForcedStop.
        if (op.observed_exit && !detail::is_os_forced_exit(*op.observed_exit))
        {
            op.forced_requested = false;
            // Fall through to cooperative / non-zero exit confirmation with bounded op.force_deadline.
        }
        else
        {
            if (reaped.status == process::TreeReapStatus::Error)
            {
                return fail_op("could not confirm forced-stop process tree reaping (os error " +
                                   std::to_string(reaped.os_error) + ")",
                               /*reap_unconfirmed=*/true);
            }
            if (proc.output_failed())
            {
                return fail_op("output stream reading failed during forced individual stop",
                               /*reap_unconfirmed=*/true);
            }
            if (reaped.status == process::TreeReapStatus::DescendantsRemaining && now < op.force_deadline)
            {
                static_cast<void>(proc.request_force_stop_descendants());
            }
            if (!hub_connection_gone() || !monitor_disconnected())
            {
                controller.runtime().refresh_peer_statuses();
            }
            const bool forced_exit_confirmed =
                op.observed_exit.has_value() && detail::is_os_forced_exit(*op.observed_exit);
            const bool tree_ok = reaped.status == process::TreeReapStatus::Confirmed;
            const bool output_ok = proc.output_closed();
            const bool hub_ok = hub_connection_gone();
            const bool monitor_ok = monitor_disconnected();
            if (forced_exit_confirmed && tree_ok && output_ok && hub_ok && monitor_ok)
            {
                const PeerStopAcceptResult commit = controller.check_individual_stop_commit(global_stop_pending);
                if (commit.status == PeerStopAcceptStatus::ControllerNotRunning)
                {
                    return step;
                }
                if (commit.status == PeerStopAcceptStatus::OtherRequiredFailed)
                {
                    step.run_failed = true;
                    step.failure_participant = commit.failed_peer;
                    return step;
                }
                static_cast<void>(proc.finish_output(std::chrono::milliseconds(0)));
                run.ending = Ending::Killed;
                run.exit.reset();
                run.forced_individual_stop = true;
                run.reap_unconfirmed = false;
                children_[i].reset();
                gates_[i].reset();
                PeerStopOutcome out;
                out.completion = PeerStopCompletion::ForcedStop;
                out.decision = std::move(op.decision);
                out.exit = op.observed_exit;
                out.forced = true;
                out.reap_unconfirmed = false;
                out.detail = "stopped by force after not responding to individual stop";
                step.finished = true;
                step.run_failed = false;
                step.completed_outcome = std::move(out);
                step.on_complete = std::move(op.on_complete);
                active_op_.reset();
                try
                {
                    out_.say(run.name + " was ended by force (did not respond to individual stop)");
                    out_.event([&](RunEvents& e) { e.participant(run.name, ParticipantState::Killed); });
                }
                catch (...)
                {
                    step.output_error = std::current_exception();
                }
                return step;
            }
            if (now < op.force_deadline)
            {
                return step;
            }
            // Record bounded reap timeout so ~Process() will not block if unconfirmed.
            static_cast<void>(proc.wait_tree_reaped(std::chrono::milliseconds(1)));
            std::string reason = "forced individual stop could not confirm ";
            if (reaped.status == process::TreeReapStatus::LeaderStillRunning)
            {
                reason += "process exit";
            }
            else if (!tree_ok)
            {
                reason += "descendant reaping";
            }
            else if (!output_ok)
            {
                reason += "output stream closure";
            }
            else if (!hub_ok)
            {
                reason += "control hub disconnect";
            }
            else
            {
                reason += "SIL Kit monitor disconnect";
            }
            return fail_op(std::move(reason), /*reap_unconfirmed=*/true);
        }
    }

    // Cooperative confirmation (also reached when a zombie exited 0 or crashed before SIGKILL).
    if (!op.observed_exit)
    {
        return fail_op("exited during individual stop with unknown exit status", /*reap_unconfirmed=*/true);
    }
    if (op.observed_exit->signal.has_value() || op.observed_exit->code != 0)
    {
        return fail_exited_op("its process " + exit_text(*op.observed_exit) + " during individual stop",
                              /*reap_unconfirmed=*/false);
    }
    PeerStatus peer = controller.runtime().peer_status(run.name);
    if (peer.state != orch::ParticipantState::Shutdown && peer.state != orch::ParticipantState::Error)
    {
        controller.runtime().refresh_peer_statuses();
        peer = controller.runtime().peer_status(run.name);
    }
    if (peer.state == orch::ParticipantState::Error)
    {
        return fail_exited_op("exited with code 0 during individual stop without confirmed SIL Kit Shutdown "
                              "(last observed state: Error)",
                              /*reap_unconfirmed=*/false);
    }
    const process::DescendantsCheck desc = proc.check_descendants();
    if (desc.state == process::DescendantsState::Error)
    {
        return fail_exited_op("could not confirm process tree reaping after individual stop (os error " +
                                  std::to_string(desc.os_error) + ")",
                              /*reap_unconfirmed=*/true);
    }
    if (proc.output_failed())
    {
        return fail_exited_op("output stream reading failed during individual stop", /*reap_unconfirmed=*/true);
    }
    if (!hub_connection_gone() || !monitor_disconnected())
    {
        controller.runtime().refresh_peer_statuses();
        peer = controller.runtime().peer_status(run.name);
    }
    const bool shutdown_ok = peer.state == orch::ParticipantState::Shutdown;
    const bool tree_ok = desc.state == process::DescendantsState::None;
    const bool output_ok = proc.output_closed();
    const bool hub_ok = hub_connection_gone();
    const bool monitor_ok = monitor_disconnected();
    if (shutdown_ok && tree_ok && output_ok && hub_ok && monitor_ok)
    {
        const PeerStopAcceptResult commit = controller.check_individual_stop_commit(global_stop_pending);
        if (commit.status == PeerStopAcceptStatus::ControllerNotRunning)
        {
            return step;
        }
        if (commit.status == PeerStopAcceptStatus::OtherRequiredFailed)
        {
            step.run_failed = true;
            step.failure_participant = commit.failed_peer;
            return step;
        }
        static_cast<void>(proc.finish_output(std::chrono::milliseconds(0)));
        run.exit = op.observed_exit;
        run.ending = Ending::Stopped;
        run.stopped_cooperatively = true;
        children_[i].reset();
        gates_[i].reset();
        PeerStopOutcome out;
        out.completion = PeerStopCompletion::Stopped;
        out.decision = std::move(op.decision);
        out.exit = run.exit;
        out.forced = false;
        out.reap_unconfirmed = false;
        step.finished = true;
        step.run_failed = false;
        step.completed_outcome = std::move(out);
        step.on_complete = std::move(op.on_complete);
        active_op_.reset();
        try
        {
            emit_child_exit(i);
        }
        catch (...)
        {
            step.output_error = std::current_exception();
        }
        return step;
    }
    const auto confirm_deadline =
        op.force_deadline != std::chrono::steady_clock::time_point{} ? op.force_deadline : op.deadline;
    if (now < confirm_deadline)
    {
        return step;
    }
    const bool unconfirmed_reap = !tree_ok || !output_ok;
    std::string reason = "exited with code 0 during individual stop without full confirmation (";
    if (!shutdown_ok)
    {
        reason += "SIL Kit state " +
                  (peer.state ? std::string(orch::to_string(*peer.state)) : std::string("unknown"));
    }
    else if (!tree_ok)
    {
        reason += "descendant processes still running";
    }
    else if (!output_ok)
    {
        reason += "output streams still open";
    }
    else if (!hub_ok)
    {
        reason += "control hub connection still active";
    }
    else
    {
        reason += "SIL Kit monitor still reports participant connected";
    }
    reason += ")";
    return fail_exited_op(std::move(reason), unconfirmed_reap);
}

std::optional<std::pair<PeerStopOutcome, std::function<void(const PeerStopOutcome&)>>>
RunParticipants::hand_over_active_peer_stop()
{
    if (!active_op_ || active_op_->handed_over)
    {
        return std::nullopt;
    }
    ActivePeerOp& op = *active_op_;
    op.handed_over = true;
    // Consume the operation's completion callback once while preserving the child and all
    // observed facts (forced_requested, observed_exit) in active_op_ for end_children(). Never
    // tentatively mark Ending::Killed or forced_individual_stop before exit, tree, and output
    // reaping are confirmed.
    if (!op.observed_exit && op.slot < children_.size() && children_[op.slot])
    {
        if (auto st = children_[op.slot]->poll())
        {
            op.observed_exit = *st;
        }
    }
    PeerStopOutcome out;
    out.completion = PeerStopCompletion::HandedOver;
    out.decision = std::move(op.decision);
    out.exit = op.observed_exit;
    out.forced = op.forced_requested && (!op.observed_exit || detail::is_os_forced_exit(*op.observed_exit));
    out.reap_unconfirmed = false;
    out.detail = "handed over to global run end";
    auto cb = std::move(op.on_complete);
    op.on_complete = nullptr;
    return std::pair{std::move(out), std::move(cb)};
}

int RunParticipants::gone_process(bool left)
{
    int ended = -1;
    static_cast<void>(wait_until(std::chrono::milliseconds(left ? 2000 : 0), stop_level::kGraceful, [&] {
        ended = look_at_children(true);
        return ended >= 0;
    }));
    return ended;
}

bool RunParticipants::any_running(bool required_only)
{
    static_cast<void>(look_at_children(false));
    for (std::size_t i = 0; i < children_.size(); ++i)
    {
        const ParticipantRun& run = outcome_.participants[i];
        if (!children_[i] || run.exit || run.ending == Ending::Killed || run.reap_unconfirmed)
        {
            continue;
        }
        if (active_op_ && active_op_->slot == i)
        {
            if (!active_op_->observed_exit)
            {
                if (auto status = children_[i]->poll())
                {
                    active_op_->observed_exit = *status;
                }
            }
            if (active_op_->observed_exit)
            {
                continue;
            }
            if (!required_only || run.required)
            {
                return true;
            }
            continue;
        }
        if (!required_only || run.required)
        {
            return true;
        }
    }
    return false;
}

std::string RunParticipants::ensure_socket_dir()
{
#ifndef _WIN32
    if (!config::registry_on_network(ctx_.config))
    {
        socket_dir_.ensure_created();
    }
#endif
    return socket_dir_.path();
}

void RunParticipants::end_children(bool ran, int interrupts_at_end, RunFaultSimulator* fault_sim)
{
    const std::chrono::milliseconds stopTimeout(ctx_.plan.stop_timeout_ms);
    // An interrupt while the launcher waits for the participants to end by themselves stops
    // the waiting (a first one too: the simulation has ended already); a second interrupt in
    // all skips the wait after the stop requests as well.
    bool waitedInFull = false;
    bool cutShort = false; // a stop request cut the wait for them to end by themselves short
    if (ran)
    {
        const Waited waited = wait_until(stopTimeout, interrupts_at_end, [this, fault_sim] {
            return !any_running(true) && !(fault_sim != nullptr && fault_sim->running());
        });
        waitedInFull = waited == Waited::TimedOut;
        cutShort = waited == Waited::Interrupted;
        if (waited == Waited::Interrupted && outcome_.end.interrupted_by.empty())
        {
            ctx_.note_interrupt(outcome_.end);
            outcome_.end.interrupted_while_ending = true;
            out_.say(outcome_.end.stop_text() + ": no more waiting for the participants to end");
        }
    }
    const auto is_handed_forced = [this](std::size_t i) {
        return active_op_ && active_op_->handed_over && active_op_->forced_requested && active_op_->slot == i;
    };
    std::vector<std::size_t> asked;
    for (std::size_t i = 0; i < children_.size(); ++i)
    {
        ParticipantRun& run = outcome_.participants[i];
        if (!children_[i] || run.exit)
        {
            continue;
        }
        if (run.reap_unconfirmed)
        {
            children_[i]->kill_tree();
            continue;
        }
        if (is_handed_forced(i))
        {
            // Individual stop already sent forced termination; do not send request_stop() or stack
            // an extra individual deadline. Reap confirmation and final classification happen once
            // below after confirm_tree_reaped() and finish_output().
            const process::TreeReapResult reaped = children_[i]->wait_tree_reaped(std::chrono::milliseconds(0));
            if (reaped.exit && !active_op_->observed_exit)
            {
                active_op_->observed_exit = *reaped.exit;
            }
            if (reaped.status == process::TreeReapStatus::LeaderStillRunning)
            {
                children_[i]->kill_tree();
            }
            else if (reaped.status == process::TreeReapStatus::DescendantsRemaining)
            {
                static_cast<void>(children_[i]->request_force_stop_descendants());
            }
            else if (reaped.status == process::TreeReapStatus::Error)
            {
                run.reap_unconfirmed = true;
            }
            continue;
        }
        if (active_op_ && active_op_->handed_over && active_op_->slot == i)
        {
            if (!active_op_->observed_exit)
            {
                if (auto st = children_[i]->poll())
                {
                    active_op_->observed_exit = *st;
                }
            }
            if (active_op_->observed_exit)
            {
                run.exit = *active_op_->observed_exit;
                run.ending = Ending::Exited;
                out_.say(run.name + " " + exit_text(*run.exit));
                out_.event([&run](RunEvents& e) { e.participant_ended(run.name, *run.exit); });
                continue;
            }
            // Still running after global stopTimeout: fall through to standard global stop
            // escalation (never misclassified as an individual forced-stop warning).
        }
        if (run.ending == Ending::Killed)
        {
            continue;
        }
        run.stopped_after_end = waitedInFull && run.required;
        run.end_cut_short = cutShort;
        const bool sent = children_[i]->request_stop();
        switch (detail::record_stop_request(run, sent, children_[i]->poll()))
        {
        case detail::StopRequest::Sent:
            out_.say("asking " + run.name + " to stop (" + std::string(stop_request_name()) + ")");
            out_.event([&run](RunEvents& e) { e.participant(run.name, ParticipantState::StopRequested); });
            asked.push_back(i);
            break;
        case detail::StopRequest::HadEnded:
            out_.say(run.name + " " + exit_text(*run.exit));
            out_.event([&run](RunEvents& e) { e.participant_ended(run.name, *run.exit); });
            break;
        case detail::StopRequest::CannotSend:
            out_.say("cannot ask " + run.name + " to stop: ending it");
            children_[i]->kill_tree();
            run.ending = Ending::Killed;
            out_.event([&run](RunEvents& e) { e.participant(run.name, ParticipantState::Killed); });
            break;
        }
    }
    bool askedFaultSim = false;
    if (fault_sim != nullptr && fault_sim->running())
    {
        if (fault_sim->request_stop())
        {
            out_.say("asking " + std::string(kFaultSimulatorName) + " to stop (" + std::string(stop_request_name()) + ")");
            askedFaultSim = true;
        }
        else if (fault_sim->running())
        {
            out_.say("cannot ask " + std::string(kFaultSimulatorName) + " to stop: ending it");
            fault_sim->kill_tree();
        }
    }
    if (!asked.empty() || askedFaultSim)
    {
        // The first process of each and what it started: a wrapper (sh -c) may end before the
        // program it started has cleaned up.
        const Waited waited = wait_until(stopTimeout, stop_level::kGraceful, [this, &asked, fault_sim, askedFaultSim] {
            const bool childrenDone = std::all_of(asked.begin(), asked.end(), [this](std::size_t i) {
                return children_[i]->poll().has_value() && !children_[i]->others_running();
            });
            const bool faultDone = !askedFaultSim || fault_sim == nullptr || fault_sim->finished_tree();
            return childrenDone && faultDone;
        });
        cutShort = cutShort || waited == Waited::Interrupted;
    }
    for (const std::size_t i : asked)
    {
        ParticipantRun& run = outcome_.participants[i];
        if (auto status = children_[i]->poll())
        {
            run.exit = status;
            run.ending = Ending::Stopped;
            out_.event([&run](RunEvents& e) { e.participant_ended(run.name, *run.exit); });
        }
        else
        {
            out_.say("ending " + run.name + " (it did not stop)");
            children_[i]->kill_tree();
            run.ending = Ending::Killed;
            run.end_cut_short = cutShort;
            out_.event([&run](RunEvents& e) { e.participant(run.name, ParticipantState::Killed); });
        }
    }
    if (askedFaultSim && fault_sim != nullptr)
    {
        if (!fault_sim->poll_exited())
        {
            out_.say("ending " + std::string(kFaultSimulatorName) + " (it did not stop)");
            fault_sim->kill_tree();
        }
        else if (!fault_sim->finished_tree())
        {
            fault_sim->kill_tree();
        }
    }
    for (std::size_t i = 0; i < children_.size(); ++i)
    {
        if (!children_[i])
        {
            continue;
        }
        ParticipantRun& run = outcome_.participants[i];
        if (run.ending != Ending::Killed && !is_handed_forced(i))
        {
            // Distinguish confirmed remaining descendants from OS query errors (e.g. EPERM): an
            // OS query error leaves reaping unconfirmed (Error) without emitting a false
            // "left-processes" warning.
            if (children_[i]->check_descendants().state == process::DescendantsState::Running)
            {
                run.left_processes = true;
                out_.say(run.name + " left processes running: ending them");
                children_[i]->kill_tree();
            }
        }
    }
    const auto is_child_reaped = [this](std::size_t i) {
        return !children_[i] ||
               (children_[i]->poll().has_value() &&
                children_[i]->check_descendants().state == process::DescendantsState::None);
    };
    const auto all_reaped = [&]() {
        for (std::size_t i = 0; i < children_.size(); ++i)
        {
            if (!is_child_reaped(i))
            {
                return false;
            }
        }
        return fault_sim == nullptr || fault_sim->finished_tree();
    };
    if (!all_reaped())
    {
        const auto retry_kill = [&]() {
            for (std::size_t i = 0; i < children_.size(); ++i)
            {
                if (!children_[i])
                {
                    continue;
                }
                if (!children_[i]->poll().has_value())
                {
                    if (is_handed_forced(i))
                    {
                        children_[i]->kill_tree();
                    }
                    continue;
                }
                if (children_[i]->check_descendants().state == process::DescendantsState::Running)
                {
                    children_[i]->kill_tree();
                }
            }
            if (fault_sim != nullptr && fault_sim->poll_exited().has_value() && !fault_sim->finished_tree())
            {
                fault_sim->kill_tree();
            }
        };
        static_cast<void>(detail::confirm_tree_reaped(all_reaped, retry_kill, std::chrono::milliseconds(2000)));
    }
    std::vector<bool> output_confirmed(children_.size(), true);
    for (std::size_t i = 0; i < children_.size(); ++i)
    {
        if (children_[i])
        {
            output_confirmed[i] = children_[i]->finish_output(std::chrono::milliseconds(2000));
        }
    }
    if (fault_sim != nullptr)
    {
        fault_sim->finish_output(std::chrono::milliseconds(2000));
    }
    for (std::size_t i = 0; i < children_.size(); ++i)
    {
        ParticipantRun& run = outcome_.participants[i];
        if (is_handed_forced(i))
        {
            const std::optional<process::ExitStatus> final_exit =
                children_[i] ? children_[i]->poll() : active_op_->observed_exit;
            const bool tree_ok = is_child_reaped(i);
            const bool output_ok = output_confirmed[i];
            if (final_exit && !detail::is_os_forced_exit(*final_exit))
            {
                run.ending = Ending::Exited;
                run.exit = *final_exit;
                out_.say(run.name + " " + exit_text(*run.exit));
                out_.event([&run](RunEvents& e) { e.participant_ended(run.name, *run.exit); });
                if (!tree_ok || !output_ok)
                {
                    run.reap_unconfirmed = true;
                }
            }
            else if (final_exit && detail::is_os_forced_exit(*final_exit) && tree_ok && output_ok)
            {
                // Commit forced individual stop ONCE only after exit cause, tree, and output are
                // all confirmed (no tentative record-and-retract).
                run.ending = Ending::Killed;
                run.exit.reset();
                run.forced_individual_stop = true;
                run.reap_unconfirmed = false;
                out_.say(run.name + " was ended by force (did not respond to individual stop)");
                out_.event([&run](RunEvents& e) { e.participant(run.name, ParticipantState::Killed); });
            }
            else
            {
                run.reap_unconfirmed = true;
                if (final_exit && detail::is_os_forced_exit(*final_exit))
                {
                    run.ending = Ending::Killed;
                    run.exit.reset();
                }
            }
            continue;
        }
        if (!is_child_reaped(i) || !output_confirmed[i])
        {
            run.reap_unconfirmed = true;
        }
    }
    active_op_.reset();
    if (fault_sim != nullptr && !fault_sim->finished_tree())
    {
        outcome_.fault_simulator_reap_unconfirmed = true;
    }
    socket_dir_.cleanup();
}

void RunParticipants::note_bridges_ended_with_run()
{
    // Only the bridges: the end of the other participants is noted, and written, when they are
    // ended, after the phase "stopping".
    static_cast<void>(look_at_children(false, true));
    for (ParticipantRun& run : outcome_.participants)
    {
        if (stops_run(run) && run.exit && ended_by_itself(run))
        {
            run.ended_with_run = true;
        }
    }
}

void RunParticipants::note_last_lines()
{
    for (std::size_t i = 0; i < outcome_.participants.size(); ++i)
    {
        ParticipantRun& run = outcome_.participants[i];
        if (stops_run(run))
        {
            run.last_line = out_.last_line(i);
            // Its last counts (also of one that was killed: those of its last line while it ran).
            const std::optional<OutsideCounts> counts = out_.take_counts(i);
            for (RunOutside& o : outcome_.outside)
            {
                if (o.network == run.for_network && counts)
                {
                    o.to_outside = counts->to_outside;
                    o.from_outside = counts->from_outside;
                }
                if (o.network == run.for_network)
                {
                    // The run's own stop for it (RunWatch) stays.
                    std::string lost = std::move(o.link.lost);
                    o.link = out_.take_link(i, std::chrono::steady_clock::now());
                    o.link.lost = std::move(lost);
                }
            }
        }
    }
}

void RunParticipants::end_manual(SimulationController& controller, bool ran, int interrupts_at_end)
{
    std::vector<std::size_t> joined;
    for (std::size_t i = 0; i < outcome_.participants.size(); ++i)
    {
        ParticipantRun& run = outcome_.participants[i];
        if (run.enabled && run.manual && controller.runtime().peer_status(run.name).state)
        {
            run.manual_joined = true;
            joined.push_back(i);
        }
    }
    if (joined.empty())
    {
        return;
    }
    if (!ran)
    {
        controller.abort();
    }
    const auto gone = [&](std::size_t i) {
        const auto state = controller.runtime().peer_status(outcome_.participants[i].name).state;
        return state && (*state == orch::ParticipantState::Shutdown || *state == orch::ParticipantState::Error);
    };
    // As for the processes: an interrupt (one more than had come when the simulation ended)
    // cuts the wait short.
    static_cast<void>(wait_until(std::chrono::milliseconds(ctx_.plan.stop_timeout_ms), interrupts_at_end,
                                 [&] { return std::all_of(joined.begin(), joined.end(), gone); }));
    for (const std::size_t i : joined)
    {
        if (!gone(i))
        {
            out_.say(outcome_.participants[i].name + std::string(kManualStaysLine) + " " +
                std::to_string(ctx_.plan.stop_timeout_ms) +
                " ms after it ended: the launcher cannot end it, so end it yourself");
        }
    }
}

} // namespace detail

} // namespace vehicle_sil::runner
