// SPDX-License-Identifier: MIT
#include "run_participants.hpp"
#include "run_faults.hpp"
#include "time_commands_internal.hpp"

#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/runner/detail/run_words.hpp"
#include "vehicle_sil/runner/run_events.hpp"

#include "vehicle_sil/core/participant_runtime.hpp"

#include <silkit/services/orchestration/string_utils.hpp>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cstdio>
#include <exception>
#include <random>
#include <string_view>
#include <system_error>
#include <thread>
#include <utility>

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

std::filesystem::path normalize_participant_executable(const std::filesystem::path& path)
{
#ifdef _WIN32
    return process::normalize_executable_path(path);
#else
    return without_dots(std::filesystem::absolute(path));
#endif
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

namespace {

namespace orch = SilKit::Services::Orchestration;

std::string new_initial_inputs_nonce()
{
    static std::atomic<std::uint64_t> seq{0};
    std::random_device device;
    const auto now = static_cast<std::uint64_t>(std::chrono::steady_clock::now().time_since_epoch().count());
    std::uint64_t value = (std::uint64_t{device()} << 32) ^ std::uint64_t{device()};
    value ^= now * 0x9E3779B97F4A7C15ULL;
    value ^= seq.fetch_add(1, std::memory_order_relaxed) * 0x94D049BB133111EBULL;
    char text[24];
    std::snprintf(text, sizeof(text), "%016llx", static_cast<unsigned long long>(value));
    return std::string(text);
}

bool write_initial_inputs_temp_file(const control::wire::Bytes& bytes,
                                    std::filesystem::path& created_path_out,
                                    std::string& error_out)
{
    std::error_code ec;
    std::filesystem::path dir = std::filesystem::temp_directory_path(ec);
    if (ec || dir.empty())
    {
        error_out = "cannot locate system temporary directory for initial inputs";
        return false;
    }
    dir = without_dots(std::filesystem::absolute(dir, ec));
    if (ec || dir.empty())
    {
        error_out = "cannot resolve temporary directory path for initial inputs";
        return false;
    }
    for (int attempt = 0; attempt < 32; ++attempt)
    {
        std::filesystem::path candidate = dir / ("vsil-init-inputs-" + new_initial_inputs_nonce() + ".bin");
#ifdef _WIN32
        const HANDLE h = ::CreateFileW(candidate.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
                                       FILE_ATTRIBUTE_NORMAL, nullptr);
        if (h == INVALID_HANDLE_VALUE || h == nullptr)
        {
            const DWORD err = ::GetLastError();
            if (err == ERROR_FILE_EXISTS || err == ERROR_ALREADY_EXISTS)
            {
                continue;
            }
            error_out = "cannot create temporary initial-inputs file (Win32 error " + std::to_string(err) + ")";
            return false;
        }
        // Track ownership immediately upon exclusive creation so partial-write + unlink denial never leaks.
        created_path_out = std::move(candidate);
        std::size_t offset = 0;
        bool write_ok = true;
        while (offset < bytes.size())
        {
            const DWORD chunk = static_cast<DWORD>(std::min<std::size_t>(bytes.size() - offset, 1u << 20));
            DWORD written = 0;
            if (!::WriteFile(h, bytes.data() + offset, chunk, &written, nullptr) || written == 0)
            {
                write_ok = false;
                break;
            }
            offset += written;
        }
        const BOOL closed = ::CloseHandle(h);
        if (!write_ok || !closed)
        {
            error_out = "cannot write temporary initial-inputs file";
            return false;
        }
        return true;
#else
        int fd = -1;
        do
        {
            fd = ::open(candidate.c_str(), O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0600);
        } while (fd < 0 && errno == EINTR);
        if (fd < 0)
        {
            if (errno == EEXIST)
            {
                continue;
            }
            error_out = "cannot create temporary initial-inputs file: " +
                        std::error_code(errno, std::generic_category()).message();
            return false;
        }
        // Track ownership immediately upon exclusive creation so partial-write + unlink denial never leaks.
        created_path_out = std::move(candidate);
        std::size_t offset = 0;
        bool write_ok = true;
        while (offset < bytes.size())
        {
            const ssize_t n = ::write(fd, bytes.data() + offset, bytes.size() - offset);
            if (n < 0)
            {
                if (errno == EINTR)
                {
                    continue;
                }
                write_ok = false;
                break;
            }
            if (n == 0)
            {
                write_ok = false;
                break;
            }
            offset += static_cast<std::size_t>(n);
        }
        const int close_rc = ::close(fd);
        if (!write_ok || close_rc != 0)
        {
            error_out = "cannot write temporary initial-inputs file";
            return false;
        }
        return true;
#endif
    }
    error_out = "cannot allocate unique temporary initial-inputs file";
    return false;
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

    const int dirfd = ::open(dir_.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (dirfd < 0)
    {
        if (errno == ENOENT || errno == ENOTDIR || errno == ELOOP)
        {
            dir_.clear();
        }
        return;
    }
    struct stat st{};
    if (::fstat(dirfd, &st) != 0)
    {
        ::close(dirfd);
        return;
    }
    if (!S_ISDIR(st.st_mode) || st.st_dev != dev_ || st.st_ino != ino_ || st.st_uid != ::getuid())
    {
        ::close(dirfd);
        dir_.clear();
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
    if (::rmdir(dir_.c_str()) == 0 || errno == ENOENT || errno == ENOTEMPTY || errno == EEXIST)
    {
        dir_.clear();
    }
#endif
}

std::vector<std::string> participant_arguments(const config::SimulationConfig& config, const config::ParticipantConfig& participant,
                                               const std::string& registry_uri, bool stands_still_before_start,
                                               bool sample_every_step, std::int64_t start_timeout_ms,
                                               std::int64_t stop_timeout_ms, std::int64_t ecu_start_margin_ms,
                                               bool autonomous_batch_start, bool autonomous_late_join)
{
    if (autonomous_batch_start && autonomous_late_join)
    {
        throw std::invalid_argument("participant_arguments: autonomous_batch_start and autonomous_late_join are mutually exclusive");
    }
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
    if (autonomous_late_join && participant.describe &&
        std::find(arguments.begin(), arguments.end(), ecu_executable::kAutonomousLateJoinArgument) == arguments.end())
    {
        arguments.emplace_back(ecu_executable::kAutonomousLateJoinArgument);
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
    const std::size_t n = ctx.config.participants.size();
    initial_input_files_.resize(n);
    startup_incarnations_.resize(n);
    uncommitted_mid_run_peer_.resize(n);
    handed_over_start_prior_.resize(n);
    optional_reap_deadlines_.resize(n);
    gates_.resize(n);
    children_.resize(n);
}

RunParticipants::~RunParticipants()
{
    cleanup_all_initial_input_files();
}

std::shared_ptr<ActiveOccupantsTable> RunParticipants::enable_active_occupants()
{
    if (!active_occupants_)
    {
        active_occupants_ = std::make_shared<ActiveOccupantsTable>(ctx_.config.participants.size());
    }
    return active_occupants_;
}

void RunParticipants::cleanup_initial_input_file(std::size_t i) noexcept
{
    if (i < initial_input_files_.size() && !initial_input_files_[i].empty())
    {
        std::error_code remove_ec;
        std::filesystem::remove(initial_input_files_[i], remove_ec);
        std::error_code exists_ec;
        if (!remove_ec || (!std::filesystem::exists(initial_input_files_[i], exists_ec) && !exists_ec))
        {
            initial_input_files_[i].clear();
        }
    }
}

bool RunParticipants::stage_initial_inputs(std::size_t slot, const std::vector<control::Write>& writes,
                                           const control::MappedSchema* mapped_schema, std::string& error_out)
{
    if (writes.empty() || slot >= initial_input_files_.size())
    {
        return true;
    }
    std::vector<control::Write> actual_writes;
    actual_writes.reserve(writes.size());
    for (control::Write w : writes)
    {
        if (mapped_schema != nullptr)
        {
            if (const auto conv_err = mapped_schema->to_actual(w))
            {
                error_out = "initial input '" + w.name + "': " + *conv_err;
                return false;
            }
        }
        actual_writes.push_back(std::move(w));
    }
    control::wire::Bytes encoded;
    control::wire::CommandMessage msg;
    msg.session = 0;
    msg.command.seq = 0;
    msg.command.writes = std::move(actual_writes);
    msg.command.at = std::nullopt;
    msg.command.late = control::LatePolicy::Reject;
    if (!control::wire::encode_command(msg, encoded))
    {
        error_out = "encoded initial inputs exceed the wire message size limit";
        return false;
    }
    cleanup_initial_input_file(slot);
    if (!write_initial_inputs_temp_file(encoded, initial_input_files_[slot], error_out))
    {
        cleanup_initial_input_file(slot);
        return false;
    }
    return true;
}

void RunParticipants::cleanup_all_initial_input_files() noexcept
{
    for (std::size_t i = 0; i < initial_input_files_.size(); ++i)
    {
        cleanup_initial_input_file(i);
    }
}

void RunParticipants::finalize_initial_input_cleanup() noexcept
{
    cleanup_all_initial_input_files();
    const std::size_t n = std::min(initial_input_files_.size(), outcome_.participants.size());
    for (std::size_t i = 0; i < n; ++i)
    {
        outcome_.participants[i].initial_inputs_cleanup_unconfirmed = !initial_input_files_[i].empty();
    }
}

StartTask RunParticipants::assemble_start_task(std::size_t i, std::vector<std::string> arguments,
                                               const std::filesystem::path& executable,
                                               const std::filesystem::path& participantWorkDir, bool bridge,
                                               const std::string& listen_value)
{
    const config::ParticipantConfig& p = ctx_.config.participants[i];
    StartTask task;
    task.participant_index = i;
    task.stops_on_failure = p.required || bridge || ctx_.plan.individual_initial_start;
    task.cooperative_stop_stdin = ctx_.plan.autonomous_batch_start && !bridge && p.describe;
    task.executable = executable;
    task.arguments = std::move(arguments);
    // A bridge in its own directory (bridge_working_directory()), a peer-referenced participant
    // in its peer definition file's directory, and a direct participant in the configuration
    // file's directory (honoring a pre-verified canonical working directory on individual initial start).
    if (bridge)
    {
        task.working_directory = config::bridge_working_directory(executable);
    }
    else if (ctx_.plan.individual_initial_start && i == 0 && !ctx_.plan.initial_working_directory.empty())
    {
        task.working_directory = without_dots(process::path_from_utf8(ctx_.plan.initial_working_directory));
    }
    else
    {
        task.working_directory = participantWorkDir;
    }
    outcome_.participants[i].working_directory = process::utf8_from_path(task.working_directory);
    task.environment.emplace_back(kListenOnNetworkVariable, listen_value);
    task.environment.emplace_back("VEHICLE_SIL_COOPERATIVE_STOP_STDIN", task.cooperative_stop_stdin ? "1" : "0");
#ifndef _WIN32
    task.environment.emplace_back(kSocketDirectoryVariable, socket_dir_.path());
#endif
    task.gate = std::make_shared<ChildOutputGate>([this, i](std::string_view line) { out_.on_line(i, line); });
    return task;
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

    if (!uri.empty())
    {
        registry_uri_ = uri;
    }
    const auto workDir = without_dots(std::filesystem::absolute(base_));
    const auto note_pre_spawn_interrupt = [this] {
        ctx_.note_interrupt(outcome_.end);
        out_.say(outcome_.end.stop_text() + " before the simulation started");
    };
    struct CleanupUnclaimedInitialInputs
    {
        RunParticipants& owner;
        bool committed = false;
        ~CleanupUnclaimedInitialInputs()
        {
            if (!committed)
            {
                owner.cleanup_all_initial_input_files();
            }
        }
    } unstarted_inputs_guard{*this};
    if (ctx_.plan.individual_initial_start && which == Which::Others)
    {
        if (ctx_.stop_requested())
        {
            note_pre_spawn_interrupt();
            return false;
        }
        if (!ctx_.plan.initial_inputs.empty() && !outcome_.participants.empty())
        {
            std::string stage_err;
            const control::MappedSchema* mapped =
                ctx_.plan.initial_mapped_variables ? &*ctx_.plan.initial_mapped_variables : nullptr;
            if (!stage_initial_inputs(0, ctx_.plan.initial_inputs, mapped, stage_err))
            {
                ParticipantRun& run = outcome_.participants[0];
                run.start_error = stage_err;
                outcome_.end.failed_participant = run.name;
                cleanup_initial_input_file(0);
                std::exception_ptr notify_error;
                try_notify(notify_error, [&] {
                    out_.event([&](RunEvents& stream) { stream.participant_not_started(run.name, run.start_error); });
                });
                try_notify(notify_error, [&] { out_.say(run.name + " could not be started: " + run.start_error); });
                if (notify_error)
                {
                    std::rethrow_exception(notify_error);
                }
                return false;
            }
        }
    }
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
            if (i < initial_input_files_.size() && !initial_input_files_[i].empty())
            {
                arguments.emplace_back(ecu_executable::kInitialInputsArgument);
                arguments.push_back(process::utf8_from_path(initial_input_files_[i]));
            }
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
        StartTask task =
            assemble_start_task(i, std::move(arguments), executable, participantWorkDir, bridge, listen_value);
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

    if (ctx_.plan.individual_initial_start && which == Which::Others)
    {
        if (ctx_.stop_requested())
        {
            note_pre_spawn_interrupt();
            return false;
        }
        if (ctx_.observers.revalidate_initial_peer)
        {
            InitialPeerRevalidation reval = ctx_.observers.revalidate_initial_peer();
            if (ctx_.stop_requested())
            {
                note_pre_spawn_interrupt();
                return false;
            }
            if (!reval.ok)
            {
                outcome_.start.pre_spawn_findings = std::move(reval.findings);
                if (outcome_.start.pre_spawn_findings.empty())
                {
                    outcome_.start.error = "pre-spawn revalidation rejected individual peer start";
                }
                return false;
            }
        }
        if (ctx_.stop_requested())
        {
            note_pre_spawn_interrupt();
            return false;
        }
    }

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
    std::exception_ptr fold_error;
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
                if (active_occupants_)
                {
                    const config::ParticipantConfig& effective_p =
                        run.effective_participant ? *run.effective_participant : p;
                    const config::ParticipantResult res =
                        i < ctx_.check.participants.size() ? ctx_.check.participants[i] : config::ParticipantResult{};
                    active_occupants_->set(i, config::detail::ActiveOccupant{effective_p, res});
                }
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
                if (active_occupants_)
                {
                    const config::ParticipantConfig& effective_p =
                        run.effective_participant ? *run.effective_participant : p;
                    const config::ParticipantResult res =
                        i < ctx_.check.participants.size() ? ctx_.check.participants[i] : config::ParticipantResult{};
                    config::detail::ActiveOccupant occupant{effective_p, res};
                    if (i < ctx_.plan.members.size() && ctx_.plan.members[i].outside.has_value())
                    {
                        const config::NetworkOutside& o = *ctx_.plan.members[i].outside;
                        config::detail::ActiveGeneratedBridge agb;
                        agb.slot = i;
                        agb.network = o.network;
                        agb.participant = o.participant;
                        agb.tool = o.tool;
                        agb.executable = res.executable;
                        agb.target = o.target;
                        if (o.arguments)
                        {
                            agb.arguments = *o.arguments;
                        }
                        agb.resolved_device = o.resolved_device;
                        occupant.generated_bridge = std::move(agb);
                    }
                    active_occupants_->set(i, std::move(occupant));
                }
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
                cleanup_initial_input_file(i);
                run.start_error = slot.start_error;
                if (ctx_.plan.individual_initial_start && outcome_.end.failed_participant.empty())
                {
                    outcome_.end.failed_participant = p.name;
                }
                try_notify(fold_error, [&] {
                    out_.event([&](RunEvents& stream) { stream.participant_not_started(p.name, run.start_error); });
                });
                try_notify(fold_error, [&] { out_.say(p.name + " could not be started: " + run.start_error); });
                if (task.stops_on_failure)
                {
                    ok = false;
                }
            }
            break;
        }
        }
    }
    unstarted_inputs_guard.committed = ok && !fold_error;
    if (fold_error)
    {
        std::rethrow_exception(fold_error);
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

int RunParticipants::look_at_children(bool before_start, bool bridges_only, std::exception_ptr& error)
{
    int ended = -1;
    for (std::size_t i = 0; i < children_.size(); ++i)
    {
        ParticipantRun& run = outcome_.participants[i];
        if ((bridges_only && !stops_run(run)) || !poll_child_exit_now(i))
        {
            continue;
        }
        if (before_start)
        {
            run.ending = Ending::ExitedBeforeStart;
        }
        if ((run.required || stops_run(run) || (before_start && ctx_.plan.individual_initial_start)) && ended < 0)
        {
            ended = static_cast<int>(i);
        }
        emit_child_exit(run, error);
    }
    return ended;
}

int RunParticipants::look_at_children(bool before_start, bool bridges_only)
{
    std::exception_ptr error;
    const int ended = look_at_children(before_start, bridges_only, error);
    if (error)
    {
        std::rethrow_exception(error);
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

bool RunParticipants::is_slot_active(std::size_t i) const noexcept
{
    if (i >= children_.size())
    {
        return false;
    }
    return children_[i] != nullptr || optional_reap_deadlines_[i].has_value() ||
           (active_op_ && active_op_->slot == i) || (active_start_op_ && active_start_op_->slot == i);
}

bool RunParticipants::can_individually_stop(std::size_t i) const
{
    if (!ctx_.plan.autonomous_batch_start || i >= children_.size() || !children_[i] ||
        (active_start_op_ && active_start_op_->slot == i))
    {
        return false;
    }
    const ParticipantRun& run = outcome_.participants[i];
    return run.enabled && !run.manual && run.describe && !stops_run(run) && !run.exit && !run.reap_unconfirmed &&
           children_[i]->has_open_input();
}

bool RunParticipants::poll_child_exit_now(std::size_t i)
{
    ParticipantRun& run = outcome_.participants[i];
    if (!children_[i] || run.exit || run.ending == Ending::Killed || (active_op_ && active_op_->slot == i) ||
        (active_start_op_ && active_start_op_->slot == i))
    {
        return false;
    }
    if (auto status = children_[i]->poll())
    {
        run.exit = status;
        run.ending = Ending::Exited;
        return true;
    }
    return false;
}

void RunParticipants::emit_child_exit(const ParticipantRun& run, std::exception_ptr& error)
{
    out_.take_reader_error(error);
    try_notify(error, [&] { out_.say(run.name + " " + exit_text(*run.exit)); });
    try_notify(error, [&] { out_.event([&](RunEvents& e) { e.participant_ended(run.name, *run.exit); }); });
}

void RunParticipants::record_startup_incarnation(std::size_t i, std::string incarnation)
{
    if (i < startup_incarnations_.size())
    {
        startup_incarnations_[i] = std::move(incarnation);
    }
}

std::string_view RunParticipants::active_incarnation(std::size_t i) const noexcept
{
    if (i >= startup_incarnations_.size() || i >= children_.size() || !children_[i])
    {
        return {};
    }
    return startup_incarnations_[i];
}

void RunParticipants::begin_optional_reap(std::size_t i, std::chrono::steady_clock::time_point deadline)
{
    if (i < optional_reap_deadlines_.size() && !optional_reap_deadlines_[i])
    {
        optional_reap_deadlines_[i] = deadline;
    }
}

std::optional<std::chrono::steady_clock::time_point> RunParticipants::earliest_optional_reap_deadline() const noexcept
{
    std::optional<std::chrono::steady_clock::time_point> earliest;
    for (std::size_t i = 0; i < optional_reap_deadlines_.size(); ++i)
    {
        if (i < children_.size() && children_[i] && optional_reap_deadlines_[i])
        {
            earliest = earliest ? std::min(*earliest, *optional_reap_deadlines_[i]) : *optional_reap_deadlines_[i];
        }
    }
    return earliest;
}

bool RunParticipants::has_active_virtual_ecu() const noexcept
{
    for (std::size_t i = 0; i < children_.size() && i < outcome_.participants.size(); ++i)
    {
        const ParticipantRun& run = outcome_.participants[i];
        if (stops_run(run) || ctx_.config.participants[i].role != config::ParticipantRole::Ecu)
        {
            continue;
        }
        if (children_[i] != nullptr || (run.enabled && run.manual))
        {
            return true;
        }
    }
    return false;
}

bool RunParticipants::has_post_start_virtual_ecu() const noexcept
{
    for (std::size_t i = 0; i < children_.size() && i < outcome_.participants.size(); ++i)
    {
        if (active_start_op_ && !active_start_op_->handed_over && active_start_op_->slot == i)
        {
            continue;
        }
        const ParticipantRun& run = outcome_.participants[i];
        if (stops_run(run) || ctx_.config.participants[i].role != config::ParticipantRole::Ecu)
        {
            continue;
        }
        if ((children_[i] != nullptr && run.ending != Ending::ExitedBeforeStart) ||
            (run.enabled && run.manual))
        {
            return true;
        }
    }
    return false;
}

bool RunParticipants::has_other_live_virtual_ecu(std::size_t excluding_slot) const noexcept
{
    for (std::size_t i = 0; i < children_.size() && i < outcome_.participants.size(); ++i)
    {
        if (i == excluding_slot)
        {
            continue;
        }
        if (active_start_op_ && !active_start_op_->handed_over && active_start_op_->slot == i)
        {
            continue;
        }
        const ParticipantRun& run = outcome_.participants[i];
        if (stops_run(run) || ctx_.config.participants[i].role != config::ParticipantRole::Ecu)
        {
            continue;
        }
        if ((children_[i] != nullptr && run.ending != Ending::ExitedBeforeStart && !run.exit &&
             !optional_reap_deadlines_[i]) ||
            (run.enabled && run.manual))
        {
            return true;
        }
    }
    return false;
}

RunParticipants::OptionalReapStep RunParticipants::step_optional_child_reaps(
    SimulationController& controller, control::Hub& hub, std::chrono::steady_clock::time_point now,
    std::exception_ptr& error)
{
    OptionalReapStep step;
    for (std::size_t i = 0; i < children_.size(); ++i)
    {
        ParticipantRun& run = outcome_.participants[i];
        if (!children_[i] || run.required || stops_run(run) || (active_op_ && active_op_->slot == i) ||
            (active_start_op_ && active_start_op_->slot == i))
        {
            continue;
        }
        if (!optional_reap_deadlines_[i])
        {
            if (run.exit.has_value() || has_finished(controller.runtime().peer_status(run.name)))
            {
                if (poll_child_exit_now(i))
                {
                    emit_child_exit(run, error);
                }
                optional_reap_deadlines_[i] = now + std::chrono::milliseconds(ctx_.plan.stop_timeout_ms);
            }
            else
            {
                continue;
            }
        }
        process::Process& proc = *children_[i];
        if (!run.exit)
        {
            if (poll_child_exit_now(i))
            {
                emit_child_exit(run, error);
            }
        }
        const auto fail_reap = [&](std::string reason) -> OptionalReapStep {
            run.reap_unconfirmed = true;
            cleanup_initial_input_file(i);
            optional_reap_deadlines_[i].reset();
            step.failure = OptionalReapFailure{run.name, std::move(reason)};
            return step;
        };
        const process::DescendantsCheck desc = proc.check_descendants();
        if (desc.state == process::DescendantsState::Error)
        {
            return fail_reap("could not confirm process tree reaping after participant exit (os error " +
                             std::to_string(desc.os_error) + ")");
        }
        if (proc.output_failed())
        {
            return fail_reap("output stream reading failed after participant exit");
        }
        if (run.exit && desc.state == process::DescendantsState::Running && now < *optional_reap_deadlines_[i])
        {
            run.left_processes = true;
            static_cast<void>(proc.request_force_stop_descendants());
        }
        const auto hub_connection_gone = [&] {
            const std::vector<control::LatestValues> latest = hub.latest_of({run.name});
            if (latest.empty() || !latest.front().connected)
            {
                return true;
            }
            if (i < startup_incarnations_.size() && !startup_incarnations_[i].empty())
            {
                return latest.front().incarnation != startup_incarnations_[i];
            }
            return false;
        };
        const bool exited_before_start = (run.ending == Ending::ExitedBeforeStart);
        const bool never_joined_silkit =
            exited_before_start && !controller.runtime().peer_status(run.name).state.has_value();
        if (!hub_connection_gone() ||
            (!never_joined_silkit && !controller.runtime().is_peer_disconnected_confirmed(run.name)))
        {
            controller.runtime().refresh_peer_statuses();
        }
        const bool exit_ok = run.exit.has_value();
        const bool tree_ok = desc.state == process::DescendantsState::None;
        const bool output_ok = proc.output_closed();
        const bool hub_ok = hub_connection_gone();
        const bool monitor_ok =
            never_joined_silkit || controller.runtime().is_peer_disconnected_confirmed(run.name);
        if (exit_ok && tree_ok && output_ok && hub_ok && monitor_ok)
        {
            if (!exited_before_start && !run.exit->signal && run.exit->code == 0)
            {
                const PeerStatus peer = controller.runtime().peer_status(run.name);
                run.optional_exit_warning = (peer.state != orch::ParticipantState::Shutdown)
                                                ? OptionalExitWarning::WithoutShutdown
                                                : OptionalExitWarning::CleanShutdown;
            }
            release_reaped_child(i);
            cleanup_initial_input_file(i);
            optional_reap_deadlines_[i].reset();
            if (!exited_before_start &&
                (failed_exit(run) || run.optional_exit_warning != OptionalExitWarning::None))
            {
                step.reaped_post_start_abnormal.push_back(i);
                close_on_sole_optional_exit_ = !has_post_start_virtual_ecu();
            }
            continue;
        }
        if (now < *optional_reap_deadlines_[i])
        {
            continue;
        }
        static_cast<void>(proc.wait_tree_reaped(std::chrono::milliseconds(1)));
        return fail_reap("could not confirm " +
                         std::string(missing_reap_reason(exit_ok, tree_ok, output_ok, hub_ok)) +
                         " after participant exit");
    }
    return step;
}

void RunParticipants::release_reaped_child(std::size_t slot)
{
    if (slot < children_.size() && children_[slot])
    {
        static_cast<void>(children_[slot]->finish_output(std::chrono::milliseconds(0)));
        children_[slot].reset();
    }
    if (slot < gates_.size())
    {
        gates_[slot].reset();
    }
    if (slot < startup_incarnations_.size())
    {
        startup_incarnations_[slot].clear();
    }
    if (active_occupants_)
    {
        active_occupants_->clear(slot);
    }
}

std::string_view RunParticipants::missing_reap_reason(bool exit_ok, bool tree_ok, bool output_ok,
                                                      bool hub_ok) noexcept
{
    if (!exit_ok)
    {
        return "process exit";
    }
    if (!tree_ok)
    {
        return "descendant reaping";
    }
    if (!output_ok)
    {
        return "output stream closure";
    }
    if (!hub_ok)
    {
        return "control hub disconnect";
    }
    return "SIL Kit monitor disconnect";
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

const PeerStopDecision& RunParticipants::begin_individual_stop(
    std::size_t slot, PeerStopDecision decision, std::chrono::steady_clock::time_point deadline,
    std::function<void(const PeerStopOutcome&)> on_complete)
{
    ActivePeerOp op;
    op.slot = slot;
    op.deadline = deadline;
    op.decision = std::move(decision);
    op.on_complete = std::move(on_complete);
    active_op_ = std::move(op);
    static_cast<void>(children_[slot]->close_input());
    return active_op_->decision;
}

RunParticipants::ActiveStopStep RunParticipants::step_active_peer_stop(
    SimulationController& controller, control::Hub& hub, std::chrono::steady_clock::time_point now,
    const std::function<bool()>& global_stop_pending)
{
    if (!active_op_ || active_op_->handed_over)
    {
        return {};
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
        // A new connection_id can belong to the same process. When the incarnation
        // is known, wait until that incarnation has actually left the Hub.
        if (!op.decision.incarnation.empty())
        {
            return v.incarnation != op.decision.incarnation;
        }
        return v.connection_id != op.decision.connection_id;
    };
    const auto monitor_disconnected = [&] {
        return controller.runtime().is_peer_disconnected_confirmed(run.name);
    };
    const auto is_controller_running = [&] {
        return !controller.runtime().stop_requested() &&
               controller.runtime().state() == orch::ParticipantState::Running;
    };
    // Move the callback exactly once into the return value, with no external calls between
    // consuming the active operation and returning its result to the watch.
    const auto finish = [&](PeerStopCompletion completion, std::string detail, std::optional<int> force_error = {}) {
        ActiveStopStep result;
        result.slot = i;
        PeerStopOutcome& out = result.completed_outcome.emplace();
        out.completion = completion;
        out.decision = std::move(op.decision);
        out.exit = op.observed_exit;
        out.forced = op.forced_requested;
        out.reap_unconfirmed = run.reap_unconfirmed;
        out.detail = std::move(detail);
        result.force_error = force_error;
        result.on_complete = std::move(op.on_complete);
        cleanup_initial_input_file(i);
        active_op_.reset();
        return result;
    };
    const auto fail_op = [&](std::string reason, bool reap_unconfirmed, std::optional<int> force_error = {}) {
        if (reap_unconfirmed)
        {
            run.reap_unconfirmed = true;
        }
        if (op.observed_exit && !op.forced_requested)
        {
            run.exit = op.observed_exit;
            run.ending = Ending::Exited;
        }
        return finish(PeerStopCompletion::Failed, std::move(reason), force_error);
    };

    // Both paths require their own evidence, then race the same global end once.
    const auto commit_stop = [&]() -> ActiveStopStep {
        const auto commit = controller.check_individual_stop_commit(global_stop_pending);
        if (commit.status == PeerStopAcceptStatus::ControllerNotRunning)
        {
            return {};
        }
        if (commit.status == PeerStopAcceptStatus::OtherRequiredFailed)
        {
            return ActiveStopStep{.failed_peer = commit.failed_peer};
        }
        release_reaped_child(i);
        close_on_sole_optional_exit_ = false;
        if (op.forced_requested)
        {
            run.ending = Ending::Killed;
            run.exit.reset();
            run.forced_individual_stop = true;
            run.reap_unconfirmed = false;
            return finish(PeerStopCompletion::ForcedStop, "stopped by force after not responding to individual stop");
        }
        run.exit = op.observed_exit;
        run.ending = Ending::Stopped;
        run.stopped_cooperatively = true;
        return finish(PeerStopCompletion::Stopped, {});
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
            return {};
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
                return fail_op("could not be forcefully terminated after not responding to individual stop (os error " +
                                   std::to_string(forced.os_error) + ")",
                               /*reap_unconfirmed=*/true, forced.os_error);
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
            const bool forced_exit_confirmed =
                op.observed_exit.has_value() && detail::is_os_forced_exit(*op.observed_exit);
            const bool tree_ok = reaped.status == process::TreeReapStatus::Confirmed;
            const bool output_ok = proc.output_closed();
            if (!is_controller_running())
            {
                if (forced_exit_confirmed && tree_ok && output_ok)
                {
                    return {};
                }
                if (now < op.force_deadline)
                {
                    return {};
                }
                static_cast<void>(proc.wait_tree_reaped(std::chrono::milliseconds(1)));
                const bool exit_confirmed =
                    reaped.status != process::TreeReapStatus::LeaderStillRunning && forced_exit_confirmed;
                return fail_op("forced individual stop could not confirm " +
                                   std::string(missing_reap_reason(exit_confirmed, tree_ok, output_ok,
                                                                   /*hub_ok=*/true)),
                               /*reap_unconfirmed=*/true);
            }
            if (!hub_connection_gone() || !monitor_disconnected())
            {
                controller.runtime().refresh_peer_statuses();
            }
            const bool hub_ok = hub_connection_gone();
            const bool monitor_ok = monitor_disconnected();
            if (forced_exit_confirmed && tree_ok && output_ok && hub_ok && monitor_ok)
            {
                return commit_stop();
            }
            if (now < op.force_deadline)
            {
                return {};
            }
            // Record bounded reap timeout so ~Process() will not block if unconfirmed.
            static_cast<void>(proc.wait_tree_reaped(std::chrono::milliseconds(1)));
            const bool exit_confirmed = reaped.status != process::TreeReapStatus::LeaderStillRunning;
            return fail_op("forced individual stop could not confirm " +
                               std::string(missing_reap_reason(exit_confirmed, tree_ok, output_ok, hub_ok)),
                           /*reap_unconfirmed=*/true);
        }
    }

    // Cooperative confirmation (also reached when a zombie exited 0 or crashed before SIGKILL).
    if (!op.observed_exit)
    {
        return fail_op("exited during individual stop with unknown exit status", /*reap_unconfirmed=*/true);
    }
    if (!is_controller_running())
    {
        const process::DescendantsCheck desc = proc.check_descendants();
        if (desc.state == process::DescendantsState::Error)
        {
            return fail_op("could not confirm process tree reaping after individual stop (os error " +
                               std::to_string(desc.os_error) + ")",
                           /*reap_unconfirmed=*/true);
        }
        if (proc.output_failed())
        {
            return fail_op("output stream reading failed during individual stop", /*reap_unconfirmed=*/true);
        }
        const bool tree_ok = desc.state == process::DescendantsState::None;
        const bool output_ok = proc.output_closed();
        if (tree_ok && output_ok)
        {
            return {};
        }
        if (op.force_deadline == std::chrono::steady_clock::time_point{})
        {
            op.force_deadline = std::max(op.deadline, now + std::chrono::milliseconds(ctx_.plan.stop_timeout_ms));
        }
        if (now < op.force_deadline)
        {
            return {};
        }
        static_cast<void>(proc.wait_tree_reaped(std::chrono::milliseconds(1)));
        return fail_op(!tree_ok ? "exited during individual stop with descendant processes still running"
                                : "exited during individual stop with output streams still open",
                       /*reap_unconfirmed=*/true);
    }
    if (op.observed_exit->signal.has_value() || op.observed_exit->code != 0)
    {
        return fail_op("its process " + exit_text(*op.observed_exit) + " during individual stop",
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
        return fail_op("exited with code 0 during individual stop without confirmed SIL Kit Shutdown "
                       "(last observed state: Error)",
                       /*reap_unconfirmed=*/false);
    }
    const process::DescendantsCheck desc = proc.check_descendants();
    if (desc.state == process::DescendantsState::Error)
    {
        return fail_op("could not confirm process tree reaping after individual stop (os error " +
                           std::to_string(desc.os_error) + ")",
                       /*reap_unconfirmed=*/true);
    }
    if (proc.output_failed())
    {
        return fail_op("output stream reading failed during individual stop", /*reap_unconfirmed=*/true);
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
        return commit_stop();
    }
    const auto confirm_deadline =
        op.force_deadline != std::chrono::steady_clock::time_point{} ? op.force_deadline : op.deadline;
    if (now < confirm_deadline)
    {
        return {};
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
    return fail_op(std::move(reason), unconfirmed_reap);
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

int RunParticipants::gone_process(bool left, std::exception_ptr& error)
{
    int ended = -1;
    static_cast<void>(wait_until(std::chrono::milliseconds(left ? 2000 : 0), stop_level::kGraceful, [&] {
        ended = look_at_children(true, false, error);
        return ended >= 0;
    }));
    return ended;
}

int RunParticipants::gone_process(bool left)
{
    std::exception_ptr error;
    const int ended = gone_process(left, error);
    if (error)
    {
        std::rethrow_exception(error);
    }
    return ended;
}

bool RunParticipants::required_running(std::exception_ptr& error)
{
    bool running = false;
    for (std::size_t i = 0; i < children_.size(); ++i)
    {
        const ParticipantRun& run = outcome_.participants[i];
        if (poll_child_exit_now(i))
        {
            emit_child_exit(run, error);
        }
        if (!children_[i] || run.exit || run.ending == Ending::Killed || run.reap_unconfirmed)
        {
            continue;
        }
        if (active_op_ && active_op_->slot == i)
        {
            if (!active_op_->observed_exit)
            {
                active_op_->observed_exit = children_[i]->poll();
            }
            if (active_op_->observed_exit)
            {
                continue;
            }
        }
        if (active_start_op_ && active_start_op_->slot == i)
        {
            // A handed-over mid-run start never committed required-running obligation.
            continue;
        }
        running = running || run.required;
    }
    return running;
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

void RunParticipants::end_children(bool ran, int interrupts_at_end, std::exception_ptr& error,
                                   RunFaultSimulator* fault_sim)
{
    // Keep the ordinary escalation, tree checks and output drain even if their observers fail.
    const auto say = [&](const std::string& line) { try_notify(error, [&] { out_.say(line); }); };
    const auto event = [&](auto emit) { try_notify(error, [&] { out_.event(emit); }); };
    const std::chrono::milliseconds stopTimeout(ctx_.plan.stop_timeout_ms);
    // An interrupt while the launcher waits for the participants to end by themselves stops
    // the waiting (a first one too: the simulation has ended already); a second interrupt in
    // all skips the wait after the stop requests as well.
    bool waitedInFull = false;
    bool cutShort = false; // a stop request cut the wait for them to end by themselves short
    if (ran)
    {
        const Waited waited = wait_until(stopTimeout, interrupts_at_end, [this, fault_sim, &error] {
            return !required_running(error) && !(fault_sim != nullptr && fault_sim->running());
        });
        waitedInFull = waited == Waited::TimedOut;
        cutShort = waited == Waited::Interrupted;
        if (waited == Waited::Interrupted && outcome_.end.interrupted_by.empty())
        {
            try_notify(error, [&] { ctx_.note_interrupt(outcome_.end); });
            outcome_.end.interrupted_while_ending = true;
            say(outcome_.end.stop_text() + ": no more waiting for the participants to end");
        }
    }
    const auto is_handed_forced = [this](std::size_t i) {
        return active_op_ && active_op_->handed_over && active_op_->forced_requested && active_op_->slot == i;
    };
    const auto is_handed_start = [this](std::size_t i) {
        return active_start_op_ && active_start_op_->handed_over && active_start_op_->slot == i;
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
            // The signal was already sent. Retry and confirm in the shared
            // tree-reap window below, without a blocking kill_tree() per child.
            continue;
        }
        if (is_handed_start(i))
        {
            if (!active_start_op_->observed_exit)
            {
                if (auto st = children_[i]->poll())
                {
                    active_start_op_->observed_exit = *st;
                }
            }
            if (active_start_op_->observed_exit)
            {
                continue;
            }
            static_cast<void>(children_[i]->close_input());
            const bool sent = children_[i]->request_stop();
            if (sent)
            {
                asked.push_back(i);
            }
            else if (!children_[i]->poll())
            {
                children_[i]->kill_tree();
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
                emit_child_exit(run, error);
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
            say("asking " + run.name + " to stop (" + std::string(stop_request_name()) + ")");
            event([&run](RunEvents& e) { e.participant(run.name, ParticipantState::StopRequested); });
            asked.push_back(i);
            break;
        case detail::StopRequest::HadEnded:
            emit_child_exit(run, error);
            break;
        case detail::StopRequest::CannotSend:
            say("cannot ask " + run.name + " to stop: ending it");
            children_[i]->kill_tree();
            run.ending = Ending::Killed;
            event([&run](RunEvents& e) { e.participant(run.name, ParticipantState::Killed); });
            break;
        }
    }
    bool askedFaultSim = false;
    if (fault_sim != nullptr && fault_sim->running())
    {
        if (fault_sim->request_stop())
        {
            say("asking " + std::string(kFaultSimulatorName) + " to stop (" + std::string(stop_request_name()) + ")");
            askedFaultSim = true;
        }
        else if (fault_sim->running())
        {
            say("cannot ask " + std::string(kFaultSimulatorName) + " to stop: ending it");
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
        if (is_handed_start(i))
        {
            if (!children_[i]->poll())
            {
                children_[i]->kill_tree();
            }
            continue;
        }
        if (auto status = children_[i]->poll())
        {
            run.exit = status;
            run.ending = Ending::Stopped;
            event([&run](RunEvents& e) { e.participant_ended(run.name, *run.exit); });
        }
        else
        {
            say("ending " + run.name + " (it did not stop)");
            children_[i]->kill_tree();
            run.ending = Ending::Killed;
            run.end_cut_short = cutShort;
            event([&run](RunEvents& e) { e.participant(run.name, ParticipantState::Killed); });
        }
    }
    if (askedFaultSim && fault_sim != nullptr)
    {
        if (!fault_sim->poll_exited())
        {
            say("ending " + std::string(kFaultSimulatorName) + " (it did not stop)");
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
                say(run.name + " left processes running: ending them");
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
                        static_cast<void>(children_[i]->request_force_stop());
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
            if (!tree_ok && children_[i])
            {
                // As for an individual timeout, do not start another wait in ~Process.
                static_cast<void>(children_[i]->wait_tree_reaped(std::chrono::milliseconds(1)));
            }
            const bool output_ok = output_confirmed[i];
            if (final_exit && !detail::is_os_forced_exit(*final_exit))
            {
                run.ending = Ending::Exited;
                run.exit = *final_exit;
                emit_child_exit(run, error);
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
                say(run.name + " was ended by force (did not respond to individual stop)");
                event([&run](RunEvents& e) { e.participant(run.name, ParticipantState::Killed); });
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
        if (is_handed_start(i))
        {
            const bool tree_ok = is_child_reaped(i);
            if (!tree_ok && children_[i])
            {
                static_cast<void>(children_[i]->wait_tree_reaped(std::chrono::milliseconds(1)));
            }
            const bool output_ok = output_confirmed[i];
            restore_transient_run_state(run, active_start_op_->saved_run);
            if (!tree_ok || !output_ok)
            {
                run.reap_unconfirmed = true;
            }
            continue;
        }
        if (!is_child_reaped(i) || !output_confirmed[i])
        {
            run.reap_unconfirmed = true;
        }
    }
    active_op_.reset();
    active_start_op_.reset();
    if (active_occupants_)
    {
        active_occupants_->clear_all();
    }
    finalize_initial_input_cleanup();
    if (fault_sim != nullptr && !fault_sim->finished_tree())
    {
        outcome_.fault_simulator_reap_unconfirmed = true;
    }
    out_.take_reader_error(error);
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

void RunParticipants::end_manual(SimulationController& controller, bool ran, int interrupts_at_end,
                                 std::exception_ptr& error)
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
            try_notify(error, [&] {
                out_.say(outcome_.participants[i].name + std::string(kManualStaysLine) + " " +
                         std::to_string(ctx_.plan.stop_timeout_ms) +
                         " ms after it ended: the launcher cannot end it, so end it yourself");
            });
        }
    }
}

} // namespace detail

} // namespace vehicle_sil::runner
