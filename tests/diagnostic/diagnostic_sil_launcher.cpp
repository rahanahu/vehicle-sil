// SPDX-License-Identifier: MIT
//
// Process-level tests of vehicle_sil_diagnostic (the SIL entrypoint):
//   describe          --describe prints valid ECU JSON with DIAG_CAN raw CAN network and diagnostic outputs
//   local             --local --run-for-ms 200 exits 0 without SIL Kit or Vector XL
//   silkit-roundtrip  runs vehicle_sil_diagnostic against a real sil-kit-registry, controller, and
//                     responder peer and verifies 0x701 -> 0x709 completes on the real SIL Kit path
#include "diagnostic_core.hpp"
#include "launcher_support.hpp"
#include "test_timeout_scale.hpp"

#include "vehicle_sil/cli/args.hpp"
#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/json/json_reader.hpp"
#include "vehicle_sil/process/process.hpp"
#include "vehicle_sil/simulation/simulation.hpp"

#include <chrono>
#include <filesystem>
#include <iostream>
#include <string>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace std::chrono_literals;
using namespace vehicle_sil::test;
using namespace vehicle_sil::diagnostic_example;
namespace cli = vehicle_sil::cli;

namespace {

struct Options
{
    fs::path registry;
    fs::path diagnostic;
    fs::path workDir;
    std::string scenario;
    std::chrono::milliseconds timeout{60000};
};

Options parse(int argc, char** argv)
{
    const cli::Args args(argc, argv);
    Options o;
    o.registry = args.required("registry");
    o.diagnostic = args.required("diagnostic");
    o.workDir = args.required("work-dir");
    o.scenario = args.required("scenario");
    o.timeout = scaled_timeout(args.millis("timeout-ms", o.timeout));
    return o;
}

int run_describe(const Options& o)
{
    const fs::path outPath = o.workDir / "describe.json";
    const auto deadline = std::chrono::steady_clock::now() + o.timeout;
    ChildProcess proc(o.diagnostic, {"--describe"}, outPath);
    const auto code = wait_or_kill(proc, deadline);
    const std::string text = read_file(outPath);

    bool ok = expect(code == 0, "describe exit code " + exit_code_text(code) + ", expected 0");
    const auto parsed = vehicle_sil::json::parse_json(text);
    ok = expect(parsed.ok() && parsed.value->is_object(), "describe JSON parsed: " + parsed.error) && ok;
    if (parsed.ok() && parsed.value->is_object())
    {
        const auto& root = *parsed.value->as_object();
        const auto strField = [](const vehicle_sil::json::JsonObject& obj, std::string_view key) -> std::string {
            const auto* v = obj.find(key);
            return (v != nullptr && v->as_string() != nullptr) ? *v->as_string() : std::string{};
        };
        ok = expect(strField(root, "name") == "Diagnostic", "describe name == Diagnostic") && ok;
        const auto* netsVal = root.find("networks");
        const auto* networks = netsVal != nullptr ? netsVal->as_array() : nullptr;
        ok = expect(networks != nullptr && networks->size() == 1u, "describe has 1 network") && ok;
        if (networks != nullptr && !networks->empty() && (*networks)[0].is_object())
        {
            const auto& net = *(*networks)[0].as_object();
            ok = expect(strField(net, "name") == kBusName, "network name == DIAG_CAN") && ok;
            ok = expect(strField(net, "kind") == "can", "network kind == can") && ok;
            ok = expect(strField(net, "use") == "raw", "network use == raw") && ok;
        }
        bool sawResultVar = false;
        const auto* varsVal = root.find("variables");
        if (varsVal != nullptr && varsVal->as_array() != nullptr)
        {
            for (const auto& v : *varsVal->as_array())
            {
                if (v.is_object() && strField(*v.as_object(), "name") == "diagnostic.result")
                {
                    sawResultVar = true;
                }
            }
        }
        ok = expect(sawResultVar, "describe lists diagnostic.result output") && ok;
        bool sawVectorXlDirect = false;
        bool sawInitialInputs = false;
        std::string lastFeature;
        const auto* featuresVal = root.find("features");
        if (featuresVal != nullptr && featuresVal->as_array() != nullptr)
        {
            for (const auto& f : *featuresVal->as_array())
            {
                if (const auto* s = f.as_string())
                {
                    lastFeature = *s;
                    if (*s == vehicle_sil::ecu_executable::kFeatureVectorXlDirect)
                    {
                        sawVectorXlDirect = true;
                    }
                    if (*s == vehicle_sil::ecu_executable::kFeatureInitialInputs)
                    {
                        sawInitialInputs = true;
                    }
                }
            }
        }
        ok = expect(sawInitialInputs, "describe lists initial-inputs feature") && ok;
        ok = expect(sawVectorXlDirect, "describe lists vector-xl-direct feature") && ok;
        ok = expect(lastFeature == vehicle_sil::ecu_executable::kFeatureVectorXlDirect,
                    "describe appends vector-xl-direct at end of features") &&
             ok;
    }
    if (!ok)
    {
        dump_log(outPath);
    }
    return ok ? 0 : 1;
}

int run_local(const Options& o)
{
    const fs::path logPath = o.workDir / "local.log";
    const auto deadline = std::chrono::steady_clock::now() + o.timeout;
    ChildProcess proc(o.diagnostic, {"--local", "--run-for-ms", "200"}, logPath);
    const auto code = wait_or_kill(proc, deadline);
    const bool ok = expect(code == 0, "local exit code " + exit_code_text(code) + ", expected 0");
    if (!ok)
    {
        dump_log(logPath);
    }
    return ok ? 0 : 1;
}

class SilResponder
{
public:
    explicit SilResponder(vehicle_sil::Ecu& ecu, std::size_t* requestCount)
      : channel_(ecu.can(std::string(kBusName))), requestCount_(requestCount)
    {
        channel_.on_frame([this](const vehicle_sil::can::TimedFrame& tf) {
            if (tf.frame.format == vehicle_sil::can::IdFormat::Standard && tf.frame.id == kRequestId &&
                tf.frame.length == 1)
            {
                ++(*requestCount_);
                static_cast<void>(channel_.send(vehicle_sil::can::Frame::standard(kResponseId, {tf.frame.data[0]})));
            }
        });
    }

private:
    vehicle_sil::can::RawChannel& channel_;
    std::size_t* requestCount_;
};

int run_silkit_roundtrip(const Options& o)
{
    RegistryProcess registry(o.registry, o.workDir);
    const fs::path diagLog = o.workDir / "diagnostic.log";
    const auto deadline = std::chrono::steady_clock::now() + o.timeout;
    const auto startLimit = std::max<std::chrono::milliseconds>(o.timeout - 10s, 5s);

    vehicle_sil::SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = registry.uri();
    ctrlOpts.required_participants = {"Diagnostic", "SilResponder"};
    ctrlOpts.stop_at = 250ms;
    ctrlOpts.time_control = vehicle_sil::TimeControlOptions{};
    vehicle_sil::SimulationController controller(std::move(ctrlOpts));
    vehicle_sil::control::Hub hub;
    vehicle_sil::control_silkit::HubTransport transport(hub, controller.runtime());

    ChildProcess diagProc(o.diagnostic,
                          {"--registry-uri", registry.uri(), "--sample-every-step", "--start-timeout-ms",
                           std::to_string(startLimit.count())},
                          diagLog);

    std::size_t requestsSeen = 0;
    std::string responderError;
    std::thread responderThread([&] {
        try
        {
            vehicle_sil::SilKitOptions opts;
            opts.registry_uri = registry.uri();
            opts.controller = false;
            opts.start_timeout = startLimit;
            vehicle_sil::Simulation sim(opts);
            sim.add<SilResponder>("SilResponder", kDefaultStep, &requestsSeen);
            sim.run();
        }
        catch (const std::exception& e)
        {
            responderError = e.what();
        }
    });

    controller.start(startLimit);
    const auto endState = controller.wait_until_finished(startLimit);
    const bool ctrlOk = endState == SilKit::Services::Orchestration::ParticipantState::Shutdown;
    const auto diagCode = wait_or_kill(diagProc, deadline);
    responderThread.join();

    auto readOutput = [&](const std::string& varName) -> std::optional<std::int64_t> {
        const auto snapshot = hub.latest("Diagnostic");
        if (snapshot == nullptr)
        {
            return std::nullopt;
        }
        for (const auto& peer : hub.peers())
        {
            if (peer.participant != "Diagnostic")
            {
                continue;
            }
            for (std::size_t i = 0; i < peer.schema.size() && i < snapshot->values.size(); ++i)
            {
                if (peer.schema[i].name == varName)
                {
                    if (const auto* val = std::get_if<std::int64_t>(&snapshot->values[i]))
                    {
                        return *val;
                    }
                }
            }
        }
        return std::nullopt;
    };

    const auto diagResult = readOutput("diagnostic.result");
    const auto diagSucceeded = readOutput("diagnostic.succeeded");

    bool ok = expect(responderError.empty(), "responder error: " + responderError);
    ok = expect(ctrlOk, "in-process SimulationController shut down cleanly") && ok;
    ok = expect(diagCode == 0, "diagnostic exit code " + exit_code_text(diagCode) + ", expected 0") && ok;
    ok = expect(requestsSeen == 1u, "responder saw " + std::to_string(requestsSeen) + " request(s), expected 1") && ok;
    ok = expect(diagResult == static_cast<std::int64_t>(RequestOutcome::Succeeded),
                "vehicle_sil_diagnostic reported diagnostic.result == succeeded") &&
         ok;
    ok = expect(diagSucceeded == 1, "vehicle_sil_diagnostic reported diagnostic.succeeded == 1") && ok;
    if (!ok)
    {
        dump_log(diagLog);
    }
    return ok ? 0 : 1;
}

} // namespace

int main(int argc, char** argv)
{
    try
    {
        check_timeout_scale();
        const Options o = parse(argc, argv);
        fs::create_directories(o.workDir);
        if (o.scenario == "describe")
        {
            return run_describe(o);
        }
        if (o.scenario == "local")
        {
            return run_local(o);
        }
        if (o.scenario == "silkit-roundtrip")
        {
            return run_silkit_roundtrip(o);
        }
        std::cerr << "unknown scenario: " << o.scenario << "\n";
        return cli::kExitUsage;
    }
    catch (const std::exception& e)
    {
        std::cerr << "error: " << e.what() << "\n";
        return 1;
    }
}
