// SPDX-License-Identifier: MIT
#include "run_faults.hpp"

#include "vehicle_sil/config/detail/yaml_tree.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/runner/detail/run_detail.hpp"
#include "vehicle_sil/runner/detail/run_words.hpp"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <charconv>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <random>
#include <set>
#include <sstream>
#include <system_error>
#include <utility>

#ifndef _WIN32
#include <unistd.h>
#endif

namespace vehicle_sil::runner::detail {

namespace {

std::string yaml_double_quote(std::string_view text)
{
    std::string out;
    out.reserve(text.size() + 2);
    out.push_back('"');
    for (const char c : text)
    {
        switch (c)
        {
        case '\\': out += "\\\\"; break;
        case '"': out += "\\\""; break;
        case '\n': out += "\\n"; break;
        case '\r': out += "\\r"; break;
        case '\t': out += "\\t"; break;
        default: out.push_back(c); break;
        }
    }
    out.push_back('"');
    return out;
}

#ifdef _WIN32
std::string unique_fault_dir_name()
{
    static std::atomic<std::uint64_t> seq{0};
    std::random_device device;
    std::uint64_t value = (std::uint64_t{device()} << 32) ^ std::uint64_t{device()};
    value ^= static_cast<std::uint64_t>(std::chrono::high_resolution_clock::now().time_since_epoch().count());
    value ^= seq.fetch_add(1, std::memory_order_relaxed) * 0x9E3779B97F4A7C15ULL;
    char text[32];
    std::snprintf(text, sizeof(text), "vsil-faults-%016llx", static_cast<unsigned long long>(value));
    return text;
}
#endif

std::filesystem::path create_run_fault_dir(std::string& error)
{
    std::error_code ec;
    const std::filesystem::path base = std::filesystem::temp_directory_path(ec);
    if (ec || base.empty())
    {
        error = "cannot locate system temporary directory for CAN fault simulator configuration";
        return {};
    }
#ifndef _WIN32
    std::string tmpl = (base / "vsil-faults-XXXXXX").string();
    if (::mkdtemp(tmpl.data()) == nullptr)
    {
        error = "cannot create temporary directory for CAN fault simulator: " +
                std::error_code(errno, std::generic_category()).message();
        return {};
    }
    return std::filesystem::path(tmpl);
#else
    for (int attempt = 0; attempt < 32; ++attempt)
    {
        const std::filesystem::path candidate = base / unique_fault_dir_name();
        ec.clear();
        if (std::filesystem::create_directory(candidate, ec) && !ec)
        {
            return candidate;
        }
        if (ec && ec != std::errc::file_exists)
        {
            error = "cannot create temporary directory for CAN fault simulator: " + ec.message();
            return {};
        }
    }
    error = "cannot create unique temporary directory for CAN fault simulator";
    return {};
#endif
}

std::vector<std::string> target_can_networks(const RunPlan& plan)
{
    std::set<std::string> needed;
    for (const config::FaultEntry& entry : plan.faults)
    {
        if (!entry.fault.network.empty())
        {
            needed.insert(entry.fault.network);
        }
    }
    std::vector<std::string> ordered;
    ordered.reserve(needed.size());
    for (const std::string& net : plan.can_networks)
    {
        if (needed.erase(net) > 0)
        {
            ordered.push_back(net);
        }
    }
    for (const config::FaultEntry& entry : plan.faults)
    {
        if (needed.erase(entry.fault.network) > 0)
        {
            ordered.push_back(entry.fault.network);
        }
    }
    return ordered;
}

ryml::id_type find_child(const ryml::Tree& tree, ryml::id_type node, std::string_view key)
{
    return tree.find_child(node, ryml::csubstr(key.data(), key.size()));
}

bool is_scalar(const ryml::Tree& tree, ryml::id_type node)
{
    return node != ryml::NONE && tree.has_val(node) && !tree.is_container(node);
}

bool is_null(const ryml::Tree& tree, ryml::id_type node)
{
    return is_scalar(tree, node) && tree.val_is_null(node);
}

bool read_i64(const ryml::Tree& tree, ryml::id_type node, std::int64_t& out)
{
    if (!is_scalar(tree, node) || is_null(tree, node))
    {
        return false;
    }
    const ryml::csubstr val = tree.val(node);
    std::int64_t parsed = 0;
    const auto [ptr, ec] = std::from_chars(val.str, val.str + val.len, parsed);
    if (val.len == 0 || ec != std::errc{} || ptr != val.str + val.len)
    {
        return false;
    }
    out = parsed;
    return true;
}

bool read_u64(const ryml::Tree& tree, ryml::id_type node, std::uint64_t& out)
{
    if (!is_scalar(tree, node) || is_null(tree, node))
    {
        return false;
    }
    const ryml::csubstr val = tree.val(node);
    std::uint64_t parsed = 0;
    const auto [ptr, ec] = std::from_chars(val.str, val.str + val.len, parsed);
    if (val.len == 0 || ec != std::errc{} || ptr != val.str + val.len)
    {
        return false;
    }
    out = parsed;
    return true;
}

bool read_double(const ryml::Tree& tree, ryml::id_type node, double& out)
{
    if (!is_scalar(tree, node) || is_null(tree, node))
    {
        return false;
    }
    const ryml::csubstr val = tree.val(node);
    if (val.len == 0)
    {
        return false;
    }
    double parsed = 0.0;
    const auto [ptr, ec] = std::from_chars(val.str, val.str + val.len, parsed);
    if (ec != std::errc{} || ptr != val.str + val.len || !std::isfinite(parsed))
    {
        return false;
    }
    out = parsed;
    return true;
}

bool read_string(const ryml::Tree& tree, ryml::id_type node, std::string& out)
{
    if (!is_scalar(tree, node) || is_null(tree, node))
    {
        return false;
    }
    out = config::detail::to_string(tree.val(node));
    return true;
}

std::filesystem::path normalize_executable(const std::filesystem::path& path)
{
#ifdef _WIN32
    return process::normalize_executable_path(path);
#else
    std::filesystem::path out;
    for (const auto& part : std::filesystem::absolute(path))
    {
        if (part != ".")
        {
            out /= part;
        }
    }
    return out;
#endif
}

NetworkKind resolve_network_kind(const config::SimulationConfig& config, std::string_view network)
{
    for (const config::NetworkConfig& net : config.networks)
    {
        if (net.valid && net.name == network)
        {
            return net.kind;
        }
    }
    return NetworkKind::Can;
}

} // namespace

std::string format_can_netsim_yaml(std::int64_t time_step_ms, const std::vector<std::string>& can_networks)
{
    std::ostringstream out;
    const std::int64_t step_ns = std::max<std::int64_t>(1, time_step_ms) * 1'000'000LL;
    out << "SchemaVersion: 1\n"
        << "SimulationStepSizeNanoseconds: " << step_ns << "\n"
        << "SimulatedNetworks:\n";
    for (const std::string& net : can_networks)
    {
        out << "  - Name: " << yaml_double_quote(net) << "\n"
            << "    Type: CAN\n";
    }
    return out.str();
}

std::string format_can_fault_spec(const config::CanFaultConfig& fault)
{
    std::string out = fault.network + ":" + fault.participant;
    if (fault.controller && !fault.controller->empty())
    {
        out += "/" + *fault.controller;
    }
    out += ":" + std::string(config::to_string(fault.direction)) + ":" + std::to_string(fault.from_ms) + ":" +
           std::to_string(fault.until_ms);
    return out;
}

std::optional<std::vector<FaultRun>> parse_fault_report_json(
    std::string_view text, const std::vector<config::FaultEntry>& entries)
{
    try
    {
        config::detail::YamlDocument doc(text);
        const ryml::id_type root = doc.root();
        const ryml::Tree& tree = doc.tree();
        if (root == ryml::NONE || !tree.is_map(root))
        {
            return std::nullopt;
        }
        const ryml::id_type faults_node = find_child(tree, root, "faults");
        if (faults_node == ryml::NONE || !tree.is_seq(faults_node))
        {
            return std::nullopt;
        }
        std::vector<FaultRun> out;
        std::size_t pos = 0;
        for (auto item = tree.first_child(faults_node); item != ryml::NONE; item = tree.next_sibling(item), ++pos)
        {
            if (!tree.is_map(item))
            {
                return std::nullopt;
            }
            FaultRun r;
            std::uint64_t idx = pos;
            if (const ryml::id_type n = find_child(tree, item, "index"); n != ryml::NONE)
            {
                if (!read_u64(tree, n, idx))
                {
                    return std::nullopt;
                }
            }
            r.index = static_cast<std::size_t>(idx);
            if (!read_string(tree, find_child(tree, item, "placement"), r.placement) ||
                !read_string(tree, find_child(tree, item, "network"), r.network) ||
                !read_string(tree, find_child(tree, item, "participant"), r.participant))
            {
                return std::nullopt;
            }
            if (const ryml::id_type ctrl = find_child(tree, item, "controller");
                ctrl != ryml::NONE && !is_null(tree, ctrl))
            {
                std::string value;
                if (!read_string(tree, ctrl, value))
                {
                    return std::nullopt;
                }
                if (!value.empty())
                {
                    r.controller = std::move(value);
                }
            }
            std::string dir_str;
            if (!read_string(tree, find_child(tree, item, "direction"), dir_str))
            {
                return std::nullopt;
            }
            const auto dir = config::can_fault_direction_named(dir_str);
            if (!dir)
            {
                return std::nullopt;
            }
            r.direction = *dir;

            // Requested window: canonical requested_start_ms / requested_end_ms.
            if (!read_i64(tree, find_child(tree, item, "requested_start_ms"), r.requested_start_ms))
            {
                return std::nullopt;
            }
            if (const ryml::id_type end_node = find_child(tree, item, "requested_end_ms");
                end_node != ryml::NONE && !is_null(tree, end_node))
            {
                std::int64_t end_val = 0;
                if (!read_i64(tree, end_node, end_val))
                {
                    return std::nullopt;
                }
                r.requested_end_ms = end_val;
            }

            if (const ryml::id_type eff_start = find_child(tree, item, "effective_start_ms");
                eff_start != ryml::NONE && !is_null(tree, eff_start))
            {
                double val = 0.0;
                if (!read_double(tree, eff_start, val))
                {
                    return std::nullopt;
                }
                r.effective_start_ms = val;
            }
            if (const ryml::id_type eff_end = find_child(tree, item, "effective_end_ms");
                eff_end != ryml::NONE && !is_null(tree, eff_end))
            {
                double val = 0.0;
                if (!read_double(tree, eff_end, val))
                {
                    return std::nullopt;
                }
                r.effective_end_ms = val;
            }

            std::string reason_str;
            if (!read_string(tree, find_child(tree, item, "end_reason"), reason_str))
            {
                return std::nullopt;
            }
            const auto reason = fault_end_reason_named(reason_str);
            if (!reason)
            {
                return std::nullopt;
            }
            r.end_reason = *reason;

            const ryml::id_type drops = find_child(tree, item, "drop_counts");
            if (drops == ryml::NONE || !tree.is_map(drops))
            {
                return std::nullopt;
            }
            std::uint64_t tx_canceled = 0;
            std::uint64_t rx_suppressed = 0;
            if (!read_u64(tree, find_child(tree, drops, "tx_canceled"), tx_canceled) ||
                !read_u64(tree, find_child(tree, drops, "rx_suppressed"), rx_suppressed))
            {
                return std::nullopt;
            }
            r.drop_counts.tx_canceled = tx_canceled;
            r.drop_counts.rx_suppressed = rx_suppressed;
            if (!read_u64(tree, find_child(tree, item, "matched_controllers"), r.matched_controllers))
            {
                return std::nullopt;
            }
            r.from_report = true;
            if (r.index < entries.size())
            {
                r.line = entries[r.index].fault.line;
                r.file = entries[r.index].file;
            }
            out.push_back(std::move(r));
        }
        if (out.size() != entries.size())
        {
            return std::nullopt;
        }
        return out;
    }
    catch (...)
    {
        return std::nullopt;
    }
}

std::vector<FaultRun> fallback_fault_runs(const std::vector<config::FaultEntry>& entries)
{
    std::vector<FaultRun> out;
    out.reserve(entries.size());
    for (std::size_t i = 0; i < entries.size(); ++i)
    {
        const config::FaultEntry& entry = entries[i];
        FaultRun r;
        r.index = i;
        r.placement = "can_bus_simulator";
        r.network = entry.fault.network;
        r.participant = entry.fault.participant;
        r.controller = entry.fault.controller;
        r.direction = entry.fault.direction;
        r.requested_start_ms = entry.fault.from_ms;
        r.requested_end_ms = entry.fault.until_ms;
        // Without a valid simulator report, effective application timings are unknown:
        // leave both effective_start_ms and effective_end_ms nullopt rather than fabricating them.
        r.effective_start_ms = std::nullopt;
        r.effective_end_ms = std::nullopt;
        r.end_reason = FaultEndReason::Aborted;
        // Without a valid simulator report, drop counters are unmeasured (distinct from measured 0).
        r.drop_counts = {std::nullopt, std::nullopt};
        r.matched_controllers = 0;
        r.from_report = false;
        r.line = entry.fault.line;
        r.file = entry.file;
        out.push_back(std::move(r));
    }
    return out;
}

RunFaultSimulator::RunFaultSimulator(const RunContext& ctx, RunOutput& out) : ctx_(ctx), out_(out) {}

RunFaultSimulator::~RunFaultSimulator()
{
    child_.reset();
    cleanup();
}

bool RunFaultSimulator::prepare(RunOutcome& outcome)
{
    if (!active())
    {
        return true;
    }
    if (ctx_.plan.can_bus_simulator_executable.empty())
    {
        outcome.setup.error =
            "CAN fault rules require " + std::string(config::kCanBusSimulatorTool) + ", which was not found";
        return false;
    }
    const bool collides = std::any_of(ctx_.config.participants.begin(), ctx_.config.participants.end(),
                                      [](const config::ParticipantConfig& p) {
                                          return p.enabled && p.name == kFaultSimulatorName;
                                      });
    if (collides)
    {
        outcome.setup.error = "participant name '" + std::string(kFaultSimulatorName) +
                              "' is reserved when CAN fault rules are configured";
        return false;
    }
    const std::vector<std::string> networks = target_can_networks(ctx_.plan);
    if (networks.empty())
    {
        outcome.setup.error = "CAN fault rules reference no CAN network";
        return false;
    }
    std::string dir_error;
    temp_dir_ = create_run_fault_dir(dir_error);
    if (temp_dir_.empty())
    {
        outcome.setup.error = std::move(dir_error);
        return false;
    }
    config_path_ = temp_dir_ / "netsim.yaml";
    report_path_ = temp_dir_ / "fault_report.json";
    const std::string yaml = format_can_netsim_yaml(ctx_.plan.timing.time_step_ms, networks);
    std::ofstream cfg(config_path_, std::ios::binary | std::ios::trunc);
    if (!cfg)
    {
        outcome.setup.error = "cannot write temporary CAN simulator configuration " + process::shown_path(config_path_);
        cleanup();
        return false;
    }
    cfg.write(yaml.data(), static_cast<std::streamsize>(yaml.size()));
    cfg.close();
    if (!cfg)
    {
        outcome.setup.error = "failed to write temporary CAN simulator configuration " + process::shown_path(config_path_);
        cleanup();
        return false;
    }
    return true;
}

bool RunFaultSimulator::start(const std::string& uri, const std::string& socket_dir_path, RunOutcome& outcome)
{
    if (!active())
    {
        return true;
    }
    const std::filesystem::path executable = normalize_executable(ctx_.plan.can_bus_simulator_executable);
    std::vector<std::string> arguments;
    arguments.emplace_back("--name");
    arguments.emplace_back(kFaultSimulatorName);
    arguments.emplace_back("--connect-uri");
    arguments.emplace_back(uri);
    arguments.emplace_back("--log");
    arguments.emplace_back("warn");
    arguments.emplace_back("--start-timeout-ms");
    arguments.push_back(std::to_string(ecu_start_timeout_ms(ctx_.config, ctx_.holds(), ctx_.plan.start_timeout_ms,
                                                            ctx_.plan.stop_timeout_ms,
                                                            ctx_.plan.ecu_start_margin.count())));
    for (const config::FaultEntry& entry : ctx_.plan.faults)
    {
        arguments.emplace_back("--fault");
        arguments.push_back(format_can_fault_spec(entry.fault));
    }
    arguments.emplace_back("--fault-report");
    arguments.push_back(process::utf8_from_path(report_path_));
    arguments.push_back(process::utf8_from_path(config_path_));

    process::ProcessOptions options;
    options.working_directory = temp_dir_;
    options.on_line = [this](process::Stream, std::string_view line) {
        {
            const std::lock_guard lock(line_mutex_);
            last_line_.add(line);
        }
        out_.on_extra_line(std::string(kFaultSimulatorName), line);
    };
    options.environment.emplace_back(kListenOnNetworkVariable, config::listen_variable_value(ctx_.config));
#ifndef _WIN32
    options.environment.emplace_back(kSocketDirectoryVariable, socket_dir_path);
#else
    static_cast<void>(socket_dir_path);
#endif
    try
    {
        child_ = std::make_unique<process::Process>(executable, arguments, std::move(options));
    }
    catch (const std::exception& e)
    {
        outcome.setup.error =
            std::string(kFaultSimulatorName) + " could not be started: " + one_line(e.what());
        out_.say(outcome.setup.error);
        return false;
    }
    return true;
}

std::optional<process::ExitStatus> RunFaultSimulator::poll_exited()
{
    if (!child_)
    {
        return exit_;
    }
    if (exit_)
    {
        return exit_;
    }
    if (auto status = child_->poll())
    {
        exit_ = status;
        out_.say(std::string(kFaultSimulatorName) + " " + exit_text(*status));
    }
    return exit_;
}

bool RunFaultSimulator::running()
{
    if (!child_ || killed_)
    {
        return false;
    }
    return !poll_exited().has_value();
}

bool RunFaultSimulator::request_stop()
{
    if (!child_ || killed_ || poll_exited().has_value())
    {
        return false;
    }
    const bool sent = child_->request_stop();
    if (sent)
    {
        stopped_by_launcher_ = true;
    }
    return sent;
}

bool RunFaultSimulator::finished_tree()
{
    if (!child_)
    {
        return true;
    }
    return poll_exited().has_value() && !child_->others_running();
}

void RunFaultSimulator::kill_tree()
{
    if (!child_)
    {
        return;
    }
    child_->kill_tree();
    killed_ = true;
}

void RunFaultSimulator::finish_output(std::chrono::milliseconds timeout)
{
    if (child_)
    {
        static_cast<void>(child_->finish_output(timeout));
    }
}

void RunFaultSimulator::collect_report(RunOutcome& outcome, bool ran)
{
    if (!active() || collected_)
    {
        return;
    }
    collected_ = true;
    static_cast<void>(poll_exited());
    outcome.fault_simulator_exit = exit_;
    outcome.fault_simulator_stopped = stopped_by_launcher_;
    outcome.fault_simulator_killed = killed_;
    outcome.fault_simulator_last_line = last_error_line();

    std::optional<std::vector<FaultRun>> parsed;
    std::string report_error;
    if (report_path_.empty())
    {
        report_error = "fault report path was not prepared";
    }
    else
    {
        std::ifstream in(report_path_, std::ios::binary);
        if (!in)
        {
            report_error = "fault report file was not written";
        }
        else
        {
            std::ostringstream content;
            content << in.rdbuf();
            if (in.bad())
            {
                report_error = "failed reading fault report file";
            }
            else
            {
                parsed = parse_fault_report_json(content.str(), ctx_.plan.faults);
                if (!parsed)
                {
                    report_error = "fault report JSON is malformed or does not match declared fault rules";
                }
            }
        }
    }
    if (parsed)
    {
        outcome.faults = std::move(*parsed);
    }
    else
    {
        if (ran)
        {
            outcome.fault_simulator_report_error = std::move(report_error);
        }
        outcome.faults = fallback_fault_runs(ctx_.plan.faults);
    }
    for (FaultRun& f : outcome.faults)
    {
        f.network_kind = resolve_network_kind(ctx_.config, f.network);
    }
    for (const FaultRun& f : outcome.faults)
    {
        out_.event([&f](RunEvents& e) { e.fault(f); });
    }
    cleanup();
}

void RunFaultSimulator::cleanup() noexcept
{
    if (temp_dir_.empty())
    {
        return;
    }
    std::error_code ec;
    std::filesystem::remove_all(temp_dir_, ec);
    temp_dir_.clear();
    config_path_.clear();
    report_path_.clear();
}

std::string RunFaultSimulator::last_error_line() const
{
    const std::lock_guard lock(line_mutex_);
    return last_line_.failure();
}

} // namespace vehicle_sil::runner::detail
