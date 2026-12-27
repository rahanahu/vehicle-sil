// SPDX-License-Identifier: MIT
//
// ecu_main() called as a function: the usage (no arguments, --help), every bad command line with
// its exit code and message, --describe (the JSON of the ECU, --name, a set-up that writes to
// stdout, a closed stdout), --local (runs the ECU, a failed step), a failed set-up (also with an
// exception that is not a std::exception, a reserved variable name, a name that is not UTF-8), a
// registry that cannot be reached, a start that times out (--start-timeout-ms) or fails, the
// ECU's variables offered to a hub over SIL Kit (and --no-control), --map-network and --j1939-node
// on a run, and the template form passing its arguments to the application.
#include "ecu_main_command_line.hpp"
#include "silkit_test_util.hpp"
#include "simulation_internal.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/peer/peer.hpp"
#include "vehicle_sil/simulation/ecu_main.hpp"
#include "vehicle_sil/simulation/simulation.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <fstream>
#ifndef _WIN32
#include <csignal>
#include <fcntl.h>
#include <unistd.h>
#endif
#include <functional>
#include <iostream>
#include <iterator>
#include <mutex>
#include <random>
#include <span>
#include <system_error>
#include <memory>
#include <thread>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#ifdef _WIN32
#include <io.h>
#else
#include <unistd.h>
#endif

using namespace std::chrono_literals;
using vehicle_sil::test::scaled_timeout;
using vehicle_sil::Ecu;
using vehicle_sil::EcuMainOptions;
using vehicle_sil::SimTime;
using vehicle_sil::to_json;

namespace {

#ifdef _WIN32
int dup_fd(int fd) { return _dup(fd); }
int dup2_fd(int from, int to) { return _dup2(from, to); }
void close_fd(int fd) { static_cast<void>(_close(fd)); }
#else
int dup_fd(int fd) { return ::dup(fd); }
int dup2_fd(int from, int to) { return ::dup2(from, to); }
void close_fd(int fd) { static_cast<void>(::close(fd)); }
#endif

/// Points the file descriptor `fd` (1 or 2) at a file while it lives; text() restores it and
/// returns what was written there.
class FdToFile
{
public:
    FdToFile(int fd, const std::string& name) :
      fd_(fd),
      path_(std::filesystem::temp_directory_path() /
            ("vehicle_sil_ecu_main_" + name + "_" + std::to_string(std::random_device{}()) + ".txt"))
    {
        flush();
        file_ = std::fopen(path_.string().c_str(), "wb");
        CHECK(file_ != nullptr);
        saved_ = dup_fd(fd_);
        CHECK(saved_ != -1);
        CHECK(dup2_fd(fileno_of(file_), fd_) != -1);
    }
    ~FdToFile() { restore(); }
    FdToFile(const FdToFile&) = delete;
    FdToFile& operator=(const FdToFile&) = delete;

    std::string text()
    {
        restore();
        std::string out;
        {
            std::ifstream in(path_, std::ios::binary);
            out.assign(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
        }
        std::error_code ignored;
        std::filesystem::remove(path_, ignored);
        return out;
    }

private:
    static void flush()
    {
        std::cout.flush();
        std::cerr.flush();
        std::fflush(stdout);
        std::fflush(stderr);
    }
    static int fileno_of(std::FILE* f)
    {
#ifdef _WIN32
        return _fileno(f);
#else
        return ::fileno(f);
#endif
    }
    void restore()
    {
        if (saved_ == -1)
        {
            return;
        }
        flush();
        dup2_fd(saved_, fd_);
        close_fd(saved_);
        saved_ = -1;
        std::fclose(file_);
        file_ = nullptr;
    }

    int fd_;
    std::filesystem::path path_;
    std::FILE* file_ = nullptr;
    int saved_ = -1;
};


const EcuMainOptions kOptions{.name = "Engine", .step = 10ms};

/// An ECU with a J1939 node and a variable; counts its steps; throws in the step at `fail_at`.
struct Probe
{
    int steps = 0;
    int made = 0;
    std::string made_as;
    std::optional<SimTime> fail_at;

    void set_up(Ecu& ecu)
    {
        ++made;
        made_as = ecu.describe().name;
        static_cast<void>(ecu.j1939("CAN").add_node({.address = 0x10}));
        ecu.output("steps", &steps);
        ecu.on_step([this](SimTime now) {
            ++steps;
            if (fail_at && now == *fail_at)
            {
                throw std::runtime_error("the model diverged");
            }
        });
    }
};

/// The description as ecu_main() writes it: the executable offers the ECU's variables over SIL
/// Kit (unless --no-control) and takes --map-network and --j1939-node.
vehicle_sil::EcuDescription offered(vehicle_sil::EcuDescription description)
{
    description.control = vehicle_sil::ControlOffer{"silkit", vehicle_sil::control::wire::kVersion,
                                                     vehicle_sil::control::wire::kRevision,
                                                     vehicle_sil::control::AgentOptions{}.sample_period};
    description.features = {"map-network", "j1939-node", "sample-every-step", "describe-availability",
                            "autonomous-batch-start", "autonomous-late-join", "initial-inputs"};
    return description;
}

/// What one call of ecu_main() wrote and returned.
struct Result
{
    int code = -1;
    std::string out;
    std::string err;
};

/// Calls ecu_main(program, args...) with stdout and stderr captured.
Result call(const std::vector<std::string>& args, Probe& probe, const EcuMainOptions& options = kOptions)
{
    std::vector<const char*> argv{"/some/dir/engine_ecu"};
    for (const auto& a : args)
    {
        argv.push_back(a.c_str());
    }
    // std::cout (the usage) and fd 1 (--describe's JSON) are both stdout.
    FdToFile fd1(1, "call_stdout");
    std::ostringstream out;
    std::ostringstream err;
    auto* oldOut = std::cout.rdbuf(out.rdbuf());
    auto* oldErr = std::cerr.rdbuf(err.rdbuf());
    Result r;
    try
    {
        r.code = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), options,
                                       [&probe](Ecu& ecu) { probe.set_up(ecu); });
    }
    catch (...)
    {
        std::cout.rdbuf(oldOut);
        std::cerr.rdbuf(oldErr);
        throw;
    }
    std::cout.rdbuf(oldOut);
    std::cerr.rdbuf(oldErr);
    r.out = out.str() + fd1.text();
    r.err = err.str();
    return r;
}

Result call(const std::vector<std::string>& args)
{
    Probe probe;
    return call(args, probe);
}

std::size_t lines(const std::string& text)
{
    std::size_t n = 0;
    for (const char c : text)
    {
        n += c == '\n' ? 1 : 0;
    }
    return n;
}

bool contains(const std::string& text, const std::string& part) { return text.find(part) != std::string::npos; }

void require(bool condition, const std::string& what, const Result& r)
{
    if (!condition)
    {
        throw vehicle_sil::unit::Failure(what + " (exit " + std::to_string(r.code) + ")\n--- stdout ---\n" + r.out +
                                         "--- stderr ---\n" + r.err);
    }
}

/// The first line of `text`, without its newline.
std::string first_line(const std::string& text) { return text.substr(0, text.find('\n')); }

} // namespace

TEST_CASE(ecu_main_without_arguments_writes_the_usage_and_returns_4)
{
    Probe probe;
    const Result r = call({}, probe);
    require(r.code == 4, "exit 4", r);
    require(r.out.empty(), "nothing on stdout", r);
    require(first_line(r.err) ==
                "error: Engine: no arguments: give --describe, --registry-uri <uri> or --local --run-for-ms <ms>",
            "the error line", r);
    // The usage names the program (without its directory), the ECU and its step.
    require(contains(r.err, "\nusage: engine_ecu --describe [--name <name>] [--silkit-config <file>]\n"), "the usage", r);
    require(contains(r.err, "the ECU \"Engine\", step 10 ms\n"), "the ECU in the usage", r);
    CHECK_EQ(probe.made, 0);
}

TEST_CASE(ecu_main_help_writes_the_usage_to_stdout)
{
    for (const auto& args : std::vector<std::vector<std::string>>{
             {"--help"}, {"-h"}, {"--bogus", "--help"}, {"--name", "--help"}, {"--describe", "--name", "x", "-h"}})
    {
        Probe probe;
        const Result r = call(args, probe);
        require(r.code == 0, "exit 0", r);
        require(r.err.empty(), "nothing on stderr", r);
        require(r.out.rfind("usage: engine_ecu --describe", 0) == 0, "the usage on stdout", r);
        require(contains(r.out, "exit codes: 0 done, 1 the ECU failed in the run, 3 the set-up failed"), "exit codes", r);
        require(contains(r.out, " --describe [--name <name>] [--silkit-config <file>]\n") &&
                    contains(r.out, "  --silkit-config <file>  with --registry-uri: a SIL Kit participant configuration (YAML or JSON)\n"),
                "the usage has --silkit-config", r);
        require(contains(r.out, "[--j1939-node <network>=<setting>:<value>[,...]]...\n") &&
                    contains(r.out, "  --j1939-node <n>=<s>    with --registry-uri, any number of times: change the address "
                                    "and NAME\n") &&
                    contains(r.out, "(e.g. VehicleCAN=from:0x00,address:0x01,identity_number:2)\n"),
                "the usage has --j1939-node", r);
        require(contains(r.out, "                      [--sample-every-step]\n") &&
                    contains(r.out, "  --sample-every-step     with --registry-uri: send the values of the ECU's variables after every\n"),
                "the usage has --sample-every-step", r);
        CHECK_EQ(probe.made, 0);
    }
}

TEST_CASE(ecu_main_refuses_bad_command_lines)
{
    struct Case
    {
        std::vector<std::string> args;
        std::string error; ///< the error line after "error: Engine: "
    };
    const std::vector<Case> cases{
        {{"--bogus"}, "unknown argument \"--bogus\" (see the usage below)"},
        {{"describe"}, "unknown argument \"describe\" (see the usage below)"},
        {{"--name=Engine2", "--describe"}, "unknown argument \"--name=Engine2\" (write the value after a space: --name Engine2)"},
        {{"--describe", "--describe"}, "\"--describe\" is given twice; give it once"},
        {{"--describe", "--name", "A", "--name", "B"}, "\"--name\" is given twice; give it once"},
        {{"--describe", "--name"}, "--name needs a name after it (e.g. --name Engine2)"},
        {{"--name", "--describe"}, "--name needs a name after it (e.g. --name Engine2), not the option \"--describe\""},
        {{"--describe", "--name", ""}, "--name needs a name that is not empty (e.g. --name Engine2)"},
        {{"--registry-uri"}, "--registry-uri needs the registry's URI after it (e.g. --registry-uri silkit://localhost:8500)"},
        {{"--registry-uri", ""}, "--registry-uri needs a URI that is not empty (e.g. --registry-uri silkit://localhost:8500)"},
        {{"--name", "Engine2"}, "nothing to do: give --describe, --registry-uri <uri> or --local --run-for-ms <ms>"},
        {{"--describe", "--local", "--run-for-ms", "10"}, "--describe, --registry-uri and --local exclude each other: give one of them"},
        {{"--registry-uri", "silkit://localhost:8500", "--local", "--run-for-ms", "10"},
         "--describe, --registry-uri and --local exclude each other: give one of them"},
        {{"--local"}, "--local needs --run-for-ms <ms>, how much virtual time to run (e.g. --local --run-for-ms 1000)"},
        {{"--describe", "--run-for-ms", "10"}, "--run-for-ms is for --local: --describe runs nothing"},
        {{"--registry-uri", "silkit://localhost:8500", "--run-for-ms", "10"},
         "--run-for-ms is for --local: with --registry-uri, the controller ends the run (vehicle_sil_sim_controller --stop-at-ms)"},
        {{"--local", "--run-for-ms", "0"},
         "--run-for-ms needs a whole number of milliseconds from 1 to 1000000000000, not \"0\" (e.g. --run-for-ms 1000)"},
        {{"--local", "--run-for-ms", "1.5"},
         "--run-for-ms needs a whole number of milliseconds from 1 to 1000000000000, not \"1.5\" (e.g. --run-for-ms 1000)"},
        {{"--local", "--run-for-ms", "-5"},
         "--run-for-ms needs a whole number of milliseconds from 1 to 1000000000000, not \"-5\" (e.g. --run-for-ms 1000)"},
        {{"--local", "--run-for-ms", "1000000000001"},
         "--run-for-ms needs a whole number of milliseconds from 1 to 1000000000000, not \"1000000000001\" (e.g. --run-for-ms 1000)"},
        {{"--describe", "--start-timeout-ms", "100"}, "--start-timeout-ms is for --registry-uri: --describe starts nothing to wait for"},
        {{"--local", "--run-for-ms", "10", "--start-timeout-ms", "100"},
         "--start-timeout-ms is for --registry-uri: --local starts nothing to wait for"},
        {{"--registry-uri", "silkit://localhost:8500", "--start-timeout-ms", "0"},
         "--start-timeout-ms needs a whole number of milliseconds from 1 to 1000000000000, not \"0\" (e.g. --start-timeout-ms 1000)"},
        {{"--registry-uri", "silkit://localhost:8500", "--start-timeout-ms"},
         "--start-timeout-ms needs a duration in milliseconds after it (e.g. --start-timeout-ms 60000)"},
        {{"--describe", "--name", "\x83G\x83\x93"},
         "--name needs ASCII or UTF-8 text, not the bytes 83 47 83 93 (a name in another encoding, e.g. a Windows code page)"},
        {{"--start-timeout-ms=5", "--describe"}, "unknown argument \"--start-timeout-ms=5\" (write the value after a space: --start-timeout-ms 5)"},
        {{"--describe", "--silkit-config"},
         "--silkit-config needs the path of a SIL Kit participant configuration file after it (e.g. --silkit-config "
         "engine.silkit.yaml)"},
        {{"--describe", "--silkit-config", ""},
         "--silkit-config needs a path that is not empty (e.g. --silkit-config engine.silkit.yaml)"},
        {{"--silkit-config=a.yaml", "--describe"},
         "unknown argument \"--silkit-config=a.yaml\" (write the value after a space: --silkit-config a.yaml)"},
        {{"--describe", "--sample-every-step"},
         "--sample-every-step is for --registry-uri: --describe runs nothing, so there are no values to sample; leave "
         "--sample-every-step out"},
        {{"--local", "--run-for-ms", "10", "--sample-every-step"},
         "--sample-every-step is for --registry-uri: --local runs the ECU alone, and nothing reads its variables from "
         "outside; leave --sample-every-step out"},
        {{"--registry-uri", "silkit://localhost:8500", "--sample-every-step", "--sample-every-step"},
         "\"--sample-every-step\" is given twice; give it once"},
        {{"--local", "--run-for-ms", "10", "--silkit-config", "a.yaml"},
         "--silkit-config is for --registry-uri: --local runs the ECU on local virtual buses, without SIL Kit; leave "
         "--silkit-config out"},
        {{"--registry-uri", "silkit://localhost:8500", "--map-network"},
         "--map-network needs <simulation's name>=<executable's name> after it (e.g. --map-network VehicleCAN=J1939_CAN)"},
        {{"--map-network", "--registry-uri", "silkit://localhost:8500"},
         "--map-network needs <simulation's name>=<executable's name> after it (e.g. --map-network VehicleCAN=J1939_CAN), "
         "not the option \"--registry-uri\""},
        {{"--registry-uri", "silkit://localhost:8500", "--map-network", "VehicleCAN"},
         "--map-network needs <simulation's name>=<executable's name>, not \"VehicleCAN\" (e.g. --map-network "
         "VehicleCAN=J1939_CAN: the network that the ECU's code names J1939_CAN is VehicleCAN in the simulation)"},
        {{"--registry-uri", "silkit://localhost:8500", "--map-network", "=CAN"},
         "--map-network \"=CAN\" has an empty name: it needs the simulation's name before the first '=' and the "
         "executable's name after it (e.g. --map-network VehicleCAN=J1939_CAN: the network that the ECU's code names "
         "J1939_CAN is VehicleCAN in the simulation)"},
        {{"--registry-uri", "silkit://localhost:8500", "--map-network", "VehicleCAN="},
         "--map-network \"VehicleCAN=\" has an empty name: it needs the simulation's name before the first '=' and the "
         "executable's name after it (e.g. --map-network VehicleCAN=J1939_CAN: the network that the ECU's code names "
         "J1939_CAN is VehicleCAN in the simulation)"},
        {{"--registry-uri", "silkit://localhost:8500", "--map-network", ""},
         "--map-network needs <simulation's name>=<executable's name>, not \"\" (e.g. --map-network "
         "VehicleCAN=J1939_CAN: the network that the ECU's code names J1939_CAN is VehicleCAN in the simulation)"},
        {{"--registry-uri", "silkit://localhost:8500", "--map-network", "VehicleCAN=CAN", "--map-network", "VehicleCAN=CAN2"},
         "--map-network gives the simulation's network \"VehicleCAN\" twice (\"VehicleCAN=CAN\" and "
         "\"VehicleCAN=CAN2\"): one network of the simulation is one network of the ECU; keep one of the two"},
        {{"--registry-uri", "silkit://localhost:8500", "--map-network", "VehicleCAN=CAN", "--map-network", "BodyCAN=CAN"},
         "--map-network gives the executable's network \"CAN\" two names in the simulation (\"VehicleCAN=CAN\" and "
         "\"BodyCAN=CAN\"): a network of an ECU is on one bus; keep one of the two"},
        {{"--registry-uri", "silkit://localhost:8500", "--map-network", "\x83G=CAN"},
         "--map-network needs ASCII or UTF-8 text, not the bytes 83 47 3D 43 41 4E (names in another encoding, e.g. a "
         "Windows code page)"},
        {{"--describe", "--map-network", "VehicleCAN=CAN"},
         "--map-network is for --registry-uri: --describe says what the ECU's code names its networks, whatever a "
         "simulation calls them; leave --map-network out"},
        {{"--local", "--run-for-ms", "10", "--map-network", "VehicleCAN=CAN"},
         "--map-network is for --registry-uri: --local runs the ECU alone on local virtual buses, where there is no other "
         "name for a network; leave --map-network out"},
        {{"--map-network=VehicleCAN=CAN", "--describe"},
         "unknown argument \"--map-network=VehicleCAN=CAN\" (write the value after a space: --map-network VehicleCAN=CAN)"},
        // --j1939-node: the messages of vehicle_sil/ecu/j1939_node_argument.hpp, as they are.
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node"},
         "--j1939-node needs <simulation's network name>=<setting>:<value>[,...] after it (e.g. --j1939-node "
         "VehicleCAN=from:0x00,address:0x01,identity_number:2)"},
        {{"--j1939-node", "--registry-uri", "silkit://localhost:8500"},
         "--j1939-node needs <simulation's network name>=<setting>:<value>[,...] after it (e.g. --j1939-node "
         "VehicleCAN=from:0x00,address:0x01,identity_number:2), not the option \"--registry-uri\""},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "VehicleCAN"},
         "--j1939-node needs <simulation's network name>=<setting>:<value>[,...], not \"VehicleCAN\" (e.g. --j1939-node "
         "VehicleCAN=from:0x00,address:0x01,identity_number:2: the node that the ECU's code puts at 0x00 on VehicleCAN "
         "is at 0x01, with identity number 2)"},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "=address:0x01"},
         "--j1939-node \"=address:0x01\" has an empty network name: it needs the simulation's name of a J1939 network "
         "before the '='"},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "-x=address:0x01"},
         "--j1939-node \"-x=address:0x01\" has a network name that starts with '-': it needs the simulation's name of a "
         "J1939 network before the '='"},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "VehicleCAN="},
         "--j1939-node \"VehicleCAN=\" has an empty setting: write <setting>:<value> between the commas (settings: from, "
         "address, identity_number, function_instance, ecu_instance)"},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "VehicleCAN=address:0x01,,ecu_instance:1"},
         "--j1939-node \"VehicleCAN=address:0x01,,ecu_instance:1\" has an empty setting: write <setting>:<value> between "
         "the commas (settings: from, address, identity_number, function_instance, ecu_instance)"},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "VehicleCAN=address"},
         "--j1939-node \"VehicleCAN=address\" has the setting \"address\" without a value: write address:<value>"},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "VehicleCAN=adress:0x01"},
         "--j1939-node \"VehicleCAN=adress:0x01\" has the unknown setting \"adress\": the settings are from, address, "
         "identity_number, function_instance, ecu_instance"},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "VehicleCAN=address:0x01,address:0x02"},
         "--j1939-node \"VehicleCAN=address:0x01,address:0x02\" sets address twice: give each setting once"},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "VehicleCAN=from:0x00"},
         "--j1939-node \"VehicleCAN=from:0x00\" changes nothing: give at least one of address, identity_number, "
         "function_instance, ecu_instance, or leave it out"},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "VehicleCAN=address:x1"},
         "--j1939-node \"VehicleCAN=address:x1\" has address \"x1\", which is not a number: write it in decimal or as "
         "0x.. in hexadecimal"},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "VehicleCAN=identity_number:2097152"},
         "--j1939-node \"VehicleCAN=identity_number:2097152\" has identity_number 2097152, which is out of its range "
         "0..2097151"},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "VehicleCAN=address:255"},
         "--j1939-node \"VehicleCAN=address:255\" has address 255, which is out of its range 0..254"},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "\x83G"},
         "--j1939-node needs ASCII or UTF-8 text, not the bytes 83 47 (a name in another encoding, e.g. a Windows code "
         "page)"},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "VehicleCAN=from:0x00,address:0x01", "--j1939-node",
          "VehicleCAN=from:0x00,identity_number:2"},
         "--j1939-node VehicleCAN=from:0x00,address:0x01 and --j1939-node VehicleCAN=from:0x00,identity_number:2 change "
         "the same node (at 0x00 in the ECU's code): give its settings in one --j1939-node"},
        {{"--registry-uri", "silkit://localhost:8500", "--j1939-node", "VehicleCAN=from:0x21,address:0x22", "--j1939-node",
          "VehicleCAN=address:0x01"},
         "--j1939-node VehicleCAN=address:0x01 has no from, so it is for the only node of the ECU on VehicleCAN, and "
         "--j1939-node VehicleCAN=from:0x21,address:0x22 is for the same network: give every --j1939-node of a network a "
         "from"},
        {{"--describe", "--j1939-node", "VehicleCAN=address:0x01"},
         "--j1939-node is for --registry-uri: --describe says the addresses and NAMEs in the ECU's code, whatever a "
         "simulation changes them to; leave --j1939-node out"},
        {{"--local", "--run-for-ms", "10", "--j1939-node", "VehicleCAN=address:0x01"},
         "--j1939-node is for --registry-uri: --local runs the ECU alone on local virtual buses, where no other ECU needs "
         "another address; leave --j1939-node out"},
        {{"--j1939-node=VehicleCAN=address:0x01", "--describe"},
         "unknown argument \"--j1939-node=VehicleCAN=address:0x01\" (write the value after a space: --j1939-node "
         "VehicleCAN=address:0x01)"},
    };
    for (const auto& c : cases)
    {
        Probe probe;
        const Result r = call(c.args, probe);
        require(r.code == 4, "exit 4 for " + c.error, r);
        require(r.out.empty(), "nothing on stdout", r);
        require(first_line(r.err) == "error: Engine: " + c.error, "the error line " + c.error, r);
        require(contains(r.err, "\nusage: engine_ecu"), "the usage after the error", r);
        CHECK_EQ(probe.made, 0);
    }
}

TEST_CASE(ecu_main_takes_every_argument_the_launcher_gives)
{
    // vehicle_sil_launch refuses these in a command because it gives them itself
    // (ecu_executable::kLauncherArguments): ecu_main must know each one, with its value if it takes
    // one, and answer with its exit codes (ecu_executable).
    {
        // What ecu_main says of an argument it does not know, which the loop must not see.
        Probe probe;
        const Result r = call({"--bogus"}, probe);
        require(contains(r.err, "unknown argument \"--bogus\""), "the words for an unknown argument", r);
    }
    for (const std::string_view argument : vehicle_sil::ecu_executable::kLauncherArguments)
    {
        Probe probe;
        const std::string arg(argument);
        const Result r = call({arg}, probe);
        require(!contains(r.err, "unknown argument"), arg + " is an argument of ecu_main", r);
        // Alone: the usage (--help), the description (--describe) or what is missing with it.
        require(r.code == vehicle_sil::ecu_executable::kExitOk || r.code == vehicle_sil::ecu_executable::kExitUsage,
                arg + " alone: exit 0 or 4", r);
    }
}

TEST_CASE(ecu_main_describe_writes_the_json_of_the_ecu)
{
    // The same ECU set up on a Simulation of its own gives the expected text.
    Probe reference;
    vehicle_sil::Simulation sim;
    reference.set_up(sim.add_ecu("Engine", 10ms));
    const std::string expected = to_json(offered(sim.ecu("Engine").describe()));

    Probe probe;
    const Result r = call({"--describe"}, probe);
    require(r.code == 0, "exit 0", r);
    require(r.err.empty(), "nothing on stderr", r);
    require(r.out == expected, "the JSON of the ECU", r);
    CHECK_EQ(probe.made, 1);
    CHECK_EQ(probe.steps, 0); // nothing ran
    require(contains(r.out, "\"name\": \"Engine\",\n  \"step_ns\": 10000000,\n"), "name and step", r);
    // The executable says that it takes --map-network, --j1939-node, --sample-every-step and
    // reports availability capability in --describe, last and whatever else is given.
    CHECK(vehicle_sil::ecu_executable::kFeatureDescribeAvailability == "describe-availability");
    CHECK(vehicle_sil::ecu_executable::kFeatureAutonomousBatchStart == "autonomous-batch-start");
    CHECK(vehicle_sil::ecu_executable::kFeatureAutonomousLateJoin == "autonomous-late-join");
    CHECK(vehicle_sil::ecu_executable::kFeatureInitialInputs == "initial-inputs");
    const std::string features_with_initial =
        "  \"features\": [\n    \"map-network\",\n    \"j1939-node\",\n    \"sample-every-step\",\n"
        "    \"describe-availability\",\n    \"autonomous-batch-start\",\n    \"autonomous-late-join\",\n"
        "    \"initial-inputs\"\n  ]\n}\n";
    const std::string features_without_initial =
        "  \"features\": [\n    \"map-network\",\n    \"j1939-node\",\n    \"sample-every-step\",\n"
        "    \"describe-availability\",\n    \"autonomous-batch-start\",\n    \"autonomous-late-join\"\n  ]\n}\n";
    require(r.out.size() > features_with_initial.size() &&
                r.out.compare(r.out.size() - features_with_initial.size(), features_with_initial.size(),
                              features_with_initial) == 0,
            "the features", r);
    const Result quiet = call({"--describe", "--no-control", "--name", "Other"});
    require(quiet.code == 0 && contains(quiet.out, "  \"control\": null,\n" + features_without_initial),
            "the features without control omit initial-inputs", quiet);
}

TEST_CASE(ecu_main_describe_announces_vector_xl_direct_only_when_opted_in)
{
    CHECK(vehicle_sil::ecu_executable::kFeatureVectorXlDirect == "vector-xl-direct");
    CHECK(!kOptions.vector_xl_direct);
    for (const std::string_view arg : vehicle_sil::ecu_executable::kLauncherArguments)
    {
        CHECK(arg != "--vector-xl-direct");
        CHECK(arg != vehicle_sil::ecu_executable::kFeatureVectorXlDirect);
    }

    // Default (false): general ECUs never advertise vector-xl-direct.
    const Result default_res = call({"--describe"});
    require(default_res.code == 0, "default describe exit 0", default_res);
    require(!contains(default_res.out, "\"vector-xl-direct\""), "default omits vector-xl-direct", default_res);

    // Opt-in (true): vector-xl-direct is appended after existing features (including initial-inputs).
    EcuMainOptions direct_opts = kOptions;
    direct_opts.vector_xl_direct = true;
    Probe reference;
    vehicle_sil::Simulation sim;
    reference.set_up(sim.add_ecu("Engine", 10ms));
    vehicle_sil::EcuDescription expected_desc = offered(sim.ecu("Engine").describe());
    expected_desc.features.emplace_back(vehicle_sil::ecu_executable::kFeatureVectorXlDirect);

    Probe probe;
    const Result opted_in = call({"--describe"}, probe, direct_opts);
    require(opted_in.code == 0, "opt-in describe exit 0", opted_in);
    require(opted_in.err.empty(), "opt-in describe nothing on stderr", opted_in);
    require(opted_in.out == to_json(expected_desc), "opt-in describe appends vector-xl-direct at end", opted_in);

    // With --no-control: initial-inputs is still omitted while vector-xl-direct stays announced.
    const std::string features_no_control_direct =
        "  \"control\": null,\n"
        "  \"features\": [\n    \"map-network\",\n    \"j1939-node\",\n    \"sample-every-step\",\n"
        "    \"describe-availability\",\n    \"autonomous-batch-start\",\n    \"autonomous-late-join\",\n"
        "    \"vector-xl-direct\"\n  ]\n}\n";
    Probe quiet_probe;
    const Result quiet = call({"--describe", "--no-control"}, quiet_probe, direct_opts);
    require(quiet.code == 0 && quiet.out.size() > features_no_control_direct.size() &&
                quiet.out.compare(quiet.out.size() - features_no_control_direct.size(),
                                  features_no_control_direct.size(), features_no_control_direct) == 0,
            "opt-in describe with --no-control omits initial-inputs and keeps vector-xl-direct", quiet);

    // Not a CLI argument of ecu_main.
    Probe bad_probe;
    const Result bad = call({"--describe", "--vector-xl-direct"}, bad_probe, direct_opts);
    require(bad.code == 4, "vector-xl-direct is not a CLI argument", bad);
}

TEST_CASE(ecu_main_name_replaces_the_ecus_name)
{
    // "-h" as a value is the value, not --help.
    Probe dash;
    const Result h = call({"--describe", "--name", "-h"}, dash);
    require(h.code == 0 && contains(h.out, "\n  \"name\": \"-h\",\n"), "-h as the name", h);

    Probe probe;
    const Result r = call({"--name", "Engine2", "--describe"}, probe);
    require(r.code == 0, "exit 0", r);
    require(contains(r.out, "\n  \"name\": \"Engine2\",\n"), "the name in the JSON", r);
    CHECK(probe.made_as == "Engine2");

    Probe local;
    const Result l = call({"--local", "--run-for-ms", "20", "--name", "Engine3"}, local);
    require(l.code == 0, "exit 0", l);
    CHECK(local.made_as == "Engine3");

    // The name of a failure is the one given.
    const Result bad = call({"--name", "Engine4", "--bogus"});
    require(first_line(bad.err) == "error: Engine: unknown argument \"--bogus\" (see the usage below)",
            "a bad command line names the ECU of the executable", bad);
    Probe failing;
    failing.fail_at = SimTime{} + 20ms;
    const Result f = call({"--local", "--run-for-ms", "100", "--name", "Engine5"}, failing);
    require(f.err.rfind("error: Engine5: ", 0) == 0, "a failure names the ECU as named", f);
}

TEST_CASE(ecu_main_local_runs_the_ecu_alone)
{
    Probe probe;
    const Result r = call({"--local", "--run-for-ms", "100"}, probe);
    require(r.code == 0, "exit 0", r);
    require(r.out.empty() && r.err.empty(), "nothing written", r);
    CHECK_EQ(probe.made, 1);
    CHECK_EQ(probe.steps, 10); // 0, 10, ..., 90 ms
}

TEST_CASE(ecu_main_reports_a_failed_step_with_exit_1)
{
    Probe probe;
    probe.fail_at = SimTime{} + 30ms;
    const Result r = call({"--run-for-ms", "100", "--local"}, probe);
    require(r.code == 1, "exit 1", r);
    require(r.out.empty(), "nothing on stdout", r);
    require(lines(r.err) == 1, "one line", r);
    // The ECU named once, then why.
    require(r.err.rfind("error: Engine: ", 0) == 0 && !contains(r.err, "Engine: Engine:"), "the ECU named once", r);
    require(contains(r.err, "the model diverged"), "why", r);
}

TEST_CASE(ecu_main_reports_a_failed_set_up_with_exit_3)
{
    for (const auto& args : std::vector<std::vector<std::string>>{{"--describe"}, {"--local", "--run-for-ms", "10"}})
    {
        std::vector<const char*> argv{"ecu"};
        for (const auto& a : args)
        {
            argv.push_back(a.c_str());
        }
        FdToFile fd1(1, "set_up_stdout");
        std::ostringstream err;
        std::ostringstream out;
        auto* oldErr = std::cerr.rdbuf(err.rdbuf());
        auto* oldOut = std::cout.rdbuf(out.rdbuf());
        const int code = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [](Ecu& ecu) {
            static_cast<void>(ecu.j1939("CAN"));
            throw std::runtime_error("no calibration file\nfound");
        });
        std::cerr.rdbuf(oldErr);
        std::cout.rdbuf(oldOut);
        const Result r{code, out.str() + fd1.text(), err.str()};
        require(code == 3, "exit 3", r);
        require(r.out.empty(), "nothing on stdout", r);
        require(r.err == "error: Engine: no calibration file found\n", "one line with why", r);
    }

    // A bad step from the executable's options is a set-up failure too.
    Probe probe;
    const Result r = call({"--describe"}, probe, {.name = "Engine", .step = vehicle_sil::SimDuration::zero()});
    require(r.code == 3, "exit 3 for step 0", r);
    require(r.err.rfind("error: Engine: ", 0) == 0 && contains(r.err, "step"), "names the step", r);
}

TEST_CASE(ecu_main_reports_a_registry_it_cannot_join_with_exit_3)
{
    Probe probe;
    const Result r = call({"--registry-uri", "not-a-uri"}, probe);
    require(r.code == 3, "exit 3", r);
    require(lines(r.err) == 1, "one line (SIL Kit's message has line breaks)", r);
    require(r.err.rfind("error: Engine: cannot join the simulation at \"not-a-uri\": ", 0) == 0, "the URI", r);
    require(contains(r.err, "(check that vehicle_sil_launch run (or the registry) is started first and waits for the "
                            "participants; that the URI has the address of the computer it runs on (127.0.0.1 on this "
                            "one) and the port of its registry_uri, e.g. silkit://192.0.2.10:8500; that a firewall "
                            "there lets this computer in; and that no other participant there is named \"Engine\")\n"),
            "what to do", r);
    CHECK_EQ(probe.made, 0);
}

TEST_CASE(ecu_main_says_only_the_name_when_the_registry_refuses_it)
{
    // The registry was reached: what to check for a registry that cannot be reached is left out.
    vehicle_sil::unit::InProcessRegistry registry;
    vehicle_sil::ParticipantRuntimeOptions taken;
    taken.participant_name = "Engine";
    taken.registry_uri = registry.uri;
    const vehicle_sil::ParticipantRuntime first(taken);
    Probe probe;
    const Result r = call({"--registry-uri", registry.uri, "--start-timeout-ms", "60"}, probe);
    require(r.code == 3, "exit 3", r);
    require(lines(r.err) == 1, "one line", r);
    require(contains(r.err, "(the registry refused the name \"Engine\" for 60 ms: another participant of this simulation "
                            "uses it"),
            "the name, and how long (no longer than --start-timeout-ms)", r);
    require(!contains(r.err, "(check that"), "nothing of a registry that cannot be reached", r);
    CHECK_EQ(probe.made, 0);
}

namespace {

/// An application that takes arguments after the Ecu&: one by reference, one move-only.
class WithArgs
{
public:
    WithArgs(Ecu& ecu, int& made, std::unique_ptr<int> value)
    {
        ++made;
        static_cast<void>(ecu.can(*value == 7 ? "SEVEN" : "OTHER"));
    }
};

} // namespace

TEST_CASE(ecu_main_template_passes_its_arguments_to_the_application)
{
    std::vector<std::string> args{"ecu", "--describe", "--name", "Templated"};
    std::vector<char*> argv;
    for (auto& a : args)
    {
        argv.push_back(a.data());
    }
    FdToFile fd1(1, "template_stdout");
    int made = 0;
    const int code = vehicle_sil::ecu_main<WithArgs>(static_cast<int>(argv.size()), argv.data(),
                                                     {.name = "Engine", .step = 1ms}, made, std::make_unique<int>(7));
    const std::string out = fd1.text();
    CHECK_EQ(code, 0);
    CHECK_EQ(made, 1);
    CHECK(contains(out, "\"name\": \"Templated\""));
    CHECK(contains(out, "\"name\": \"SEVEN\""));
}

namespace {

/// An ECU with one J1939 node and nothing that runs.
void node_only(Ecu& ecu) { static_cast<void>(ecu.j1939("CAN").add_node({.address = 0x10})); }

/// argv for `args` (which must outlive it).
std::vector<const char*> argv_of(const std::vector<std::string>& args)
{
    std::vector<const char*> argv{"ecu"};
    for (const auto& a : args)
    {
        argv.push_back(a.c_str());
    }
    return argv;
}

/// Calls ecu_main() with `set_up` and stderr captured (through std::cerr; stdout as it is).
Result call_with(const std::vector<std::string>& args, const std::function<void(Ecu&)>& set_up,
                 const EcuMainOptions& options = kOptions)
{
    const auto argv = argv_of(args);
    FdToFile fd1(1, "call_with_stdout");
    std::ostringstream err;
    auto* oldErr = std::cerr.rdbuf(err.rdbuf());
    std::ostringstream out;
    auto* oldOut = std::cout.rdbuf(out.rdbuf());
    Result r;
    try
    {
        r.code = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), options, set_up);
    }
    catch (...)
    {
        std::cerr.rdbuf(oldErr);
        std::cout.rdbuf(oldOut);
        throw;
    }
    std::cerr.rdbuf(oldErr);
    std::cout.rdbuf(oldOut);
    r.out = out.str() + fd1.text();
    r.err = err.str();
    return r;
}

} // namespace

namespace {

/// Writes to stdout from its constructor and its destructor.
class Noisy
{
public:
    explicit Noisy(Ecu& ecu)
    {
        node_only(ecu);
        std::printf("Engine ready (printf)\n");
        std::cout << "Engine ready (cout)" << std::endl;
    }
    ~Noisy()
    {
        std::printf("Engine stopped (destructor)\n");
        std::fflush(stdout);
    }
    Noisy(const Noisy&) = delete;
    Noisy& operator=(const Noisy&) = delete;
};

} // namespace

TEST_CASE(ecu_main_describe_keeps_stdout_for_the_json)
{
    // The application writes to stdout through C stdio and C++, in its constructor and in its
    // destructor (after the JSON). With --describe all of it goes to stderr, and stdout (fd 1)
    // carries the JSON only; also what is written after ecu_main() returned.
    vehicle_sil::Simulation sim;
    node_only(sim.add_ecu("Engine", 10ms));
    const std::string expected = to_json(offered(sim.ecu("Engine").describe()));

    const std::vector<std::string> args{"--describe"};
    const auto argv = argv_of(args); // points into args
    std::string out;
    std::string err;
    int code = -1;
    {
        FdToFile capturedErr(2, "stderr");
        FdToFile capturedOut(1, "stdout");
        code = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions,
                                     [](Ecu& ecu) { ecu.emplace<Noisy>(ecu); });
        std::printf("after ecu_main\n"); // as atexit or a thread of the application would
        std::fflush(stdout);
        out = capturedOut.text();
        err = capturedErr.text();
    }
    CHECK_EQ(code, 0);
    if (out != expected)
    {
        throw vehicle_sil::unit::Failure("stdout is not the JSON:\n" + out);
    }
    CHECK(contains(err, "Engine ready (printf)\n"));
    CHECK(contains(err, "Engine ready (cout)\n"));
    CHECK(contains(err, "Engine stopped (destructor)\n"));
    CHECK(contains(err, "after ecu_main\n"));
}

namespace {

/// A new directory with SIL Kit participant configuration files for one test, removed with it.
struct ConfigurationFiles
{
    ConfigurationFiles() :
      directory(std::filesystem::temp_directory_path() /
                ("vsil-ecu-main-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count())))
    {
        std::filesystem::create_directories(directory);
    }
    ~ConfigurationFiles()
    {
        std::error_code ignored;
        std::filesystem::remove_all(directory, ignored);
    }
    /// Writes `text` to `name` there; returns the file's path.
    std::string write(const std::string& name, const std::string& text) const
    {
        std::ofstream out(directory / name, std::ios::binary);
        out << text;
        CHECK(out.good());
        return (directory / name).string();
    }
    std::filesystem::path directory;
};

} // namespace

TEST_CASE(ecu_main_describe_checks_the_silkit_configuration_and_keeps_stdout_for_the_json)
{
    // vehicle_sil_launch check gives --describe the arguments of the participant's command: the
    // configuration file is read and checked, nothing connects, and stdout carries the JSON only
    // (SIL Kit writes its warning about a key it does not know to stdout).
    vehicle_sil::Simulation sim;
    node_only(sim.add_ecu("Engine", 10ms));
    const std::string expected = to_json(offered(sim.ecu("Engine").describe()));
    const ConfigurationFiles files;
    const std::string file = files.write("engine.silkit.yaml", "NotAKeyOfSilKit: 1\nMiddleware:\n  ConnectAttempts: 3\n");

    const std::vector<std::string> args{"--describe", "--silkit-config", file};
    const auto argv = argv_of(args);
    std::string out;
    std::string err;
    int code = -1;
    {
        FdToFile capturedErr(2, "stderr");
        FdToFile capturedOut(1, "stdout");
        code = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [](Ecu& ecu) { node_only(ecu); });
        std::cout.flush();
        out = capturedOut.text();
        err = capturedErr.text();
    }
    CHECK_EQ(code, 0);
    if (out != expected)
    {
        throw vehicle_sil::unit::Failure("stdout is not the JSON:\n" + out);
    }
    CHECK(contains(err, "NotAKeyOfSilKit")); // SIL Kit's warning

    // What the run would refuse is said now, with the option and the file, and exit code 3.
    const std::string missing = (files.directory / "none.silkit.yaml").string();
    const Result none = call({"--describe", "--silkit-config", missing});
    require(none.code == 3 && none.out.empty() && lines(none.err) == 1, "exit 3, one line", none);
    require(none.err == "error: Engine: --silkit-config \"" + missing + "\": there is no SIL Kit participant configuration file \"" +
                            missing + "\": give the path of a YAML or JSON file that exists (a relative path is taken from "
                            "the working directory of the process)\n",
            "the missing file", none);

    const std::string named = files.write("named.silkit.yaml", "ParticipantName: Motor\n");
    const Result other = call({"--describe", "--silkit-config", named});
    require(other.code == 3 && other.out.empty(), "exit 3", other);
    require(other.err.rfind("error: Engine: --silkit-config \"" + named + "\": the SIL Kit configuration of the participant "
                            "\"Engine\" sets ParticipantName to \"Motor\": ", 0) == 0 &&
                contains(other.err, "or set it to \"Engine\"\n"),
            "the other name", other);
    require(call({"--describe", "--silkit-config", named, "--name", "Motor"}).code == 0, "the same name passes",
            call({"--describe", "--silkit-config", named, "--name", "Motor"}));

    const std::string broken = files.write("broken.silkit.yaml", "Middleware:\n  ConnectAttempts: many\n");
    const Result refused = call({"--describe", "--silkit-config", broken});
    require(refused.code == 3 && refused.out.empty() && lines(refused.err) >= 1, "exit 3", refused);
    require(refused.err.rfind("error: Engine: --silkit-config \"" + broken + "\": SIL Kit does not accept the configuration: ", 0) == 0 &&
                contains(refused.err, "(correct the file, or a file it includes; SIL Kit's documentation of the participant "
                                      "configuration lists the keys and their values)\n"),
            "SIL Kit's refusal", refused);

    // A file that is not YAML: SIL Kit's refusal as well, with the place in the text.
    const std::string not_yaml = files.write("not-yaml.silkit.yaml", "Description: x\nLogging: [not, a, map\n");
    const Result unread = call({"--describe", "--silkit-config", not_yaml});
    require(unread.code == 3 && unread.out.empty(), "exit 3", unread);
    require(unread.err.rfind("error: Engine: --silkit-config \"" + not_yaml + "\": SIL Kit does not accept the configuration: ", 0) == 0 &&
                contains(unread.err, "(at line 3, column 1 of the configuration text) ") && contains(unread.err, "(correct the file, or a file it includes;"),
            "SIL Kit's refusal of a text that is not YAML", unread);

    // A member with nothing under it is fine, and nothing else is written to stderr (the YAML
    // library's own error handler would write a line there).
    const std::string empty_member = files.write("empty-member.silkit.yaml", "Experimental:\n  TimeSynchronization:\n    # AnimationFactor: 2\n");
    const Result accepted = call({"--describe", "--silkit-config", empty_member});
    require(accepted.code == 0 && accepted.err.empty(), "exit 0, nothing on stderr", accepted);

    // A URI in the file is not compared by --describe (it knows none); --registry-uri compares it,
    // before it connects (nothing listens at this URI: the error would be another one).
    const std::string elsewhere = files.write("uri.silkit.yaml", "Middleware:\n  RegistryUri: silkit://192.0.2.10:8500\n");
    require(call({"--describe", "--silkit-config", elsewhere}).code == 0, "--describe does not compare the URI",
            call({"--describe", "--silkit-config", elsewhere}));
    const Result uri = call({"--registry-uri", "silkit://127.0.0.1:9", "--silkit-config", elsewhere});
    require(uri.code == 3 && lines(uri.err) == 1, "exit 3, one line", uri);
    require(uri.err.rfind("error: Engine: --silkit-config \"" + elsewhere + "\": the SIL Kit configuration of the participant "
                          "\"Engine\" sets Middleware.RegistryUri to \"silkit://192.0.2.10:8500\", but the participant is told "
                          "to join \"silkit://127.0.0.1:9\": ", 0) == 0,
            "the other URI", uri);
    const std::string dynamic =
        files.write("dynamic.silkit.yaml", "Experimental:\n  TimeSynchronization:\n    DynamicSimulationStep: true\n");
    const Result steps = call({"--registry-uri", "silkit://127.0.0.1:9", "--silkit-config", dynamic});
    require(steps.code == 3 && contains(steps.err, "DynamicSimulationStep to true: "), "dynamic steps", steps);
}

TEST_CASE(ecu_main_gives_the_silkit_configuration_to_its_participant)
{
    // A file sink for SIL Kit's log, in a file that includes another one beside it: the
    // participant writes its log there (here it joins a registry without a controller, and gives up).
    vehicle_sil::Simulation registry(vehicle_sil::SilKitOptions{});
    const ConfigurationFiles files;
    const std::string log_name = (files.directory / "engine_log").generic_string();
    files.write("logging.silkit.yaml", "Logging:\n  Sinks:\n    - Type: File\n      Level: Debug\n      LogName: '" + log_name + "'\n");
    const std::string file = files.write("engine.silkit.yaml", "Includes:\n  Files: [logging.silkit.yaml]\nMiddleware:\n  ConnectAttempts: 2\n");
    const Result r = call_with({"--registry-uri", registry.registry_uri(), "--start-timeout-ms", "50", "--silkit-config", file},
                               [](Ecu& ecu) { node_only(ecu); });
    require(r.code == 3 && r.err.rfind("error: Engine: the simulation did not start: ", 0) == 0, "it joined and gave up", r);
    std::size_t logs = 0;
    for (const auto& entry : std::filesystem::directory_iterator(files.directory))
    {
        const std::string name = entry.path().filename().string();
        if (name.rfind("engine_log", 0) == 0)
        {
            ++logs;
            CHECK(entry.file_size() > 0);
        }
    }
    CHECK_EQ(logs, std::size_t{1});
}

TEST_CASE(ecu_main_describe_with_stderr_closed_keeps_stdout_for_the_json)
{
    // stderr closed: what the application writes to stdout or stderr goes nowhere (the null
    // device), not into stdout before the JSON.
    vehicle_sil::Simulation sim;
    node_only(sim.add_ecu("Engine", 10ms));
    const std::string expected = to_json(offered(sim.ecu("Engine").describe()));

    const std::vector<std::string> args{"--describe"};
    const auto argv = argv_of(args);
    std::string out;
    int code = -1;
    {
        FdToFile capturedOut(1, "stdout_no_stderr");
        std::cerr.flush();
        std::fflush(stderr);
        const int savedErr = dup_fd(2);
        CHECK(savedErr != -1);
        close_fd(2);
        code = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [](Ecu& ecu) {
            ecu.emplace<Noisy>(ecu);
            std::fprintf(stderr, "to stderr\n");
        });
        std::fflush(stdout);
        std::fflush(stderr);
        dup2_fd(savedErr, 2);
        close_fd(savedErr);
        std::clearerr(stderr);
        std::cerr.clear();
        out = capturedOut.text();
    }
    CHECK_EQ(code, 0);
    if (out != expected)
    {
        throw vehicle_sil::unit::Failure("stdout is not the JSON:\n" + out);
    }
}

TEST_CASE(ecu_main_reports_a_closed_stdout_with_exit_3)
{
    // On Windows this runs through the UCRT's checks of a closed descriptor, which ecu_main()
    // turns into errors on its thread instead of ending the process.
    const std::vector<std::string> args{"--describe"};
    const auto argv = argv_of(args);
    std::ostringstream err;
    std::cout.flush();
    std::fflush(stdout);
    const int saved = dup_fd(1);
    CHECK(saved != -1);
    close_fd(1);
    auto* oldErr = std::cerr.rdbuf(err.rdbuf());
    const int code = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions,
                                           [](Ecu& ecu) { node_only(ecu); });
    std::cerr.rdbuf(oldErr);
    std::fflush(stdout);
    dup2_fd(saved, 1);
    close_fd(saved);
    std::cout.clear();
    std::clearerr(stdout);
    CHECK_EQ(code, 3);
    CHECK(err.str() == "error: Engine: could not write the description to stdout (is it closed?)\n");
}

TEST_CASE(ecu_main_reports_other_set_up_failures_with_exit_3)
{
    // An exception that is not a std::exception.
    const Result thrown = call_with({"--local", "--run-for-ms", "10"}, [](Ecu&) { throw 42; });
    require(thrown.code == 3, "exit 3", thrown);
    require(thrown.err == "error: Engine: the set-up threw an exception that is not a std::exception\n", "the line", thrown);

    // A variable name that is reserved for a Peer's monitoring, found already by --describe.
    const Result reserved = call_with({"--describe"}, [](Ecu& ecu) {
        static int x = 0;
        ecu.output("peer.steps", &x);
    });
    require(reserved.code == 3 && reserved.out.empty(), "exit 3, no JSON", reserved);
    require(contains(reserved.err, "the variable name \"peer.steps\" starts with \"peer.\", which is reserved"),
            "names the variable and the rule", reserved);

    // An ECU name in the executable that is not UTF-8.
    const Result encoding = call_with({"--describe"}, [](Ecu&) {}, {.name = "\x83G", .step = 1ms});
    require(encoding.code == 3, "exit 3", encoding);
    require(contains(encoding.err, "EcuMainOptions::name is not ASCII or UTF-8 text (the bytes 83 47)"), "the bytes", encoding);
}

TEST_CASE(ecu_main_reports_a_registry_where_nothing_listens_with_exit_3)
{
    const Result r = call_with({"--registry-uri", "silkit://127.0.0.1:9"}, [](Ecu& ecu) { node_only(ecu); });
    require(r.code == 3, "exit 3", r);
    require(lines(r.err) == 1, "one line", r);
    require(r.err.rfind("error: Engine: cannot join the simulation at \"silkit://127.0.0.1:9\": ", 0) == 0, "the URI", r);
    require(contains(r.err, "and that no other participant there is named \"Engine\")\n"), "the causes", r);
}

TEST_CASE(ecu_main_start_timeout_and_start_failure)
{
    // A registry of this process and no controller: the start times out after
    // --start-timeout-ms, with the hint about the controller.
    vehicle_sil::Simulation registry(vehicle_sil::SilKitOptions{});
    const std::string uri = registry.registry_uri();
    const auto started = std::chrono::steady_clock::now();
    const Result timeout = call_with({"--registry-uri", uri, "--start-timeout-ms", "60", "--name", "Late"},
                                     [](Ecu& ecu) { node_only(ecu); });
    require(timeout.code == 3, "exit 3", timeout);
    require(std::chrono::steady_clock::now() - started < vehicle_sil::test::scaled_timeout(20s), "it waited about 60 ms (and the shutdown)", timeout);
    require(timeout.err.rfind("error: Late: the simulation did not start: ", 0) == 0, "the start", timeout);
    require(contains(timeout.err, "within 60 ms"), "the timeout given", timeout);
    require(contains(timeout.err, "To wait longer: --start-timeout-ms)\n"), "the hint", timeout);

    // A start that fails for another reason (a variable registered on the agent that clashes
    // with a network's monitoring output on SIL Kit): no hint about a controller.
    const Result clash = call_with({"--registry-uri", uri, "--name", "Clash"}, [](Ecu& ecu) {
        static double x = 0;
        static_cast<void>(ecu.j1939("CAN").add_node({.address = 0x10}));
        ecu.agent().input("j1939.CAN.bus_state", &x);
    });
    require(clash.code == 3, "exit 3", clash);
    require(clash.err.rfind("error: Clash: could not start: ", 0) == 0, "could not start", clash);
    require(!contains(clash.err, "controller"), "no hint about a controller", clash);
}

TEST_CASE(ecu_main_offers_its_variables_to_the_simulation_unless_no_control)
{
    // The other side: a controller with a hub on its participant, as vehicle_sil_launch has.
    const auto run_with = [](const std::string& name, const std::vector<std::string>& extra, vehicle_sil::control::Hub& hub) {
        vehicle_sil::Simulation registry(vehicle_sil::SilKitOptions{});
        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.registry_uri();
        c.required_participants = {name};
        c.stop_at = 100ms;
        c.time_control = vehicle_sil::TimeControlOptions{};
        vehicle_sil::SimulationController controller(std::move(c));
        vehicle_sil::control_silkit::HubTransport transport(hub, controller.runtime());
        std::string start_error;
        std::thread starter([&] {
            try
            {
                controller.start(vehicle_sil::test::scaled_timeout(60s));
            }
            catch (const std::exception& e)
            {
                start_error = e.what();
            }
        });
        std::vector<std::string> args{"--registry-uri", registry.registry_uri(), "--name", name};
        args.insert(args.end(), extra.begin(), extra.end());
        Probe probe;
        // Plenty of time for the hub's answer to the last word: the hub is there and answers, so
        // the ECU does not wait long, however busy the machine is.
        const Result r = call(args, probe, EcuMainOptions{.name = "Engine", .step = 10ms, .last_word_wait = 60s});
        starter.join();
        require(r.code == 0, "the ECU ran to the end of the simulation", r);
        require(start_error.empty(), "the controller started: " + start_error, r);
        require(probe.steps >= 10, "the ECU stepped", r);
        // The ECU waited for the hub's answer to its last word before it let its participant go:
        // the hub has ended the connection. (An ECU with --no-control says none: nothing to wait for.)
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(20s);
        while (std::chrono::steady_clock::now() < deadline)
        {
            const auto peers = hub.peers();
            if (peers.empty() || !peers.front().connected)
            {
                break;
            }
            std::this_thread::sleep_for(5ms);
        }
        return r;
    };
    {
        vehicle_sil::control::Hub hub;
        run_with("Offer", {}, hub);
        const auto peers = hub.peers();
        CHECK_EQ(peers.size(), std::size_t{1});
        CHECK(peers.at(0).participant == "Offer");
        CHECK(!peers.at(0).connected); // it said its last word when it ended
        CHECK(peers.at(0).schema.at(0).name == "ecu.connected"); // every ECU has it, first
        CHECK(peers.at(0).schema.at(1).name == "steps");
        const auto latest = hub.latest("Offer");
        CHECK(latest != nullptr);
        // The step is 10 ms, as is the sample period: the last sample before the stop at 100 ms.
        CHECK(latest->time >= SimTime{} + 90ms);
        CHECK(std::get<std::int64_t>(latest->values.at(1)) >= 10);
    }
    {
        vehicle_sil::control::Hub hub;
        run_with("Hidden", {"--no-control"}, hub);
        CHECK(hub.peers().empty());
    }
    // --no-control goes with every mode (a launcher passes a participant's arguments to
    // --describe too), and once.
    // --describe says whether the executable offers the variables: not with --no-control.
    const Result described = call({"--describe", "--no-control"});
    require(described.code == 0 && contains(described.out, "\"variables\"") && contains(described.out, "  \"control\": null,\n"),
            "--describe --no-control", described);
    const Result offering = call({"--describe"});
    require(offering.code == 0 &&
                contains(offering.out,
                         "  \"control\": {\n    \"transport\": \"silkit\",\n    \"wire_version\": 2,\n"
                         "    \"wire_revision\": 1,\n    \"sample_period_ns\": 10000000\n  },\n"),
            "--describe says that the variables are offered", offering);
    // Custom sample_period (positive and 0) is reflected in control.sample_period_ns.
    const auto with_period = [](vehicle_sil::SimDuration period) {
        return [period](Ecu& ecu) {
            ecu.set_agent_options({.sample_period = period});
            ecu.output("x", [] { return 0; });
        };
    };
    const Result custom = call_with({"--describe"}, with_period(5ms));
    require(custom.code == 0 && contains(custom.out, "    \"sample_period_ns\": 5000000\n  },\n"),
            "--describe reports custom sample_period_ns", custom);
    const Result zero = call_with({"--describe"}, with_period(0ms));
    require(zero.code == 0 && contains(zero.out, "    \"sample_period_ns\": 0\n  },\n"),
            "--describe reports 0 sample_period_ns", zero);
    const Result local = call({"--local", "--run-for-ms", "20", "--no-control"});
    require(local.code == 0, "--local --no-control", local);
    const Result twice = call({"--describe", "--no-control", "--no-control"});
    require(twice.code == 4 && contains(twice.err, "\"--no-control\" is given twice"), "--no-control twice", twice);
    const Result help = call({"--help"});
    require(contains(help.out, "[--no-control]") && contains(help.out, "  --no-control            with --registry-uri: do not offer"),
            "the usage has --no-control", help);
}

TEST_CASE(ecu_main_describe_reports_availability_capability_without_initial_state)
{
    double lever = 0.0;
    double plain = 0.0;
    const Result avail = call_with({"--describe"}, [&lever, &plain](Ecu& ecu) {
        ecu.input("aux.lever", &lever, {.availability = vehicle_sil::control::Availability::Unknown});
        ecu.output("aux.plain", &plain);
    });
    require(avail.code == 0, "avail --describe", avail);
    require(contains(avail.out, "\"name\": \"aux.lever\"") &&
                contains(avail.out, "\"builtin\": false,\n      \"reports_availability\": true\n") &&
                !contains(avail.out, "\"unknown\"") && !contains(avail.out, "\"availability\""),
            "aux.lever reports availability statically", avail);
    const auto plain_at = avail.out.find("\"name\": \"aux.plain\"");
    const auto bus_at = avail.out.find("  ],\n  \"control\":");
    require(plain_at != std::string::npos && bus_at != std::string::npos &&
                avail.out.substr(plain_at, bus_at - plain_at).find("reports_availability") == std::string::npos,
            "aux.plain omits reports_availability", avail);
}

TEST_CASE(ecu_main_map_network_renames_the_networks_of_the_run)
{
    vehicle_sil::Simulation registry(vehicle_sil::SilKitOptions{});
    const std::string uri = registry.registry_uri();
    const auto two_networks = [](Ecu& ecu) {
        static_cast<void>(ecu.j1939("CAN").add_node({.address = 0x10}));
        static_cast<void>(ecu.lin_slave("BODY_LIN"));
    };
    // The set-up passes with the names of the ECU's networks after the '=' (also a name that
    // has '=' in it after the first one, and a name that stays): the ECU joins, and nobody starts
    // the simulation.
    for (const auto& maps : std::vector<std::vector<std::string>>{
             {"--map-network", "VehicleCAN=CAN"},
             {"--map-network", "VehicleCAN=CAN", "--map-network", "BodyLIN=BODY_LIN"},
             {"--map-network", "CAN=CAN"}})
    {
        std::vector<std::string> args{"--registry-uri", uri, "--start-timeout-ms", "50"};
        args.insert(args.end(), maps.begin(), maps.end());
        const Result r = call_with(args, two_networks);
        require(r.code == 3 && r.err.rfind("error: Engine: the simulation did not start: ", 0) == 0, "it joined and gave up", r);
    }
    {
        const Result r = call_with({"--registry-uri", uri, "--start-timeout-ms", "50", "--map-network", "Vehicle=CAN=A=B"},
                                   [](Ecu& ecu) { ecu.j1939("CAN=A=B"); });
        require(r.code == 3 && r.err.rfind("error: Engine: the simulation did not start: ", 0) == 0,
                "split at the first '='", r);
    }
    // A name after the '=' that the ECU does not have: a mistake of the command line that only
    // the set-up shows. Exit code 3, with the ECU's networks.
    const Result unused = call_with({"--registry-uri", uri, "--map-network", "VehicleCAN=CAM", "--map-network", "BodyLIN=BODY_LIN"},
                                    two_networks);
    require(unused.code == 3 && lines(unused.err) == 1, "exit 3, one line", unused);
    require(unused.err ==
                "error: Engine: --map-network VehicleCAN=CAM: the ECU has no network 'CAM' (its networks: 'CAN' (j1939), "
                "'BODY_LIN' (lin_slave)): after the '=' goes the name that the ECU's code gives the network; correct it, or "
                "leave this --map-network out\n",
            "the name the ECU does not have", unused);
    const Result none = call_with({"--registry-uri", uri, "--map-network", "VehicleCAN=CAN"}, [](Ecu&) {});
    require(none.code == 3 && contains(none.err, "the ECU has no network 'CAN' (its networks: none): "), "an ECU without networks", none);
    // The other name reaches the ECU's participant: its monitoring outputs are named with it, so
    // a variable registered on the agent with that name clashes (and with the code's name it
    // does not; input() and the like refuse any name under "j1939.").
    static double x = 0.0;
    const auto with_variable = [](const char* name) {
        return [name](Ecu& ecu) {
            static_cast<void>(ecu.j1939("CAN").add_node({.address = 0x10}));
            ecu.agent().input(name, &x);
        };
    };
    const Result clash = call_with({"--registry-uri", uri, "--start-timeout-ms", "50", "--map-network", "VehicleCAN=CAN"},
                                   with_variable("j1939.VehicleCAN.bus_state"));
    require(clash.code == 3 &&
                contains(clash.err, "the ECU declares a variable 'j1939.VehicleCAN.bus_state', the name of a monitoring "
                                    "output of the peer") &&
                contains(clash.err, "the monitoring outputs of the network \"CAN\" have its name in the simulation, "
                                    "\"VehicleCAN\" (network_names, --map-network)"),
            "the monitoring outputs have the simulation's name", clash);
    const Result free = call_with({"--registry-uri", uri, "--start-timeout-ms", "50", "--map-network", "VehicleCAN=CAN"},
                                  with_variable("j1939.CAN.bus_state"));
    require(free.code == 3 && free.err.rfind("error: Engine: the simulation did not start: ", 0) == 0,
            "the code's name is free", free);
    // Two networks of the ECU that would be one in the simulation: the set-up fails.
    const Result one_bus = call_with({"--registry-uri", uri, "--map-network", "BODY_LIN=CAN"}, two_networks);
    require(one_bus.code == 3 && contains(one_bus.err, "so two networks of the ECU would be one bus"), "one bus", one_bus);
}

namespace {

/// A NAME for the tests of --j1939-node (the example Manufacturer Code).
vehicle_sil::j1939::Name named(std::uint32_t identity_number, bool arbitrary_address_capable = false)
{
    return vehicle_sil::j1939::Name{}
        .set_identity_number(identity_number)
        .set_manufacturer_code(0x7F0)
        .set_arbitrary_address_capable(arbitrary_address_capable);
}

} // namespace

TEST_CASE(ecu_main_j1939_node_changes_the_nodes_of_the_run)
{
    vehicle_sil::Simulation registry(vehicle_sil::SilKitOptions{});
    const std::string uri = registry.registry_uri();
    // The ECU has one node, at 0x10 on its network CAN; the set-up records what add_node() made.
    struct Made
    {
        vehicle_sil::j1939::Address coded = 0;
        vehicle_sil::j1939::Address requested = 0;
        std::uint32_t identity_number = 0;
    };
    Made made;
    const auto one_node = [&made](Ecu& ecu) {
        const auto& node = ecu.j1939("CAN").add_node({.address = 0x10, .name = named(1)});
        made = {node.coded_address(), node.requested_address(), node.name()->identity_number()};
    };
    // The set-up passes: the node has the other values, and the ECU joins (nobody starts the
    // simulation).
    struct Passing
    {
        std::vector<std::string> args;
        vehicle_sil::j1939::Address address;
        std::uint32_t identity_number;
    };
    for (const auto& p : std::vector<Passing>{
             {{"--j1939-node", "CAN=address:0x11"}, 0x11, 1},
             {{"--j1939-node", "CAN=from:0x10,address:0x11,identity_number:2"}, 0x11, 2},
             {{"--j1939-node", "CAN=from:16,identity_number:3"}, 0x10, 3},
             // The simulation's name of a renamed network.
             {{"--map-network", "VehicleCAN=CAN", "--j1939-node", "VehicleCAN=address:0x12"}, 0x12, 1}})
    {
        std::vector<std::string> args{"--registry-uri", uri, "--start-timeout-ms", "50"};
        args.insert(args.end(), p.args.begin(), p.args.end());
        made = {};
        const Result r = call_with(args, one_node);
        require(r.code == 3 && r.err.rfind("error: Engine: the simulation did not start: ", 0) == 0, "it joined and gave up", r);
        require(made.coded == 0x10 && made.requested == p.address && made.identity_number == p.identity_number,
                "the node took the values of " + p.args.back(), r);
    }
    {
        // The lines are for the ECU under its participant name (--name).
        made = {};
        const Result r = call_with({"--registry-uri", uri, "--start-timeout-ms", "50", "--name", "Engine2", "--j1939-node",
                                    "CAN=address:0x11,identity_number:2"},
                                   one_node);
        require(r.code == 3 && r.err.rfind("error: Engine2: the simulation did not start: ", 0) == 0,
                "Engine2 joined and gave up", r);
        require(made.requested == 0x11 && made.identity_number == 2, "the node of Engine2 took the values", r);
    }

    // A --j1939-node that no node takes: a mistake of the command line that only the set-up
    // shows. Exit code 3, one line, before the ECU joins.
    const auto refused = [&uri](const std::vector<std::string>& extra, const std::function<void(Ecu&)>& set_up,
                                const std::string& error) {
        std::vector<std::string> args{"--registry-uri", uri, "--start-timeout-ms", "50"};
        args.insert(args.end(), extra.begin(), extra.end());
        const Result r = call_with(args, set_up);
        require(r.code == 3 && r.err == "error: Engine: " + error + "\n", "exit 3 and the line " + error, r);
    };
    refused({"--j1939-node", "CAN=from:0x20,address:0x01"}, one_node,
            "--j1939-node CAN=from:0x20,address:0x01: the ECU has no node that its code puts at 0x20 on 'CAN' (its nodes "
            "there: 0x10; nodes that it adds after it starts cannot be changed): after from: goes the address in the "
            "ECU's code, not the new one; correct it, or leave this --j1939-node out");
    refused({"--j1939-node", "CAN=address:0x01"}, [](Ecu& ecu) { static_cast<void>(ecu.j1939("CAN")); },
            "--j1939-node CAN=address:0x01: the ECU has no node on 'CAN' (nodes that it adds after it starts cannot be "
            "changed): leave this --j1939-node out");
    refused({"--j1939-node", "VehicleCAN=address:0x01"}, one_node,
            "--j1939-node VehicleCAN=address:0x01: the ECU has no J1939 network 'VehicleCAN' (its J1939 networks: 'CAN'): "
            "write the simulation's name of one of them; if the simulation calls 'CAN' 'VehicleCAN', give --map-network "
            "VehicleCAN=CAN too");
    // The code's name of a renamed network: no --map-network to suggest.
    refused({"--map-network", "VehicleCAN=CAN", "--j1939-node", "CAN=address:0x01"}, one_node,
            "--j1939-node CAN=address:0x01: the ECU has no J1939 network 'CAN' (its J1939 networks: 'VehicleCAN' (CAN in "
            "its code)): write the simulation's name of one of them");
    // A raw CAN network of that name is not a J1939 network.
    refused({"--j1939-node", "CAN=address:0x01"}, [](Ecu& ecu) { static_cast<void>(ecu.can("CAN")); },
            "--j1939-node CAN=address:0x01: the ECU has no J1939 network: leave this --j1939-node out");
    // What add_node() refuses fails the set-up with its own message.
    refused({"--j1939-node", "CAN=address:0x11"},
            [](Ecu& ecu) {
                auto& network = ecu.j1939("CAN");
                static_cast<void>(network.add_node({.address = 0x10, .name = named(1)}));
                static_cast<void>(network.add_node({.address = 0x20, .name = named(2)}));
            },
            "vehicle_sil::j1939::Network: the node override address:0x11 has no from, so it is for the only node, and a "
            "second node was added (at 0x20 in the code; the first is at 0x10): give it a from (with ecu_main: "
            "--j1939-node <network>=from:<address in the code>,...)");
    refused({"--j1939-node", "CAN=from:254,address:0x11"},
            [](Ecu& ecu) {
                auto& network = ecu.j1939("CAN");
                static_cast<void>(network.add_node({.address = vehicle_sil::j1939::kNullAddress, .name = named(1, true)}));
                static_cast<void>(network.add_node({.address = vehicle_sil::j1939::kNullAddress, .name = named(2, true)}));
            },
            "vehicle_sil::j1939::Network: the node override from:254,address:0x11 cannot pick a node: the code adds two "
            "nodes at any (254), and from tells nodes apart by that address; remove the override, and give the nodes "
            "addresses of their own in the code");
    refused({"--j1939-node", "CAN=identity_number:2"},
            [](Ecu& ecu) { static_cast<void>(ecu.j1939("CAN").add_node({.address = 0x10})); },
            "vehicle_sil::j1939::Network: the node override identity_number:2 sets a NAME field, but the node at 0x10 in "
            "the code has no NAME (it does not claim its address): remove identity_number; for this node only address can "
            "be changed");
    refused({"--j1939-node", "CAN=address:254"}, one_node,
            "vehicle_sil::j1939::Network: the node override address:254 asks for any free address (254), but the NAME of "
            "the node at 0x10 in the code is not arbitrary address capable: give an address of 0..253");
}

TEST_CASE(ecu_main_j1939_node_leaves_a_node_added_in_a_step_as_its_code_has_it)
{
    // A controller runs the simulation for a few steps; the ECU adds a second node in its first
    // step. The entry without from is for the network's only node at the set-up; the node added
    // later keeps its code's values, and the run goes on.
    vehicle_sil::Simulation registry(vehicle_sil::SilKitOptions{});
    vehicle_sil::SimulationControllerOptions c;
    c.registry_uri = registry.registry_uri();
    c.required_participants = {"Engine"};
    c.stop_at = 50ms;
    c.time_control = vehicle_sil::TimeControlOptions{};
    vehicle_sil::SimulationController controller(std::move(c));
    std::string start_error;
    std::thread starter([&] {
        try
        {
            controller.start(vehicle_sil::test::scaled_timeout(60s));
        }
        catch (const std::exception& e)
        {
            start_error = e.what();
        }
    });
    vehicle_sil::j1939::Address first = 0;
    vehicle_sil::j1939::Address second = 0;
    int steps = 0;
    const Result r = call_with({"--registry-uri", registry.registry_uri(), "--j1939-node", "CAN=address:0x11"}, [&](Ecu& ecu) {
        auto& network = ecu.j1939("CAN");
        const auto& node = network.add_node({.address = 0x10, .name = named(1)});
        ecu.on_step([&network, &node, &first, &second, &steps](SimTime) {
            if (steps++ == 0)
            {
                second = network.add_node({.address = 0x20, .name = named(2)}).requested_address();
            }
            first = node.requested_address();
        });
    });
    starter.join();
    require(r.code == 0, "the ECU ran to the end of the simulation", r);
    require(start_error.empty(), "the controller started: " + start_error, r);
    require(steps > 1 && first == 0x11 && second == 0x20, "the first node took the entry, the second kept 0x20", r);
}

TEST_CASE(ecu_main_map_network_refuses_a_silkit_configuration_that_names_a_network)
{
    // SIL Kit would put the controller on the configuration's network: said before anything
    // connects (nothing listens at this URI), with the option and the file.
    const ConfigurationFiles files;
    const std::string file =
        files.write("engine.silkit.yaml", "CanControllers:\n  - Name: CAN\n    Network: PowertrainCAN\n");
    const std::string nowhere = "silkit://127.0.0.1:9";
    const Result both = call({"--registry-uri", nowhere, "--silkit-config", file, "--map-network", "VehicleCAN=CAN"});
    require(both.code == 3 && lines(both.err) == 1, "exit 3, one line", both);
    require(both.err == "error: Engine: --silkit-config \"" + file +
                            "\": the configuration puts a controller on a network itself (CanControllers[0] (Name \"CAN\"): "
                            "Network \"PowertrainCAN\"), and --map-network renames networks: SIL Kit would use the "
                            "configuration's network, whatever --map-network says. Remove Network from the controllers of "
                            "the configuration, or leave --map-network out and name the networks there\n",
            "the configuration's network", both);
    // Without --map-network (or with one that changes nothing), the configuration is as before:
    // the failure is the registry's.
    for (const auto& args : std::vector<std::vector<std::string>>{
             {"--registry-uri", nowhere, "--silkit-config", file},
             {"--registry-uri", nowhere, "--silkit-config", file, "--map-network", "CAN=CAN"}})
    {
        const Result r = call(args);
        require(r.code == 3 && r.err.rfind("error: Engine: cannot join the simulation at ", 0) == 0, "the registry's failure", r);
    }
    // A controller without a Network is no obstacle.
    const std::string unnamed = files.write("unnamed.silkit.yaml", "CanControllers:\n  - Name: CAN\n");
    const Result fine = call({"--registry-uri", nowhere, "--silkit-config", unnamed, "--map-network", "VehicleCAN=CAN"});
    require(fine.code == 3 && fine.err.rfind("error: Engine: cannot join the simulation at ", 0) == 0, "no Network, no refusal", fine);
}

TEST_CASE(ecu_main_local_runs_tx_completion_driven_ecu)
{
    namespace can = vehicle_sil::can;
    namespace eth = vehicle_sil::eth;

    std::vector<can::TransmitEvent> canEvents;
    std::vector<eth::TransmitEvent> ethEvents;
    can::RawChannelStatistics finalCanStats{};
    eth::ChannelStatistics finalEthStats{};

    const Result r = call_with({"--local", "--run-for-ms", "50"}, [&](Ecu& ecu) {
        auto& raw = ecu.can("CAN", can::RawChannelOptions{.send_capacity = 4, .port_transmit_queue_capacity = 2});
        auto& ethCh = ecu.ethernet("ETH", eth::ChannelOptions{.send_capacity = 4, .port_transmit_queue_capacity = 2});
        CHECK(raw.transmit_capabilities() == can::TransmitCapabilities::Correlated);
        CHECK(ethCh.transmit_capabilities() == eth::TransmitCapabilities::Correlated);

        auto inStep = std::make_shared<bool>(false);
        raw.on_transmit([&canEvents, inStep](const can::TransmitEvent& ev) {
            CHECK(!*inStep);
            canEvents.push_back(ev);
        });
        ethCh.on_transmit([&ethEvents, inStep](const eth::TransmitEvent& ev) {
            CHECK(!*inStep);
            ethEvents.push_back(ev);
        });
        ecu.on_step([&raw, &ethCh, &finalCanStats, &finalEthStats, inStep](SimTime now) {
            *inStep = true;
            std::array<std::uint8_t, 60> ethBytes{};
            ethBytes.fill(0x5A);
            if (now == SimTime{})
            {
                // 3 sends with port_transmit_queue_capacity = 2 -> tokens 0, 1 Completed; token 2 Failed.
                const can::Frame frame{0x123, can::IdFormat::Standard, 2, {0xAA, 0xBB}};
                for (std::uint64_t tok = 0; tok < 3; ++tok)
                {
                    CHECK(raw.send(frame, tok) == can::RawSendStatus::Ok);
                    CHECK(ethCh.send(ethBytes, tok) == eth::SendStatus::Ok);
                }
            }
            else if (now == SimTime{} + 10ms)
            {
                const can::Frame frame{0x123, can::IdFormat::Standard, 2, {0xCC, 0xDD}};
                CHECK(raw.send(frame, 0) == can::RawSendStatus::Ok);
                CHECK(ethCh.send(ethBytes, 0) == eth::SendStatus::Ok);
            }
            finalCanStats = raw.statistics();
            finalEthStats = ethCh.statistics();
            *inStep = false;
        });
    });

    require(r.code == 0, "ecu_main --local succeeded", r);
    require(r.out.empty() && r.err.empty(), "no output on stdout/stderr", r);

    const std::vector<can::TransmitEvent> expectedCan{
        {can::TransmitEvent::Kind::Completed, 0, 0x123, SimTime{}, SimTime{}},
        {can::TransmitEvent::Kind::Completed, 1, 0x123, SimTime{}, SimTime{}},
        {can::TransmitEvent::Kind::Failed, 2, 0x123, SimTime{}, SimTime{}},
        {can::TransmitEvent::Kind::Completed, 0, 0x123, SimTime{} + 10ms, SimTime{} + 10ms},
    };
    const std::vector<eth::TransmitEvent> expectedEth{
        {eth::TransmitEvent::Kind::Completed, 0, SimTime{}, SimTime{}},
        {eth::TransmitEvent::Kind::Completed, 1, SimTime{}, SimTime{}},
        {eth::TransmitEvent::Kind::Failed, 2, SimTime{}, SimTime{}},
        {eth::TransmitEvent::Kind::Completed, 0, SimTime{} + 10ms, SimTime{} + 10ms},
    };
    CHECK(canEvents == expectedCan);
    CHECK(ethEvents == expectedEth);
    CHECK_EQ(finalCanStats.frames_sent, 3u);
    CHECK_EQ(finalCanStats.frames_dropped, 1u);
    CHECK_EQ(finalCanStats.outstanding, 0u);
    CHECK_EQ(finalEthStats.frames_sent, 3u);
    CHECK_EQ(finalEthStats.frames_dropped, 1u);
    CHECK_EQ(finalEthStats.outstanding, 0u);
}

TEST_CASE(ecu_main_autonomous_batch_start_cli_validation_and_silkit_run)
{
    // Usage mentions --autonomous-batch-start.
    {
        const Result help = call({"--help"});
        require(help.code == 0, "help exit 0", help);
        require(contains(help.out, "[--autonomous-batch-start]\n") &&
                    contains(help.out, "  --autonomous-batch-start  with --registry-uri:"),
                "usage documents --autonomous-batch-start", help);
    }

    // Bad combinations fail with exit code 4 (never treated as startup success).
    for (const auto& [args, expected] : std::vector<std::pair<std::vector<std::string>, std::string>>{
             {{"--describe", "--autonomous-batch-start"},
              "--autonomous-batch-start is for --registry-uri: --describe runs nothing; leave --autonomous-batch-start out"},
             {{"--local", "--run-for-ms", "10", "--autonomous-batch-start"},
              "--autonomous-batch-start is for --registry-uri: --local runs the ECU alone on local virtual buses, "
              "without SIL Kit; leave --autonomous-batch-start out"},
             {{"--registry-uri", "silkit://localhost:8500", "--autonomous-batch-start", "--autonomous-batch-start"},
              "\"--autonomous-batch-start\" is given twice; give it once"},
             {{"--registry-uri", "silkit://localhost:8500", "--autonomous-batch-start=1"},
              "unknown argument \"--autonomous-batch-start=1\" (see the usage below)"},
         })
    {
        Probe probe;
        const Result r = call(args, probe);
        require(r.code == 4, "exit 4 for " + expected, r);
        require(first_line(r.err) == "error: Engine: " + expected, "error line for " + expected, r);
        CHECK_EQ(probe.made, 0);
    }

    // SilKitOptions rejects autonomous_batch_start with controller = true.
    CHECK(vehicle_sil::unit::throws<std::invalid_argument>([] {
        vehicle_sil::Simulation sim(vehicle_sil::SilKitOptions{.controller = true, .autonomous_batch_start = true});
    }));

    const auto wait_for_cond = [](const auto& pred) {
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
        while (!pred() && std::chrono::steady_clock::now() < deadline)
        {
            std::this_thread::sleep_for(5ms);
        }
        return pred();
    };

    // End-to-end ecu_main --registry-uri --autonomous-batch-start with SimulationController::autonomous_participants:
    // 1. Normal controller.stop() stops ECU via owner thread with exit code 0 (zero OS signals).
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Engine"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = true;
        vehicle_sil::SimulationController controller(c);

        std::atomic<std::int64_t> first_ms{-1};
        std::atomic<int> steps{0};
        std::atomic<int> exit_code{-1};
        std::thread ecu_thread([&] {
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--autonomous-batch-start", "--no-control"};
            const auto argv = argv_of(args);
            exit_code.store(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime now) {
                    std::int64_t expected = -1;
                    first_ms.compare_exchange_strong(
                        expected, std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
                    ++steps;
                });
            }));
        });

        controller.start(scaled_timeout(60s));
        const auto p0 = controller.wait_until_paused(scaled_timeout(30s));
        const bool sawStep0 = wait_for_cond([&] { return steps.load() >= 1; });
        controller.run_until(SimTime{} + 50ms);
        const auto p50 = controller.wait_until_paused(scaled_timeout(30s));
        const bool sawStep50 = wait_for_cond([&] { return steps.load() >= 6; });

        controller.stop("test done");
        ecu_thread.join();
        CHECK(p0 == std::optional(SimTime{}));
        CHECK(sawStep0);
        CHECK_EQ(first_ms.load(), 0);
        CHECK(p50 == std::optional(SimTime{} + 50ms));
        CHECK(sawStep50);
        CHECK_EQ(steps.load(), 6); // 0, 10, 20, 30, 40, 50 ms
        CHECK_EQ(exit_code.load(), 0);
    }

    // 2. Voluntary peer.request_stop() while Controller is Running fails the ECU (exit 1, never 0).
    // Trigger request_stop() inside on_step() on the ECU's own execution context instead of leaking
    // a raw Peer* across threads (which would race with ~Simulation() once watch returns).
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Engine"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = true;
        vehicle_sil::SimulationController controller(c);

        std::atomic<bool> self_stopped{false};
        std::atomic<int> exit_code{-1};
        std::thread ecu_thread([&] {
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--autonomous-batch-start", "--no-control"};
            const auto argv = argv_of(args);
            exit_code.store(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                auto& peer = dynamic_cast<vehicle_sil::Peer&>(ecu);
                ecu.on_step([&self_stopped, &peer](SimTime now) {
                    if (now >= SimTime{} + 10ms && !self_stopped.exchange(true))
                    {
                        peer.request_stop("voluntary self-stop");
                    }
                });
            }));
        });

        controller.start(scaled_timeout(60s));
        const auto p0 = controller.wait_until_paused(scaled_timeout(30s));
        controller.run_until(SimTime{} + 20ms);
        ecu_thread.join();
        controller.stop("cleanup");
        CHECK(p0 == std::optional(SimTime{}));
        CHECK(self_stopped.load());
        CHECK_EQ(exit_code.load(), 1);
    }

    // 3. controller.abort() while Running ends a healthy ECU via SIL Kit's native AbortSimulation path
    //    (exits 0 like Coordinated so the launcher does not falsely blame a healthy peer, and does not hang).
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Engine"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = true;
        vehicle_sil::SimulationController controller(c);

        std::atomic<int> exit_code{-1};
        std::thread ecu_thread([&] {
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--autonomous-batch-start", "--no-control"};
            const auto argv = argv_of(args);
            exit_code.store(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([](SimTime) {});
            }));
        });

        controller.start(scaled_timeout(60s));
        const auto p0 = controller.wait_until_paused(scaled_timeout(30s));
        controller.abort();
        ecu_thread.join();
        CHECK(p0 == std::optional(SimTime{}));
        CHECK_EQ(exit_code.load(), 0);
    }

    // 4. SimulationController entering Error while Running fails the ECU (exit 1, does not hang).
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::ParticipantRuntimeOptions c;
        c.participant_name = "SimulationController";
        c.registry_uri = registry.uri;
        c.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        c.virtual_time = vehicle_sil::VirtualTimeOptions{.step = 10ms};
        vehicle_sil::ParticipantRuntime fake_controller(c);
        fake_controller.set_step_handler([](SimTime, vehicle_sil::SimDuration) {});

        std::atomic<int> exit_code{-1};
        std::atomic<bool> stepped{false};
        std::thread ecu_thread([&] {
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--autonomous-batch-start", "--no-control"};
            const auto argv = argv_of(args);
            exit_code.store(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime) { stepped.store(true, std::memory_order_release); });
            }));
        });

        // Match SimulationController::start()'s pre-start wait so fake_controller does not
        // advance past 0 ms before Engine finishes service discovery and subscription setup.
        const bool engine_ready = fake_controller.wait_for_peer(
            "Engine",
            [](const vehicle_sil::PeerStatus& status) {
                return status.state == SilKit::Services::Orchestration::ParticipantState::CommunicationInitialized;
            },
            scaled_timeout(60s));
        fake_controller.start(scaled_timeout(60s));
        const bool didStep = wait_for_cond([&] { return stepped.load(std::memory_order_acquire); });
        fake_controller.report_failure("simulated controller crash");
        ecu_thread.join();
        fake_controller.stop("cleanup");
        CHECK(engine_ready);
        CHECK(didStep);
        CHECK_EQ(exit_code.load(), 1);
    }
}

namespace {

std::string write_wire_bytes(const ConfigurationFiles& files, const std::string& filename,
                             const vehicle_sil::control::wire::Bytes& bytes)
{
    const std::filesystem::path path = files.directory / filename;
    std::ofstream out(path, std::ios::binary);
    out.write(reinterpret_cast<const char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
    CHECK(out.good());
    return path.string();
}

std::string write_initial_command(const ConfigurationFiles& files, const std::string& filename,
                                  const vehicle_sil::control::wire::CommandMessage& msg)
{
    vehicle_sil::control::wire::Bytes bytes;
    CHECK(vehicle_sil::control::wire::encode_command(msg, bytes));
    return write_wire_bytes(files, filename, bytes);
}

std::string write_initial_writes(const ConfigurationFiles& files, const std::string& filename,
                                 std::vector<vehicle_sil::control::Write> writes)
{
    vehicle_sil::control::wire::CommandMessage msg;
    msg.session = 0;
    msg.command.seq = 0;
    msg.command.at = std::nullopt;
    msg.command.late = vehicle_sil::control::LatePolicy::Reject;
    msg.command.writes = std::move(writes);
    return write_initial_command(files, filename, msg);
}

} // namespace

TEST_CASE(ecu_main_initial_inputs_cli_and_file_validation)
{
    // Usage documents --initial-inputs.
    {
        const Result help = call({"--help"});
        require(help.code == 0, "help exit 0", help);
        require(contains(help.out, "[--initial-inputs <path>]\n") &&
                    contains(help.out, "  --initial-inputs <path> with --registry-uri (without --no-control):"),
                "usage documents --initial-inputs", help);
    }

    // --describe omits "initial-inputs" when the application attaches its own control transport.
    {
        const Result custom_transport = call_with({"--describe"}, [](Ecu& ecu) {
            auto lease = std::make_shared<vehicle_sil::control::TransportLease>(ecu.agent());
            ecu.on_step([lease](SimTime) {});
        });
        require(custom_transport.code == 0 && contains(custom_transport.out, "  \"control\": null,\n") &&
                    !contains(custom_transport.out, "\"initial-inputs\""),
                "the features with custom transport omit initial-inputs", custom_transport);
    }

    // Invalid CLI combinations exit with 4 before calling set_up().
    for (const auto& [args, expected] : std::vector<std::pair<std::vector<std::string>, std::string>>{
             {{"--registry-uri", "silkit://localhost:8500", "--initial-inputs"},
              "--initial-inputs needs the path of an initial-inputs file after it (e.g. --initial-inputs initial.bin)"},
             {{"--initial-inputs", "--registry-uri", "silkit://localhost:8500"},
              "--initial-inputs needs the path of an initial-inputs file after it (e.g. --initial-inputs initial.bin), "
              "not the option \"--registry-uri\""},
             {{"--registry-uri", "silkit://localhost:8500", "--initial-inputs", ""},
              "--initial-inputs needs a path that is not empty (e.g. --initial-inputs initial.bin)"},
             {{"--registry-uri", "silkit://localhost:8500", "--initial-inputs", "a.bin", "--initial-inputs", "b.bin"},
              "\"--initial-inputs\" is given twice; give it once"},
             {{"--registry-uri", "silkit://localhost:8500", "--initial-inputs=a.bin"},
              "unknown argument \"--initial-inputs=a.bin\" (write the value after a space: --initial-inputs a.bin)"},
             {{"--describe", "--initial-inputs", "a.bin"},
              "--initial-inputs is for --registry-uri: --describe runs nothing; leave --initial-inputs out"},
             {{"--local", "--run-for-ms", "10", "--initial-inputs", "a.bin"},
              "--initial-inputs is for --registry-uri: --local runs the ECU alone on local virtual buses, without SIL Kit; "
              "leave --initial-inputs out"},
             {{"--registry-uri", "silkit://localhost:8500", "--no-control", "--initial-inputs", "a.bin"},
              "--initial-inputs cannot be used with --no-control: standard control must be enabled; leave one of them out"},
         })
    {
        Probe probe;
        const Result r = call(args, probe);
        require(r.code == 4, "exit 4 for " + expected, r);
        require(first_line(r.err) == "error: Engine: " + expected, "error line for " + expected, r);
        CHECK_EQ(probe.made, 0);
    }

    // Missing/unreadable/directory/corrupt/oversized/bad-header files and custom transport exit with 3,
    // without publishing standard Agent Hello or running any step.
    const ConfigurationFiles files;
    const std::string valid_file = write_initial_writes(files, "valid.bin", {{"in.a", true}});

    vehicle_sil::control::wire::Bytes valid_bytes;
    {
        vehicle_sil::control::wire::CommandMessage msg;
        msg.command.writes = {{"in.a", true}};
        CHECK(vehicle_sil::control::wire::encode_command(msg, valid_bytes));
    }
    vehicle_sil::control::wire::Bytes truncated = valid_bytes;
    truncated.resize(truncated.size() - 2);
    vehicle_sil::control::wire::Bytes trailing = valid_bytes;
    trailing.push_back(0x00);
    vehicle_sil::control::wire::Bytes rev2_standalone = valid_bytes;
    rev2_standalone[7] = static_cast<std::uint8_t>(vehicle_sil::control::wire::kRevision + 1);
    vehicle_sil::control::wire::Bytes rev2_true_then_false;
    vehicle_sil::control::wire::Bytes rev2_false_then_true;
    {
        vehicle_sil::control::wire::CommandMessage conn_true;
        conn_true.command.writes = {{"ecu.connected", true}};
        vehicle_sil::control::wire::CommandMessage conn_false;
        conn_false.command.writes = {{"ecu.connected", false}};
        vehicle_sil::control::wire::Bytes true_bytes;
        vehicle_sil::control::wire::Bytes false_bytes;
        CHECK(vehicle_sil::control::wire::encode_command(conn_true, true_bytes));
        CHECK(vehicle_sil::control::wire::encode_command(conn_false, false_bytes));
        rev2_true_then_false = true_bytes;
        rev2_true_then_false[7] = static_cast<std::uint8_t>(vehicle_sil::control::wire::kRevision + 1);
        rev2_true_then_false.insert(rev2_true_then_false.end(), false_bytes.begin(), false_bytes.end());
        rev2_false_then_true = false_bytes;
        rev2_false_then_true[7] = static_cast<std::uint8_t>(vehicle_sil::control::wire::kRevision + 1);
        rev2_false_then_true.insert(rev2_false_then_true.end(), true_bytes.begin(), true_bytes.end());
    }
    vehicle_sil::control::wire::Bytes wrong_kind;
    vehicle_sil::control::wire::encode_session(vehicle_sil::control::wire::Kind::Ready, 0, wrong_kind);
    vehicle_sil::control::wire::Bytes oversized(vehicle_sil::control::wire::kMaxMessageBytes + 1, 0x55);

    vehicle_sil::control::wire::CommandMessage bad_session;
    bad_session.session = 1;
    bad_session.command.writes = {{"in.a", true}};
    vehicle_sil::control::wire::CommandMessage bad_seq;
    bad_seq.command.seq = 1;
    bad_seq.command.writes = {{"in.a", true}};
    vehicle_sil::control::wire::CommandMessage bad_at;
    bad_at.command.at = SimTime{};
    bad_at.command.writes = {{"in.a", true}};
    vehicle_sil::control::wire::CommandMessage bad_late;
    bad_late.command.late = vehicle_sil::control::LatePolicy::ApplyNext;
    bad_late.command.writes = {{"in.a", true}};
    vehicle_sil::control::wire::CommandMessage bad_empty;
    bad_empty.command.writes = {};

    const std::vector<std::pair<std::string, std::string>> bad_files{
        {"missing", (files.directory / "does_not_exist.bin").string()},
        {"directory", files.directory.string()},
        {"empty_file", write_wire_bytes(files, "empty.bin", {})},
        {"corrupt", files.write("corrupt.bin", "not-a-wire-message")},
        {"truncated", write_wire_bytes(files, "truncated.bin", truncated)},
        {"trailing", write_wire_bytes(files, "trailing.bin", trailing)},
        {"rev2_standalone", write_wire_bytes(files, "rev2_standalone.bin", rev2_standalone)},
        {"rev2_true_then_false", write_wire_bytes(files, "rev2_true_then_false.bin", rev2_true_then_false)},
        {"rev2_false_then_true", write_wire_bytes(files, "rev2_false_then_true.bin", rev2_false_then_true)},
        {"wrong_kind", write_wire_bytes(files, "wrong_kind.bin", wrong_kind)},
        {"oversized", write_wire_bytes(files, "oversized.bin", oversized)},
        {"session_nonzero", write_initial_command(files, "bad_session.bin", bad_session)},
        {"seq_nonzero", write_initial_command(files, "bad_seq.bin", bad_seq)},
        {"has_at", write_initial_command(files, "bad_at.bin", bad_at)},
        {"late_apply_next", write_initial_command(files, "bad_late.bin", bad_late)},
        {"empty_writes", write_initial_command(files, "bad_empty.bin", bad_empty)},
    };

    const vehicle_sil::unit::InProcessRegistry registry;
    vehicle_sil::ParticipantRuntimeOptions hub_opts;
    hub_opts.participant_name = "ObserverHub";
    hub_opts.registry_uri = registry.uri;
    vehicle_sil::ParticipantRuntime hub_runtime(hub_opts);
    vehicle_sil::control::Hub hub;
    vehicle_sil::control_silkit::HubTransport hub_transport(hub, hub_runtime);

    for (const auto& [label, path] : bad_files)
    {
        int setter_calls = 0;
        int steps = 0;
        int tx = 0;
        bool val = false;
        const Result r = call_with({"--registry-uri", registry.uri, "--name", "BadFile_" + label, "--initial-inputs", path},
                                   [&](Ecu& ecu) {
                                       ecu.input(
                                           "in.a", [&val] { return val; },
                                           [&val, &setter_calls](bool v) {
                                               ++setter_calls;
                                               val = v;
                                           });
                                       auto& ch = ecu.can("CAN");
                                       ecu.every(10ms, [&ch, &steps, &tx](SimTime) {
                                           ++steps;
                                           ++tx;
                                           static_cast<void>(
                                               ch.send(vehicle_sil::can::Frame{0x305, vehicle_sil::can::IdFormat::Standard, 1, {1}}));
                                       });
                                   });
        require(r.code == 3 && lines(r.err) == 1, label + ": exit 3 and 1 line", r);
        if (label.rfind("rev2_", 0) == 0)
        {
            require(contains(r.err, "revision"), label + ": error names unsupported wire revision", r);
        }
        CHECK_EQ(setter_calls, 0);
        CHECK_EQ(steps, 0);
        CHECK_EQ(tx, 0);
    }

    // Custom Transport attached in set_up must be rejected with exit 3 (never silently ignored).
    for (const std::string& path : {valid_file, (files.directory / "also_missing.bin").string()})
    {
        int setter_calls = 0;
        int steps = 0;
        bool val = false;
        const Result r = call_with({"--registry-uri", registry.uri, "--name", "CustomTransportEcu", "--initial-inputs", path},
                                   [&](Ecu& ecu) {
                                       ecu.input(
                                           "in.a", [&val] { return val; },
                                           [&val, &setter_calls](bool v) {
                                               ++setter_calls;
                                               val = v;
                                           });
                                       auto lease = std::make_shared<vehicle_sil::control::TransportLease>(ecu.agent());
                                       ecu.on_step([lease, &steps](SimTime) { ++steps; });
                                   });
        require(r.code == 3 && lines(r.err) == 1 && contains(r.err, "transport"),
                "custom transport rejected with exit 3", r);
        CHECK_EQ(setter_calls, 0);
        CHECK_EQ(steps, 0);
    }
    CHECK(hub.peers().empty());
}

TEST_CASE(ecu_main_initial_inputs_applies_before_first_rx_tx_and_sample_and_defaults_when_omitted)
{
    namespace can = vehicle_sil::can;
    namespace control = vehicle_sil::control;

    constexpr std::int64_t kLargeInt = (std::int64_t{1} << 53) + 1; // 9007199254740993 > 2^53

    struct ObservedRun
    {
        bool saw_rx = false;
        bool rx_a = false;
        bool rx_b = false;
        std::int64_t rx_big = 0;
        std::int64_t rx_param = 0;
        bool saw_step0 = false;
        bool step0_a = false;
        bool step0_b = false;
        std::vector<can::TimedFrame> sender_received;
        std::optional<bool> first_sample_a;
        std::optional<bool> first_sample_b;
        std::optional<std::int64_t> first_sample_big;
        std::optional<std::int64_t> first_sample_param;
        std::optional<std::int64_t> first_sample_composite;
        SimTime first_sample_time{};
        bool saw_first_sample = false;
    };

    const auto run_child = [](const std::optional<std::string>& initial_file) {
        ObservedRun obs;
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Sender", "Target"};
        c.stop_at = 30ms;
        c.time_control = vehicle_sil::TimeControlOptions{};
        vehicle_sil::SimulationController controller(std::move(c));

        control::Hub hub;
        std::mutex sample_mu;
        std::shared_ptr<const control::Snapshot> first_snapshot;
        hub.set_values_tap([&](const std::string& participant, const std::string&,
                               const std::shared_ptr<const control::Snapshot>& sample) {
            if (participant != "Target")
            {
                return;
            }
            const std::lock_guard lock(sample_mu);
            if (!first_snapshot)
            {
                first_snapshot = sample;
            }
        });
        vehicle_sil::control_silkit::HubTransport hub_transport(hub, controller.runtime());
        controller.set_start_window([&](const vehicle_sil::StartWindow& window) {
            const auto report =
                hub_transport.wait_for_hellos({"Target"}, window.deadline(), [&window] { return window.cancelled(); });
            if (std::find(report.connected.begin(), report.connected.end(), "Target") == report.connected.end())
            {
                throw std::runtime_error("Target control hub never became ready");
            }
        });

        std::string sender_error;
        std::thread sender_thread([&] {
            try
            {
                vehicle_sil::Simulation sim(
                    vehicle_sil::SilKitOptions{.registry_uri = registry.uri, .controller = false, .start_timeout = scaled_timeout(60s)});
                auto& sender = sim.add_ecu("Sender", 10ms);
                auto& ch = sender.can("CAN");
                ch.on_frame([&obs](const can::TimedFrame& f) {
                    if (f.frame.id == 0x300)
                    {
                        obs.sender_received.push_back(f);
                    }
                });
                sender.every(10ms, [&ch](SimTime now) {
                    if (now == SimTime{})
                    {
                        static_cast<void>(ch.send(can::Frame{0x200, can::IdFormat::Standard, 1, {0x5A}}));
                    }
                });
                sim.run();
            }
            catch (const std::exception& e)
            {
                sender_error = e.what();
            }
        });

        std::string start_error;
        std::thread starter([&] {
            try
            {
                controller.start(scaled_timeout(60s));
            }
            catch (const std::exception& e)
            {
                start_error = e.what();
            }
        });

        const std::string target_start_timeout_ms =
            std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(scaled_timeout(60s)).count());
        std::vector<std::string> args{"--registry-uri",  registry.uri, "--name", "Target",
                                      "--start-timeout-ms", target_start_timeout_ms, "--sample-every-step"};
        if (initial_file)
        {
            args.push_back("--initial-inputs");
            args.push_back(*initial_file);
        }
        bool in_a = false;
        bool in_b = false;
        std::int64_t in_big = 0;
        std::int64_t param_gain = 1;
        std::int64_t composite = 0;

        const Result r = call_with(
            args,
            [&](Ecu& ecu) {
                ecu.input("in.a", &in_a);
                ecu.input("in.b", &in_b);
                ecu.input("in.big", &in_big);
                ecu.input("param.gain", &param_gain, {.parameter = true});
                ecu.output("out.composite", &composite);
                auto& ch = ecu.can("CAN");
                ch.on_frame([&](const can::TimedFrame& f) {
                    if (f.frame.id == 0x200 && !obs.saw_rx)
                    {
                        obs.saw_rx = true;
                        obs.rx_a = in_a;
                        obs.rx_b = in_b;
                        obs.rx_big = in_big;
                        obs.rx_param = param_gain;
                    }
                });
                ecu.every(10ms, [&](SimTime now) {
                    composite = (in_a ? 1 : 0) | (in_b ? 2 : 0);
                    if (now == SimTime{})
                    {
                        obs.saw_step0 = true;
                        obs.step0_a = in_a;
                        obs.step0_b = in_b;
                        static_cast<void>(ch.send(can::Frame{0x300, can::IdFormat::Standard, 2,
                                                             {static_cast<std::uint8_t>(composite),
                                                              static_cast<std::uint8_t>(param_gain)}}));
                    }
                });
            },
            EcuMainOptions{.name = "Target", .step = 10ms, .last_word_wait = scaled_timeout(60s)});

        starter.join();
        sender_thread.join();
        hub.set_values_tap({});
        require(r.code == 0, "Target exited 0", r);
        require(start_error.empty(), "controller started: " + start_error, r);
        require(sender_error.empty(), "sender ran: " + sender_error, r);
        if (first_snapshot)
        {
            for (const auto& peer : hub.peers())
            {
                if (peer.participant != "Target")
                {
                    continue;
                }
                for (std::size_t i = 0; i < peer.schema.size() && i < first_snapshot->values.size(); ++i)
                {
                    const auto& name = peer.schema[i].name;
                    if (name == "in.a")
                    {
                        obs.first_sample_a = std::get<bool>(first_snapshot->values[i]);
                    }
                    else if (name == "in.b")
                    {
                        obs.first_sample_b = std::get<bool>(first_snapshot->values[i]);
                    }
                    else if (name == "in.big")
                    {
                        obs.first_sample_big = std::get<std::int64_t>(first_snapshot->values[i]);
                    }
                    else if (name == "param.gain")
                    {
                        obs.first_sample_param = std::get<std::int64_t>(first_snapshot->values[i]);
                    }
                    else if (name == "out.composite")
                    {
                        obs.first_sample_composite = std::get<std::int64_t>(first_snapshot->values[i]);
                    }
                }
                obs.first_sample_time = first_snapshot->time;
                obs.saw_first_sample = true;
            }
        }
        return obs;
    };

    const ConfigurationFiles files;
    const std::string init_file = write_initial_writes(
        files, "two_on.bin", {{"in.a", true}, {"in.b", true}, {"in.big", kLargeInt}, {"param.gain", std::int64_t{7}}});

    // 1. Both inputs ON + >2^53 int64 + Parameter: first RX, first periodic step, first CAN frame, and first sample match.
    const ObservedRun with_init = run_child(init_file);
    CHECK(with_init.saw_rx);
    CHECK(with_init.rx_a && with_init.rx_b);
    CHECK_EQ(with_init.rx_big, kLargeInt);
    CHECK_EQ(with_init.rx_param, std::int64_t{7});
    CHECK(with_init.saw_step0 && with_init.step0_a && with_init.step0_b);
    CHECK(!with_init.sender_received.empty());
    CHECK_EQ(with_init.sender_received.front().frame.data[0], std::uint8_t{3});
    CHECK_EQ(with_init.sender_received.front().frame.data[1], std::uint8_t{7});
    CHECK(with_init.saw_first_sample);
    CHECK(with_init.first_sample_time == SimTime{});
    CHECK(with_init.first_sample_a == std::optional<bool>{true});
    CHECK(with_init.first_sample_b == std::optional<bool>{true});
    CHECK(with_init.first_sample_big == std::optional<std::int64_t>{kLargeInt});
    CHECK(with_init.first_sample_param == std::optional<std::int64_t>{7});
    CHECK(with_init.first_sample_composite == std::optional<std::int64_t>{3});

    // 2. Next fresh child omitting --initial-inputs starts with default values everywhere.
    const ObservedRun without_init = run_child(std::nullopt);
    CHECK(without_init.saw_rx);
    CHECK(!without_init.rx_a && !without_init.rx_b);
    CHECK_EQ(without_init.rx_big, std::int64_t{0});
    CHECK_EQ(without_init.rx_param, std::int64_t{1});
    CHECK(without_init.saw_step0 && !without_init.step0_a && !without_init.step0_b);
    CHECK(!without_init.sender_received.empty());
    CHECK_EQ(without_init.sender_received.front().frame.data[0], std::uint8_t{0});
    CHECK_EQ(without_init.sender_received.front().frame.data[1], std::uint8_t{1});
    CHECK(without_init.saw_first_sample);
    CHECK(without_init.first_sample_time == SimTime{});
    CHECK(without_init.first_sample_a == std::optional<bool>{false});
    CHECK(without_init.first_sample_b == std::optional<bool>{false});
    CHECK(without_init.first_sample_big == std::optional<std::int64_t>{0});
    CHECK(without_init.first_sample_param == std::optional<std::int64_t>{1});
    CHECK(without_init.first_sample_composite == std::optional<std::int64_t>{0});
}

TEST_CASE(ecu_main_initial_inputs_rejects_second_entry_and_setter_throw_without_hello_or_tx)
{
    namespace can = vehicle_sil::can;
    namespace control = vehicle_sil::control;

    const ConfigurationFiles files;
    const vehicle_sil::unit::InProcessRegistry registry;

    vehicle_sil::ParticipantRuntimeOptions hub_opts;
    hub_opts.participant_name = "WatchHub";
    hub_opts.registry_uri = registry.uri;
    vehicle_sil::ParticipantRuntime hub_runtime(hub_opts);
    control::Hub hub;
    vehicle_sil::control_silkit::HubTransport hub_transport(hub, hub_runtime);

    // Part A: 2nd entry type/range/unknown/Output/duplicate -> 0 setters called, 0 steps/TX, 0 Hello, exit 3.
    const std::vector<std::pair<std::string, std::vector<control::Write>>> invalid_second_cases{
        {"type_mismatch", {{"in.a", true}, {"in.num", true}}},
        {"out_of_range", {{"in.a", true}, {"in.pct", 101.0}}},
        {"unknown_name", {{"in.a", true}, {"in.unknown", true}}},
        {"output_var", {{"in.a", true}, {"out.val", std::int64_t{1}}}},
        {"duplicate_name", {{"in.a", true}, {"in.a", false}}},
    };
    for (const auto& [label, writes] : invalid_second_cases)
    {
        const std::string file = write_initial_writes(files, label + ".bin", writes);
        int setter_a_calls = 0;
        int steps = 0;
        int tx = 0;
        bool in_a = false;
        std::int64_t in_num = 0;
        double in_pct = 0.0;
        std::int64_t out_val = 0;
        const Result r = call_with(
            {"--registry-uri", registry.uri, "--name", "Target", "--initial-inputs", file},
            [&](Ecu& ecu) {
                ecu.input(
                    "in.a", [&in_a] { return in_a; },
                    [&in_a, &setter_a_calls](bool v) {
                        ++setter_a_calls;
                        in_a = v;
                    });
                ecu.input("in.num", &in_num);
                ecu.input("in.pct", &in_pct, {.min = 0.0, .max = 100.0});
                ecu.output("out.val", &out_val);
                auto& ch = ecu.can("CAN");
                ecu.every(10ms, [&ch, &steps, &tx](SimTime) {
                    ++steps;
                    ++tx;
                    static_cast<void>(ch.send(can::Frame{0x301, can::IdFormat::Standard, 1, {1}}));
                });
            });
        require(r.code == 3 && lines(r.err) == 1 && contains(r.err, "#1"), label + ": exit 3 with #1", r);
        CHECK_EQ(setter_a_calls, 0);
        CHECK_EQ(steps, 0);
        CHECK_EQ(tx, 0);
        CHECK(hub.peers().empty());
    }

    // Part B: 2nd setter throws (std::exception and non-std::exception) -> 1st side effect allowed,
    // 0 subsequent setters, 0 Hello, 0 steps/TX, exit 3, and fresh restart with same name succeeds.
    for (const bool throw_std : {true, false})
    {
        const std::string file = write_initial_writes(
            files, throw_std ? "throw_std.bin" : "throw_nonstd.bin", {{"in.1", true}, {"in.2", true}, {"in.3", true}});
        int calls_1 = 0;
        int calls_3 = 0;
        int steps = 0;
        int tx = 0;
        bool v1 = false;
        bool v2 = false;
        bool v3 = false;
        const Result r = call_with(
            {"--registry-uri", registry.uri, "--name", "Target", "--initial-inputs", file},
            [&](Ecu& ecu) {
                ecu.input(
                    "in.1", [&v1] { return v1; },
                    [&v1, &calls_1](bool v) {
                        ++calls_1;
                        v1 = v;
                    });
                ecu.input(
                    "in.2", [&v2] { return v2; },
                    [throw_std](bool) {
                        if (throw_std)
                        {
                            throw std::runtime_error("boom");
                        }
                        throw 42;
                    });
                ecu.input(
                    "in.3", [&v3] { return v3; },
                    [&v3, &calls_3](bool v) {
                        ++calls_3;
                        v3 = v;
                    });
                auto& ch = ecu.can("CAN");
                ecu.every(10ms, [&ch, &steps, &tx](SimTime) {
                    ++steps;
                    ++tx;
                    static_cast<void>(ch.send(can::Frame{0x302, can::IdFormat::Standard, 1, {1}}));
                });
            });
        require(r.code == 3 && lines(r.err) == 1 && contains(r.err, "#1") && contains(r.err, "in.2"),
                "setter throw exits 3 with position and variable name", r);
        CHECK_EQ(calls_1, 1);
        CHECK(v1);
        CHECK_EQ(calls_3, 0);
        CHECK_EQ(steps, 0);
        CHECK_EQ(tx, 0);
        CHECK(hub.peers().empty());
    }

    // Restart with the same name ("Target") on the same registry succeeds.
    {
        const std::string ok_file = write_initial_writes(files, "restart_ok.bin", {{"in.1", true}, {"in.3", true}});
        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Target"};
        c.stop_at = 20ms;
        c.time_control = vehicle_sil::TimeControlOptions{};
        vehicle_sil::SimulationController controller(std::move(c));
        controller.set_start_window([&](const vehicle_sil::StartWindow& window) {
            const auto report =
                hub_transport.wait_for_hellos({"Target"}, window.deadline(), [&window] { return window.cancelled(); });
            if (std::find(report.connected.begin(), report.connected.end(), "Target") == report.connected.end())
            {
                throw std::runtime_error("Target control hub never became ready on restart");
            }
        });
        std::string start_error;
        std::thread starter([&] {
            try
            {
                controller.start(scaled_timeout(60s));
            }
            catch (const std::exception& e)
            {
                start_error = e.what();
            }
        });
        const std::string target_start_timeout_ms =
            std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(scaled_timeout(60s)).count());
        bool v1 = false;
        bool v3 = false;
        int steps = 0;
        const Result r = call_with(
            {"--registry-uri", registry.uri, "--name", "Target", "--start-timeout-ms", target_start_timeout_ms,
             "--initial-inputs", ok_file, "--sample-every-step"},
            [&](Ecu& ecu) {
                ecu.input("in.1", &v1);
                ecu.input("in.3", &v3);
                ecu.on_step([&steps](SimTime) { ++steps; });
            },
            EcuMainOptions{.name = "Target", .step = 10ms, .last_word_wait = scaled_timeout(60s)});
        starter.join();
        require(r.code == 0, "restart after setter failure succeeds", r);
        require(start_error.empty(), "controller started on restart: " + start_error, r);
        CHECK(v1 && v3);
        CHECK(steps >= 2);
        CHECK(!hub.peers().empty());
    }
}

TEST_CASE(ecu_main_initial_inputs_ecu_connected_false_vs_operational_t0_disconnect)
{
    namespace can = vehicle_sil::can;
    namespace control = vehicle_sil::control;

    struct DisconnectResult
    {
        std::vector<can::TimedFrame> sender_received;
        std::vector<can::TimedFrame> target_received;
    };

    const auto run_disconnect = [](bool pre_start) {
        DisconnectResult res;
        const ConfigurationFiles files;
        const std::string disc_file = write_initial_writes(files, "disc.bin", {{"ecu.connected", false}});

        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Sender", "Target"};
        c.stop_at = 4ns;
        vehicle_sil::SimulationController controller(std::move(c));

        control::Hub hub;
        vehicle_sil::control_silkit::HubTransport hub_transport(hub, controller.runtime());
        if (!pre_start)
        {
            controller.set_start_window([&](const vehicle_sil::StartWindow& window) {
                const auto report = hub_transport.wait_for_hellos({"Target"}, window.deadline(),
                                                                  [&window] { return window.cancelled(); });
                if (std::find(report.connected.begin(), report.connected.end(), "Target") == report.connected.end())
                {
                    throw std::runtime_error("Target control hub never became ready");
                }
                control::OperationRequest req;
                req.writes.push_back(control::PeerWrite{.peer = "Target", .name = "ecu.connected", .value = false});
                req.at = SimTime{};
                req.late = control::LatePolicy::Reject;
                const std::uint64_t seq = hub.write(std::move(req));
                const auto queued = hub.wait_queued(seq, scaled_timeout(30s));
                if (!queued || queued->targets.size() != 1 ||
                    queued->targets[0].status != control::TargetStatus::Queued)
                {
                    throw std::runtime_error("t=0 ecu.connected=false did not queue before start");
                }
            });
        }

        std::string sender_error;
        std::thread sender_thread([&] {
            try
            {
                vehicle_sil::Simulation sim(
                    vehicle_sil::SilKitOptions{.registry_uri = registry.uri, .controller = false, .start_timeout = scaled_timeout(60s)});
                auto& sender = sim.add_ecu("Sender", 1ns);
                auto& ch = sender.can("CAN");
                ch.on_frame([&res](const can::TimedFrame& f) {
                    if (f.frame.id == 0x201)
                    {
                        res.sender_received.push_back(f);
                    }
                });
                sender.on_step([&ch](SimTime now) {
                    if (now == SimTime{})
                    {
                        static_cast<void>(ch.send(can::Frame{0x101, can::IdFormat::Standard, 1, {0x00}}));
                    }
                    else if (now == SimTime{} + 1ns)
                    {
                        static_cast<void>(ch.send(can::Frame{0x102, can::IdFormat::Standard, 1, {0x01}}));
                    }
                });
                sim.run();
            }
            catch (const std::exception& e)
            {
                sender_error = e.what();
            }
        });

        std::string start_error;
        std::thread starter([&] {
            try
            {
                controller.start(scaled_timeout(60s));
            }
            catch (const std::exception& e)
            {
                start_error = e.what();
            }
        });

        const std::string target_start_timeout_ms =
            std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(scaled_timeout(60s)).count());
        std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "Target", "--start-timeout-ms",
                                      target_start_timeout_ms};
        if (pre_start)
        {
            args.push_back("--initial-inputs");
            args.push_back(disc_file);
        }
        const Result r = call_with(
            args,
            [&](Ecu& ecu) {
                auto& ch = ecu.can("CAN");
                ch.on_frame([&res](const can::TimedFrame& f) { res.target_received.push_back(f); });
                ecu.on_step([&ch](SimTime now) {
                    if (now == SimTime{})
                    {
                        static_cast<void>(ch.send(can::Frame{0x201, can::IdFormat::Standard, 1, {0xAA}}));
                    }
                });
            },
            EcuMainOptions{.name = "Target", .step = 1ns, .last_word_wait = scaled_timeout(60s)});

        starter.join();
        sender_thread.join();
        require(r.code == 0, "Target exited 0", r);
        require(start_error.empty(), "controller/hub started: " + start_error, r);
        require(sender_error.empty(), "sender ran: " + sender_error, r);
        return res;
    };

    // Pre-start ecu.connected=false via --initial-inputs blocks BOTH TX and t=0 RX (and 1 ns RX).
    const DisconnectResult pre_start = run_disconnect(true);
    CHECK(pre_start.sender_received.empty());
    CHECK(pre_start.target_received.empty());

    // Operational t=0 ecu.connected=false blocks TX and 1 ns RX, while preserving t=0 RX.
    const DisconnectResult operational = run_disconnect(false);
    CHECK(operational.sender_received.empty());
    CHECK_EQ(operational.target_received.size(), std::size_t{1});
    CHECK_EQ(operational.target_received.front().frame.id, std::uint32_t{0x101});
    CHECK(operational.target_received.front().time == SimTime{});
}

TEST_CASE(ecu_main_initial_inputs_wide_argv_subsequence_resolution)
{
    using vehicle_sil::ecu_main_detail::WidePathMatch;
    using vehicle_sil::ecu_main_detail::resolve_initial_inputs_wide_arg;

    // (a1) Unchanged main(argc, argv) with CP1252-mangled '??' narrow path and Japanese/space wide path.
    {
        const std::vector<std::string_view> narrow{"--registry-uri", "silkit://127.0.0.1:8500", "--initial-inputs",
                                                   "C:\\Users\\??\\my dir\\??.bin"};
        const std::vector<std::wstring_view> wide{L"--registry-uri", L"silkit://127.0.0.1:8500", L"--initial-inputs",
                                                  L"C:\\Users\\\u7530\u4E2D\\my dir\\\u521D\u671F.bin"};
        const std::vector<std::string_view> wide_narrow{"--registry-uri", "silkit://127.0.0.1:8500", "--initial-inputs",
                                                        "C:\\Users\\??\\my dir\\??.bin"};
        const WidePathMatch m = resolve_initial_inputs_wide_arg(narrow, wide, wide_narrow);
        CHECK(m.kind == WidePathMatch::Kind::UseWide);
        CHECK(m.wide == L"C:\\Users\\\u7530\u4E2D\\my dir\\\u521D\u671F.bin");
    }

    // (a2) Unchanged main(argc, argv) under CP932 (Shift-JIS), UTF-8, and CP1252 best-fit (ā -> a).
    {
        // CP932 bytes for 初期 (0x8F 0x89 0x8A 0xFA).
        const std::vector<std::string_view> narrow{"--registry-uri", "silkit://127.0.0.1:8500", "--initial-inputs",
                                                   "C:\\run\\\x8F\x89\x8A\xFA.bin"};
        const std::vector<std::wstring_view> wide{L"--registry-uri", L"silkit://127.0.0.1:8500", L"--initial-inputs",
                                                  L"C:\\run\\\u521D\u671F.bin"};
        const WidePathMatch m = resolve_initial_inputs_wide_arg(narrow, wide, narrow);
        CHECK(m.kind == WidePathMatch::Kind::UseWide);
        CHECK(m.wide == L"C:\\run\\\u521D\u671F.bin");
    }
    {
        // UTF-8 bytes for 初期 (\xE5\x88\x9D\xE6\x9C\x9F).
        const std::vector<std::string_view> narrow{"--registry-uri", "silkit://127.0.0.1:8500", "--initial-inputs",
                                                   "C:\\run\\\xE5\x88\x9D\xE6\x9C\x9F.bin"};
        const std::vector<std::wstring_view> wide{L"--registry-uri", L"silkit://127.0.0.1:8500", L"--initial-inputs",
                                                  L"C:\\run\\\u521D\u671F.bin"};
        const WidePathMatch m = resolve_initial_inputs_wide_arg(narrow, wide, narrow);
        CHECK(m.kind == WidePathMatch::Kind::UseWide);
        CHECK(m.wide == L"C:\\run\\\u521D\u671F.bin");
    }
    {
        // Best-fit mapping: U+0101 ('ā') -> 'a'.
        const std::vector<std::string_view> narrow{"--registry-uri", "silkit://127.0.0.1:8500", "--initial-inputs",
                                                   "C:\\run\\a.bin"};
        const std::vector<std::wstring_view> wide{L"--registry-uri", L"silkit://127.0.0.1:8500", L"--initial-inputs",
                                                  L"C:\\run\\\u0101.bin"};
        const WidePathMatch m = resolve_initial_inputs_wide_arg(narrow, wide, narrow);
        CHECK(m.kind == WidePathMatch::Kind::UseWide);
        CHECK(m.wide == L"C:\\run\\\u0101.bin");
    }

    // (b1) ECU-specific flags stripped before --initial-inputs (e.g. bench_ecu --bench-id 1).
    {
        const std::vector<std::string_view> narrow{"--registry-uri", "silkit://127.0.0.1:8500", "--initial-inputs",
                                                   "C:\\Users\\??\\run\\??.bin"};
        const std::vector<std::wstring_view> wide{L"--bench-id",
                                                  L"1",
                                                  L"--registry-uri",
                                                  L"silkit://127.0.0.1:8500",
                                                  L"--initial-inputs",
                                                  L"C:\\Users\\\u7530\u4E2D\\run\\\u521D\u671F.bin"};
        const std::vector<std::string_view> wide_narrow{"--bench-id",
                                                        "1",
                                                        "--registry-uri",
                                                        "silkit://127.0.0.1:8500",
                                                        "--initial-inputs",
                                                        "C:\\Users\\??\\run\\??.bin"};
        const WidePathMatch m = resolve_initial_inputs_wide_arg(narrow, wide, wide_narrow);
        CHECK(m.kind == WidePathMatch::Kind::UseWide);
        CHECK(m.wide == L"C:\\Users\\\u7530\u4E2D\\run\\\u521D\u671F.bin");
    }

    // (b2) ECU-specific flags stripped before, between, and after --initial-inputs.
    {
        const std::vector<std::string_view> narrow{"--registry-uri", "silkit://127.0.0.1:8500", "--initial-inputs",
                                                   "C:\\temp\\???.bin", "--name", "Ecu1"};
        const std::vector<std::wstring_view> wide{L"--custom-mode",
                                                  L"--registry-uri",
                                                  L"silkit://127.0.0.1:8500",
                                                  L"--ecu-between",
                                                  L"val",
                                                  L"--initial-inputs",
                                                  L"C:\\temp\\\u65E5\u672C\u8A9E.bin",
                                                  L"--sample-every-step",
                                                  L"--name",
                                                  L"Ecu1",
                                                  L"--extra",
                                                  L"42"};
        const std::vector<std::string_view> wide_narrow{"--custom-mode",
                                                        "--registry-uri",
                                                        "silkit://127.0.0.1:8500",
                                                        "--ecu-between",
                                                        "val",
                                                        "--initial-inputs",
                                                        "C:\\temp\\???.bin",
                                                        "--sample-every-step",
                                                        "--name",
                                                        "Ecu1",
                                                        "--extra",
                                                        "42"};
        const WidePathMatch m = resolve_initial_inputs_wide_arg(narrow, wide, wide_narrow);
        CHECK(m.kind == WidePathMatch::Kind::UseWide);
        CHECK(m.wide == L"C:\\temp\\\u65E5\u672C\u8A9E.bin");
    }

    // (c1) Synthetic in-process argv under a host CTest command line without --initial-inputs -> UseNarrow.
    {
        const std::vector<std::string_view> narrow{"--registry-uri", "silkit://127.0.0.1:8500", "--initial-inputs",
                                                   "C:\\test\\valid.bin"};
        const std::vector<std::wstring_view> wide{L"--filter", L"ecu_main_initial_inputs"};
        const std::vector<std::string_view> wide_narrow{"--filter", "ecu_main_initial_inputs"};
        CHECK(resolve_initial_inputs_wide_arg(narrow, wide, wide_narrow).kind == WidePathMatch::Kind::UseNarrow);
    }

    // (c2) Synthetic in-process argv with SAME --registry-uri and different ASCII path (C:\run\other.bin,
    // C:\run\input.bin) while host wide argv has C:\run\初期.bin -> UseNarrow (never adopts 初期.bin!).
    for (const std::string_view synthetic_path : {"C:\\run\\other.bin", "C:\\run\\input.bin"})
    {
        const std::vector<std::string_view> narrow{"--registry-uri", "silkit://127.0.0.1:8500", "--initial-inputs",
                                                   synthetic_path};
        const std::vector<std::wstring_view> wide{L"--registry-uri", L"silkit://127.0.0.1:8500", L"--initial-inputs",
                                                  L"C:\\run\\\u521D\u671F.bin"};
        for (const std::string_view cp_path :
             {"C:\\run\\??.bin", "C:\\run\\\x8F\x89\x8A\xFA.bin", "C:\\run\\\xE5\x88\x9D\xE6\x9C\x9F.bin"})
        {
            const std::vector<std::string_view> wide_narrow{"--registry-uri", "silkit://127.0.0.1:8500",
                                                            "--initial-inputs", cp_path};
            const WidePathMatch m = resolve_initial_inputs_wide_arg(narrow, wide, wide_narrow);
            CHECK(m.kind == WidePathMatch::Kind::UseNarrow);
        }
    }

    // (c3) Synthetic in-process argv with identical ASCII path under a different --registry-uri -> UseNarrow.
    {
        const std::vector<std::string_view> narrow{"--registry-uri", "silkit://127.0.0.1:8500", "--initial-inputs",
                                                   "C:\\run\\valid.bin"};
        const std::vector<std::wstring_view> wide{L"--registry-uri", L"silkit://127.0.0.1:9999", L"--initial-inputs",
                                                  L"C:\\run\\valid.bin"};
        const std::vector<std::string_view> wide_narrow{"--registry-uri", "silkit://127.0.0.1:9999", "--initial-inputs",
                                                        "C:\\run\\valid.bin"};
        CHECK(resolve_initial_inputs_wide_arg(narrow, wide, wide_narrow).kind == WidePathMatch::Kind::UseNarrow);
    }

    // (d1) ECU-specific flag precedes --initial-inputs with value "--initial-inputs" (disambiguated by token value).
    {
        const std::vector<std::string_view> narrow{"--initial-inputs", "C:\\Users\\??\\init.bin", "--registry-uri",
                                                   "silkit://127.0.0.1:8500"};
        const std::vector<std::wstring_view> wide{L"--ecu-tag",
                                                  L"--initial-inputs",
                                                  L"--initial-inputs",
                                                  L"C:\\Users\\\u7530\u4E2D\\init.bin",
                                                  L"--registry-uri",
                                                  L"silkit://127.0.0.1:8500"};
        const std::vector<std::string_view> wide_narrow{"--ecu-tag",
                                                        "--initial-inputs",
                                                        "--initial-inputs",
                                                        "C:\\Users\\??\\init.bin",
                                                        "--registry-uri",
                                                        "silkit://127.0.0.1:8500"};
        const WidePathMatch m = resolve_initial_inputs_wide_arg(narrow, wide, wide_narrow);
        CHECK(m.kind == WidePathMatch::Kind::UseWide);
        CHECK(m.wide == L"C:\\Users\\\u7530\u4E2D\\init.bin");
    }

    // (d2) ECU-specific flag precedes --registry-uri with duplicate "--initial-inputs" + path (disambiguated by order).
    {
        const std::vector<std::string_view> narrow{"--registry-uri", "silkit://127.0.0.1:8500", "--initial-inputs",
                                                   "C:\\Users\\??\\init.bin"};
        const std::vector<std::wstring_view> wide{L"--ecu-opt",
                                                  L"--initial-inputs",
                                                  L"C:\\Users\\\u4F50\u85E4\\init.bin",
                                                  L"--registry-uri",
                                                  L"silkit://127.0.0.1:8500",
                                                  L"--initial-inputs",
                                                  L"C:\\Users\\\u7530\u4E2D\\init.bin"};
        const std::vector<std::string_view> wide_narrow{"--ecu-opt",
                                                        "--initial-inputs",
                                                        "C:\\Users\\??\\init.bin",
                                                        "--registry-uri",
                                                        "silkit://127.0.0.1:8500",
                                                        "--initial-inputs",
                                                        "C:\\Users\\??\\init.bin"};
        const WidePathMatch m = resolve_initial_inputs_wide_arg(narrow, wide, wide_narrow);
        CHECK(m.kind == WidePathMatch::Kind::UseWide);
        CHECK(m.wide == L"C:\\Users\\\u7530\u4E2D\\init.bin");
    }

    // (e1) Ambiguous duplicate kanji wide paths both mapping to "??" -> Ambiguous (never guess or use narrow).
    {
        const std::vector<std::string_view> narrow{"--initial-inputs", "C:\\Users\\??\\init.bin", "--registry-uri",
                                                   "silkit://127.0.0.1:8500"};
        const std::vector<std::wstring_view> wide{L"--ecu-opt",
                                                  L"--initial-inputs",
                                                  L"C:\\Users\\\u4F50\u85E4\\init.bin",
                                                  L"--initial-inputs",
                                                  L"C:\\Users\\\u7530\u4E2D\\init.bin",
                                                  L"--registry-uri",
                                                  L"silkit://127.0.0.1:8500"};
        const std::vector<std::string_view> wide_narrow{"--ecu-opt",
                                                        "--initial-inputs",
                                                        "C:\\Users\\??\\init.bin",
                                                        "--initial-inputs",
                                                        "C:\\Users\\??\\init.bin",
                                                        "--registry-uri",
                                                        "silkit://127.0.0.1:8500"};
        CHECK(resolve_initial_inputs_wide_arg(narrow, wide, wide_narrow).kind == WidePathMatch::Kind::Ambiguous);
    }

    // (e2) Ambiguous duplicate best-fit wide paths (ā.bin and ă.bin both -> a.bin) -> Ambiguous.
    {
        const std::vector<std::string_view> narrow{"--initial-inputs", "C:\\run\\a.bin", "--registry-uri",
                                                   "silkit://127.0.0.1:8500"};
        const std::vector<std::wstring_view> wide{L"--ecu-opt",
                                                  L"--initial-inputs",
                                                  L"C:\\run\\\u0101.bin",
                                                  L"--initial-inputs",
                                                  L"C:\\run\\\u0103.bin",
                                                  L"--registry-uri",
                                                  L"silkit://127.0.0.1:8500"};
        const std::vector<std::string_view> wide_narrow{"--ecu-opt",
                                                        "--initial-inputs",
                                                        "C:\\run\\a.bin",
                                                        "--initial-inputs",
                                                        "C:\\run\\a.bin",
                                                        "--registry-uri",
                                                        "silkit://127.0.0.1:8500"};
        CHECK(resolve_initial_inputs_wide_arg(narrow, wide, wide_narrow).kind == WidePathMatch::Kind::Ambiguous);
    }

    // (e3) 0 full-subsequence matches with lossy best-fit value match (ā.bin -> a.bin) -> Ambiguous
    // so we never silently open a codepage-converted different existing file on disk.
    {
        const std::vector<std::string_view> narrow{"--registry-uri", "silkit://127.0.0.1:8500", "--initial-inputs",
                                                   "C:\\run\\a.bin"};
        const std::vector<std::wstring_view> wide{L"--registry-uri", L"silkit://127.0.0.1:9999", L"--initial-inputs",
                                                  L"C:\\run\\\u0101.bin"};
        const std::vector<std::string_view> wide_narrow{"--registry-uri", "silkit://127.0.0.1:9999", "--initial-inputs",
                                                        "C:\\run\\a.bin"};
        CHECK(resolve_initial_inputs_wide_arg(narrow, wide, wide_narrow).kind == WidePathMatch::Kind::Ambiguous);
    }
}

TEST_CASE(ecu_main_stdin_eof_classifiers_and_cooperative_stop)
{
    using vehicle_sil::detail::classify_posix_poll_eof;
    using vehicle_sil::detail::classify_windows_pipe_peek;
    using vehicle_sil::detail::kWindowsErrorBrokenPipe;

    // 1. Windows consoleless dedicated-pipe classifier: ONLY (stdin_is_pipe && !peek_ok && ERROR_BROKEN_PIPE)
    //    triggers cooperative stop; open/empty pipe, invalid handle, or other Win32 errors NEVER do.
    CHECK(classify_windows_pipe_peek(/*stdin_is_pipe=*/true, /*peek_ok=*/false, kWindowsErrorBrokenPipe));
    CHECK(!classify_windows_pipe_peek(/*stdin_is_pipe=*/true, /*peek_ok=*/true, 0u));
    CHECK(!classify_windows_pipe_peek(/*stdin_is_pipe=*/true, /*peek_ok=*/true, kWindowsErrorBrokenPipe));
    CHECK(!classify_windows_pipe_peek(/*stdin_is_pipe=*/false, /*peek_ok=*/false, kWindowsErrorBrokenPipe));
    CHECK(!classify_windows_pipe_peek(/*stdin_is_pipe=*/true, /*peek_ok=*/false, 6u /*ERROR_INVALID_HANDLE*/));
    CHECK(!classify_windows_pipe_peek(/*stdin_is_pipe=*/true, /*peek_ok=*/false, 5u /*ERROR_ACCESS_DENIED*/));
    CHECK(!classify_windows_pipe_peek(/*stdin_is_pipe=*/true, /*peek_ok=*/false, 233u /*ERROR_PIPE_NOT_CONNECTED*/));

    // 2. POSIX poll(0) classifier: ONLY (rc > 0 && POLLHUP && !POLLERR && !POLLNVAL) triggers stop.
    CHECK(classify_posix_poll_eof(1, /*has_hup=*/true, /*has_err=*/false, /*has_nval=*/false));
    CHECK(!classify_posix_poll_eof(0, /*has_hup=*/false, /*has_err=*/false, /*has_nval=*/false));
    CHECK(!classify_posix_poll_eof(1, /*has_hup=*/false, /*has_err=*/false, /*has_nval=*/false));
    CHECK(!classify_posix_poll_eof(1, /*has_hup=*/true, /*has_err=*/true, /*has_nval=*/false));
    CHECK(!classify_posix_poll_eof(1, /*has_hup=*/true, /*has_err=*/false, /*has_nval=*/true));
    CHECK(!classify_posix_poll_eof(-1, /*has_hup=*/true, /*has_err=*/false, /*has_nval=*/false));

#ifndef _WIN32
    // 3. Real POSIX pipe fd check: empty open pipe -> false, data written -> false, write-end closed -> true,
    //    /dev/null -> false, invalid fd -> false.
    {
        int fds[2] = {-1, -1};
        CHECK_EQ(::pipe(fds), 0);
        CHECK(!vehicle_sil::detail::poll_fd_pipe_eof(fds[0]));
        const char ch = 'x';
        CHECK_EQ(::write(fds[1], &ch, 1), 1);
        CHECK(!vehicle_sil::detail::poll_fd_pipe_eof(fds[0]));
        ::close(fds[1]);
        CHECK(vehicle_sil::detail::poll_fd_pipe_eof(fds[0]));
        ::close(fds[0]);

        const int devnull = ::open("/dev/null", O_RDONLY);
        CHECK(devnull >= 0);
        CHECK(!vehicle_sil::detail::poll_fd_pipe_eof(devnull));
        ::close(devnull);
        CHECK(!vehicle_sil::detail::poll_fd_pipe_eof(-1));
    }
#endif
}

TEST_CASE(direct_simulation_ignores_piped_stdin_eof_without_launcher_opt_in)
{
#ifndef _WIN32
    using namespace std::chrono_literals;
    namespace orch = SilKit::Services::Orchestration;

    // 1. Environment check returns false when unset / "0", true only for "1", and
    //    consume_cooperative_stop_stdin_from_environment() clears it immediately so child processes
    //    spawned by a managed ECU never inherit VEHICLE_SIL_COOPERATIVE_STOP_STDIN.
    CHECK(!vehicle_sil::detail::cooperative_stop_stdin_from_environment());
    CHECK(!vehicle_sil::detail::consume_cooperative_stop_stdin_from_environment());
    {
        const char* const var = vehicle_sil::detail::kCooperativeStopStdinVariable.data();
        CHECK_EQ(::setenv(var, "1", 1), 0);
        CHECK(vehicle_sil::detail::cooperative_stop_stdin_from_environment());
        CHECK(vehicle_sil::detail::consume_cooperative_stop_stdin_from_environment());
        CHECK(std::getenv(var) == nullptr);
        CHECK(!vehicle_sil::detail::consume_cooperative_stop_stdin_from_environment());

        CHECK_EQ(::setenv(var, "0", 1), 0);
        CHECK(!vehicle_sil::detail::consume_cooperative_stop_stdin_from_environment());
        CHECK(std::getenv(var) == nullptr);
    }

    // 2. Direct public C++ Simulation(SilKitOptions{.controller=false, .autonomous_batch_start=true})
    //    with normal piped stdin closed at EOF (printf 'input\n' | ./sim) MUST NOT stop while
    //    SimulationController is Running and paused at T=0.
    int pipe_fds[2] = {-1, -1};
    CHECK_EQ(::pipe(pipe_fds), 0);
    const char payload[] = "input\n";
    CHECK_EQ(::write(pipe_fds[1], payload, sizeof(payload) - 1), static_cast<ssize_t>(sizeof(payload) - 1));
    ::close(pipe_fds[1]);
    pipe_fds[1] = -1;

    const int saved_stdin = ::dup(STDIN_FILENO);
    CHECK(saved_stdin >= 0);
    struct RestoreStdin
    {
        int saved = -1;
        int pipe_read = -1;
        ~RestoreStdin()
        {
            if (saved >= 0)
            {
                ::dup2(saved, STDIN_FILENO);
                ::close(saved);
            }
            if (pipe_read >= 0)
            {
                ::close(pipe_read);
            }
        }
    } const restore{saved_stdin, pipe_fds[0]};
    CHECK_EQ(::dup2(pipe_fds[0], STDIN_FILENO), STDIN_FILENO);
    CHECK(vehicle_sil::detail::stdin_is_dedicated_pipe());
    CHECK(vehicle_sil::detail::poll_stdin_pipe_eof());

    vehicle_sil::unit::InProcessRegistry reg;
    const std::string& uri = reg.uri;

    vehicle_sil::SimulationControllerOptions ctrl_opts;
    ctrl_opts.registry_uri = uri;
    ctrl_opts.required_participants = {"DirectEcu"};
    ctrl_opts.autonomous_participants = true;
    vehicle_sil::TimeControlOptions tc;
    tc.step = 10ms;
    tc.start_paused = true;
    ctrl_opts.time_control = tc;
    vehicle_sil::SimulationController controller(ctrl_opts);

    std::atomic<bool> sim_returned{false};
    std::string sim_error;
    std::thread sim_thread([&] {
        try
        {
            vehicle_sil::SilKitOptions opts;
            opts.registry_uri = uri;
            opts.controller = false;
            opts.autonomous_batch_start = true;
            opts.start_timeout = scaled_timeout(30s);
            vehicle_sil::Simulation sim(opts);
            static_cast<void>(sim.add_ecu("DirectEcu", 10ms));
            sim.run();
        }
        catch (const std::exception& e)
        {
            sim_error = e.what();
        }
        sim_returned.store(true, std::memory_order_release);
    });

    controller.start(scaled_timeout(30s));
    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(vehicle_sil::SimTime{}));

    // Advance one step after observing paused T=0: DirectEcu must stay Running across multiple
    // kPoll (50 ms) iterations despite stdin being a closed pipe at EOF!
    std::this_thread::sleep_for(180ms);
    CHECK(!sim_returned.load(std::memory_order_acquire));
    CHECK(!controller.failed_participant().has_value());
    controller.run_until(vehicle_sil::SimTime{} + 10ms);
    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(vehicle_sil::SimTime{} + 10ms));
    CHECK(!sim_returned.load(std::memory_order_acquire));
    CHECK(controller.runtime().peer_status("DirectEcu").state == orch::ParticipantState::Running);

    controller.stop("done");
    sim_thread.join();
    CHECK(sim_error.empty());
#endif
}

namespace {

template <class Pred>
bool wait_for_cond(const Pred& pred)
{
    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
    while (!pred() && std::chrono::steady_clock::now() < deadline)
    {
        std::this_thread::sleep_for(5ms);
    }
    return pred();
}

bool hub_has_ready(const vehicle_sil::control::Hub& hub, std::string_view name)
{
    for (const auto& p : hub.peers())
    {
        if (p.participant == name && p.connected)
        {
            return true;
        }
    }
    return false;
}

struct ScopedEndWait
{
    std::chrono::milliseconds previous;
    explicit ScopedEndWait(std::chrono::milliseconds wait) noexcept
      : previous(vehicle_sil::detail::set_end_wait(wait))
    {
    }
    ~ScopedEndWait() { static_cast<void>(vehicle_sil::detail::set_end_wait(previous)); }
    ScopedEndWait(const ScopedEndWait&) = delete;
    ScopedEndWait& operator=(const ScopedEndWait&) = delete;
};

struct HoldGuard
{
    vehicle_sil::ParticipantRuntime* rt = nullptr;
    std::thread* t = nullptr;
    void release()
    {
        if (rt != nullptr)
        {
            static_cast<void>(rt->complete_communication_ready());
            rt->stop("hold cleanup");
            rt = nullptr;
        }
        if (t != nullptr && t->joinable())
        {
            t->join();
        }
        t = nullptr;
    }
    ~HoldGuard() { release(); }
};

} // namespace

TEST_CASE(ecu_main_autonomous_late_join_cli_and_options_validation)
{
    {
        const Result help = call({"--help"});
        require(help.code == 0, "help exit 0", help);
        require(contains(help.out, "[--autonomous-late-join]\n") &&
                    contains(help.out, "  --autonomous-late-join  with --registry-uri:"),
                "usage documents --autonomous-late-join", help);
    }

    for (const auto& [args, expected] : std::vector<std::pair<std::vector<std::string>, std::string>>{
             {{"--describe", "--autonomous-late-join"},
              "--autonomous-late-join is for --registry-uri: --describe runs nothing; leave --autonomous-late-join out"},
             {{"--local", "--run-for-ms", "10", "--autonomous-late-join"},
              "--autonomous-late-join is for --registry-uri: --local runs the ECU alone on local virtual buses, "
              "without SIL Kit; leave --autonomous-late-join out"},
             {{"--registry-uri", "silkit://localhost:8500", "--autonomous-late-join", "--autonomous-late-join"},
              "\"--autonomous-late-join\" is given twice; give it once"},
             {{"--registry-uri", "silkit://localhost:8500", "--autonomous-late-join=1"},
              "unknown argument \"--autonomous-late-join=1\" (see the usage below)"},
             {{"--registry-uri", "silkit://localhost:8500", "--autonomous-batch-start", "--autonomous-late-join"},
              "--autonomous-batch-start and --autonomous-late-join exclude each other: give at most one of them"},
             {{"--registry-uri", "silkit://localhost:8500", "--autonomous-late-join", "--autonomous-batch-start"},
              "--autonomous-batch-start and --autonomous-late-join exclude each other: give at most one of them"},
         })
    {
        Probe probe;
        const Result r = call(args, probe);
        require(r.code == 4, "exit 4 for " + expected, r);
        require(first_line(r.err) == "error: Engine: " + expected, "error line for " + expected, r);
        CHECK_EQ(probe.made, 0);
    }

    CHECK(vehicle_sil::unit::throws<std::invalid_argument>([] {
        vehicle_sil::Simulation sim(vehicle_sil::SilKitOptions{.controller = true, .autonomous_late_join = true});
    }));
    CHECK(vehicle_sil::unit::throws<std::invalid_argument>([] {
        vehicle_sil::Simulation sim(
            vehicle_sil::SilKitOptions{.controller = false, .autonomous_batch_start = true, .autonomous_late_join = true});
    }));
}

TEST_CASE(ecu_main_autonomous_late_join_happy_paths_and_batch_counterexample)
{
    namespace can = vehicle_sil::can;
    namespace control = vehicle_sil::control;
    namespace orch = SilKit::Services::Orchestration;

    struct UnsynchronizedAnchor
    {
        vehicle_sil::ParticipantRuntime runtime;
        explicit UnsynchronizedAnchor(const std::string& uri, std::string name = "Anchor") :
          runtime([&] {
              vehicle_sil::ParticipantRuntimeOptions o;
              o.participant_name = std::move(name);
              o.registry_uri = uri;
              o.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
              return o;
          }())
        {
            runtime.start(scaled_timeout(60s));
        }
        ~UnsynchronizedAnchor() { runtime.stop("anchor cleanup"); }
    };

    // 1. Counterexample (--autonomous-batch-start at t = 20ms) + Happy late-join at t = 20ms (paused)
    //    with --initial-inputs, Hub Ready, anchored step grid, and bidirectional CAN with running peer B.
    {
        const ConfigurationFiles files;
        const std::string init_file = write_initial_writes(files, "late_init.bin", {{"in.u", std::int64_t{42}}});
        const vehicle_sil::unit::InProcessRegistry registry;

        vehicle_sil::ParticipantRuntimeOptions hub_opts;
        hub_opts.participant_name = "WatchHub";
        hub_opts.registry_uri = registry.uri;
        vehicle_sil::ParticipantRuntime hub_runtime(hub_opts);
        control::Hub hub;
        vehicle_sil::control_silkit::HubTransport hub_transport(hub, hub_runtime);

        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"PeerB"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 5ms, .start_paused = false};
        c.autonomous_participants = true;
        vehicle_sil::SimulationController controller(c);
        controller.pause_at(SimTime{} + 20ms);

        std::mutex can_mutex;
        std::vector<std::pair<std::int64_t, std::uint8_t>> b_rx_from_late;
        std::atomic<int> b_steps{0};
        std::thread b_thread([&] {
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "PeerB",
                                                "--autonomous-batch-start", "--no-control"};
            const auto argv = argv_of(args);
            const EcuMainOptions b_opts{.name = "PeerB", .step = 5ms};
            static_cast<void>(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), b_opts, [&](Ecu& ecu) {
                auto& bus = ecu.can("CAN1");
                bus.on_frame([&](const can::TimedFrame& f) {
                    if (f.frame.id == 0x121u && f.frame.length >= 1)
                    {
                        const std::lock_guard lock(can_mutex);
                        b_rx_from_late.emplace_back(
                            std::chrono::duration_cast<std::chrono::milliseconds>(f.time.time_since_epoch()).count(),
                            f.frame.data[0]);
                    }
                });
                ecu.on_step([&](SimTime now) {
                    const auto ms =
                        std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count();
                    static_cast<void>(bus.send(
                        can::Frame{0x120u, can::IdFormat::Standard, 1, {static_cast<std::uint8_t>(ms & 0xFF)}}));
                    ++b_steps;
                });
            }));
        });

        controller.start(scaled_timeout(60s));
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{} + 20ms));
        CHECK(wait_for_cond([&] { return b_steps.load() >= 5; })); // 0, 5, 10, 15, 20 ms

        // (a) Counterexample: --autonomous-batch-start at t = 20ms fails step 1 with "expected t=0 ns" and 0 steps.
        {
            std::atomic<int> old_steps{0};
            std::ostringstream old_err;
            struct RestoreCerr
            {
                std::streambuf* saved = nullptr;
                ~RestoreCerr() { std::cerr.rdbuf(saved); }
            } const cerr_guard{std::cerr.rdbuf(old_err.rdbuf())};
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateOld",
                                                "--autonomous-batch-start", "--no-control"};
            const auto argv = argv_of(args);
            const int rc = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime) { ++old_steps; });
            });
            CHECK_EQ(rc, 1);
            CHECK_EQ(old_steps.load(), 0);
            CHECK(contains(old_err.str(), "expected t=0 ns"));
        }

        // (b) Happy late-join at t = 20ms (paused) with --initial-inputs, Hub Ready, and bidirectional CAN.
        std::atomic<int> setter_calls{0};
        std::atomic<std::int64_t> u_val{0};
        std::mutex late_mutex;
        std::vector<std::pair<std::int64_t, std::int64_t>> late_steps;
        std::vector<std::pair<std::int64_t, std::uint8_t>> late_rx_from_b;
        std::atomic<int> late_exit{-1};
        std::thread late_thread([&] {
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "Late20",
                                                "--autonomous-late-join", "--initial-inputs", init_file};
            const auto argv = argv_of(args);
            const EcuMainOptions late_opts{.name = "Late20", .step = 10ms};
            late_exit.store(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), late_opts, [&](Ecu& ecu) {
                ecu.input(
                    "in.u", [&] { return u_val.load(std::memory_order_acquire); },
                    [&](std::int64_t v) {
                        setter_calls.fetch_add(1, std::memory_order_relaxed);
                        u_val.store(v, std::memory_order_release);
                    });
                auto& bus = ecu.can("CAN1");
                bus.on_frame([&](const can::TimedFrame& f) {
                    if (f.frame.id == 0x120u && f.frame.length >= 1)
                    {
                        const std::lock_guard lock(late_mutex);
                        late_rx_from_b.emplace_back(
                            std::chrono::duration_cast<std::chrono::milliseconds>(f.time.time_since_epoch()).count(),
                            f.frame.data[0]);
                    }
                });
                ecu.on_step([&](SimTime now) {
                    const auto ms =
                        std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count();
                    const auto u = u_val.load(std::memory_order_acquire);
                    {
                        const std::lock_guard lock(late_mutex);
                        late_steps.emplace_back(ms, u);
                    }
                    static_cast<void>(bus.send(
                        can::Frame{0x121u, can::IdFormat::Standard, 1, {static_cast<std::uint8_t>(u & 0xFF)}}));
                });
            }));
        });

        CHECK(wait_for_cond([&] { return hub_has_ready(hub, "Late20"); }));
        CHECK(wait_for_cond([&] {
            const std::lock_guard lock(late_mutex);
            return !late_steps.empty();
        }));
        CHECK_EQ(setter_calls.load(), 1);
        CHECK_EQ(u_val.load(), 42);

        controller.run_until(SimTime{} + 40ms);
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{} + 40ms));
        CHECK(wait_for_cond([&] {
            const std::lock_guard lock(late_mutex);
            return late_steps.size() >= 3u && !late_rx_from_b.empty();
        }));
        CHECK(wait_for_cond([&] {
            const std::lock_guard lock(can_mutex);
            return b_rx_from_late.size() >= 2u;
        }));

        // Assert exact step snapshot while still paused, before controller.stop() exits time sync.
        {
            const std::lock_guard lock(late_mutex);
            CHECK_EQ(late_steps.size(), 3u);
            CHECK_EQ(late_steps[0].first, 20);
            CHECK_EQ(late_steps[0].second, 42);
            CHECK_EQ(late_steps[1].first, 30);
            CHECK_EQ(late_steps[1].second, 42);
            CHECK_EQ(late_steps[2].first, 40);
            CHECK_EQ(late_steps[2].second, 42);
            CHECK(!late_rx_from_b.empty());
        }

        controller.stop("done");
        late_thread.join();
        b_thread.join();

        CHECK_EQ(late_exit.load(), 0);
        {
            const std::lock_guard lock(can_mutex);
            CHECK(b_rx_from_late.size() >= 2u);
            CHECK_EQ(b_rx_from_late[0].second, std::uint8_t{42});
        }
    }

    // 2. Happy late-join at t = 0ms (paused).
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        UnsynchronizedAnchor anchor(registry.uri);
        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Anchor"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = true;
        vehicle_sil::SimulationController controller(c);

        controller.start(scaled_timeout(60s));
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));

        std::mutex steps_mutex;
        std::vector<std::int64_t> step_ms;
        std::atomic<int> exit_code{-1};
        std::thread ecu_thread([&] {
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "Late0",
                                                "--autonomous-late-join", "--no-control"};
            const auto argv = argv_of(args);
            exit_code.store(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime now) {
                    const std::lock_guard lock(steps_mutex);
                    step_ms.push_back(
                        std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
                });
            }));
        });

        CHECK(wait_for_cond([&] {
            const std::lock_guard lock(steps_mutex);
            return !step_ms.empty();
        }));
        controller.run_until(SimTime{} + 20ms);
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{} + 20ms));
        CHECK(wait_for_cond([&] {
            const std::lock_guard lock(steps_mutex);
            return step_ms.size() >= 3u;
        }));
        {
            const std::lock_guard lock(steps_mutex);
            CHECK_EQ(step_ms.size(), 3u);
            CHECK_EQ(step_ms[0], 0);
            CHECK_EQ(step_ms[1], 10);
            CHECK_EQ(step_ms[2], 20);
        }
        controller.stop("done");
        ecu_thread.join();

        CHECK_EQ(exit_code.load(), 0);
    }

    // 3. Happy late-join while simulation is actively advancing (unpaused).
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"RunnerB"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 5ms, .start_paused = false, .speed = 0.25};
        c.autonomous_participants = true;
        vehicle_sil::SimulationController controller(c);

        std::atomic<std::int64_t> b_now_ms{-1};
        std::thread b_thread([&] {
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "RunnerB",
                                                "--autonomous-batch-start", "--no-control"};
            const auto argv = argv_of(args);
            const EcuMainOptions b_opts{.name = "RunnerB", .step = 5ms};
            static_cast<void>(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), b_opts, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime now) {
                    b_now_ms.store(
                        std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count(),
                        std::memory_order_release);
                });
            }));
        });

        controller.start(scaled_timeout(60s));
        CHECK(wait_for_cond([&] { return b_now_ms.load(std::memory_order_acquire) >= 15; }));

        std::mutex steps_mutex;
        std::vector<std::int64_t> late_ms;
        std::atomic<int> exit_code{-1};
        std::thread late_thread([&] {
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateActive",
                                                "--autonomous-late-join", "--no-control"};
            const auto argv = argv_of(args);
            exit_code.store(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime now) {
                    const std::lock_guard lock(steps_mutex);
                    late_ms.push_back(
                        std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
                });
            }));
        });

        CHECK(wait_for_cond([&] {
            const std::lock_guard lock(steps_mutex);
            return late_ms.size() >= 3u;
        }));
        controller.stop("done");
        late_thread.join();
        b_thread.join();

        CHECK_EQ(exit_code.load(), 0);
        const std::lock_guard lock(steps_mutex);
        CHECK(late_ms.size() >= 3u);
        CHECK(late_ms[0] > 0);
        for (std::size_t k = 1; k < late_ms.size(); ++k)
        {
            CHECK_EQ(late_ms[k] - late_ms[k - 1], 10);
        }
    }
}

TEST_CASE(ecu_main_autonomous_late_join_paused_pre_first_step_stops)
{
    namespace control = vehicle_sil::control;
    namespace orch = SilKit::Services::Orchestration;

    const ScopedEndWait end_wait_guard(scaled_timeout(10s));

    enum class StopKind
    {
        ControllerStop,
        ControllerAbort,
        PeerRequestStop,
#ifndef _WIN32
        StdinEof,
        SigTerm,
#endif
    };

    const std::vector<StopKind> kinds{
        StopKind::ControllerStop,
        StopKind::ControllerAbort,
        StopKind::PeerRequestStop,
#ifndef _WIN32
        StopKind::StdinEof,
        StopKind::SigTerm,
#endif
    };

    for (const StopKind kind : kinds)
    {
        // Controller (step 5ms) is paused at 20ms, while a second virtual-time participant
        // PeerHold is held in CommunicationInitialized (unannounced timePoint = -1ns). LatePreStep
        // joins, reaches Running + Hub Ready, and stays at steps_completed == 0 deterministically
        // until stopped (matching concurrent late-join startup while paused).
        const vehicle_sil::unit::InProcessRegistry registry;

        vehicle_sil::ParticipantRuntimeOptions hub_opts;
        hub_opts.participant_name = "WatchHub";
        hub_opts.registry_uri = registry.uri;
        vehicle_sil::ParticipantRuntime hub_runtime(hub_opts);
        control::Hub hub;
        vehicle_sil::control_silkit::HubTransport hub_transport(hub, hub_runtime);

        vehicle_sil::ParticipantRuntimeOptions anchor_opts;
        anchor_opts.participant_name = "Anchor";
        anchor_opts.registry_uri = registry.uri;
        anchor_opts.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        vehicle_sil::ParticipantRuntime anchor(anchor_opts);
        anchor.start(scaled_timeout(60s));

        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Anchor"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 5ms, .start_paused = false};
        c.autonomous_participants = true;
        vehicle_sil::SimulationController controller(c);
        controller.pause_at(SimTime{} + 20ms);
        controller.start(scaled_timeout(60s));
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{} + 20ms));

        vehicle_sil::ParticipantRuntimeOptions hold_opts;
        hold_opts.participant_name = "PeerHold";
        hold_opts.registry_uri = registry.uri;
        hold_opts.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        hold_opts.virtual_time = vehicle_sil::VirtualTimeOptions{.step = 10ms};
        vehicle_sil::ParticipantRuntime peer_hold(hold_opts);
        std::atomic<bool> hold_comm_ready{false};
        peer_hold.set_step_handler([](SimTime, vehicle_sil::SimDuration) {});
        peer_hold.set_communication_ready_handler_async([&] {
            hold_comm_ready.store(true, std::memory_order_release);
        });
        std::thread hold_starter([&] {
            try
            {
                peer_hold.start(scaled_timeout(60s));
            }
            catch (...)
            {
            }
        });
        HoldGuard hold_guard{&peer_hold, &hold_starter};
        CHECK(wait_for_cond([&] { return hold_comm_ready.load(std::memory_order_acquire); }));

#ifndef _WIN32
        int pipe_fds[2] = {-1, -1};
        int saved_stdin = -1;
        struct StdinGuard
        {
            int* saved = nullptr;
            int* rfd = nullptr;
            int* wfd = nullptr;
            ~StdinGuard()
            {
                if (wfd != nullptr && *wfd >= 0)
                {
                    ::close(*wfd);
                    *wfd = -1;
                }
                if (saved != nullptr && *saved >= 0)
                {
                    ::dup2(*saved, STDIN_FILENO);
                    ::close(*saved);
                    *saved = -1;
                }
                if (rfd != nullptr && *rfd >= 0)
                {
                    ::close(*rfd);
                    *rfd = -1;
                }
                ::unsetenv(vehicle_sil::detail::kCooperativeStopStdinVariable.data());
            }
        } const stdin_guard{&saved_stdin, &pipe_fds[0], &pipe_fds[1]};

        if (kind == StopKind::StdinEof)
        {
            CHECK_EQ(::pipe(pipe_fds), 0);
            saved_stdin = ::dup(STDIN_FILENO);
            CHECK(saved_stdin >= 0);
            CHECK_EQ(::dup2(pipe_fds[0], STDIN_FILENO), STDIN_FILENO);
            CHECK_EQ(::setenv(vehicle_sil::detail::kCooperativeStopStdinVariable.data(), "1", 1), 0);
        }

        struct SigTermGuard
        {
            bool restore = false;
            struct sigaction prev{};
            ~SigTermGuard()
            {
                if (restore)
                {
                    ::sigaction(SIGTERM, &prev, nullptr);
                }
            }
        } sigterm_guard;
        if (kind == StopKind::SigTerm)
        {
            if (::sigaction(SIGTERM, nullptr, &sigterm_guard.prev) == 0 && sigterm_guard.prev.sa_handler == SIG_IGN)
            {
                struct sigaction dfl{};
                dfl.sa_handler = SIG_DFL;
                sigemptyset(&dfl.sa_mask);
                if (::sigaction(SIGTERM, &dfl, nullptr) == 0)
                {
                    sigterm_guard.restore = true;
                }
            }
        }
#endif

        std::atomic<int> late_steps{0};
        std::atomic<int> late_exit{-1};
        bool peer_stop_threw_sim_error = false;
        std::string peer_stop_err;
        std::optional<vehicle_sil::Simulation> direct_sim;
        if (kind == StopKind::PeerRequestStop)
        {
            vehicle_sil::SilKitOptions opts;
            opts.registry_uri = registry.uri;
            opts.controller = false;
            opts.autonomous_late_join = true;
            opts.start_timeout = scaled_timeout(30s);
            direct_sim.emplace(opts);
            auto& ecu = direct_sim->add_ecu("LatePreStep", 10ms);
            ecu.on_step([&](SimTime) { ++late_steps; });
        }

        std::thread late_thread([&] {
            if (kind == StopKind::PeerRequestStop)
            {
                try
                {
                    direct_sim->run();
                    late_exit.store(0);
                }
                catch (const vehicle_sil::SimulationError& e)
                {
                    peer_stop_threw_sim_error = true;
                    peer_stop_err = e.what();
                    late_exit.store(1);
                }
                return;
            }
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LatePreStep",
                                                "--autonomous-late-join"};
            const auto argv = argv_of(args);
            const EcuMainOptions late_opts{.name = "LatePreStep", .step = 10ms};
            late_exit.store(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), late_opts, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime) { ++late_steps; });
            }));
        });
        struct LateGuard
        {
            vehicle_sil::SimulationController& ctrl;
            std::thread& t;
            ~LateGuard()
            {
                if (t.joinable())
                {
                    ctrl.stop("late cleanup");
                    t.join();
                }
            }
        } const late_guard{controller, late_thread};

        const bool ready = wait_for_cond([&] {
            const bool ctrl_running =
                controller.runtime().peer_status("LatePreStep").state == orch::ParticipantState::Running;
            if (kind == StopKind::PeerRequestStop)
            {
                return ctrl_running && direct_sim->peer("LatePreStep").runtime().state() == orch::ParticipantState::Running;
            }
            return ctrl_running && hub_has_ready(hub, "LatePreStep");
        });
        const int steps_before = late_steps.load();

        const auto stop_started = std::chrono::steady_clock::now();
        if (kind == StopKind::ControllerStop)
        {
            controller.stop("stop before first step");
        }
        else if (kind == StopKind::ControllerAbort)
        {
            controller.abort();
        }
        else if (kind == StopKind::PeerRequestStop)
        {
            direct_sim->peer("LatePreStep").request_stop("voluntary pre-step stop");
        }
#ifndef _WIN32
        else if (kind == StopKind::StdinEof)
        {
            ::close(pipe_fds[1]);
            pipe_fds[1] = -1;
        }
        else if (kind == StopKind::SigTerm)
        {
            CHECK_EQ(::raise(SIGTERM), 0);
        }
#endif
        late_thread.join();
        const auto stop_elapsed = std::chrono::steady_clock::now() - stop_started;

        if (kind != StopKind::ControllerStop && kind != StopKind::ControllerAbort)
        {
            controller.stop("cleanup");
        }
        anchor.stop("cleanup");

        const int expected_exit = [&] {
            if (kind == StopKind::PeerRequestStop)
            {
                return 1;
            }
#ifndef _WIN32
            if (kind == StopKind::SigTerm)
            {
                return vehicle_sil::ecu_executable::kExitInterrupted;
            }
#endif
            return 0;
        }();
        CHECK(ready);
        CHECK_EQ(steps_before, 0);
        CHECK_EQ(late_exit.load(), expected_exit);
        if (kind == StopKind::PeerRequestStop)
        {
            CHECK(peer_stop_threw_sim_error);
            CHECK(contains(peer_stop_err, "LatePreStep"));
            CHECK(contains(peer_stop_err, "stopped itself before the simulation ended"));
        }
        CHECK_EQ(late_steps.load(), 0);
        // Must not stall for end_wait (scaled 10s) waiting for a first step while paused.
        CHECK(stop_elapsed < scaled_timeout(5s));
    }
}

TEST_CASE(ecu_main_autonomous_late_join_controller_states_and_races)
{
    namespace control = vehicle_sil::control;
    namespace orch = SilKit::Services::Orchestration;

    // 1. Controller already Shutdown (still connected) -> exit 0, 0 steps.
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::ParticipantRuntimeOptions anchor_opts;
        anchor_opts.participant_name = "Anchor";
        anchor_opts.registry_uri = registry.uri;
        anchor_opts.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        vehicle_sil::ParticipantRuntime anchor(anchor_opts);
        anchor.start(scaled_timeout(60s));

        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Anchor"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = true;
        vehicle_sil::SimulationController controller(c);
        controller.start(scaled_timeout(60s));
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
        controller.stop("already done");
        CHECK(controller.runtime().wait_until_finished(scaled_timeout(30s))
              == std::optional(orch::ParticipantState::Shutdown));

        std::atomic<int> steps{0};
        const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateEnded",
                                            "--autonomous-late-join", "--no-control"};
        const auto argv = argv_of(args);
        const int rc = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
            ecu.on_step([&](SimTime) { ++steps; });
        });
        anchor.stop("cleanup");
        CHECK_EQ(rc, 0);
        CHECK_EQ(steps.load(), 0);
    }

    // 2. Controller already Error (connected) -> exit 1, 0 steps;
    //    AND Error + cooperative stdin EOF together -> STILL exit 1 (Error never masked by EOF!).
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::ParticipantRuntimeOptions c;
        c.participant_name = "SimulationController";
        c.registry_uri = registry.uri;
        c.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        c.virtual_time = vehicle_sil::VirtualTimeOptions{.step = 10ms};
        vehicle_sil::ParticipantRuntime fake_controller(c);
        fake_controller.set_step_handler([](SimTime, vehicle_sil::SimDuration) {});
        fake_controller.start(scaled_timeout(60s));
        fake_controller.report_failure("controller error");
        CHECK(wait_for_cond([&] { return fake_controller.state() == orch::ParticipantState::Error; }));

        // (a) Without stdin EOF
        {
            std::atomic<int> steps{0};
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateErr",
                                                "--autonomous-late-join", "--no-control"};
            const auto argv = argv_of(args);
            const int rc = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime) { ++steps; });
            });
            CHECK_EQ(rc, 1);
            CHECK_EQ(steps.load(), 0);
        }

#ifndef _WIN32
        // (b) With closed cooperative stdin pipe EOF simultaneously -> Error MUST still win (exit 1)!
        {
            int pipe_fds[2] = {-1, -1};
            CHECK_EQ(::pipe(pipe_fds), 0);
            ::close(pipe_fds[1]);
            pipe_fds[1] = -1;
            const int saved_stdin = ::dup(STDIN_FILENO);
            CHECK(saved_stdin >= 0);
            struct RestoreStdin
            {
                int saved = -1;
                int rfd = -1;
                ~RestoreStdin()
                {
                    if (saved >= 0)
                    {
                        ::dup2(saved, STDIN_FILENO);
                        ::close(saved);
                    }
                    if (rfd >= 0)
                    {
                        ::close(rfd);
                    }
                    ::unsetenv(vehicle_sil::detail::kCooperativeStopStdinVariable.data());
                }
            } const restore{saved_stdin, pipe_fds[0]};
            CHECK_EQ(::dup2(pipe_fds[0], STDIN_FILENO), STDIN_FILENO);
            CHECK_EQ(::setenv(vehicle_sil::detail::kCooperativeStopStdinVariable.data(), "1", 1), 0);

            std::atomic<int> steps{0};
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateErrEof",
                                                "--autonomous-late-join", "--no-control"};
            const auto argv = argv_of(args);
            const int rc = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime) { ++steps; });
            });
            CHECK_EQ(rc, 1);
            CHECK_EQ(steps.load(), 0);
        }
#endif
        fake_controller.stop("cleanup");
    }

    // 2c. Controller transitions Running -> Error while Late is entering post-start watch
    //     (+ simultaneous stdin EOF on POSIX): hold CommunicationReady until BOTH
    //     SimulationController == Error is observed by LateRunErr's monitor AND stdin pipe EOF is
    //     present, so both conditions exist on watch_without_controller() entry. Error must win (exit 1).
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::ParticipantRuntimeOptions c;
        c.participant_name = "SimulationController";
        c.registry_uri = registry.uri;
        c.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        c.virtual_time = vehicle_sil::VirtualTimeOptions{.step = 10ms};
        vehicle_sil::ParticipantRuntime fake_controller(c);
        fake_controller.set_step_handler([](SimTime, vehicle_sil::SimDuration) {});
        fake_controller.start(scaled_timeout(60s));

#ifndef _WIN32
        int pipe_fds[2] = {-1, -1};
        CHECK_EQ(::pipe(pipe_fds), 0);
        const int saved_stdin = ::dup(STDIN_FILENO);
        CHECK(saved_stdin >= 0);
        struct RestoreStdin
        {
            int saved = -1;
            int rfd = -1;
            int* wfd = nullptr;
            ~RestoreStdin()
            {
                if (wfd != nullptr && *wfd >= 0)
                {
                    ::close(*wfd);
                    *wfd = -1;
                }
                if (saved >= 0)
                {
                    ::dup2(saved, STDIN_FILENO);
                    ::close(saved);
                }
                if (rfd >= 0)
                {
                    ::close(rfd);
                }
                ::unsetenv(vehicle_sil::detail::kCooperativeStopStdinVariable.data());
            }
        } const restore{saved_stdin, pipe_fds[0], &pipe_fds[1]};
        CHECK_EQ(::dup2(pipe_fds[0], STDIN_FILENO), STDIN_FILENO);
        CHECK_EQ(::setenv(vehicle_sil::detail::kCooperativeStopStdinVariable.data(), "1", 1), 0);
#endif

        std::atomic<bool> late_comm_ready{false};
        std::atomic<bool> late_saw_ctrl_error{false};
        bool threw_sim_error = false;
        std::string sim_error;

        vehicle_sil::SilKitOptions opts;
        opts.registry_uri = registry.uri;
        opts.controller = false;
        opts.autonomous_late_join = true;
        opts.start_timeout = scaled_timeout(30s);
        std::optional<vehicle_sil::Simulation> sim;
        {
#ifndef _WIN32
            const vehicle_sil::detail::ScopedCooperativeStopStdin scoped_eof(true);
#endif
            sim.emplace(opts);
        }
        auto& ecu = sim->add_ecu("LateRunErr", 10ms);
        auto& late_rt = sim->peer("LateRunErr").runtime();
        late_rt.set_peer_status_observer([&](const std::string& who, const vehicle_sil::PeerStatus& st) {
            if (who == "SimulationController" && st.state == orch::ParticipantState::Error)
            {
                late_saw_ctrl_error.store(true, std::memory_order_release);
            }
        });
        late_rt.set_communication_ready_handler_async([&] { late_comm_ready.store(true, std::memory_order_release); });
        ecu.on_step([](SimTime) {});

        std::thread late_thread([&] {
            try
            {
                sim->run();
            }
            catch (const vehicle_sil::SimulationError& e)
            {
                threw_sim_error = true;
                sim_error = e.what();
            }
        });
        struct LateReleaseGuard
        {
            vehicle_sil::ParticipantRuntime& rt;
            std::thread& t;
            ~LateReleaseGuard()
            {
                if (t.joinable())
                {
                    static_cast<void>(rt.complete_communication_ready());
                    t.join();
                }
            }
        } const late_guard{late_rt, late_thread};

        CHECK(wait_for_cond([&] { return late_comm_ready.load(std::memory_order_acquire); }));
        fake_controller.report_failure("mid-run controller crash");
        CHECK(wait_for_cond([&] { return late_saw_ctrl_error.load(std::memory_order_acquire); }));
#ifndef _WIN32
        ::close(pipe_fds[1]);
        pipe_fds[1] = -1;
#endif
        static_cast<void>(late_rt.complete_communication_ready());
        late_thread.join();
        fake_controller.stop("cleanup");
        CHECK(threw_sim_error);
        CHECK(contains(sim_error, "SimulationController: left the simulation abnormally (state Error)"));
    }

    // 3. Controller absent / already disconnected:
    //    (a) Short --start-timeout-ms -> StartTimeoutError (exit 3, 0 steps), single timeout budget.
    //    (b) With cooperative stdin pipe EOF -> exit 0 promptly with 0 steps (does not wait for long timeout).
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        {
            std::atomic<int> steps{0};
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateAbsent",
                                                "--autonomous-late-join", "--start-timeout-ms", "200", "--no-control"};
            const auto argv = argv_of(args);
            const int rc = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime) { ++steps; });
            });
            CHECK_EQ(rc, 3);
            CHECK_EQ(steps.load(), 0);
        }
#ifndef _WIN32
        {
            int pipe_fds[2] = {-1, -1};
            CHECK_EQ(::pipe(pipe_fds), 0);
            ::close(pipe_fds[1]);
            pipe_fds[1] = -1;
            const int saved_stdin = ::dup(STDIN_FILENO);
            CHECK(saved_stdin >= 0);
            struct RestoreStdin
            {
                int saved = -1;
                int rfd = -1;
                ~RestoreStdin()
                {
                    if (saved >= 0)
                    {
                        ::dup2(saved, STDIN_FILENO);
                        ::close(saved);
                    }
                    if (rfd >= 0)
                    {
                        ::close(rfd);
                    }
                    ::unsetenv(vehicle_sil::detail::kCooperativeStopStdinVariable.data());
                }
            } const restore{saved_stdin, pipe_fds[0]};
            CHECK_EQ(::dup2(pipe_fds[0], STDIN_FILENO), STDIN_FILENO);
            CHECK_EQ(::setenv(vehicle_sil::detail::kCooperativeStopStdinVariable.data(), "1", 1), 0);

            std::atomic<int> steps{0};
            const auto start_timeout_ms =
                std::chrono::duration_cast<std::chrono::milliseconds>(scaled_timeout(30s)).count();
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateAbsentEof",
                                                "--autonomous-late-join", "--start-timeout-ms",
                                                std::to_string(start_timeout_ms), "--no-control"};
            const auto argv = argv_of(args);
            const auto t0 = std::chrono::steady_clock::now();
            const int rc = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime) { ++steps; });
            });
            CHECK_EQ(rc, 0);
            CHECK_EQ(steps.load(), 0);
            CHECK(std::chrono::steady_clock::now() - t0 < scaled_timeout(15s));
        }
#endif
    }

    // 3b. Controller was Connected + Running on the same registry, then completely Disconnected
    //     BEFORE late-joiner starts -> strictly 0 steps, never spins or hangs (exit 3 on timeout,
    //     or clean exit 0 on cooperative stdin EOF). Also confirms real SIL Kit disconnect states
    //     on an observer participant (never leaving Running && !is_peer_connected).
    {
        // (a) Graceful Running (stepped to 10ms) -> Shutdown -> Destroyed on the same registry.
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::ParticipantRuntimeOptions anchor_opts;
        anchor_opts.participant_name = "Anchor";
        anchor_opts.registry_uri = registry.uri;
        anchor_opts.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        vehicle_sil::ParticipantRuntime anchor(anchor_opts);
        anchor.start(scaled_timeout(60s));

        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Anchor"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 5ms, .start_paused = false};
        c.autonomous_participants = true;
        auto controller = std::make_unique<vehicle_sil::SimulationController>(c);
        controller->pause_at(SimTime{} + 10ms);
        controller->start(scaled_timeout(60s));
        CHECK(controller->wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{} + 10ms));
        CHECK(wait_for_cond([&] {
            anchor.refresh_peer_statuses();
            return anchor.is_peer_connected("SimulationController")
                   && anchor.peer_status("SimulationController").state == orch::ParticipantState::Running;
        }));

        controller->stop("finished before late join");
        CHECK(controller->runtime().wait_until_finished(scaled_timeout(30s))
              == std::optional(orch::ParticipantState::Shutdown));
        controller.reset();

        CHECK(wait_for_cond([&] { return !anchor.is_peer_connected("SimulationController"); }));
        anchor.refresh_peer_statuses();
        CHECK(!anchor.is_peer_connected("SimulationController"));
        CHECK(anchor.peer_status("SimulationController").state == orch::ParticipantState::Shutdown);

        {
            std::atomic<int> steps{0};
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateAfterDisconnect",
                                                "--autonomous-late-join", "--start-timeout-ms", "200", "--no-control"};
            const auto argv = argv_of(args);
            const int rc = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime) { ++steps; });
            });
            CHECK_EQ(rc, 3);
            CHECK_EQ(steps.load(), 0);
        }
#ifndef _WIN32
        {
            int pipe_fds[2] = {-1, -1};
            CHECK_EQ(::pipe(pipe_fds), 0);
            ::close(pipe_fds[1]);
            pipe_fds[1] = -1;
            const int saved_stdin = ::dup(STDIN_FILENO);
            CHECK(saved_stdin >= 0);
            struct RestoreStdin
            {
                int saved = -1;
                int rfd = -1;
                ~RestoreStdin()
                {
                    if (saved >= 0)
                    {
                        ::dup2(saved, STDIN_FILENO);
                        ::close(saved);
                    }
                    if (rfd >= 0)
                    {
                        ::close(rfd);
                    }
                    ::unsetenv(vehicle_sil::detail::kCooperativeStopStdinVariable.data());
                }
            } const restore{saved_stdin, pipe_fds[0]};
            CHECK_EQ(::dup2(pipe_fds[0], STDIN_FILENO), STDIN_FILENO);
            CHECK_EQ(::setenv(vehicle_sil::detail::kCooperativeStopStdinVariable.data(), "1", 1), 0);

            std::atomic<int> steps{0};
            const auto start_timeout_ms =
                std::chrono::duration_cast<std::chrono::milliseconds>(scaled_timeout(30s)).count();
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateAfterDisconnectEof",
                                                "--autonomous-late-join", "--start-timeout-ms",
                                                std::to_string(start_timeout_ms), "--no-control"};
            const auto argv = argv_of(args);
            const auto t0 = std::chrono::steady_clock::now();
            const int rc = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime) { ++steps; });
            });
            CHECK_EQ(rc, 0);
            CHECK_EQ(steps.load(), 0);
            CHECK(std::chrono::steady_clock::now() - t0 < scaled_timeout(15s));
        }
#endif
        anchor.stop("cleanup");
    }
    {
        // (b) Abrupt disconnect from Running without Stop(): real SIL Kit's
        //     SystemMonitor::OnParticipantDisconnected delivers Error("Connection Lost")
        //     synchronously before erasing _connectedParticipants, so an observer sees
        //     (!is_peer_connected, Error) rather than Running && !is_peer_connected, and a
        //     subsequent late-joiner on the same registry executes strictly 0 steps (exit 3).
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::ParticipantRuntimeOptions anchor_opts;
        anchor_opts.participant_name = "Anchor";
        anchor_opts.registry_uri = registry.uri;
        anchor_opts.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        vehicle_sil::ParticipantRuntime anchor(anchor_opts);
        anchor.start(scaled_timeout(60s));

        auto raw_ctrl = SilKit::CreateParticipant(
            SilKit::Config::ParticipantConfigurationFromString(
                vehicle_sil::default_participant_configuration(registry.uri)),
            "SimulationController", registry.uri);
        auto* raw_lifecycle = raw_ctrl->CreateLifecycleService({orch::OperationMode::Autonomous});
        auto raw_done = raw_lifecycle->StartLifecycle();
        CHECK(wait_for_cond([&] {
            anchor.refresh_peer_statuses();
            return anchor.is_peer_connected("SimulationController")
                   && anchor.peer_status("SimulationController").state == orch::ParticipantState::Running;
        }));

        raw_ctrl.reset();
        static_cast<void>(raw_done);

        CHECK(wait_for_cond([&] { return !anchor.is_peer_connected("SimulationController"); }));
        anchor.refresh_peer_statuses();
        CHECK(!anchor.is_peer_connected("SimulationController"));
        CHECK(anchor.peer_status("SimulationController").state == orch::ParticipantState::Error);

        std::atomic<int> steps{0};
        const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateAfterAbruptDisconnect",
                                            "--autonomous-late-join", "--start-timeout-ms", "200", "--no-control"};
        const auto argv = argv_of(args);
        const int rc = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
            ecu.on_step([&](SimTime) { ++steps; });
        });
        anchor.stop("cleanup");
        CHECK_EQ(rc, 3);
        CHECK_EQ(steps.load(), 0);
    }

    // 4. Reject pre-Running (CommunicationInitialized / ReadyToRun) jump-ahead:
    //    While SimulationController is held in CommunicationInitialized, late-join must NOT start;
    //    once SimulationController enters Running, late-join proceeds cleanly.
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::ParticipantRuntimeOptions c;
        c.participant_name = "SimulationController";
        c.registry_uri = registry.uri;
        c.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        c.virtual_time = vehicle_sil::VirtualTimeOptions{.step = 10ms};
        vehicle_sil::ParticipantRuntime fake_controller(c);
        fake_controller.set_step_handler([](SimTime, vehicle_sil::SimDuration) {});
        std::atomic<bool> comm_ready{false};
        fake_controller.set_communication_ready_handler_async([&] { comm_ready.store(true, std::memory_order_release); });

        std::thread ctrl_starter([&] { fake_controller.start(scaled_timeout(60s)); });
        struct CtrlStarterGuard
        {
            vehicle_sil::ParticipantRuntime& rt;
            std::thread& t;
            ~CtrlStarterGuard()
            {
                static_cast<void>(rt.complete_communication_ready());
                if (t.joinable())
                {
                    t.join();
                }
            }
        } const ctrl_starter_guard{fake_controller, ctrl_starter};
        CHECK(wait_for_cond([&] { return comm_ready.load(std::memory_order_acquire); }));

        // Short fault timeout while controller is still pre-Running -> must time out (exit 3, 0 steps).
        {
            std::atomic<int> steps{0};
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateTooEarly",
                                                "--autonomous-late-join", "--start-timeout-ms", "200", "--no-control"};
            const auto argv = argv_of(args);
            const int rc = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime) { ++steps; });
            });
            CHECK_EQ(rc, 3);
            CHECK_EQ(steps.load(), 0);
        }

        // Park late_thread in wait_for_peer_change while fake_controller is still in
        // CommunicationInitialized, then release fake_controller into Running.
        std::atomic<bool> late_saw_comm_init{false};
        std::atomic<int> steps{0};
        std::atomic<int> rc{-1};
        std::thread late_thread([&] {
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateTooEarly",
                                                "--autonomous-late-join", "--no-control"};
            const auto argv = argv_of(args);
            rc.store(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                auto& rt = dynamic_cast<vehicle_sil::Peer&>(ecu).runtime();
                rt.set_peer_status_observer([&](const std::string& who, const vehicle_sil::PeerStatus& st) {
                    if (who == "SimulationController" && st.state == orch::ParticipantState::CommunicationInitialized)
                    {
                        late_saw_comm_init.store(true, std::memory_order_release);
                    }
                });
                ecu.on_step([&](SimTime) { ++steps; });
            }));
        });
        CHECK(wait_for_cond([&] { return late_saw_comm_init.load(std::memory_order_acquire); }));
        CHECK_EQ(steps.load(), 0);

        // Release controller into Running -> parked late_thread wakes and starts cleanly.
        fake_controller.complete_communication_ready();
        ctrl_starter.join();
        CHECK(fake_controller.state() == orch::ParticipantState::Running);

        CHECK(wait_for_cond([&] { return steps.load() >= 1; }));
        fake_controller.stop("done");
        late_thread.join();
        CHECK_EQ(rc.load(), 0);
        CHECK(steps.load() >= 1);
    }

    // 4b. Single shared start_timeout budget across pre-start gate and start_together():
    //     Hold SimulationController in CommunicationInitialized for ~60% of start_timeout, then
    //     release it to Running while stalling the late-join peer's CommunicationReady.
    //     StartTimeoutError must expire on the remaining budget (strictly less than start_timeout).
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::ParticipantRuntimeOptions c;
        c.participant_name = "SimulationController";
        c.registry_uri = registry.uri;
        c.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        c.virtual_time = vehicle_sil::VirtualTimeOptions{.step = 10ms};
        vehicle_sil::ParticipantRuntime fake_controller(c);
        fake_controller.set_step_handler([](SimTime, vehicle_sil::SimDuration) {});
        std::atomic<bool> ctrl_comm_ready{false};
        fake_controller.set_communication_ready_handler_async(
            [&] { ctrl_comm_ready.store(true, std::memory_order_release); });

        std::thread ctrl_starter([&] { fake_controller.start(scaled_timeout(60s)); });
        struct CtrlStarterGuard
        {
            vehicle_sil::ParticipantRuntime& rt;
            std::thread& t;
            ~CtrlStarterGuard()
            {
                static_cast<void>(rt.complete_communication_ready());
                if (t.joinable())
                {
                    t.join();
                }
            }
        } const ctrl_starter_guard{fake_controller, ctrl_starter};
        CHECK(wait_for_cond([&] { return ctrl_comm_ready.load(std::memory_order_acquire); }));

        const auto total_budget = scaled_timeout(2000ms);
        const auto gate_hold = scaled_timeout(1200ms); // 60% of total_budget

        vehicle_sil::SilKitOptions opts;
        opts.registry_uri = registry.uri;
        opts.controller = false;
        opts.autonomous_late_join = true;
        opts.start_timeout = total_budget;
        vehicle_sil::Simulation sim(opts);
        auto& ecu = sim.add_ecu("LateBudget", 10ms);
        auto& late_rt = sim.peer("LateBudget").runtime();
        std::atomic<bool> late_saw_comm_init{false};
        std::atomic<bool> late_comm_ready{false};
        late_rt.set_peer_status_observer([&](const std::string& who, const vehicle_sil::PeerStatus& st) {
            if (who == "SimulationController" && st.state == orch::ParticipantState::CommunicationInitialized)
            {
                late_saw_comm_init.store(true, std::memory_order_release);
            }
        });
        late_rt.set_communication_ready_handler_async([&] { late_comm_ready.store(true, std::memory_order_release); });
        ecu.on_step([](SimTime) {});

        bool threw_start_timeout = false;
        std::string timeout_msg;
        std::thread late_thread([&] {
            try
            {
                sim.run();
            }
            catch (const vehicle_sil::StartTimeoutError& e)
            {
                threw_start_timeout = true;
                timeout_msg = e.what();
            }
        });

        CHECK(wait_for_cond([&] { return late_saw_comm_init.load(std::memory_order_acquire); }));
        std::this_thread::sleep_for(gate_hold);
        fake_controller.complete_communication_ready();
        ctrl_starter.join();
        late_thread.join();
        fake_controller.stop("cleanup");

        CHECK(threw_start_timeout);
        CHECK(late_comm_ready.load(std::memory_order_acquire));
        const std::string_view marker = "did not reach Running within ";
        const auto pos = timeout_msg.find(marker);
        CHECK(pos != std::string::npos);
        if (pos != std::string::npos)
        {
            const auto ms_pos = timeout_msg.find(" ms", pos + marker.size());
            CHECK(ms_pos != std::string::npos);
            if (ms_pos != std::string::npos)
            {
                const auto reported_ms = std::stoll(timeout_msg.substr(pos + marker.size(), ms_pos - (pos + marker.size())));
                CHECK(reported_ms > 0);
                // After spending ~60% in the pre-start gate, remaining budget passed to
                // start_together() must be strictly less than 75% of total_budget (never double-spent).
                const auto max_remaining_ms = (total_budget.count() * 75) / 100;
                CHECK(reported_ms < max_remaining_ms);
            }
        }
    }

    // 5. Concurrent Running -> Shutdown -> Destroyed race:
    //    LateRace never hangs and finishes cleanly with exit 0 (observed normal shutdown, possibly
    //    after running steps if it joined before stop completed) or exit 3 (StartTimeoutError if
    //    controller had already disconnected before Running was confirmed), never exit 1 or crash.
    for (int round = 0; round < 6; ++round)
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::ParticipantRuntimeOptions anchor_opts;
        anchor_opts.participant_name = "Anchor";
        anchor_opts.registry_uri = registry.uri;
        anchor_opts.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        vehicle_sil::ParticipantRuntime anchor(anchor_opts);
        anchor.start(scaled_timeout(60s));

        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Anchor"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = true;
        auto controller = std::make_unique<vehicle_sil::SimulationController>(c);
        controller->start(scaled_timeout(60s));
        CHECK(controller->wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));

        std::atomic<int> exit_code{-1};
        std::atomic<int> steps{0};
        std::thread late_thread([&] {
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateRace",
                                                "--autonomous-late-join", "--start-timeout-ms", "1000", "--no-control"};
            const auto argv = argv_of(args);
            exit_code.store(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime) { ++steps; });
            }));
        });

        controller->stop("race stop");
        controller.reset();
        late_thread.join();
        anchor.stop("cleanup");
        const int rc = exit_code.load();
        CHECK(rc == 0 || rc == 3);
        if (rc == 3)
        {
            CHECK_EQ(steps.load(), 0);
        }
    }

    // 6. Same-registry participant name reuse (next valid operation):
    //    (a) Immediately after a paused pre-first-step cooperative stdin EOF exit (steps == 0,
    //        exit 0) -> rejoin with the exact same participant name on the same live registry ->
    //        runs steps and exits cleanly with zero NameInUseError.
#ifndef _WIN32
    {
        const ScopedEndWait end_wait_guard(scaled_timeout(10s));
        const vehicle_sil::unit::InProcessRegistry registry;

        vehicle_sil::ParticipantRuntimeOptions hub_opts;
        hub_opts.participant_name = "WatchHub";
        hub_opts.registry_uri = registry.uri;
        vehicle_sil::ParticipantRuntime hub_runtime(hub_opts);
        control::Hub hub;
        vehicle_sil::control_silkit::HubTransport hub_transport(hub, hub_runtime);

        vehicle_sil::ParticipantRuntimeOptions anchor_opts;
        anchor_opts.participant_name = "Anchor";
        anchor_opts.registry_uri = registry.uri;
        anchor_opts.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        vehicle_sil::ParticipantRuntime anchor(anchor_opts);
        anchor.start(scaled_timeout(60s));

        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Anchor"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 5ms, .start_paused = false};
        c.autonomous_participants = true;
        vehicle_sil::SimulationController controller(c);
        controller.pause_at(SimTime{} + 20ms);
        controller.start(scaled_timeout(60s));
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{} + 20ms));

        vehicle_sil::ParticipantRuntimeOptions hold_opts;
        hold_opts.participant_name = "PeerHoldReuse";
        hold_opts.registry_uri = registry.uri;
        hold_opts.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        hold_opts.virtual_time = vehicle_sil::VirtualTimeOptions{.step = 10ms};
        std::optional<vehicle_sil::ParticipantRuntime> peer_hold;
        peer_hold.emplace(hold_opts);
        std::atomic<bool> hold_comm_ready{false};
        peer_hold->set_step_handler([](SimTime, vehicle_sil::SimDuration) {});
        peer_hold->set_communication_ready_handler_async(
            [&] { hold_comm_ready.store(true, std::memory_order_release); });
        std::thread hold_starter([&] {
            try
            {
                peer_hold->start(scaled_timeout(60s));
            }
            catch (...)
            {
            }
        });
        HoldGuard hold_guard{&*peer_hold, &hold_starter};
        CHECK(wait_for_cond([&] { return hold_comm_ready.load(std::memory_order_acquire); }));

        // First join: paused pre-first-step cooperative stdin EOF exit (rc1 == 0, steps1 == 0).
        {
            int pipe_fds[2] = {-1, -1};
            CHECK_EQ(::pipe(pipe_fds), 0);
            const int saved_stdin = ::dup(STDIN_FILENO);
            CHECK(saved_stdin >= 0);
            struct StdinGuard
            {
                int* saved = nullptr;
                int* rfd = nullptr;
                int* wfd = nullptr;
                ~StdinGuard()
                {
                    if (wfd != nullptr && *wfd >= 0)
                    {
                        ::close(*wfd);
                        *wfd = -1;
                    }
                    if (saved != nullptr && *saved >= 0)
                    {
                        ::dup2(*saved, STDIN_FILENO);
                        ::close(*saved);
                        *saved = -1;
                    }
                    if (rfd != nullptr && *rfd >= 0)
                    {
                        ::close(*rfd);
                        *rfd = -1;
                    }
                    ::unsetenv(vehicle_sil::detail::kCooperativeStopStdinVariable.data());
                }
            };
            int saved_fd = saved_stdin;
            const StdinGuard stdin_guard{&saved_fd, &pipe_fds[0], &pipe_fds[1]};
            CHECK_EQ(::dup2(pipe_fds[0], STDIN_FILENO), STDIN_FILENO);
            CHECK_EQ(::setenv(vehicle_sil::detail::kCooperativeStopStdinVariable.data(), "1", 1), 0);

            std::atomic<int> steps1{0};
            std::atomic<int> rc1{-1};
            std::thread late1([&] {
                const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateReuseEof",
                                                    "--autonomous-late-join"};
                const auto argv = argv_of(args);
                const EcuMainOptions opts{.name = "LateReuseEof", .step = 10ms};
                rc1.store(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), opts, [&](Ecu& ecu) {
                    ecu.on_step([&](SimTime) { ++steps1; });
                }));
            });
            CHECK(wait_for_cond([&] {
                return controller.runtime().peer_status("LateReuseEof").state == orch::ParticipantState::Running
                       && hub_has_ready(hub, "LateReuseEof");
            }));
            CHECK_EQ(steps1.load(), 0);
            ::close(pipe_fds[1]);
            pipe_fds[1] = -1;
            late1.join();
            CHECK_EQ(rc1.load(), 0);
            CHECK_EQ(steps1.load(), 0);
        }

        // Second join: immediately reuse the exact same participant name on the same live registry.
        std::mutex steps2_mutex;
        std::vector<std::int64_t> steps2_ms;
        std::atomic<int> rc2{-1};
        std::thread late2([&] {
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateReuseEof",
                                                "--autonomous-late-join"};
            const auto argv = argv_of(args);
            const EcuMainOptions opts{.name = "LateReuseEof", .step = 10ms};
            rc2.store(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), opts, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime now) {
                    const std::lock_guard lock(steps2_mutex);
                    steps2_ms.push_back(
                        std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
                });
            }));
        });
        struct Late2Guard
        {
            vehicle_sil::SimulationController& ctrl;
            std::thread& t;
            ~Late2Guard()
            {
                if (t.joinable())
                {
                    ctrl.stop("reuse cleanup");
                    t.join();
                }
            }
        } const late2_guard{controller, late2};

        hold_guard.release();
        peer_hold.reset();
        CHECK(wait_for_cond([&] {
            const std::lock_guard lock(steps2_mutex);
            return !steps2_ms.empty();
        }));
        controller.run_until(SimTime{} + 40ms);
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{} + 40ms));
        CHECK(wait_for_cond([&] {
            const std::lock_guard lock(steps2_mutex);
            return steps2_ms.size() >= 3u;
        }));
        {
            const std::lock_guard lock(steps2_mutex);
            CHECK_EQ(steps2_ms.size(), 3u);
            CHECK_EQ(steps2_ms[0], 20);
            CHECK_EQ(steps2_ms[1], 30);
            CHECK_EQ(steps2_ms[2], 40);
        }
        controller.stop("done");
        late2.join();
        anchor.stop("cleanup");
        CHECK_EQ(rc2.load(), 0);
    }
#endif

    //    (b) Immediately after a StartTimeoutError (exit 3, steps == 0) -> start controller on the
    //        same live registry -> rejoin with the exact same participant name -> runs steps and
    //        exits cleanly with zero NameInUseError.
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        {
            std::atomic<int> steps1{0};
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateReuseTimeout",
                                                "--autonomous-late-join", "--start-timeout-ms", "200", "--no-control"};
            const auto argv = argv_of(args);
            const int rc1 = vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime) { ++steps1; });
            });
            CHECK_EQ(rc1, 3);
            CHECK_EQ(steps1.load(), 0);
        }

        vehicle_sil::ParticipantRuntimeOptions anchor_opts;
        anchor_opts.participant_name = "Anchor";
        anchor_opts.registry_uri = registry.uri;
        anchor_opts.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        vehicle_sil::ParticipantRuntime anchor(anchor_opts);
        anchor.start(scaled_timeout(60s));

        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Anchor"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = true;
        vehicle_sil::SimulationController controller(c);
        controller.start(scaled_timeout(60s));
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));

        std::mutex steps2_mutex;
        std::vector<std::int64_t> steps2_ms;
        std::atomic<int> rc2{-1};
        std::thread late2([&] {
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateReuseTimeout",
                                                "--autonomous-late-join", "--no-control"};
            const auto argv = argv_of(args);
            rc2.store(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                ecu.on_step([&](SimTime now) {
                    const std::lock_guard lock(steps2_mutex);
                    steps2_ms.push_back(
                        std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
                });
            }));
        });
        struct Late2Guard
        {
            vehicle_sil::SimulationController& ctrl;
            std::thread& t;
            ~Late2Guard()
            {
                if (t.joinable())
                {
                    ctrl.stop("reuse cleanup");
                    t.join();
                }
            }
        } const late2_guard{controller, late2};

        CHECK(wait_for_cond([&] {
            const std::lock_guard lock(steps2_mutex);
            return !steps2_ms.empty();
        }));
        controller.run_until(SimTime{} + 20ms);
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{} + 20ms));
        CHECK(wait_for_cond([&] {
            const std::lock_guard lock(steps2_mutex);
            return steps2_ms.size() >= 3u;
        }));
        {
            const std::lock_guard lock(steps2_mutex);
            CHECK_EQ(steps2_ms.size(), 3u);
            CHECK_EQ(steps2_ms[0], 0);
            CHECK_EQ(steps2_ms[1], 10);
            CHECK_EQ(steps2_ms[2], 20);
        }
        controller.stop("done");
        late2.join();
        anchor.stop("cleanup");
        CHECK_EQ(rc2.load(), 0);
    }
}

TEST_CASE(ecu_main_autonomous_late_join_direct_simulation_and_self_stop)
{
    namespace orch = SilKit::Services::Orchestration;

    // 1. Voluntary peer.request_stop() while Controller is Running fails the ECU (exit 1, never 0).
    {
        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::ParticipantRuntimeOptions anchor_opts;
        anchor_opts.participant_name = "Anchor";
        anchor_opts.registry_uri = registry.uri;
        anchor_opts.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        vehicle_sil::ParticipantRuntime anchor(anchor_opts);
        anchor.start(scaled_timeout(60s));

        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Anchor"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = true;
        vehicle_sil::SimulationController controller(c);
        controller.start(scaled_timeout(60s));
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));

        std::atomic<bool> self_stopped{false};
        std::atomic<int> exit_code{-1};
        std::thread late_thread([&] {
            const std::vector<std::string> args{"--registry-uri", registry.uri, "--name", "LateSelfStop",
                                                "--autonomous-late-join", "--no-control"};
            const auto argv = argv_of(args);
            exit_code.store(vehicle_sil::ecu_main(static_cast<int>(argv.size()), argv.data(), kOptions, [&](Ecu& ecu) {
                auto& peer = dynamic_cast<vehicle_sil::Peer&>(ecu);
                ecu.on_step([&](SimTime) {
                    if (!self_stopped.exchange(true))
                    {
                        peer.request_stop("voluntary self-stop");
                    }
                });
            }));
        });

        late_thread.join();
        controller.stop("cleanup");
        anchor.stop("cleanup");
        CHECK(self_stopped.load());
        CHECK_EQ(exit_code.load(), 1);
    }

    // 1b. Multi-ECU Simulation(autonomous_late_join=true): voluntary peer.request_stop() while
    //     paused pre-first-step exits promptly (does not stall end_wait) and names the stopping peer.
    {
        const ScopedEndWait end_wait_guard(scaled_timeout(10s));

        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::ParticipantRuntimeOptions anchor_opts;
        anchor_opts.participant_name = "Anchor";
        anchor_opts.registry_uri = registry.uri;
        anchor_opts.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        vehicle_sil::ParticipantRuntime anchor(anchor_opts);
        anchor.start(scaled_timeout(60s));

        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Anchor"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 5ms, .start_paused = false};
        c.autonomous_participants = true;
        vehicle_sil::SimulationController controller(c);
        controller.pause_at(SimTime{} + 20ms);
        controller.start(scaled_timeout(60s));
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{} + 20ms));

        vehicle_sil::ParticipantRuntimeOptions hold_opts;
        hold_opts.participant_name = "PeerHoldMulti";
        hold_opts.registry_uri = registry.uri;
        hold_opts.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        hold_opts.virtual_time = vehicle_sil::VirtualTimeOptions{.step = 10ms};
        vehicle_sil::ParticipantRuntime peer_hold(hold_opts);
        std::atomic<bool> hold_comm_ready{false};
        peer_hold.set_step_handler([](SimTime, vehicle_sil::SimDuration) {});
        peer_hold.set_communication_ready_handler_async(
            [&] { hold_comm_ready.store(true, std::memory_order_release); });
        std::thread hold_starter([&] {
            try
            {
                peer_hold.start(scaled_timeout(60s));
            }
            catch (...)
            {
            }
        });
        HoldGuard hold_guard{&peer_hold, &hold_starter};
        CHECK(wait_for_cond([&] { return hold_comm_ready.load(std::memory_order_acquire); }));

        vehicle_sil::SilKitOptions opts;
        opts.registry_uri = registry.uri;
        opts.controller = false;
        opts.autonomous_late_join = true;
        opts.start_timeout = scaled_timeout(30s);
        vehicle_sil::Simulation sim(opts);
        std::atomic<int> steps_a{0};
        std::atomic<int> steps_b{0};
        auto& a = sim.add_ecu("LateMultiA", 10ms);
        auto& b = sim.add_ecu("LateMultiB", 10ms);
        a.on_step([&](SimTime) { ++steps_a; });
        b.on_step([&](SimTime) { ++steps_b; });

        bool threw_sim_error = false;
        std::string sim_err;
        std::thread sim_thread([&] {
            try
            {
                sim.run();
            }
            catch (const vehicle_sil::SimulationError& e)
            {
                threw_sim_error = true;
                sim_err = e.what();
            }
        });
        struct SimGuard
        {
            vehicle_sil::SimulationController& ctrl;
            std::thread& t;
            ~SimGuard()
            {
                if (t.joinable())
                {
                    ctrl.stop("multi-ecu cleanup");
                    t.join();
                }
            }
        } const sim_guard{controller, sim_thread};

        CHECK(wait_for_cond([&] {
            return controller.runtime().peer_status("LateMultiA").state == orch::ParticipantState::Running
                   && controller.runtime().peer_status("LateMultiB").state == orch::ParticipantState::Running
                   && sim.peer("LateMultiB").runtime().state() == orch::ParticipantState::Running;
        }));
        const auto stop_started = std::chrono::steady_clock::now();
        sim.peer("LateMultiB").request_stop("voluntary multi-ecu pre-step stop");
        sim_thread.join();
        const auto stop_elapsed = std::chrono::steady_clock::now() - stop_started;

        controller.stop("cleanup");
        anchor.stop("cleanup");

        CHECK(threw_sim_error);
        CHECK(contains(sim_err, "LateMultiB"));
        CHECK(contains(sim_err, "stopped itself before the simulation ended"));
        CHECK_EQ(steps_a.load(), 0);
        CHECK_EQ(steps_b.load(), 0);
        CHECK(stop_elapsed < scaled_timeout(5s));
    }

    // 2. Direct C++ Simulation(SilKitOptions{.controller=false, .autonomous_late_join=true})
    //    ignores piped stdin EOF when cooperative_stop_stdin is not opted in.
#ifndef _WIN32
    {
        int pipe_fds[2] = {-1, -1};
        CHECK_EQ(::pipe(pipe_fds), 0);
        ::close(pipe_fds[1]);
        pipe_fds[1] = -1;
        const int saved_stdin = ::dup(STDIN_FILENO);
        CHECK(saved_stdin >= 0);
        struct RestoreStdin
        {
            int saved = -1;
            int rfd = -1;
            ~RestoreStdin()
            {
                if (saved >= 0)
                {
                    ::dup2(saved, STDIN_FILENO);
                    ::close(saved);
                }
                if (rfd >= 0)
                {
                    ::close(rfd);
                }
            }
        } const restore{saved_stdin, pipe_fds[0]};
        CHECK_EQ(::dup2(pipe_fds[0], STDIN_FILENO), STDIN_FILENO);
        CHECK(vehicle_sil::detail::stdin_is_dedicated_pipe());
        CHECK(vehicle_sil::detail::poll_stdin_pipe_eof());

        const vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::ParticipantRuntimeOptions anchor_opts;
        anchor_opts.participant_name = "Anchor";
        anchor_opts.registry_uri = registry.uri;
        anchor_opts.lifecycle_mode = vehicle_sil::LifecycleMode::Autonomous;
        vehicle_sil::ParticipantRuntime anchor(anchor_opts);
        anchor.start(scaled_timeout(60s));

        vehicle_sil::SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Anchor"};
        c.time_control = vehicle_sil::TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = true;
        vehicle_sil::SimulationController controller(c);
        controller.start(scaled_timeout(60s));
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));

        std::atomic<bool> sim_returned{false};
        std::atomic<int> steps{0};
        std::string sim_error;
        std::thread sim_thread([&] {
            try
            {
                vehicle_sil::SilKitOptions opts;
                opts.registry_uri = registry.uri;
                opts.controller = false;
                opts.autonomous_late_join = true;
                opts.start_timeout = scaled_timeout(30s);
                vehicle_sil::Simulation sim(opts);
                auto& ecu = sim.add_ecu("DirectLateEcu", 10ms);
                ecu.on_step([&](SimTime) { ++steps; });
                sim.run();
            }
            catch (const std::exception& e)
            {
                sim_error = e.what();
            }
            sim_returned.store(true, std::memory_order_release);
        });

        CHECK(wait_for_cond([&] { return steps.load() >= 1; }));
        controller.run_until(SimTime{} + 20ms);
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{} + 20ms));
        CHECK(wait_for_cond([&] { return steps.load() >= 3; }));
        CHECK(!sim_returned.load(std::memory_order_acquire));
        CHECK_EQ(steps.load(), 3);
        CHECK(controller.runtime().peer_status("DirectLateEcu").state == orch::ParticipantState::Running);

        controller.stop("done");
        sim_thread.join();
        anchor.stop("cleanup");
        CHECK(sim_error.empty());
    }
#endif
}
