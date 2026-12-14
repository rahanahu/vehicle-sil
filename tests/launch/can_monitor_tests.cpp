// SPDX-License-Identifier: MIT
//
// End-to-end integration tests for standalone passive CAN monitor (`vehicle_sil_launch monitor`)
// against a real `sil-kit-registry`, `sil-kit-system-controller`, and pure-SIL-Kit
// `silkit_can_demo_peer` processes:
//   1. `autonomous_pre_start`: pre-start join in `autonomous-async` (CAN FD frames arrive with
//      `at_ms: null` in JSON events, zero drops/untimed errors, reader receives 100% with matching
//      64-bit FNV-1a payload hash, stdin `{"command":"stop"}` exits 0 after `can_status("ended")`,
//      and external simulation stays alive; also verifies unreachable registry exit 3).
//   2. `autonomous_late_join`: mid-run late join in `autonomous-async` (writer/reader already
//      exchanging frames, monitor joins late, sees live `at_ms: null` frames, detaches on stdin EOF
//      without affecting writer/reader; also verifies text-mode output, POSIX SIGINT exit 130, and
//      stalled stdout pipe non-blocking teardown).
//   3. `clean_shutdown`: TSan-safe regression checks verifying clean normal-exit thread join (no
//      lingering `StdinReader`, `EventStream`, or `MonitorTextWriter` threads triggering TSan's
//      1000 ms atexit sleep) across `{"command":"stop"}` with open stdin, stdin EOF, `--timeout-ms`
//      with open stdin, and `SIGINT` with open stdin.
//   4. `coordinated_sync`: pre-start join AND mid-run late join in `coordinated-sync`
//      (`sil-kit-system-controller` + coordinated writer/reader, monitor observes `at_ms >= 0`
//      virtual timestamps without perturbing simulation or causing bitrate/sync errors).

#include "launcher_support.hpp"
#include "test_timeout_scale.hpp"

#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/cli/utf8.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/process/process.hpp"

#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <exception>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#ifndef _WIN32
#include <cerrno>
#include <csignal>
#include <fcntl.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

namespace {

namespace fs = std::filesystem;
using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::test;

struct SuiteOptions
{
    fs::path launch{};
    fs::path peer{};
    fs::path registry{};
    fs::path system_controller{};
    fs::path work_dir{};
    std::string scenario{};
};

void require(bool condition, const std::string& what)
{
    if (!condition)
    {
        throw std::runtime_error(what);
    }
}

bool contains(std::string_view text, std::string_view needle)
{
    return text.find(needle) != std::string_view::npos;
}

void write_text_file(const fs::path& path, const std::string& content)
{
    fs::create_directories(path.parent_path());
    std::ofstream out(path, std::ios::binary | std::ios::trunc);
    out << content;
    out.flush();
    require(static_cast<bool>(out), "cannot write file: " + path.string());
}

std::string read_text_file(const fs::path& path)
{
    std::ifstream in(path, std::ios::binary);
    require(static_cast<bool>(in), "cannot read file: " + path.string());
    return std::string(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
}

struct PeerSummary
{
    std::string final_state{};
    std::uint64_t tx_sent = 0;
    std::uint64_t tx_ack_ok = 0;
    std::uint64_t tx_ack_err = 0;
    std::uint64_t rx_count = 0;
    std::uint64_t rx_untimed_count = 0;
    std::uint64_t rx_timed_count = 0;
    std::uint64_t bus_error_count = 0;
    std::string fnv1a64{};
};

std::string json_string_field(const std::string& json, const std::string& key)
{
    const std::string pattern = "\"" + key + "\": \"";
    const std::size_t pos = json.find(pattern);
    require(pos != std::string::npos, "missing string key '" + key + "' in:\n" + json);
    const std::size_t start = pos + pattern.size();
    const std::size_t end = json.find('"', start);
    require(end != std::string::npos, "unterminated string key '" + key + "' in:\n" + json);
    return json.substr(start, end - start);
}

std::uint64_t json_u64_field(const std::string& json, const std::string& key)
{
    const std::string pattern = "\"" + key + "\": ";
    const std::size_t pos = json.find(pattern);
    require(pos != std::string::npos, "missing numeric key '" + key + "' in:\n" + json);
    const std::size_t start = pos + pattern.size();
    std::size_t end = start;
    while (end < json.size() && json[end] >= '0' && json[end] <= '9')
    {
        ++end;
    }
    require(end > start, "invalid numeric key '" + key + "' in:\n" + json);
    return static_cast<std::uint64_t>(std::stoull(json.substr(start, end - start)));
}

PeerSummary parse_peer_summary(const fs::path& path)
{
    const std::string text = read_text_file(path);
    PeerSummary s;
    s.final_state = json_string_field(text, "final_state");
    s.tx_sent = json_u64_field(text, "tx_sent");
    s.tx_ack_ok = json_u64_field(text, "tx_ack_ok");
    s.tx_ack_err = json_u64_field(text, "tx_ack_err");
    s.rx_count = json_u64_field(text, "rx_count");
    s.rx_untimed_count = json_u64_field(text, "rx_untimed_count");
    s.rx_timed_count = json_u64_field(text, "rx_timed_count");
    s.bus_error_count = json_u64_field(text, "bus_error_count");
    s.fnv1a64 = json_string_field(text, "fnv1a64");
    return s;
}

class ManagedProcess
{
public:
    ManagedProcess(const fs::path& exe, const std::vector<std::string>& args, const fs::path& cwd, bool with_input = true,
                   std::vector<std::pair<std::string, std::string>> env = {})
    {
        process::ProcessOptions opts;
        opts.working_directory = cwd;
        opts.input = with_input;
        opts.max_line = std::size_t{1} << 20;
        opts.environment = std::move(env);
        opts.on_line = [this](process::Stream stream, std::string_view line) {
            const std::lock_guard lock(mu_);
            std::string clean(line);
            if (!clean.empty() && clean.back() == '\r')
            {
                clean.pop_back();
            }
            if (stream == process::Stream::Output)
            {
                stdout_lines_.push_back(std::move(clean));
            }
            else
            {
                stderr_lines_.push_back(std::move(clean));
            }
            cv_.notify_all();
        };
        proc_ = std::make_unique<process::Process>(exe, args, std::move(opts));
    }

    ~ManagedProcess() { proc_.reset(); }

    process::Process& raw() { return *proc_; }

    void send_stdin(const std::string& text)
    {
        require(proc_->write_input(text), "failed writing to process stdin");
    }

    void close_stdin() { proc_->close_input(); }

    bool alive() { return !proc_->poll().has_value(); }

    template <typename Pred>
    void wait_stdout(Pred&& pred, const std::string& what, std::chrono::milliseconds timeout = 20s)
    {
        std::unique_lock lock(mu_);
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(timeout);
        while (!pred(stdout_lines_))
        {
            if (proc_->poll().has_value() || std::chrono::steady_clock::now() >= deadline)
            {
                break;
            }
            cv_.wait_for(lock, 25ms);
        }
        require(pred(stdout_lines_), what + "\n--- stdout ---\n" + join_locked(stdout_lines_) +
                                         "--- stderr ---\n" + join_locked(stderr_lines_));
    }

    template <typename Pred>
    void wait_stderr(Pred&& pred, const std::string& what, std::chrono::milliseconds timeout = 20s)
    {
        std::unique_lock lock(mu_);
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(timeout);
        while (!pred(stderr_lines_))
        {
            if (proc_->poll().has_value() || std::chrono::steady_clock::now() >= deadline)
            {
                break;
            }
            cv_.wait_for(lock, 25ms);
        }
        require(pred(stderr_lines_), what + "\n--- stdout ---\n" + join_locked(stdout_lines_) +
                                         "--- stderr ---\n" + join_locked(stderr_lines_));
    }

    void wait_line_contains(const std::string& substr, const std::string& what)
    {
        wait_stdout(
            [&](const std::vector<std::string>& lines) {
                return std::any_of(lines.begin(), lines.end(),
                                   [&](const std::string& l) { return contains(l, substr); });
            },
            what);
    }

    process::ExitStatus wait_exit(const std::string& what, std::chrono::milliseconds timeout = 20s)
    {
        const auto st = proc_->wait_for(scaled_timeout(timeout));
        static_cast<void>(proc_->finish_output(scaled_timeout(10s)));
        const std::lock_guard lock(mu_);
        require(st.has_value(), what + " timed out waiting for process exit\n--- stdout ---\n" +
                                    join_locked(stdout_lines_) + "--- stderr ---\n" + join_locked(stderr_lines_));
        return *st;
    }

    std::pair<process::ExitStatus, std::chrono::milliseconds>
    wait_exit_timed(std::chrono::steady_clock::time_point from, const std::string& what,
                    std::chrono::milliseconds timeout = 20s)
    {
        const auto st = proc_->wait_for(scaled_timeout(timeout));
        const auto elapsed =
            std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - from);
        static_cast<void>(proc_->finish_output(scaled_timeout(10s)));
        const std::lock_guard lock(mu_);
        require(st.has_value(), what + " timed out waiting for process exit\n--- stdout ---\n" +
                                    join_locked(stdout_lines_) + "--- stderr ---\n" + join_locked(stderr_lines_));
        return {*st, elapsed};
    }

    std::vector<std::string> stdout_lines()
    {
        const std::lock_guard lock(mu_);
        return stdout_lines_;
    }

    std::vector<std::string> stderr_lines()
    {
        const std::lock_guard lock(mu_);
        return stderr_lines_;
    }

    std::string debug_dump()
    {
        const std::lock_guard lock(mu_);
        return "--- stdout ---\n" + join_locked(stdout_lines_) + "--- stderr ---\n" + join_locked(stderr_lines_);
    }

private:
    static std::string join_locked(const std::vector<std::string>& lines)
    {
        std::string out;
        for (const std::string& l : lines)
        {
            out += l;
            out += '\n';
        }
        return out;
    }

    std::mutex mu_;
    std::condition_variable cv_;
    std::vector<std::string> stdout_lines_;
    std::vector<std::string> stderr_lines_;
    std::unique_ptr<process::Process> proc_;
};

struct ParsedWireFrame
{
    bool untimed = false;
    double at_ms = 0.0;
    std::uint64_t net_idx = 0;
    std::uint64_t id = 0;
    std::uint64_t flags = 0;
    std::uint64_t dlc = 0;
    std::string data_hex{};
};

/// Parses frame tuples from `"frames":[[at_ms_or_null,net_idx,id,flags,dlc,"HEX"],...]` in a `can_batch` NDJSON line.
std::vector<ParsedWireFrame> parse_can_batch_frames(const std::string& line)
{
    std::vector<ParsedWireFrame> out;
    const std::string marker = R"("frames":[)";
    const std::size_t pos = line.find(marker);
    require(pos != std::string::npos, "can_batch missing frames array:\n" + line);
    std::size_t i = pos + marker.size();
    while (i < line.size() && line[i] != ']')
    {
        if (line[i] == ',')
        {
            ++i;
            continue;
        }
        require(line[i] == '[', "expected '[' starting frame tuple in:\n" + line);
        ++i;
        const std::size_t close = line.find(']', i);
        require(close != std::string::npos, "unterminated frame tuple in:\n" + line);
        const std::string tuple = line.substr(i, close - i);
        i = close + 1;

        std::vector<std::string> parts;
        std::size_t start = 0;
        while (start <= tuple.size())
        {
            const std::size_t comma = tuple.find(',', start);
            if (comma == std::string::npos)
            {
                parts.push_back(tuple.substr(start));
                break;
            }
            parts.push_back(tuple.substr(start, comma - start));
            start = comma + 1;
        }
        require(parts.size() == 6, "expected 6 elements in frame tuple, got: " + tuple);

        ParsedWireFrame f;
        if (parts[0] == "null")
        {
            f.untimed = true;
        }
        else
        {
            f.untimed = false;
            f.at_ms = std::stod(parts[0]);
        }
        f.net_idx = static_cast<std::uint64_t>(std::stoull(parts[1]));
        f.id = static_cast<std::uint64_t>(std::stoull(parts[2]));
        f.flags = static_cast<std::uint64_t>(std::stoull(parts[3]));
        f.dlc = static_cast<std::uint64_t>(std::stoull(parts[4]));
        require(parts[5].size() >= 2 && parts[5].front() == '"' && parts[5].back() == '"',
                "expected quoted hex string in frame tuple: " + tuple);
        f.data_hex = parts[5].substr(1, parts[5].size() - 2);
        out.push_back(std::move(f));
    }
    return out;
}

std::vector<ParsedWireFrame> collect_all_frames(const std::vector<std::string>& lines)
{
    std::vector<ParsedWireFrame> all;
    for (const std::string& l : lines)
    {
        if (contains(l, R"("event":"can_batch")"))
        {
            auto batch = parse_can_batch_frames(l);
            all.insert(all.end(), batch.begin(), batch.end());
        }
    }
    return all;
}

std::string decode_ascii_hex(const std::string& hex)
{
    require(hex.size() % 2 == 0, "odd hex length: " + hex);
    std::string out;
    out.reserve(hex.size() / 2);
    for (std::size_t i = 0; i < hex.size(); i += 2)
    {
        const unsigned byte = static_cast<unsigned>(std::stoul(hex.substr(i, 2), nullptr, 16));
        out.push_back(static_cast<char>(byte));
    }
    return out;
}

std::uint64_t max_peer_progress(const std::vector<std::string>& lines, std::string_view prefix)
{
    std::uint64_t best = 0;
    for (const std::string& l : lines)
    {
        if (l.rfind(prefix, 0) == 0)
        {
            best = std::max<std::uint64_t>(best, std::stoull(l.substr(prefix.size())));
        }
    }
    return best;
}

fs::path write_loopback_silkit_config(const fs::path& dir)
{
    const fs::path p = dir / "loopback_silkit.json";
    write_text_file(p, R"({"Middleware":{"AcceptorUris":["tcp://127.0.0.1:0"],"EnableDomainSockets":false}})" "\n");
    return p;
}

void scenario_autonomous_pre_start(const SuiteOptions& o)
{
    const fs::path silkit_cfg = write_loopback_silkit_config(o.work_dir);
    const fs::path writer_summary = o.work_dir / "writer_summary.json";
    const fs::path reader_summary = o.work_dir / "reader_summary.json";

    {
        RegistryProcess reg(o.registry, o.work_dir);
        const std::string uri = reg.uri();

        ManagedProcess reader(
            o.peer,
            {"--role", "reader", "--mode", "autonomous-async", "--name", "CanReader", "--registry-uri", uri,
             "--network", "CAN1", "--silkit-config", silkit_cfg.string(), "--summary", reader_summary.string(),
             "--stdin-control"},
            o.work_dir);
        reader.wait_line_contains("READY", "CanReader ready");

        ManagedProcess monitor(
            o.launch,
            {"monitor", "--registry", uri, "--network", "CAN1", "--json", "--stdin-commands"},
            o.work_dir);
        monitor.wait_line_contains(R"("event":"hello")", "monitor hello");
        monitor.wait_line_contains(R"("state":"recording")", "monitor can_status recording");

        ManagedProcess writer(
            o.peer,
            {"--role", "writer", "--mode", "autonomous-async", "--name", "CanWriter", "--registry-uri", uri,
             "--network", "CAN1", "--period-ms", "5", "--silkit-config", silkit_cfg.string(), "--summary",
             writer_summary.string(), "--stdin-control"},
            o.work_dir);
        writer.wait_line_contains("READY", "CanWriter ready");

        writer.send_stdin("send 25\n");
        writer.wait_stdout([](const auto& lines) { return max_peer_progress(lines, "ACKED ") >= 25; },
                           "writer acked 25 pre-start frames");

        monitor.wait_stdout([](const auto& lines) { return collect_all_frames(lines).size() >= 25; },
                            "monitor captured all 25 pre-start CAN FD frames");

        // Invalid JSON and non-stop commands warn cleanly on stderr without stopping or crashing monitor.
        monitor.send_stdin("not-json-at-all\n");
        monitor.send_stdin("{\"command\":\"pause\"}\n");
        monitor.wait_stderr([](const auto& lines) { return lines.size() >= 2; },
                            "monitor logged warnings for invalid/unsupported stdin commands");
        require(monitor.alive(), "monitor remained alive after invalid stdin lines");

        // Graceful stop command exits 0 after emitting can_status("ended").
        monitor.send_stdin("{\"command\":\"stop\",\"id\":7}\n");
        monitor.close_stdin();
        const auto mon_exit = monitor.wait_exit("monitor stop exit");
        require(!mon_exit.signal.has_value() && mon_exit.code == 0,
                "monitor exited 0, got code " + std::to_string(mon_exit.code) + "\n" + monitor.debug_dump());

        const auto mon_lines = monitor.stdout_lines();
        require(!mon_lines.empty() && contains(mon_lines.back(), R"("event":"can_status")") &&
                    contains(mon_lines.back(), R"("state":"ended")"),
                "monitor emitted can_status(ended) last:\n" + monitor.debug_dump());
        for (const std::string& l : mon_lines)
        {
            require(!contains(l, R"("event":"can_dropped")"), "zero can_dropped events:\n" + l);
            require(!contains(l, R"("run":)"), "top-level monitor events carry no run window field:\n" + l);
        }

        const auto frames = collect_all_frames(mon_lines);
        require(frames.size() == 25, "expected exact 25 frames on monitor, got " + std::to_string(frames.size()));
        for (std::size_t idx = 0; idx < frames.size(); ++idx)
        {
            const ParsedWireFrame& f = frames[idx];
            require(f.untimed, "autonomous-async frame must have at_ms: null");
            require(f.net_idx == 0 && f.id == 3 && f.flags == 4 && f.dlc == 9,
                    "unexpected CAN FD metadata at frame " + std::to_string(idx));
            char expected_ascii[32]{};
            std::snprintf(expected_ascii, sizeof(expected_ascii), "CANFD #%05zu", (idx + 1) % 100000u);
            require(decode_ascii_hex(f.data_hex) == expected_ascii,
                    "payload mismatch at frame " + std::to_string(idx) + ": got " + decode_ascii_hex(f.data_hex));
        }

        // External simulation stays alive and continues exchanging frames cleanly after monitor detaches!
        require(writer.alive() && reader.alive(), "external writer and reader stayed alive after monitor stopped");
        writer.send_stdin("send 15\n");
        writer.wait_stdout([](const auto& lines) { return max_peer_progress(lines, "ACKED ") >= 40; },
                           "writer acked 40 total frames");
        reader.wait_stdout([](const auto& lines) { return max_peer_progress(lines, "RX ") >= 40; },
                           "reader received all 40 frames");

        writer.send_stdin("stop\n");
        writer.close_stdin();
        const auto w_exit = writer.wait_exit("writer exit");
        require(w_exit.code == 0, "writer exited 0");

        reader.send_stdin("stop\n");
        reader.close_stdin();
        const auto r_exit = reader.wait_exit("reader exit");
        require(r_exit.code == 0, "reader exited 0");

        const PeerSummary ws = parse_peer_summary(writer_summary);
        const PeerSummary rs = parse_peer_summary(reader_summary);
        require(ws.final_state == "Shutdown" && rs.final_state == "Shutdown", "peers shut down cleanly");
        require(ws.tx_sent == 40 && ws.tx_ack_ok == 40 && ws.tx_ack_err == 0, "writer 100% acked, 0 errors");
        require(rs.rx_count == 40 && rs.rx_untimed_count == 40 && rs.rx_timed_count == 0 && rs.bus_error_count == 0,
                "reader received 100% untimed frames with 0 bus errors");
        require(ws.fnv1a64 == rs.fnv1a64,
                "exact 64-bit FNV-1a payload hash match: " + ws.fnv1a64 + " vs " + rs.fnv1a64);

        reg.stop();
    }

    // Use privileged port 1 (outside ip_local_port_range and free_port()) rather than the stopped
    // ephemeral `reg.uri()` port: under parallel CTest load, another participant acceptor (or
    // monitor's own `tcp://127.0.0.1:0` acceptor) can reuse the freed ephemeral port, reply with
    // ParticipantAnnouncementReply without KnownParticipants, and deadlock SIL Kit's
    // ConnectKnownParticipants forever.
    const std::string dead_uri = "silkit://127.0.0.1:1";

    // Unreachable registry fails cleanly with exit code 3 and clear stderr diagnostic.
    ManagedProcess unreachable(
        o.launch, {"monitor", "--registry", dead_uri, "--network", "CAN1", "--json"}, o.work_dir, false);
    const auto unreach_exit = unreachable.wait_exit("unreachable registry monitor");
    require(unreach_exit.code == 3,
            "unreachable registry must exit 3, got " + std::to_string(unreach_exit.code) + "\n" +
                unreachable.debug_dump());
    require(unreachable.stdout_lines().empty(),
            "unreachable registry must not emit broken partial NDJSON to stdout:\n" + unreachable.debug_dump());
    const auto err_lines = unreachable.stderr_lines();
    require(!err_lines.empty() && contains(err_lines.front(), dead_uri),
            "unreachable registry stderr names target URI:\n" + unreachable.debug_dump());

    // Regression B2: unreachable registry with --stdin-commands + immediate EOF must still exit 3 and NOT fabricate hello/recording/ended.
    ManagedProcess unreach_stdin(
        o.launch, {"monitor", "--registry", dead_uri, "--network", "CAN1", "--json", "--stdin-commands"}, o.work_dir,
        true);
    unreach_stdin.close_stdin();
    const auto unreach_stdin_exit = unreach_stdin.wait_exit("unreachable registry monitor with stdin EOF");
    require(unreach_stdin_exit.code == 3,
            "unreachable registry with stdin EOF must exit 3, got " + std::to_string(unreach_stdin_exit.code) + "\n" +
                unreach_stdin.debug_dump());
    require(unreach_stdin.stdout_lines().empty(),
            "unreachable registry with stdin EOF must leave stdout empty:\n" + unreach_stdin.debug_dump());
    require(!unreach_stdin.stderr_lines().empty(),
            "unreachable registry with stdin EOF must report error on stderr:\n" + unreach_stdin.debug_dump());

    // Regression O1: monitor --json usage error (missing --registry) exits 4 with empty stdout.
    ManagedProcess bad_usage(o.launch, {"monitor", "--json"}, o.work_dir, false);
    const auto bad_exit = bad_usage.wait_exit("monitor --json usage error");
    require(bad_exit.code == 4, "monitor --json usage error must exit 4, got " + std::to_string(bad_exit.code));
    require(bad_usage.stdout_lines().empty(),
            "monitor --json usage error must not emit pretty JSON to stdout:\n" + bad_usage.debug_dump());
    require(!bad_usage.stderr_lines().empty(), "monitor --json usage error must explain failure on stderr");
}

void scenario_autonomous_late_join(const SuiteOptions& o)
{
    const fs::path silkit_cfg = write_loopback_silkit_config(o.work_dir);
    const fs::path writer_summary = o.work_dir / "writer_summary.json";
    const fs::path reader_summary = o.work_dir / "reader_summary.json";

    RegistryProcess reg(o.registry, o.work_dir);
    const std::string uri = reg.uri();

    ManagedProcess reader(
        o.peer,
        {"--role", "reader", "--mode", "autonomous-async", "--name", "CanReader", "--registry-uri", uri, "--network",
         "CAN1", "--silkit-config", silkit_cfg.string(), "--summary", reader_summary.string(), "--stdin-control"},
        o.work_dir);
    reader.wait_line_contains("READY", "CanReader ready");

    ManagedProcess writer(
        o.peer,
        {"--role", "writer", "--mode", "autonomous-async", "--name", "CanWriter", "--registry-uri", uri, "--network",
         "CAN1", "--period-ms", "10", "--silkit-config", silkit_cfg.string(), "--summary", writer_summary.string(),
         "--stdin-control"},
        o.work_dir);
    writer.wait_line_contains("READY", "CanWriter ready");
    writer.send_stdin("free\n");

    // Wait until writer & reader are actively exchanging frames before monitor joins!
    writer.wait_stdout([](const auto& lines) { return max_peer_progress(lines, "ACKED ") >= 15; },
                       "writer already running mid-simulation");
    reader.wait_stdout([](const auto& lines) { return max_peer_progress(lines, "RX ") >= 15; },
                       "reader already receiving mid-simulation");

    // 1. Mid-run late join in --json mode, detaching cleanly via stdin EOF.
    {
        ManagedProcess monitor(
            o.launch,
            {"monitor", "--registry", uri, "--network", "CAN1", "--json", "--stdin-commands"},
            o.work_dir);
        monitor.wait_line_contains(R"("state":"recording")", "late monitor recording");
        monitor.wait_stdout([](const auto& lines) { return collect_all_frames(lines).size() >= 10; },
                            "late monitor observed >= 10 live frames");

        // Detach via stdin EOF alone (no stop JSON).
        monitor.close_stdin();
        const auto mon_exit = monitor.wait_exit("late monitor EOF exit");
        require(!mon_exit.signal.has_value() && mon_exit.code == 0,
                "late monitor exited 0 on stdin EOF:\n" + monitor.debug_dump());

        const auto mon_lines = monitor.stdout_lines();
        require(!mon_lines.empty() && contains(mon_lines.back(), R"("state":"ended")"),
                "late monitor emitted can_status(ended) on EOF:\n" + monitor.debug_dump());
        for (const std::string& l : mon_lines)
        {
            require(!contains(l, R"("event":"can_dropped")"), "zero drops on late monitor:\n" + l);
        }
        const auto frames = collect_all_frames(mon_lines);
        require(frames.size() >= 10, "expected >= 10 late frames");
        for (const ParsedWireFrame& f : frames)
        {
            require(f.untimed && f.id == 3 && f.flags == 4 && f.dlc == 9, "late frame untimed CAN FD metadata valid");
            require(decode_ascii_hex(f.data_hex).rfind("CANFD #", 0) == 0, "late frame payload valid");
        }
    }

    // 2. Text-mode late join with --timeout-ms exits 0 and prints human-readable untimed lines.
    {
        ManagedProcess text_mon(
            o.launch,
            {"monitor", "--registry", uri, "--network", "CAN1", "--timeout-ms", "200"},
            o.work_dir, false);
        const auto text_exit = text_mon.wait_exit("text-mode monitor timeout exit");
        require(text_exit.code == 0, "text-mode monitor exited 0:\n" + text_mon.debug_dump());
        const auto text_lines = text_mon.stdout_lines();
        require(!text_lines.empty(), "text-mode monitor printed live CAN FD lines:\n" + text_mon.debug_dump());
        require(text_lines.front().rfind("-  CAN1  STD FD  0x003  [9]  43414E46442023", 0) == 0,
                "unexpected text-mode line format: " + text_lines.front());
    }

#ifndef _WIN32
    // 3. POSIX SIGINT interrupts monitor cleanly with can_status("ended") and exit code 130.
    {
        ManagedProcess sig_mon(
            o.launch,
            {"monitor", "--registry", uri, "--network", "CAN1", "--json"},
            o.work_dir, false);
        sig_mon.wait_line_contains(R"("state":"recording")", "sigint monitor recording");
        sig_mon.wait_stdout([](const auto& lines) { return !collect_all_frames(lines).empty(); },
                            "sigint monitor saw live frame");
        require(::kill(static_cast<pid_t>(sig_mon.raw().id()), SIGINT) == 0, "send SIGINT to monitor");
        const auto sig_exit = sig_mon.wait_exit("sigint monitor exit");
        require(!sig_exit.signal.has_value() && sig_exit.code == 130,
                "SIGINT monitor must exit 130, got " + std::to_string(sig_exit.code) + "\n" + sig_mon.debug_dump());
        const auto sig_lines = sig_mon.stdout_lines();
        require(!sig_lines.empty() && contains(sig_lines.back(), R"("state":"ended")"),
                "SIGINT monitor flushed can_status(ended):\n" + sig_mon.debug_dump());
    }

    // 4. Regression B1/B3: Full unread stdout pipe must never deadlock text --timeout-ms or JSON SIGINT.
    {
        auto run_stalled_stdout = [&](const std::vector<std::string>& extra_args, bool send_sigint) -> int
        {
            int pipefd[2]{-1, -1};
            require(::pipe(pipefd) == 0, "pipe for stalled stdout test");
            const int null_fd = ::open("/dev/null", O_RDWR);
            require(null_fd >= 0, "open /dev/null");
#ifdef F_SETPIPE_SZ
            (void)::fcntl(pipefd[1], F_SETPIPE_SZ, 4096);
#endif
            const int old_flags = ::fcntl(pipefd[1], F_GETFL, 0);
            require(old_flags >= 0 && ::fcntl(pipefd[1], F_SETFL, old_flags | O_NONBLOCK) == 0,
                    "set pipe write end non-blocking to pre-fill");
            char fill_buf[4096];
            std::fill(std::begin(fill_buf), std::end(fill_buf), ' ');
            while (::write(pipefd[1], fill_buf, sizeof(fill_buf)) > 0)
            {
            }
            require(::fcntl(pipefd[1], F_SETFL, old_flags) == 0, "restore blocking pipe write end");

            std::vector<std::string> argv_storage;
            argv_storage.push_back(o.launch.string());
            argv_storage.insert(argv_storage.end(), extra_args.begin(), extra_args.end());
            std::vector<char*> argv_ptrs;
            argv_ptrs.reserve(argv_storage.size() + 1);
            for (std::string& s : argv_storage)
            {
                argv_ptrs.push_back(s.data());
            }
            argv_ptrs.push_back(nullptr);

            const pid_t pid = ::fork();
            require(pid >= 0, "fork for stalled stdout test");
            if (pid == 0)
            {
                ::dup2(null_fd, STDIN_FILENO);
                ::dup2(pipefd[1], STDOUT_FILENO);
                ::dup2(null_fd, STDERR_FILENO);
                ::close(null_fd);
                ::close(pipefd[0]);
                ::close(pipefd[1]);
                ::execv(argv_ptrs[0], argv_ptrs.data());
                ::_exit(127);
            }
            ::close(null_fd);
            ::close(pipefd[1]);

            if (send_sigint)
            {
                std::this_thread::sleep_for(300ms);
                ::kill(pid, SIGINT);
            }

            const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(3000ms);
            int status = 0;
            while (std::chrono::steady_clock::now() < deadline)
            {
                const pid_t got = ::waitpid(pid, &status, WNOHANG);
                if (got == pid)
                {
                    ::close(pipefd[0]);
                    return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
                }
                std::this_thread::sleep_for(20ms);
            }
            ::kill(pid, SIGKILL);
            ::waitpid(pid, &status, 0);
            ::close(pipefd[0]);
            require(false, "monitor hung on full unread stdout pipe");
            return -1;
        };

        const int text_rc = run_stalled_stdout(
            {"monitor", "--registry", uri, "--network", "CAN1", "--timeout-ms", "150"}, false);
        require(text_rc == 0, "stalled stdout text --timeout-ms must exit 0, got " + std::to_string(text_rc));

        const int json_rc = run_stalled_stdout(
            {"monitor", "--registry", uri, "--network", "CAN1", "--json"}, true);
        require(json_rc == 130, "stalled stdout JSON SIGINT must exit 130, got " + std::to_string(json_rc));
    }
#endif

    // Verify writer and reader were completely unperturbed across all late attaches/detaches!
    require(writer.alive() && reader.alive(), "writer and reader stayed alive across late attaches/detaches");
    const std::uint64_t before_tail = max_peer_progress(writer.stdout_lines(), "ACKED ");
    writer.wait_stdout([&](const auto& lines) { return max_peer_progress(lines, "ACKED ") >= before_tail + 10; },
                       "writer continued advancing after monitor detaches");

    writer.send_stdin("stop\n");
    writer.close_stdin();
    const auto w_exit = writer.wait_exit("writer exit");
    require(w_exit.code == 0, "writer exited 0");

    const PeerSummary ws = parse_peer_summary(writer_summary);
    reader.wait_stdout([&](const auto& lines) { return max_peer_progress(lines, "RX ") >= ws.tx_sent; },
                       "reader received all frames sent by writer");
    reader.send_stdin("stop\n");
    reader.close_stdin();
    const auto r_exit = reader.wait_exit("reader exit");
    require(r_exit.code == 0, "reader exited 0");

    const PeerSummary rs = parse_peer_summary(reader_summary);
    require(ws.tx_sent == ws.tx_ack_ok && ws.tx_ack_err == 0, "writer 0 tx errors");
    require(rs.rx_count == ws.tx_sent && rs.bus_error_count == 0, "reader received 100% of frames");
    require(ws.fnv1a64 == rs.fnv1a64,
            "exact 64-bit FNV-1a payload hash match: " + ws.fnv1a64 + " vs " + rs.fnv1a64);

    reg.stop();
}

void scenario_clean_shutdown(const SuiteOptions& o)
{
    const fs::path silkit_cfg = write_loopback_silkit_config(o.work_dir);

    RegistryProcess reg(o.registry, o.work_dir);
    const std::string uri = reg.uri();

    ManagedProcess writer(
        o.peer,
        {"--role", "writer", "--mode", "autonomous-async", "--name", "CanWriter", "--registry-uri", uri, "--network",
         "CAN1", "--period-ms", "10", "--silkit-config", silkit_cfg.string(), "--stdin-control"},
        o.work_dir);
    writer.wait_line_contains("READY", "CanWriter ready");
    writer.send_stdin("free\n");
    writer.wait_stdout([](const auto& lines) { return max_peer_progress(lines, "ACKED ") >= 5; },
                       "writer streaming CAN FD frames");

    std::vector<std::pair<std::string, std::string>> child_env;
#ifndef _WIN32
    // Measure threadless `--version` exit baseline so loaded CI runners have generous room while
    // still catching ThreadSanitizer's atexit_sleep_ms if any worker thread is left detached. Under
    // TSan we amplify atexit_sleep_ms strictly above the exit ceiling so clean joins (~50-500 ms,
    // even with 4-vCPU CI scheduling jitter) never false-fail while leaked threads deterministically
    // exceed the limit.
    std::chrono::milliseconds baseline_ms{999'999};
    for (int attempt = 0; attempt < 3; ++attempt)
    {
        const auto from = std::chrono::steady_clock::now();
        ManagedProcess ver(o.launch, {"--version"}, o.work_dir, false);
        const auto [st, elapsed] = ver.wait_exit_timed(from, "--version baseline");
        require(!st.signal.has_value() && st.code == 0, "--version exited 0");
        baseline_ms = std::min(baseline_ms, elapsed);
        if (baseline_ms < 500ms)
        {
            break;
        }
    }
#if defined(__SANITIZE_THREAD__)
    constexpr bool kUnderTsan = true;
#elif defined(__has_feature)
#if __has_feature(thread_sanitizer)
    constexpr bool kUnderTsan = true;
#else
    constexpr bool kUnderTsan = false;
#endif
#else
    constexpr bool kUnderTsan = false;
#endif
    const auto stop_limit_ms =
        kUnderTsan ? std::max(std::chrono::milliseconds{2000}, baseline_ms + std::chrono::milliseconds{1800})
                   : std::max(scaled_timeout(2000ms), baseline_ms + scaled_timeout(1800ms));
    const auto timeout_limit_ms = stop_limit_ms + (kUnderTsan ? std::chrono::milliseconds{150} : scaled_timeout(150ms));
    if constexpr (kUnderTsan)
    {
        const auto tsan_sleep_ms = timeout_limit_ms + std::chrono::milliseconds{1000};
        const char* existing = std::getenv("TSAN_OPTIONS");
        std::string tsan_opts = existing != nullptr ? std::string(existing) : std::string();
        if (!tsan_opts.empty())
        {
            tsan_opts.push_back(':');
        }
        tsan_opts += "atexit_sleep_ms=" + std::to_string(tsan_sleep_ms.count());
        child_env.emplace_back("TSAN_OPTIONS", std::move(tsan_opts));
    }
#endif

    // 1. `monitor --stdin-commands --json` stopped via `{"command":"stop"}` WITH STDIN KEPT OPEN:
    //    StdinReader must wake via self-pipe and join cleanly without TSan atexit sleep.
    {
        std::chrono::milliseconds best{999'999};
        for (int attempt = 0; attempt < 3; ++attempt)
        {
            ManagedProcess mon(
                o.launch,
                {"monitor", "--registry", uri, "--network", "CAN1", "--stdin-commands", "--json"},
                o.work_dir, true, child_env);
            mon.wait_line_contains(R"("state":"recording")", "stop-cmd monitor recording");
            mon.wait_stdout([](const auto& lines) { return !collect_all_frames(lines).empty(); },
                            "stop-cmd monitor saw frame");
            const auto from = std::chrono::steady_clock::now();
            mon.send_stdin("{\"command\":\"stop\"}\n");
            // Keep stdin open across wait_exit_timed!
            const auto [st, elapsed] = mon.wait_exit_timed(from, "stop-cmd monitor exit");
            require(!st.signal.has_value() && st.code == 0,
                    "stop-cmd monitor exited 0:\n" + mon.debug_dump());
            const auto lines = mon.stdout_lines();
            require(!lines.empty() && contains(lines.back(), R"("state":"ended")"),
                    "stop-cmd monitor emitted ended:\n" + mon.debug_dump());
            best = std::min(best, elapsed);
#ifndef _WIN32
            if (best < stop_limit_ms)
            {
                break;
            }
#else
            break;
#endif
        }
#ifndef _WIN32
        require(best < stop_limit_ms,
                "monitor --stdin-commands --json stop-command with open stdin joined cleanly, took " +
                    std::to_string(best.count()) + " ms (limit " + std::to_string(stop_limit_ms.count()) +
                    " ms, baseline " + std::to_string(baseline_ms.count()) + " ms)");
#endif
    }

    // 2. `monitor --stdin-commands --json` stopped via stdin EOF.
    {
        std::chrono::milliseconds best{999'999};
        for (int attempt = 0; attempt < 3; ++attempt)
        {
            ManagedProcess mon(
                o.launch,
                {"monitor", "--registry", uri, "--network", "CAN1", "--stdin-commands", "--json"},
                o.work_dir, true, child_env);
            mon.wait_line_contains(R"("state":"recording")", "eof monitor recording");
            mon.wait_stdout([](const auto& lines) { return !collect_all_frames(lines).empty(); },
                            "eof monitor saw frame");
            const auto from = std::chrono::steady_clock::now();
            mon.close_stdin();
            const auto [st, elapsed] = mon.wait_exit_timed(from, "eof monitor exit");
            require(!st.signal.has_value() && st.code == 0,
                    "eof monitor exited 0:\n" + mon.debug_dump());
            const auto lines = mon.stdout_lines();
            require(!lines.empty() && contains(lines.back(), R"("state":"ended")"),
                    "eof monitor emitted ended:\n" + mon.debug_dump());
            best = std::min(best, elapsed);
#ifndef _WIN32
            if (best < stop_limit_ms)
            {
                break;
            }
#else
            break;
#endif
        }
#ifndef _WIN32
        require(best < stop_limit_ms,
                "monitor --stdin-commands --json EOF joined cleanly, took " + std::to_string(best.count()) +
                    " ms (limit " + std::to_string(stop_limit_ms.count()) + " ms, baseline " +
                    std::to_string(baseline_ms.count()) + " ms)");
#endif
    }

    // 3. `monitor --stdin-commands --json --timeout-ms 60` WITH STDIN KEPT OPEN.
    {
        std::chrono::milliseconds best{999'999};
        for (int attempt = 0; attempt < 3; ++attempt)
        {
            ManagedProcess mon(
                o.launch,
                {"monitor", "--registry", uri, "--network", "CAN1", "--stdin-commands", "--json",
                 "--timeout-ms", "60"},
                o.work_dir, true, child_env);
            mon.wait_line_contains(R"("state":"recording")", "timeout-json monitor recording");
            const auto from = std::chrono::steady_clock::now();
            // Keep stdin open across timeout expiry and process exit!
            const auto [st, elapsed] = mon.wait_exit_timed(from, "timeout-json monitor exit");
            require(!st.signal.has_value() && st.code == 0,
                    "timeout-json monitor exited 0:\n" + mon.debug_dump());
            const auto lines = mon.stdout_lines();
            require(!lines.empty() && contains(lines.back(), R"("state":"ended")"),
                    "timeout-json monitor emitted ended:\n" + mon.debug_dump());
            best = std::min(best, elapsed);
#ifndef _WIN32
            if (best < timeout_limit_ms)
            {
                break;
            }
#else
            break;
#endif
        }
#ifndef _WIN32
        require(best < timeout_limit_ms,
                "monitor --stdin-commands --json --timeout-ms with open stdin joined cleanly, took " +
                    std::to_string(best.count()) + " ms (limit " + std::to_string(timeout_limit_ms.count()) +
                    " ms, baseline " + std::to_string(baseline_ms.count()) + " ms)");
#endif
    }

    // 4. Text mode `monitor --stdin-commands --timeout-ms 80` WITH STDIN KEPT OPEN (verifies
    //    MonitorTextWriter + StdinReader both join cleanly on normal exit).
    {
        std::chrono::milliseconds best{999'999};
        for (int attempt = 0; attempt < 3; ++attempt)
        {
            ManagedProcess mon(
                o.launch,
                {"monitor", "--registry", uri, "--network", "CAN1", "--stdin-commands", "--timeout-ms", "80"},
                o.work_dir, true, child_env);
            mon.wait_stdout([](const auto& lines) { return !lines.empty(); }, "timeout-text monitor saw line");
            const auto from = std::chrono::steady_clock::now();
            const auto [st, elapsed] = mon.wait_exit_timed(from, "timeout-text monitor exit");
            require(!st.signal.has_value() && st.code == 0,
                    "timeout-text monitor exited 0:\n" + mon.debug_dump());
            best = std::min(best, elapsed);
#ifndef _WIN32
            if (best < timeout_limit_ms)
            {
                break;
            }
#else
            break;
#endif
        }
#ifndef _WIN32
        require(best < timeout_limit_ms,
                "monitor --stdin-commands text --timeout-ms with open stdin joined cleanly, took " +
                    std::to_string(best.count()) + " ms (limit " + std::to_string(timeout_limit_ms.count()) +
                    " ms, baseline " + std::to_string(baseline_ms.count()) + " ms)");
#endif
    }

#ifndef _WIN32
    // 5. `monitor --stdin-commands --json` interrupted by SIGINT WITH STDIN KEPT OPEN.
    {
        std::chrono::milliseconds best{999'999};
        for (int attempt = 0; attempt < 3; ++attempt)
        {
            ManagedProcess mon(
                o.launch,
                {"monitor", "--registry", uri, "--network", "CAN1", "--stdin-commands", "--json"},
                o.work_dir, true, child_env);
            mon.wait_line_contains(R"("state":"recording")", "sigint-stdin monitor recording");
            mon.wait_stdout([](const auto& lines) { return !collect_all_frames(lines).empty(); },
                            "sigint-stdin monitor saw frame");
            const auto from = std::chrono::steady_clock::now();
            require(::kill(static_cast<pid_t>(mon.raw().id()), SIGINT) == 0, "send SIGINT to monitor");
            const auto [st, elapsed] = mon.wait_exit_timed(from, "sigint-stdin monitor exit");
            require(!st.signal.has_value() && st.code == 130,
                    "sigint-stdin monitor exited 130:\n" + mon.debug_dump());
            const auto lines = mon.stdout_lines();
            require(!lines.empty() && contains(lines.back(), R"("state":"ended")"),
                    "sigint-stdin monitor emitted ended:\n" + mon.debug_dump());
            best = std::min(best, elapsed);
            if (best < stop_limit_ms)
            {
                break;
            }
        }
        require(best < stop_limit_ms,
                "monitor --stdin-commands --json SIGINT with open stdin joined cleanly, took " +
                    std::to_string(best.count()) + " ms (limit " + std::to_string(stop_limit_ms.count()) +
                    " ms, baseline " + std::to_string(baseline_ms.count()) + " ms)");
    }

    // 6. Closed STDOUT_FILENO fails fast with exit code 4 in BOTH text mode and --json mode.
    for (const bool json_mode : {false, true})
    {
        const std::string prog = o.launch.string();
        const pid_t child = ::fork();
        require(child >= 0, "fork for closed-stdout monitor test");
        if (child == 0)
        {
            ::close(STDOUT_FILENO);
            if (const int devnull = ::open("/dev/null", O_WRONLY); devnull >= 0)
            {
                ::dup2(devnull, STDERR_FILENO);
                if (devnull != STDERR_FILENO)
                {
                    ::close(devnull);
                }
            }
            if (json_mode)
            {
                ::execl(prog.c_str(), prog.c_str(), "monitor", "--registry", uri.c_str(), "--network", "CAN1",
                        "--json", static_cast<char*>(nullptr));
            }
            else
            {
                ::execl(prog.c_str(), prog.c_str(), "monitor", "--registry", uri.c_str(), "--network", "CAN1",
                        static_cast<char*>(nullptr));
            }
            ::_exit(127);
        }
        int status = 0;
        require(::waitpid(child, &status, 0) == child, "waitpid for closed-stdout monitor");
        require(WIFEXITED(status) && WEXITSTATUS(status) == 4,
                std::string("closed-stdout monitor (") + (json_mode ? "json" : "text") +
                    ") must exit 4, got status=" + std::to_string(status));
    }
#endif

    writer.send_stdin("stop\n");
    writer.close_stdin();
    const auto w_exit = writer.wait_exit("writer exit");
    require(w_exit.code == 0, "writer exited 0");
    reg.stop();
}

void scenario_coordinated_sync(const SuiteOptions& o)
{
    const fs::path silkit_cfg = write_loopback_silkit_config(o.work_dir);
    const fs::path writer_summary = o.work_dir / "writer_sync_summary.json";
    const fs::path reader_summary = o.work_dir / "reader_sync_summary.json";

    RegistryProcess reg(o.registry, o.work_dir);
    const std::string uri = reg.uri();

    // Start sil-kit-system-controller first and wait for its ready banner so its handlers are
    // installed before other participants connect.
    ManagedProcess sys_ctrl(
        o.system_controller,
        {"--connect-uri", uri, "--configuration", silkit_cfg.string(), "CanWriter", "CanReader"},
        o.work_dir, false);
    sys_ctrl.wait_line_contains("Press Ctrl-C to end the simulation...", "sil-kit-system-controller ready");

    // 1. Pre-start join: monitor attaches BEFORE coordinated CanWriter and CanReader join!
    ManagedProcess mon_pre(
        o.launch,
        {"monitor", "--registry", uri, "--network", "CAN1", "--name", "MonitorPreStart", "--json", "--stdin-commands"},
        o.work_dir);
    mon_pre.wait_line_contains(R"("state":"recording")", "pre-start monitor recording");

    ManagedProcess reader(
        o.peer,
        {"--role", "reader", "--mode", "coordinated-sync", "--name", "CanReader", "--registry-uri", uri, "--network",
         "CAN1", "--step-ms", "5", "--silkit-config", silkit_cfg.string(), "--summary", reader_summary.string(),
         "--stdin-control"},
        o.work_dir);
    ManagedProcess writer(
        o.peer,
        {"--role", "writer", "--mode", "coordinated-sync", "--name", "CanWriter", "--registry-uri", uri, "--network",
         "CAN1", "--step-ms", "5", "--period-ms", "10", "--silkit-config", silkit_cfg.string(), "--summary",
         writer_summary.string(), "--stdin-control"},
        o.work_dir);

    reader.wait_line_contains("READY", "coordinated CanReader started");
    writer.wait_line_contains("READY", "coordinated CanWriter started");

    writer.send_stdin("send 15\n");
    writer.wait_stdout([](const auto& lines) { return max_peer_progress(lines, "ACKED ") >= 15; },
                       "coordinated writer acked 15 frames");
    mon_pre.wait_stdout([](const auto& lines) { return collect_all_frames(lines).size() >= 15; },
                        "pre-start monitor observed all 15 virtual-timed frames");

    mon_pre.send_stdin("{\"command\":\"stop\"}\n");
    mon_pre.close_stdin();
    const auto pre_exit = mon_pre.wait_exit("pre-start monitor exit");
    require(pre_exit.code == 0, "pre-start monitor exited 0:\n" + mon_pre.debug_dump());

    const auto pre_lines = mon_pre.stdout_lines();
    require(!pre_lines.empty() && contains(pre_lines.back(), R"("state":"ended")"),
            "pre-start monitor emitted ended:\n" + mon_pre.debug_dump());
    for (const std::string& l : pre_lines)
    {
        require(!contains(l, R"("event":"can_dropped")"), "zero drops in coordinated pre-start monitor:\n" + l);
    }
    const auto pre_frames = collect_all_frames(pre_lines);
    require(pre_frames.size() == 15, "expected 15 pre-start frames, got " + std::to_string(pre_frames.size()));
    double prev_ms = -1.0;
    for (std::size_t idx = 0; idx < pre_frames.size(); ++idx)
    {
        const ParsedWireFrame& f = pre_frames[idx];
        require(!f.untimed && f.at_ms >= 0.0, "coordinated-sync frame must carry numeric virtual at_ms >= 0");
        require(f.at_ms >= prev_ms, "virtual timestamps must be monotonically non-decreasing");
        prev_ms = f.at_ms;
        require(f.id == 3 && f.flags == 4 && f.dlc == 9, "CAN FD flags/DLC preserved in coordinated-sync");
    }

    // 2. Mid-run late join in coordinated-sync while virtual time advances freely!
    require(sys_ctrl.alive() && writer.alive() && reader.alive(),
            "coordinated simulation stayed running after pre-start monitor stopped");
    writer.send_stdin("free\n");
    writer.wait_stdout([](const auto& lines) { return max_peer_progress(lines, "ACKED ") >= 30; },
                       "coordinated writer advanced virtual time past 30 frames");

    {
        ManagedProcess mon_late(
            o.launch,
            {"monitor", "--registry", uri, "--network", "CAN1", "--name", "MonitorLateJoin", "--json",
             "--stdin-commands"},
            o.work_dir);
        mon_late.wait_line_contains(R"("state":"recording")", "mid-run coordinated monitor recording");
        mon_late.wait_stdout([](const auto& lines) { return collect_all_frames(lines).size() >= 10; },
                             "mid-run coordinated monitor observed >= 10 live frames");

        mon_late.close_stdin();
        const auto late_exit = mon_late.wait_exit("mid-run coordinated monitor exit");
        require(late_exit.code == 0, "mid-run coordinated monitor exited 0:\n" + mon_late.debug_dump());

        const auto late_lines = mon_late.stdout_lines();
        require(!late_lines.empty() && contains(late_lines.back(), R"("state":"ended")"),
                "mid-run coordinated monitor emitted ended:\n" + mon_late.debug_dump());
        for (const std::string& l : late_lines)
        {
            require(!contains(l, R"("event":"can_dropped")"), "zero drops in mid-run coordinated monitor:\n" + l);
        }
        const auto late_frames = collect_all_frames(late_lines);
        require(late_frames.size() >= 10, "expected >= 10 mid-run coordinated frames");
        double last_late_ms = 0.0;
        for (const ParsedWireFrame& f : late_frames)
        {
            require(!f.untimed && f.at_ms > 0.0,
                    "mid-run coordinated frame must carry positive virtual timestamp at_ms > 0");
            require(f.at_ms >= last_late_ms, "mid-run virtual timestamps monotonic");
            last_late_ms = f.at_ms;
        }
    }

    // Coordinated simulation continues unperturbed after mid-run detach, then shuts down cleanly.
    const std::uint64_t before_stop = max_peer_progress(writer.stdout_lines(), "ACKED ");
    writer.wait_stdout([&](const auto& lines) { return max_peer_progress(lines, "ACKED ") >= before_stop + 10; },
                       "coordinated simulation continued advancing after mid-run detach");

    writer.send_stdin("stop\n");
    writer.close_stdin();
    reader.close_stdin();

    const auto w_exit = writer.wait_exit("coordinated writer exit");
    const auto r_exit = reader.wait_exit("coordinated reader exit");
    const auto sc_exit = sys_ctrl.wait_exit("sil-kit-system-controller exit");
    if (w_exit.code != 0 || r_exit.code != 0 || sc_exit.code != 0)
    {
        std::ostringstream err;
        err << "coordinated writer, reader, and system controller all exited 0 "
            << "(writer=" << w_exit.code << ", reader=" << r_exit.code << ", sys_ctrl=" << sc_exit.code << ")";
        if (w_exit.code != 0)
        {
            err << "\n=== writer ===\n" << writer.debug_dump();
        }
        if (r_exit.code != 0)
        {
            err << "\n=== reader ===\n" << reader.debug_dump();
        }
        if (sc_exit.code != 0)
        {
            err << "\n=== sys_ctrl ===\n" << sys_ctrl.debug_dump();
        }
        require(false, err.str());
    }

    const PeerSummary ws = parse_peer_summary(writer_summary);
    const PeerSummary rs = parse_peer_summary(reader_summary);
    require(ws.final_state == "Shutdown" && rs.final_state == "Shutdown", "coordinated peers shut down cleanly");
    require(ws.tx_sent == ws.tx_ack_ok && ws.tx_ack_err == 0, "coordinated writer 100% acked, 0 errors");
    require(rs.rx_count == ws.tx_sent && rs.rx_timed_count == rs.rx_count && rs.rx_untimed_count == 0 &&
                rs.bus_error_count == 0,
            "coordinated reader received 100% virtual-timed frames with 0 bus/bitrate errors");
    require(ws.fnv1a64 == rs.fnv1a64,
            "coordinated exact 64-bit FNV-1a payload hash match: " + ws.fnv1a64 + " vs " + rs.fnv1a64);

    reg.stop();
}

} // namespace

int main(int argc, char** argv)
{
    try
    {
        set_log_tag("can_monitor_tests");
        check_timeout_scale();

        static constexpr std::string_view kValues[] = {
            "launch", "peer", "registry", "system-controller", "work-dir", "scenario"};
        const cli::Args args(cli::utf8_arguments(argc, argv), kValues, {}, {});

        SuiteOptions o;
        o.launch = process::path_from_utf8(args.required("launch"));
        o.peer = process::path_from_utf8(args.required("peer"));
        o.registry = process::path_from_utf8(args.required("registry"));
        o.system_controller = process::path_from_utf8(args.required("system-controller"));
        o.work_dir = process::path_from_utf8(args.required("work-dir"));
        o.scenario = args.required("scenario");

        fs::remove_all(o.work_dir);
        fs::create_directories(o.work_dir);

        if (o.scenario == "autonomous_pre_start")
        {
            scenario_autonomous_pre_start(o);
        }
        else if (o.scenario == "autonomous_late_join")
        {
            scenario_autonomous_late_join(o);
        }
        else if (o.scenario == "clean_shutdown")
        {
            scenario_clean_shutdown(o);
        }
        else if (o.scenario == "coordinated_sync")
        {
            scenario_coordinated_sync(o);
        }
        else
        {
            throw std::invalid_argument("unknown scenario: " + o.scenario);
        }

        log("PASS " + o.scenario);
        return 0;
    }
    catch (const std::exception& ex)
    {
        std::cerr << "FAIL: " << ex.what() << "\n";
        return 1;
    }
}
