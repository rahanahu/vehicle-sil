// SPDX-License-Identifier: MIT
//
// vehicle_sil_can_bus_simulator: a simple CAN network simulator participant (arbitration,
// transmission time, bus occupancy) for SIL Kit simulations with virtual time. It takes the
// same command line and network simulator configuration file as the Vector SIL Kit Network
// Simulator, so one can replace the other by swapping the executable.
#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/cli/console.hpp"
#include "vehicle_sil/cli/utf8.hpp"
#include "vehicle_sil/can_netsim/can_bus_simulator.hpp"
#include "vehicle_sil/can_netsim/network_simulator_config.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/json/json_writer.hpp"

#include <silkit/SilKitVersion.hpp>
#include <silkit/services/orchestration/string_utils.hpp>

#include <atomic>
#include <charconv>
#include <chrono>
#include <csignal>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <exception>
#include <fstream>
#include <map>
#include <memory>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#ifndef VEHICLE_SIL_VERSION
#define VEHICLE_SIL_VERSION "unknown"
#endif

namespace {

using namespace vehicle_sil;
namespace orch = SilKit::Services::Orchestration;

std::atomic<bool> g_interrupted{false};

void on_signal(int)
{
    g_interrupted.store(true, std::memory_order_release);
}

enum class Level
{
    Trace,
    Debug,
    Info,
    Warn,
    Error,
    Critical,
    Off,
};

const std::map<std::string, Level, std::less<>> kLevels{{"trace", Level::Trace}, {"debug", Level::Debug},
                                                         {"info", Level::Info},   {"warn", Level::Warn},
                                                         {"error", Level::Error}, {"critical", Level::Critical},
                                                         {"off", Level::Off}};

Level g_level = Level::Info;

void log(Level level, const std::string& text)
{
    if (level < g_level)
    {
        return;
    }
    const char* tag = level >= Level::Error ? "error" : level == Level::Warn ? "warn" : "info";
    cli::write_text(stdout, std::string("[can-bus-simulator] ") + tag + ": " + text + "\n");
}

void print_usage(std::FILE* to)
{
    std::fputs(
        "usage: vehicle_sil_can_bus_simulator [--version] [--help] [--name <participantName>]\n"
        "           [--connect-uri <silkitUri>] [--log <level>] [--participant-configuration <configuration>]\n"
        "           [--default-bitrate <bit/s>] [--transmit-queue <frames>] [--start-timeout-ms <ms>]\n"
        "           [--fault <net>:<participant>[/<controller>]:<tx|rx|both>:<from_ms>:<until_ms>]...\n"
        "           [--fault-report <path>] <configuration>\n"
        "  -v, --version                   print the version and exit\n"
        "  -h, --help                      print this help and exit\n"
        "  -n, --name <name>               participant name (default: NetworkSimulator)\n"
        "  -u, --connect-uri <uri>         registry URI (default: silkit://localhost:8500)\n"
        "  -l, --log <level>               trace, debug, info, warn, error, critical or off (default: info);\n"
        "                                  also SIL Kit's log level on stdout without -c\n"
        "  -c, --participant-configuration <file>  SIL Kit participant configuration (YAML or JSON); relative\n"
        "                                  paths inside it resolve against the current directory\n"
        "  <configuration>                 network simulator configuration (YAML or JSON, the Vector SIL Kit\n"
        "                                  Network Simulator format); only the CAN networks are simulated\n"
        "options of this simulator only:\n"
        "  --default-bitrate <bit/s>       bit rate of a network until a controller sets one (default: 500000)\n"
        "  --transmit-queue <frames>       frames each controller can have waiting for the bus (default: 64)\n"
        "  --start-timeout-ms <ms>         how long to wait for the simulation to start (default: 86400000)\n"
        "  --fault <spec>                  suppress CAN delivery in [from_ms, until_ms) (repeatable):\n"
        "                                  <network>:<participant>[/<controller>]:<tx|rx|both>:<from_ms>:<until_ms>\n"
        "  --fault-report <path>           write per-rule fault telemetry as JSON at shutdown\n"
        "exit codes: 0 simulation shut down normally, 1 error during the simulation, 3 setup failure, 4 usage\n",
        to);
}

struct Options
{
    std::string name = "NetworkSimulator";
    std::string uri = "silkit://localhost:8500";
    std::string level = "info";
    std::optional<std::string> participant_configuration;
    std::string configuration;
    std::uint32_t default_bitrate = 500'000;
    std::size_t transmit_queue = 64;
    std::chrono::milliseconds start_timeout{std::chrono::hours(24)};
    std::vector<can::CanFaultRule> faults;
    std::optional<std::string> fault_report;
    bool help = false;
    bool version = false;
};

std::uint64_t parse_number(std::string_view option, std::string_view text, std::uint64_t min, std::uint64_t max)
{
    std::uint64_t value = 0;
    const auto [ptr, ec] = std::from_chars(text.data(), text.data() + text.size(), value);
    if (text.empty() || ec != std::errc{} || ptr != text.data() + text.size() || value < min || value > max)
    {
        throw cli::UsageError(std::string(option) + " needs a number in " + std::to_string(min) + ".." + std::to_string(max) +
                              " (got '" + std::string(text) + "')");
    }
    return value;
}

can::CanFaultRule parse_fault_rule(std::string_view spec)
{
    // Format: <network>:<participant>[/<controller>]:<tx|rx|both>:<from_ms>:<until_ms>
    std::vector<std::string_view> parts;
    std::size_t pos = 0;
    while (true)
    {
        const std::size_t next = spec.find(':', pos);
        if (next == std::string_view::npos)
        {
            parts.push_back(spec.substr(pos));
            break;
        }
        parts.push_back(spec.substr(pos, next - pos));
        pos = next + 1;
    }
    if (parts.size() != 5)
    {
        throw cli::UsageError(
            "--fault expects <network>:<participant>[/<controller>]:<tx|rx|both>:<from_ms>:<until_ms> (got '" +
            std::string(spec) + "')");
    }
    can::CanFaultRule rule;
    rule.network = std::string(parts[0]);
    if (rule.network.empty())
    {
        throw cli::UsageError("--fault network must not be empty (got '" + std::string(spec) + "')");
    }
    const std::size_t slash = parts[1].find('/');
    if (slash == std::string_view::npos)
    {
        rule.participant = std::string(parts[1]);
    }
    else
    {
        rule.participant = std::string(parts[1].substr(0, slash));
        rule.controller = std::string(parts[1].substr(slash + 1));
        if (rule.controller.empty())
        {
            throw cli::UsageError("--fault controller after '/' must not be empty (got '" + std::string(spec) + "')");
        }
        if (rule.controller.find('/') != std::string::npos)
        {
            throw cli::UsageError("--fault controller must not contain '/' (got '" + std::string(spec) + "')");
        }
    }
    if (rule.participant.empty())
    {
        throw cli::UsageError("--fault participant must not be empty (got '" + std::string(spec) + "')");
    }
    if (parts[2] == "tx")
    {
        rule.direction = can::CanFaultDirection::Tx;
    }
    else if (parts[2] == "rx")
    {
        rule.direction = can::CanFaultDirection::Rx;
    }
    else if (parts[2] == "both")
    {
        rule.direction = can::CanFaultDirection::Both;
    }
    else
    {
        throw cli::UsageError("--fault direction must be tx, rx or both (got '" + std::string(parts[2]) + "')");
    }
    constexpr auto kMaxFaultMs =
        static_cast<std::uint64_t>(std::chrono::duration_cast<std::chrono::milliseconds>(SimDuration::max()).count());
    rule.from = SimTime{} + std::chrono::milliseconds(parse_number("--fault from_ms", parts[3], 0, kMaxFaultMs));
    rule.until = SimTime{} + std::chrono::milliseconds(parse_number("--fault until_ms", parts[4], 0, kMaxFaultMs));
    if (rule.until <= rule.from)
    {
        throw cli::UsageError("--fault requires until_ms > from_ms (got '" + std::string(spec) + "')");
    }
    return rule;
}

/// `arguments`: the command line after the program name, as UTF-8.
Options parse(const std::vector<std::string>& arguments)
{
    Options options;
    bool hasConfiguration = false;
    for (std::size_t i = 0; i < arguments.size(); ++i)
    {
        const std::string_view arg = arguments[i];
        const auto value = [&]() -> std::string_view {
            if (i + 1 >= arguments.size())
            {
                throw cli::UsageError("missing value for " + std::string(arg));
            }
            return arguments[++i];
        };
        if (arg == "-h" || arg == "--help")
        {
            options.help = true;
        }
        else if (arg == "-v" || arg == "--version")
        {
            options.version = true;
        }
        else if (arg == "-n" || arg == "--name")
        {
            options.name = value();
        }
        else if (arg == "-u" || arg == "--connect-uri")
        {
            options.uri = value();
        }
        else if (arg == "-l" || arg == "--log")
        {
            options.level = value();
            if (kLevels.find(options.level) == kLevels.end())
            {
                throw cli::UsageError("unknown log level '" + options.level + "'");
            }
        }
        else if (arg == "-c" || arg == "--participant-configuration")
        {
            options.participant_configuration = std::string(value());
        }
        else if (arg == "--default-bitrate")
        {
            options.default_bitrate = static_cast<std::uint32_t>(parse_number(arg, value(), 1, 2'000'000));
        }
        else if (arg == "--transmit-queue")
        {
            options.transmit_queue = static_cast<std::size_t>(parse_number(arg, value(), 1, 1'000'000));
        }
        else if (arg == "--start-timeout-ms")
        {
            // Match ecu_executable::kMaxMillis (1e12 ms) used by vehicle_sil_launch (--manual / --start-paused).
            options.start_timeout = std::chrono::milliseconds(parse_number(arg, value(), 1, 1'000'000'000'000ull));
        }
        else if (arg == "--fault")
        {
            options.faults.push_back(parse_fault_rule(value()));
        }
        else if (arg == "--fault-report")
        {
            options.fault_report = std::string(value());
            if (options.fault_report->empty())
            {
                throw cli::UsageError("--fault-report path must not be empty");
            }
        }
        else if (arg.size() > 1 && arg[0] == '-')
        {
            throw cli::UsageError("unknown option " + std::string(arg));
        }
        else if (!hasConfiguration)
        {
            options.configuration = arg;
            hasConfiguration = true;
        }
        else
        {
            throw cli::UsageError("unexpected argument " + std::string(arg));
        }
    }
    if (!options.help && !options.version && !hasConfiguration)
    {
        throw cli::UsageError("the network simulator configuration file is missing");
    }
    return options;
}

/// The content of the file at `path` (UTF-8, as the command line gives it).
std::string read_file(const std::string& path)
{
    std::ifstream in(cli::utf8_path(path), std::ios::binary);
    if (!in)
    {
        throw std::runtime_error(path + ": cannot open the file");
    }
    std::ostringstream content;
    content << in.rdbuf();
    if (in.bad())
    {
        throw std::runtime_error(path + ": cannot read the file");
    }
    return content.str();
}

/// SIL Kit's participant configuration: the given file as it is, or vehicle-sil's defaults with
/// stdout logging at `level`.
std::string participant_configuration(const Options& options)
{
    if (options.participant_configuration)
    {
        return read_file(*options.participant_configuration);
    }
    // Not SIL Kit's defaults as they are: vehicle-sil's (participant_runtime.hpp), and the logging.
    if (options.level == "off")
    {
        return default_participant_configuration(options.uri);
    }
    static const std::map<std::string, std::string, std::less<>> kSilKitLevels{
        {"trace", "Trace"}, {"debug", "Debug"}, {"info", "Info"}, {"warn", "Warn"}, {"error", "Error"}, {"critical", "Critical"}};
    return default_participant_configuration_with(options.uri, "\"Logging\": {\"Sinks\": [{\"Type\": \"Stdout\", \"Level\": \"" +
                                                  kSilKitLevels.at(options.level) + "\"}]}");
}

const char* fault_direction_name(can::CanFaultDirection dir) noexcept
{
    switch (dir)
    {
    case can::CanFaultDirection::Tx:
        return "tx";
    case can::CanFaultDirection::Rx:
        return "rx";
    case can::CanFaultDirection::Both:
        return "both";
    }
    return "unknown";
}

const char* fault_end_reason_name(can::CanFaultEndReason reason) noexcept
{
    switch (reason)
    {
    case can::CanFaultEndReason::ScheduledEnd:
        return "scheduled_end";
    case can::CanFaultEndReason::Cleared:
        return "cleared";
    case can::CanFaultEndReason::RunEnded:
        return "run_ended";
    case can::CanFaultEndReason::Aborted:
        return "aborted";
    }
    return "unknown";
}

void write_ms(json::JsonWriter& w, std::string_view key, const std::optional<SimTime>& t)
{
    if (!t)
    {
        w.null(key);
        return;
    }
    const std::int64_t ns = to_ns(*t);
    if (ns % 1'000'000 == 0)
    {
        w.integer(key, ns / 1'000'000);
    }
    else
    {
        w.real(key, static_cast<double>(ns) / 1'000'000.0);
    }
}

std::string format_fault_reports_json(const std::vector<can::CanFaultRuleReport>& reports)
{
    json::JsonWriter w;
    w.begin_object();
    w.begin_array("faults");
    for (const auto& report : reports)
    {
        w.begin_object();
        w.unsigned_integer("index", report.index);
        w.string("placement", "can_bus_simulator");
        w.string("network", report.rule.network);
        w.string("participant", report.rule.participant);
        if (!report.rule.controller.empty())
        {
            w.string("controller", report.rule.controller);
        }
        w.string("direction", fault_direction_name(report.rule.direction));
        write_ms(w, "requested_start_ms", report.rule.from);
        write_ms(w, "requested_end_ms", report.rule.until);
        write_ms(w, "effective_start_ms", report.effective_start);
        write_ms(w, "effective_end_ms", report.effective_end);
        w.string("end_reason", fault_end_reason_name(report.end_reason));
        w.begin_object("drop_counts");
        w.unsigned_integer("tx_canceled", report.tx_canceled);
        w.unsigned_integer("rx_suppressed", report.rx_suppressed);
        w.end_object();
        w.unsigned_integer("matched_controllers", report.matched_controllers);
        w.end_object();
    }
    w.end_array();
    w.end_object();
    return w.take() + "\n";
}

void write_fault_report(const std::string& path, const std::vector<can::CanFaultRuleReport>& reports)
{
    const std::string text = format_fault_reports_json(reports);
    std::ofstream out(cli::utf8_path(path), std::ios::binary | std::ios::trunc);
    if (!out)
    {
        throw std::runtime_error(path + ": cannot open fault report file for writing");
    }
    out.write(text.data(), static_cast<std::streamsize>(text.size()));
    out.flush();
    out.close();
    if (!out)
    {
        throw std::runtime_error(path + ": failed to write fault report file");
    }
}

} // namespace

int main(int argc, char** argv)
{
    Options options;
    try
    {
        options = parse(cli::utf8_arguments(argc, argv));
    }
    catch (const cli::UsageError& e)
    {
        cli::print(stderr, "error: %s\n", e.what());
        print_usage(stderr);
        return cli::kExitUsage;
    }
    if (options.help)
    {
        print_usage(stdout);
        return cli::kExitOk;
    }
    if (options.version)
    {
        std::printf("vehicle-sil CAN bus simulator %s (SIL Kit %s)\n", VEHICLE_SIL_VERSION, SilKit::Version::String());
        return cli::kExitOk;
    }
    g_level = kLevels.at(options.level);

    can::NetworkSimulatorConfig config;
    std::vector<std::string> networks;
    std::string silkitConfiguration;
    try
    {
        // Not load_network_simulator_config(): it takes the path in the code page on Windows.
        config = can::parse_network_simulator_config(read_file(options.configuration), options.configuration);
        networks = config.can_networks();
        silkitConfiguration = participant_configuration(options);
    }
    catch (const std::exception& e)
    {
        log(Level::Error, e.what());
        return cli::kExitSetupFailed;
    }
    for (const auto& warning : config.warnings)
    {
        log(Level::Warn, options.configuration + ": " + warning);
    }
    if (networks.empty())
    {
        log(Level::Error, options.configuration + ": no network of type CAN to simulate");
        return cli::kExitSetupFailed;
    }

    // The simulator is declared first, so it is destroyed after the runtime that steps it.
    std::unique_ptr<can::CanBusSimulator> simulator;
    std::unique_ptr<ParticipantRuntime> runtime;
    try
    {
        can::CanBusSimulator::validate_fault_rules(networks, options.faults);

        ParticipantRuntimeOptions runtimeOptions;
        runtimeOptions.participant_name = options.name;
        runtimeOptions.registry_uri = options.uri;
        runtimeOptions.participant_configuration = silkitConfiguration;
        runtimeOptions.lifecycle_mode = LifecycleMode::Coordinated;
        VirtualTimeOptions virtualTime;
        virtualTime.step = config.step_size;
        runtimeOptions.virtual_time = virtualTime;
        runtime = std::make_unique<ParticipantRuntime>(runtimeOptions);

        can::CanBusSimulatorOptions simulatorOptions;
        simulatorOptions.default_bitrate = options.default_bitrate;
        simulatorOptions.transmit_queue_capacity = options.transmit_queue;
        simulatorOptions.faults = options.faults;
        simulator = std::make_unique<can::CanBusSimulator>(runtime->participant(), networks, simulatorOptions,
                                                           [](can::CanBusSimulator::LogLevel level, std::string_view message) {
                                                               log(level == can::CanBusSimulator::LogLevel::Info ? Level::Info : Level::Warn,
                                                                   std::string(message));
                                                           });
        runtime->set_step_handler([&simulator](SimTime now, SimDuration step) { simulator->step(now, step); });

        std::string names;
        for (const auto& network : networks)
        {
            names += (names.empty() ? "" : ", ") + network;
        }
        // Installed before advertising readiness / waiting in start() so SIGINT/SIGTERM
        // cannot hit SIG_DFL while the simulation begins or start() is still unwinding.
        std::signal(SIGINT, on_signal);
        std::signal(SIGTERM, on_signal);
        log(Level::Info, "participant '" + options.name + "' simulates " + names + " with a step of " +
                             std::to_string(to_ns(SimTime{} + config.step_size)) + " ns; waiting for the simulation to start");
        runtime->start(options.start_timeout, []() -> std::string {
            return g_interrupted.load(std::memory_order_acquire) ? "interrupted by signal" : std::string{};
        });
    }
    catch (const std::exception& e)
    {
        log(Level::Error, std::string("setup: ") + e.what());
        return cli::kExitSetupFailed;
    }

    log(Level::Info, "simulation running");

    std::optional<orch::ParticipantState> state;
    while (true)
    {
        if (g_interrupted.load(std::memory_order_acquire))
        {
            log(Level::Info, "interrupted, stopping");
            runtime->stop("vehicle_sil_can_bus_simulator interrupted");
            state = runtime->wait_until_finished(std::chrono::milliseconds(5000));
            break;
        }
        state = runtime->wait_until_finished(std::chrono::milliseconds(50));
        if (state)
        {
            break;
        }
    }
    const std::string error = runtime->step_error();
    runtime->stop("vehicle_sil_can_bus_simulator finished");
    static_cast<void>(simulator->report_unmatched_faults());

    const bool aborted = !error.empty() || !state || *state != orch::ParticipantState::Shutdown;
    if (aborted)
    {
        simulator->mark_aborted();
    }

    bool reportWriteFailed = false;
    if (options.fault_report)
    {
        try
        {
            write_fault_report(*options.fault_report, simulator->fault_reports());
        }
        catch (const std::exception& e)
        {
            log(Level::Error, std::string("fault report: ") + e.what());
            reportWriteFailed = true;
        }
    }

    for (const auto& network : networks)
    {
        const auto s = simulator->statistics(network);
        log(Level::Info, network + ": bitrate=" + std::to_string(s.bitrate) + " requests=" + std::to_string(s.requests) +
                             " transmissions=" + std::to_string(s.transmissions) + " untagged=" + std::to_string(s.untagged_requests) +
                             " rejected=" + std::to_string(s.rejected_requests) + " queue_full=" + std::to_string(s.transmit_queue_full) +
                             " inbox_overflows=" + std::to_string(s.inbox_overflows) +
                             " bitrate_conflicts=" + std::to_string(s.bitrate_conflicts) +
                             " fault_tx_canceled=" + std::to_string(s.fault_tx_canceled) +
                             " fault_rx_suppressed=" + std::to_string(s.fault_rx_suppressed));
    }
    if (!error.empty())
    {
        log(Level::Error, "step failed: " + error);
        return cli::kExitFailed;
    }
    if (!state || *state != orch::ParticipantState::Shutdown)
    {
        log(Level::Error, "final state " + (state ? orch::to_string(*state) : std::string("unknown")));
        return cli::kExitFailed;
    }
    if (reportWriteFailed)
    {
        return cli::kExitFailed;
    }
    log(Level::Info, "simulation shut down");
    return cli::kExitOk;
}
