// SPDX-License-Identifier: MIT
//
// vehicle_sil_launch's run as a library (run_file()), whose hub the caller keeps from the start
// window on (RunObservers::before_start), and ECUs in their
// own processes (run_test_ecu.cpp, behaviour "variables"): a parameter written in the window
// before the start is accepted by every ECU and seen by its step at 0; when the simulation has
// reached stop_at_ms, the hub has the values of the last steps before it; nothing arrived late.
//
// usage: vehicle_sil_launch_control_test <test ECU executable> <scratch directory> <process helper> <part>
#include "failure_trace.hpp"
#include "launch_control_test_support.hpp"
#include "launch_individual_start_test.hpp"
#include "test_timeout_scale.hpp"
#include "time_commands_internal.hpp"
#include "topics.hpp"

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/scenario/timeline.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/launch/events.hpp"
#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/runner/detail/run_detail.hpp"
#include "vehicle_sil/process/child_process.hpp"
#include "participant_runtime_probe.hpp"
#include "process_test_hooks.hpp"

#include <silkit/config/IParticipantConfiguration.hpp>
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

#ifdef VEHICLE_SIL_TEST_HAS_CONTROL_GRPC
#include "vehicle_sil/control/v1/control.grpc.pb.h"
#include <grpcpp/grpcpp.h>
#endif

#include <silkit/SilKit.hpp>
#include <silkit/services/orchestration/all.hpp>
#include <silkit/services/pubsub/all.hpp>

#include <algorithm>
#include <array>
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
#include <span>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace {

using namespace std::chrono_literals;
using vehicle_sil::test::scaled_timeout;
using namespace vehicle_sil;
namespace fs = std::filesystem;
/// The source of a stop request where the run does not read it (RunObservers::interrupt_name names it).
constexpr int kAnySource = 1;

using launch::test_control_support::require;
using launch::test_control_support::wait_pid_gone;
using launch::test_control_support::yaml_quote;
#ifndef _WIN32
using launch::test_control_support::process_alive_posix;
#endif

/// The request of a run of the file sim.yaml in `dir`.
launch::RunRequest sim_of(const fs::path& dir)
{
    launch::RunRequest request;
    request.host.config = process::utf8_from_path(dir / "sim.yaml");
    return request;
}

/// The value of `name` in the hub's latest sample of `peer`.
control::Value value_of(const control::Hub& hub, const std::string& peer, const std::string& name)
{
    const auto snapshot = hub.latest(peer);
    require(snapshot != nullptr, "the hub has no sample of " + peer);
    for (const auto& info : hub.peers())
    {
        if (info.participant != peer)
        {
            continue;
        }
        for (std::size_t i = 0; i < info.schema.size() && i < snapshot->values.size(); ++i)
        {
            if (info.schema[i].name == name)
            {
                return snapshot->values[i];
            }
        }
    }
    throw std::runtime_error(peer + " has no variable " + name);
}

std::string status_text(const control::OperationResult& operation)
{
    std::string out;
    for (const auto& t : operation.targets)
    {
        out += " " + t.peer + "=" + std::to_string(static_cast<int>(t.status)) + (t.reason.empty() ? "" : "(" + t.reason + ")");
    }
    return out;
}

void one_run(const fs::path& ecu, const fs::path& dir, int round)
{
    const std::vector<std::string> names{"Engine", "Brake", "Body"};
    std::string config = "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n";
    for (const auto& name : names)
    {
        config += "  - name: " + name + "\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n";
        std::ofstream(dir / (name + ".behaviour")) << "variables\n";
    }
    std::ofstream(dir / "sim.yaml", std::ios::binary) << config;

    // The run's hub, kept from the window on: read after the run.
    std::shared_ptr<control::Hub> kept;
    std::uint64_t seq = 0;
    std::optional<control::OperationResult> queued;
    std::size_t peers_in_window = 0;
    launch::RunRequest asked = sim_of(dir);
    asked.intent.stop_at_ms = 500;
    vehicle_sil::runner::RunObservers watching;
    launch::RunLent lent;
    vehicle_sil::runner::RunLimits limits;
    watching.before_start = [&](const std::shared_ptr<control::Hub>& given) {
        kept = given;
        control::Hub& h = *given;
        peers_in_window = h.peers().size();
        control::OperationRequest request;
        for (std::size_t i = 0; i < names.size(); ++i)
        {
            request.writes.push_back({names[i], "gain", control::Value{std::int64_t{1000} * round + static_cast<std::int64_t>(i)}});
        }
        seq = h.write(std::move(request));
        queued = h.wait_queued(seq, scaled_timeout(30s));
    };
    std::string lines;
    watching.write_line = [&lines](std::string_view line) { lines += std::string(line) + "\n"; };
    const launch::RunReport report = launch::run_file(asked, watching, lent, limits);
    const std::string shown = "\n--- result ---\n" + launch::format_run_text(report) + "--- lines ---\n" + lines;

    require(report.result() == launch::RunResult::Passed, "the run did not pass" + shown);
    require(report.findings.empty(), "the run has findings" + shown);
    require(report.run.has_value() && report.run->end.simulation == vehicle_sil::runner::SimulationEnd::ReachedStopAt, "the run did not reach stop_at_ms" + shown);
    for (const auto& p : report.run->participants)
    {
        require(p.control == vehicle_sil::runner::ControlLink::Connected, p.name + " is not connected" + shown);
        require(p.control_variables == 8, p.name + " offers " + std::to_string(p.control_variables) + " variables, not 8");
        require(p.control_late_messages == 0, p.name + ": messages arrived late");
    }
    // In the window: every agent had said hello, and each accepted the parameter.
    require(peers_in_window == names.size(), "the window saw " + std::to_string(peers_in_window) + " peers");
    require(queued.has_value(), "the agents did not answer in the window");
    for (const auto& t : queued->targets)
    {
        require(t.status == control::TargetStatus::Queued, "not queued in the window:" + status_text(*queued));
    }
    // The run is over and its parts are gone: the hub is this test's now, with what the agents
    // said last.
    require(kept != nullptr, "the window was not given the run's hub");
    const control::Hub& hub = *kept;
    // Applied in each ECU's step at 0, and seen there by the application.
    const auto result = hub.operation(seq);
    require(result.has_value() && result->done(), "the write is not done");
    for (std::size_t i = 0; i < names.size(); ++i)
    {
        const auto& t = result->targets.at(i);
        require(t.status == control::TargetStatus::Applied && t.applied_at == SimTime{}, "not applied at 0:" + status_text(*result));
        const auto expected = control::Value{std::int64_t{1000} * round + static_cast<std::int64_t>(i)};
        require(value_of(hub, names[i], "gain_at_0") == expected, names[i] + " did not see the parameter in its step at 0");
        // The values of the last step before stop_at_ms (the ECUs step and sample every 10 ms)
        // were there when the simulation ended: nothing is lost at the end.
        const auto snapshot = hub.latest(names[i]);
        require(snapshot->time >= SimTime{} + 490ms, names[i] + ": the last sample is of " +
                                                         std::to_string(snapshot->time.time_since_epoch().count()) + " ns");
        require(std::get<std::int64_t>(value_of(hub, names[i], "ticks")) >= 50, names[i] + ": too few steps in the last sample");
    }
    // The agents have ended with their processes.
    for (const auto& peer : hub.peers())
    {
        require(!peer.connected, peer.participant + " is still connected after the run");
    }
}

/// What is done before the start fails: the simulation has started all the same (nobody is left
/// waiting), and the launcher aborts it at once and says so, instead of "it did not start".
void failing_start(const fs::path& ecu, const fs::path& dir)
{
    std::ofstream(dir / "sim.yaml", std::ios::binary)
        << "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n  - name: Engine\n    command: [" +
               yaml_quote(process::shown_path(ecu)) + "]\n";
    std::ofstream(dir / "Engine.behaviour") << "variables\n";
    launch::RunRequest asked = sim_of(dir);
    vehicle_sil::runner::StopRequests stops;
    vehicle_sil::runner::RunControls controls(stops);
    vehicle_sil::runner::RunObservers watching;
    launch::RunLent lent;
    lent.stops = &stops;
    lent.controls = &controls;
    vehicle_sil::runner::RunLimits limits;
    watching.before_start = [](const std::shared_ptr<control::Hub>&) { throw std::runtime_error("the scenario could not be set up"); };
    std::string lines;
    watching.write_line = [&lines](std::string_view line) { lines += std::string(line) + "\n"; };
    const auto begin = std::chrono::steady_clock::now();
    const launch::RunReport report = launch::run_file(asked, watching, lent, limits);
    const std::string shown = "\n--- result ---\n" + launch::format_run_text(report) + "--- lines ---\n" + lines;
    // Without stop_at_ms the simulation would run for ever: it was ended for the failure.
    require(std::chrono::steady_clock::now() - begin < vehicle_sil::test::scaled_timeout(60s), "the run took too long" + shown);
    require(report.result() == launch::RunResult::Failed, "the run did not fail" + shown);
    require(report.run.has_value() && report.run->end.simulation == vehicle_sil::runner::SimulationEnd::Aborted, "the simulation was not aborted" + shown);
    require(report.findings.size() == 1 && report.findings[0].code == "before-start" &&
                report.findings[0].message.find("the scenario could not be set up") != std::string::npos,
            "the finding says what failed" + shown);
    const auto refused = controls.allowed(vehicle_sil::runner::Operation::RunUntil, vehicle_sil::runner::Entry::ControlServer);
    require(!refused.ok && refused.reason == "not-running" &&
                refused.message.find("what was to be done before it failed: the scenario could not be set up") !=
                    std::string::npos,
            "time commands are refused with why before_start failed: " + refused.message + shown);
    require(lines.find("the simulation started, but what was to be done before it failed") != std::string::npos,
            "the launcher says that the simulation had started" + shown);
    require(report.run->participants.at(0).control == vehicle_sil::runner::ControlLink::Connected, "Engine was connected" + shown);
    require(report.run->participants.at(0).exit.has_value(), "Engine's process was ended and waited for" + shown);
}

/// The same, with a stop request that comes while what is to be done before the start runs: it
/// came during the run, so it does not cut short the wait for the participants to end.
void failing_start_with_a_stop(const fs::path& ecu, const fs::path& dir)
{
    std::ofstream(dir / "sim.yaml", std::ios::binary)
        << "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n  - name: Engine\n    command: [" +
               yaml_quote(process::shown_path(ecu)) + "]\n";
    std::ofstream(dir / "Engine.behaviour") << "variables\n";
    vehicle_sil::runner::StopRequests stops;
    launch::RunRequest asked = sim_of(dir);
    vehicle_sil::runner::RunObservers watching;
    launch::RunLent lent;
    vehicle_sil::runner::RunLimits limits;
    lent.stops = &stops;
    watching.interrupt_name = [] { return std::string("control server stop"); };
    watching.before_start = [&stops](const std::shared_ptr<control::Hub>&) {
        stops.request(kAnySource);
        throw std::runtime_error("the scenario could not be set up");
    };
    std::string lines;
    watching.write_line = [&lines](std::string_view line) { lines += std::string(line) + "\n"; };
    const launch::RunReport report = launch::run_file(asked, watching, lent, limits);
    const std::string shown = "\n--- result ---\n" + launch::format_run_text(report) + "--- lines ---\n" + lines;
    require(report.run.has_value() && !report.run->end.interrupted_while_ending &&
                lines.find("no more waiting for the participants to end") == std::string::npos,
            "the stop before the end of the run did not cut short the wait for the participants" + shown);
}

/// An ECU that offers its variables (--describe) and whose agent says hello but never answers
/// the launcher's probe, and something on the control topics that is no message: the start waits
/// in vain and says which of the two it was, and the run says what it dropped.
void hello_without_an_answer(const fs::path& ecu, const fs::path& dir)
{
    std::ofstream(dir / "sim.yaml", std::ios::binary)
        << "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n  - name: Engine\n    command: [" +
               yaml_quote(process::shown_path(ecu)) + "]\n";
    std::ofstream(dir / "Engine.behaviour") << "variables\n";
    // The ECU itself runs with --no-control behind the launcher's back; the hello under its name
    // comes from this process.
    std::ofstream(dir / "test-ecu-no-control") << "\n";
    namespace topics = control_silkit::detail;
    std::unique_ptr<SilKit::IParticipant> impostor;
    launch::RunRequest asked = sim_of(dir);
    asked.intent.stop_at_ms = 100;
    vehicle_sil::runner::RunObservers watching;
    launch::RunLent lent;
    vehicle_sil::runner::RunLimits limits;
    limits.control_hello_timeout = 700ms;
    std::string lines;
    watching.write_line = [&](std::string_view line) {
        lines += std::string(line) + "\n";
        const std::string_view head = "[vehicle_sil_launch] registry at ";
        if (line.substr(0, head.size()) == head && !impostor)
        {
            const std::string uri(line.substr(head.size()));
            impostor = SilKit::CreateParticipant(
                SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(uri)), "Impostor",
                uri);
            auto* hello_out = impostor->CreateDataPublisher(topics::kHelloTopic, topics::spec(topics::kHelloTopic), 1);
            auto* step_out = impostor->CreateDataPublisher(topics::kStepTopic, topics::spec(topics::kStepTopic), 1);
            control::wire::Hello hello;
            hello.participant = "Engine";
            hello.session = 4711;
            control::wire::Bytes bytes;
            std::string why;
            require(control::wire::encode_hello(hello, bytes, why), why);
            hello_out->Publish(topics::span_of(bytes));
            const control::wire::Bytes junk{'j', 'u', 'n', 'k'};
            step_out->Publish(topics::span_of(junk));
        }
    };
    const launch::RunReport report = launch::run_file(asked, watching, lent, limits);
    impostor.reset();
    fs::remove(dir / "test-ecu-no-control");
    const std::string shown = "\n--- result ---\n" + launch::format_run_text(report) + "--- lines ---\n" + lines;
    require(report.result() == launch::RunResult::Passed, "the run did not pass (the findings are warnings)" + shown);
    const auto& engine = report.run->participants.at(0);
    require(engine.control == vehicle_sil::runner::ControlLink::NoHello && engine.control_hello_seen,
            "Engine said hello and did not answer: no_hello" + shown);
    bool no_answer = false;
    bool dropped = false;
    for (const auto& f : report.findings)
    {
        no_answer = no_answer || (f.code == "control-link-no-hello" && f.participant == "Engine" &&
                                  f.message.find("said hello and then did not answer that it receives the launcher's commands "
                                                 "within 700 ms") != std::string::npos);
        dropped = dropped || (f.code == "control-link-dropped" &&
                              f.message.find("0 hellos it did not take, 1 messages it could not read and 0 messages") !=
                                  std::string::npos);
    }
    require(report.findings.size() == 2 && no_answer && dropped, "the two findings say what happened" + shown);
}

/// The window before the start waits for the agent of every ECU whose --describe offers one, also
/// of an ECU without variables (the launcher reads the counters of its networks from it). Shown by
/// what a wait in vain leaves: the ECU's --describe has no variables (not even the built-in ones of
/// an ecu_main executable) and offers an agent, and it runs with --no-control behind the launcher's
/// back.
void an_ecu_without_variables_is_waited_for(const fs::path& ecu, const fs::path& dir)
{
    std::ofstream(dir / "sim.yaml", std::ios::binary)
        << "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n  - name: Engine\n    command: [" +
               yaml_quote(process::shown_path(ecu)) + "]\n";
    fs::remove(dir / "Engine.behaviour");
    std::ofstream(dir / "test-ecu-no-control") << "\n";
    std::ofstream(dir / "test-ecu-no-variables") << "\n";
    launch::RunRequest asked = sim_of(dir);
    asked.intent.stop_at_ms = 100;
    vehicle_sil::runner::RunObservers watching;
    launch::RunLent lent;
    vehicle_sil::runner::RunLimits limits;
    limits.control_hello_timeout = 300ms;
    std::string lines;
    watching.write_line = [&](std::string_view line) { lines += std::string(line) + "\n"; };
    const launch::RunReport report = launch::run_file(asked, watching, lent, limits);
    fs::remove(dir / "test-ecu-no-control");
    fs::remove(dir / "test-ecu-no-variables");
    const std::string shown = "\n--- result ---\n" + launch::format_run_text(report) + "--- lines ---\n" + lines;
    require(report.run.has_value() && report.result() == launch::RunResult::Passed,
            "the run did not pass (the finding is a warning)" + shown);
    const auto& engine = report.run->participants.at(0);
    require(engine.control == vehicle_sil::runner::ControlLink::NoHello && !engine.control_hello_seen,
            "Engine has no variables and was waited for: no_hello" + shown);
    require(std::any_of(report.findings.begin(), report.findings.end(),
                        [](const auto& f) { return f.code == "control-link-no-hello" && f.participant == "Engine"; }),
            "the finding says that its hello did not come" + shown);
}

vehicle_sil::runner::Command resume_command();

/// A run of one participant that does not describe itself (Body, describe: false) and has a
/// variable map with an entry that does not fit what its agent announces. The window before the
/// start does not wait for its hello (the launcher does not know that it has an agent), so the
/// hello can come at any time. Here the ECU runs with --no-control behind the launcher's back and
/// the hello under its name comes from this process, at the time the part wants:
/// - `in_window`: in the window, after the launcher has looked at the links there (before_start
///   runs right after that look), with the answer that the agent takes commands;
/// - else: once the launcher has said that the simulation runs.
/// Whenever it comes, the result has what does not fit, and the run fails for it.
void a_late_hello(const fs::path& ecu, const fs::path& dir, bool in_window)
{
    std::ofstream(dir / "sim.yaml", std::ios::binary)
        << "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n  - name: Body\n    command: [" +
               yaml_quote(process::shown_path(ecu)) +
               ", --registry-uri, \"{registry_uri}\", --name, \"{name}\"]\n    describe: false\n"
               "    variables:\n      body.fill: { from: levle }\n      body.gain: gain\n";
    fs::remove(dir / "Body.behaviour");
    std::ofstream(dir / "test-ecu-no-control") << "\n";
    namespace topics = control_silkit::detail;
    namespace pubsub = SilKit::Services::PubSub;
    const std::uint64_t session = 4712;
    std::unique_ptr<SilKit::IParticipant> impostor;
    pubsub::IDataPublisher* hello_out = nullptr;
    pubsub::IDataPublisher* submitted_out = nullptr;
    std::atomic<bool> answered{false};
    // The run's hub, from the window on (before_start below). Read by the thread that writes the
    // line "simulation running" too: the window's thread has ended by then.
    std::shared_ptr<control::Hub> hub;
    const auto say_hello = [&](const std::string& as, std::uint64_t with_session) {
        control::wire::Hello hello;
        hello.participant = as;
        hello.session = with_session;
        for (const char* name : {"level", "gain"})
        {
            control::VariableInfo variable;
            variable.name = name;
            hello.schema.push_back(variable);
        }
        control::wire::Bytes bytes;
        std::string why;
        require(control::wire::encode_hello(hello, bytes, why), why);
        hello_out->Publish(topics::span_of(bytes));
    };
    const auto wait_for_peer = [&](const std::string& name) {
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
        while (std::chrono::steady_clock::now() < deadline)
        {
            const auto peers = hub->peers();
            if (std::any_of(peers.begin(), peers.end(), [&](const control::PeerInfo& p) { return p.participant == name; }))
            {
                return true;
            }
            std::this_thread::sleep_for(2ms);
        }
        return false;
    };
    bool hello_arrived = false;
    bool marker_arrived = false;
    launch::RunRequest asked = sim_of(dir);
    asked.intent.stop_at_ms = 100;
    // At max speed the run can reach its stop before the "simulation running" observer sends
    // the hello. The hub ignores new hellos once stopping starts. Hold the first step until
    // the late hello has reached the hub, after the launcher has taken its startup snapshot.
    asked.intent.start_paused = !in_window;
    if (!in_window)
    {
        asked.host.timeout = scaled_timeout(60s);
    }
    runner::StopRequests stops;
    runner::RunControls controls(stops, asked.intent.start_paused);
    vehicle_sil::runner::RunObservers watching;
    launch::RunLent lent;
    lent.controls = &controls;
    vehicle_sil::runner::RunLimits limits;
    watching.before_start = [&](const std::shared_ptr<control::Hub>& given) {
        hub = given;
        if (in_window)
        {
            say_hello("Body", session);
            hello_arrived = wait_for_peer("Body");
            const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
            while (!answered.load() && std::chrono::steady_clock::now() < deadline)
            {
                std::this_thread::sleep_for(2ms);
            }
            // The answer is on its way to the launcher. A message sent after it arrives after it:
            // once this second hello is there, the launcher has the answer.
            say_hello("Marker", session + 1);
            marker_arrived = wait_for_peer("Marker");
        }
    };
    std::string lines;
    watching.write_line = [&](std::string_view line) {
        lines += std::string(line) + "\n";
        const std::string_view head = "[vehicle_sil_launch] registry at ";
        if (line.substr(0, head.size()) == head && !impostor)
        {
            const std::string uri(line.substr(head.size()));
            impostor = SilKit::CreateParticipant(
                SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(uri)), "Impostor",
                uri);
            hello_out = impostor->CreateDataPublisher(topics::kHelloTopic, topics::spec(topics::kHelloTopic), 1);
            submitted_out = impostor->CreateDataPublisher(topics::kSubmittedTopic, topics::spec(topics::kSubmittedTopic), 0);
            impostor->CreateDataSubscriber(
                topics::kCommandTopic, topics::spec(topics::kCommandTopic),
                [&](pubsub::IDataSubscriber*, const pubsub::DataMessageEvent& event) {
                    const auto probe = control::wire::addressed(std::span<const std::uint8_t>(event.data.data(), event.data.size()));
                    if (probe && probe->kind == control::wire::Kind::Probe && probe->session == session)
                    {
                        control::wire::Bytes bytes;
                        control::wire::encode_session(control::wire::Kind::Ready, session, bytes);
                        submitted_out->Publish(topics::span_of(bytes));
                        answered.store(true);
                    }
                });
        }
        if (!in_window && line == "[vehicle_sil_launch] simulation running")
        {
            // After the launcher has looked at the links for the second time (after the start).
            say_hello("Body", session);
            hello_arrived = wait_for_peer("Body");
            require(controls.time().apply(resume_command(), "stdin").accepted, "the late-hello run did not resume");
        }
    };
    const launch::RunReport report = launch::run_file(asked, watching, lent, limits);
    impostor.reset();
    fs::remove(dir / "test-ecu-no-control");
    const std::string shown = "\n--- result ---\n" + launch::format_run_text(report) + "--- lines ---\n" + lines;
    require(hello_arrived && (!in_window || (answered.load() && marker_arrived)), "the hello did not get to the hub" + shown);
    require(report.run.has_value(), "the run did not start" + shown);
    const auto& body = report.run->participants.at(0);
    const std::vector<std::string> problems{"body.fill: the executable has no variable 'levle'"};
    require(body.variable_map_problems == problems, "what does not fit is in the result" + shown);
    require(body.control == (in_window ? vehicle_sil::runner::ControlLink::Connected : vehicle_sil::runner::ControlLink::None),
            in_window ? "an agent that connected in the window is connected" + shown
                      : "the link is as it was at the start" + shown);
    const bool finding = std::any_of(report.findings.begin(), report.findings.end(), [](const auto& f) {
        return f.code == "variable-map-not-applied" && f.participant == "Body";
    });
    require(finding && report.result() == launch::RunResult::Failed, "the run fails for the mapping" + shown);
    const std::string line =
        in_window ? "[vehicle_sil_launch] participant 'Body': variables: 1 of its mappings do not fit the variables its "
                    "control agent announced and are not applied: body.fill: the executable has no variable 'levle'. In "
                    "this run those variables are read under the executable's names and values, and a write to a name of "
                    "these mappings is refused\n"
                  : "[vehicle_sil_launch] participant 'Body': variables: 1 of its mappings do not fit the variables its "
                    "control agent announced, which connected after the simulation had started, and were not applied: "
                    "body.fill: the executable has no variable 'levle'. In this run those variables were read under the "
                    "executable's names and values, and a write to a name of these mappings was refused\n";
    require(lines.find(line) != std::string::npos, "the line of the run about the mapping" + shown);
}

/// The run of a configuration with an ECU (Engine) and, with `stuck`, a participant "Stuck" of this
/// process that joins and never gets ready (its CommunicationReady is never completed), for the
/// limits of the start and the hold before the first step (--start-paused with a control server:
/// here an endpoint that starts nothing). `during_hold` runs on a thread of its own once the
/// launcher says that it stands still before the first step.
struct HoldRun
{
    launch::RunReport report;
    std::string lines;
    bool held = false;
    std::chrono::steady_clock::duration took{};
    /// A control server's stop, tried when the launcher began to ask the participants to stop:
    /// whether it was accepted (empty: not tried).
    std::optional<bool> stop_while_ending{};
};

HoldRun hold_run(const fs::path& ecu, const fs::path& helper, const fs::path& dir, bool stuck, bool start_paused,
                 vehicle_sil::runner::RunControls& controls, std::optional<std::chrono::milliseconds> timeout,
                 const std::function<void()>& during_hold, std::int64_t stop_timeout_ms = 10000,
                 std::int64_t start_timeout_ms = 2000, std::chrono::milliseconds ecu_start_margin = 10000ms)
{
    vehicle_sil::runner::TimeCommands& commands = controls.time();
    std::string config = std::string("vehicle_sil_simulation: 3\n") +
                         "networks: []\nparticipants:\n"
                         "  - name: Engine\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n";
    if (stuck)
    {
        config += "  - name: Stuck\n    describe: false\n    command: [" + yaml_quote(process::shown_path(helper)) +
                  ", --sleep-ms, '600000']\n";
    }
    std::ofstream(dir / "sim.yaml", std::ios::binary) << config;
    fs::remove(dir / "Engine.behaviour");
    std::unique_ptr<SilKit::IParticipant> participant;
    std::thread holder;
    HoldRun out;
    launch::RunRequest asked = sim_of(dir);
    asked.intent.stop_at_ms = 200;
    asked.host.start_timeout_ms = start_timeout_ms;
    asked.host.stop_timeout_ms = stop_timeout_ms;
    vehicle_sil::runner::RunObservers watching;
    launch::RunLent lent;
    vehicle_sil::runner::RunLimits limits;
    limits.ecu_start_margin = ecu_start_margin;
    asked.intent.start_paused = start_paused;
    controls.set_control_server(true); // the endpoint below is the run's control server
    lent.controls = &controls;
    asked.host.timeout = timeout;
    watching.interrupt_name = [] { return std::string("SIGINT"); };
    struct NoServer final : launch::ControlEndpoint
    {
        vehicle_sil::runner::ControlServerInfo start(std::shared_ptr<control::Hub>) override { return {"(test)", false, false}; }
        void end() override {}
    } endpoint;
    lent.control_endpoint = &endpoint;
    watching.write_line = [&](std::string_view line) {
        out.lines += std::string(line) + "\n";
        const std::string_view registry = "[vehicle_sil_launch] registry at ";
        if (stuck && line.substr(0, registry.size()) == registry && !participant)
        {
            const std::string uri(line.substr(registry.size()));
            participant = SilKit::CreateParticipant(
                SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(uri)), "Stuck", uri);
            auto* lifecycle = participant->CreateLifecycleService(
                {SilKit::Services::Orchestration::OperationMode::Coordinated});
            lifecycle->SetCommunicationReadyHandlerAsync([] {}); // never completed
            static_cast<void>(lifecycle->StartLifecycle());
        }
        if ((line.find("] asking ") != std::string_view::npos || line.find("] cannot ask ") != std::string_view::npos) &&
            !out.stop_while_ending)
        {
            vehicle_sil::runner::Command stop;
            stop.name = "stop";
            stop.accepted = true;
            out.stop_while_ending = commands.apply(stop, "control_server").accepted;
        }
        if (line.find("standing still before the first step") != std::string_view::npos && !out.held)
        {
            out.held = true;
            holder = std::thread(during_hold);
        }
    };
    const auto begin = std::chrono::steady_clock::now();
    out.report = launch::run_file(asked, watching, lent, limits);
    out.took = std::chrono::steady_clock::now() - begin;
    if (holder.joinable())
    {
        holder.join();
    }
    participant.reset();
    return out;
}

std::string shown(const HoldRun& run)
{
    return "\n--- result ---\n" + launch::format_run_text(run.report) + "--- lines ---\n" + run.lines;
}

vehicle_sil::runner::Command resume_command()
{
    vehicle_sil::runner::Command c;
    c.name = "resume";
    c.accepted = true;
    return c;
}

/// The start's limit is start_timeout_ms before the hold and again after it, never in it.
void the_start_is_limited_before_and_after_the_hold_but_not_in_it(const fs::path& ecu, const fs::path& helper, const fs::path& dir)
{
    constexpr std::int64_t kStartTimeoutMs = 1000;
    constexpr std::int64_t kStopTimeoutMs = 500;
    {
        // Without the hold: a participant that never gets ready ends the start at its limit.
        vehicle_sil::runner::StopRequests stops;
        vehicle_sil::runner::RunControls controls(stops, false);
        const HoldRun run = hold_run(ecu, helper, dir, true, false, controls, std::nullopt, [] {}, kStopTimeoutMs, kStartTimeoutMs);
        require(!run.held, "no hold without --start-paused" + shown(run));
        require(run.report.run && run.report.run->end.simulation == vehicle_sil::runner::SimulationEnd::NotStarted &&
                    run.report.run->start.error.find("did not all get to their first step within") != std::string::npos &&
                    run.report.run->start.error.find("Stuck (") != std::string::npos &&
                    run.report.run->start.error.find("after the run stopped standing still") == std::string::npos,
                "the start ended at its limit and named who was not ready" + shown(run));
        require(run.took < 60s, "the run took too long" + shown(run));
        // The run is over once the start has failed: a stop while it ends the participants is
        // refused (it would cut short their end).
        require(run.stop_while_ending == std::optional<bool>(false),
                "a stop while the participants end after a failed start is refused" + shown(run));
    }
    {
        // With the hold: it stands still longer than start_timeout_ms (1000 ms), then the start
        // has start_timeout_ms again from the resume.
        vehicle_sil::runner::StopRequests stops;
        vehicle_sil::runner::RunControls controls(stops, true);
        vehicle_sil::runner::TimeCommands& commands = controls.time();
        std::chrono::steady_clock::time_point resumed{};
        const HoldRun run = hold_run(
            ecu, helper, dir, true, true, controls, std::nullopt,
            [&] {
                std::this_thread::sleep_for(1500ms);
                resumed = std::chrono::steady_clock::now();
                require(commands.apply(resume_command(), "stdin").accepted, "the resume was refused");
            },
            kStopTimeoutMs, kStartTimeoutMs);
        require(run.held, "the run held before the first step" + shown(run));
        require(run.report.run && run.report.run->end.simulation == vehicle_sil::runner::SimulationEnd::NotStarted &&
                    run.report.run->start.error.find("within 1000 ms after the run stopped standing still before it") !=
                        std::string::npos &&
                    run.report.run->start.error.find("Stuck (") != std::string::npos,
                "the start ended start_timeout_ms after the resume" + shown(run));
        require(run.report.run->start.error.find("31536") == std::string::npos, "no year in the message" + shown(run));
    }
}

/// The ECUs wait as long as the run stands still before the first step: the limit the launcher
/// gives them for their own wait for the start (it ends an ECU that never sees the simulation
/// start) does not end the hold. Stands still longer than that limit would be without the hold
/// (start_timeout_ms + stop_timeout_ms + margin), then resumes: the run passes.
void the_ecus_wait_as_long_as_the_run_stands_still(const fs::path& ecu, const fs::path& helper, const fs::path& dir)
{
    // Verify the production default 10 s margin, then run the live hold with a shorter test margin
    // (RunLimits::ecu_start_margin) so the test does not sleep 14.5 s in real time.
    require(vehicle_sil::runner::detail::ecu_start_timeout_ms({}, false, 2000, 1000) == 13000,
            "the default limit of an ECU without the hold includes the 10 s margin");
    constexpr std::int64_t kStartTimeoutMs = 1000;
    constexpr std::int64_t kStopTimeoutMs = 500;
    constexpr std::chrono::milliseconds kMargin{500};
    const std::chrono::milliseconds without_hold{
        vehicle_sil::runner::detail::ecu_start_timeout_ms({}, false, kStartTimeoutMs, kStopTimeoutMs, kMargin.count())};
    require(without_hold == 2000ms, "the limit of an ECU without the hold is the one this test stands still for");
    vehicle_sil::runner::StopRequests stops;
    vehicle_sil::runner::RunControls controls(stops, true);
    vehicle_sil::runner::TimeCommands& commands = controls.time();
    const HoldRun run = hold_run(
        ecu, helper, dir, false, true, controls, std::nullopt,
        [&] {
            // The ECU began its wait before the hold: this is longer than its limit would be.
            std::this_thread::sleep_for(without_hold + 300ms);
            require(commands.apply(resume_command(), "stdin").accepted, "the resume was refused");
        },
        kStopTimeoutMs, kStartTimeoutMs, kMargin);
    require(run.held, "the run held before the first step" + shown(run));
    require(run.took >= without_hold, "the run stood still longer than the limit" + shown(run));
    require(run.report.result() == launch::RunResult::Passed && run.report.run &&
                run.report.run->end.simulation == vehicle_sil::runner::SimulationEnd::ReachedStopAt,
            "the run went on after the hold and passed" + shown(run));
}

/// --timeout-ms counts the time the run stands still before the first step: a client that never
/// comes does not leave the run waiting.
void timeout_counts_the_hold(const fs::path& ecu, const fs::path& helper, const fs::path& dir)
{
    vehicle_sil::runner::StopRequests stops;
    vehicle_sil::runner::RunControls controls(stops, true);
    const HoldRun run = hold_run(ecu, helper, dir, false, true, controls, 1500ms, [] {});
    require(run.held, "the run held" + shown(run));
    require(run.report.run && run.report.run->end.timed_out && run.report.run->end.timed_out_while_holding &&
                run.report.result() == launch::RunResult::Failed,
            "the run timed out" + shown(run));
    bool said = false;
    for (const auto& f : run.report.findings)
    {
        said = said || (f.code == "timeout" && f.message.find("it stood still before its first step all that time") !=
                                                   std::string::npos);
    }
    require(said, "the finding says that it stood still" + shown(run));
}

/// Ctrl+C in the hold ends the start before step 0 runs: 0 steps, 0 samples, NotStarted + Interrupted.
void an_interrupt_ends_the_hold(const fs::path& ecu, const fs::path& helper, const fs::path& dir)
{
    vehicle_sil::runner::StopRequests stops;
    vehicle_sil::runner::RunControls controls(stops, true);
    const HoldRun run = hold_run(ecu, helper, dir, false, true, controls, std::nullopt, [&] {
        // Called once the run says it stands still (on_hold, before the hold's first look).
        stops.request(kAnySource);
    });
    require(run.held, "the run held" + shown(run));
    require(run.report.result() == launch::RunResult::Interrupted && run.report.exit_code() == launch::kExitInterrupted &&
                run.report.run &&
                run.report.run->end.simulation == vehicle_sil::runner::SimulationEnd::NotStarted &&
                run.report.run->participants.size() == 1 &&
                run.report.run->participants[0].observed_samples == 0,
            "the run was interrupted before step 0 with 0 samples" + shown(run));
}

/// Multi-ECU pre-first-step hold/release (normal and reversed startup orders), separate Resume /
/// Step / run_until(0) releases verifying exact (t=0, seq=1) sample with value 42 applied once,
/// duplicate Resume/Step handling with repeatable ordinary post-start writes, post-step-0
/// availability, global Stop (operator stop and Ctrl+C) while holding with 0 steps / 0 samples /
/// 0 Hub-staged setter calls, prior child fault preservation during hold, Stop-vs-Release races
/// (including Stop injected on holding true->false state transition and SIGINT arriving during a
/// stop command callback before StopRequests::first() is recorded), post-release start_timeout_ms,
/// immediate post-release Pause, and normal unpaused start.
void pre_start_hold_multi_ecu_release_stop_and_races(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
    struct HoldEndpoint final : launch::ControlEndpoint
    {
        std::mutex mu;
        std::condition_variable cv;
        std::shared_ptr<control::Hub> hub;
        bool closed = false;

        vehicle_sil::runner::ControlServerInfo start(std::shared_ptr<control::Hub> served) override
        {
            {
                const std::lock_guard lock(mu);
                hub = std::move(served);
            }
            cv.notify_all();
            return {"127.0.0.1:0", false, false};
        }
        void end() override
        {
            {
                const std::lock_guard lock(mu);
                closed = true;
            }
            cv.notify_all();
        }
        std::shared_ptr<control::Hub> wait_hub()
        {
            std::unique_lock lock(mu);
            require(cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr || closed; }) && hub != nullptr,
                    "HoldEndpoint::start was not called");
            return hub;
        }
    };

    struct PidAndStateSink final : launch::RunEventSink
    {
        std::mutex mu;
        std::condition_variable cv;
        std::map<std::string, long> started_pids;
        std::atomic<bool> saw_running{false};
        bool holding_seen = false;
        bool paused_after_start = false;
        std::optional<std::int64_t> paused_at_ns;

        void phase(vehicle_sil::runner::Phase p) override
        {
            if (p == vehicle_sil::runner::Phase::Running)
            {
                saw_running.store(true, std::memory_order_release);
            }
        }
        void check(const launch::Checked&) override {}
        void command(const vehicle_sil::runner::Command&, std::string_view) override {}
        void state(const vehicle_sil::runner::RunState& st) override
        {
            {
                const std::lock_guard lock(mu);
                if (st.holding)
                {
                    holding_seen = true;
                }
                if (st.phase == vehicle_sil::runner::Phase::Running && st.paused && st.paused_at_ns.has_value())
                {
                    paused_after_start = true;
                    paused_at_ns = st.paused_at_ns;
                }
            }
            cv.notify_all();
        }
        void registry(const std::string&) override {}
        void control_server(const std::string&, bool, bool) override {}
        void participant(const std::string&, vehicle_sil::runner::ParticipantState) override {}
        void participant_not_started(const std::string&, const std::string&) override {}
        void participant_failed(const std::string&, std::string_view, const std::string&) override {}
        void participant_started(const std::string& name, long pid, const std::vector<std::string>&,
                                 const std::string&) override
        {
            {
                const std::lock_guard lock(mu);
                started_pids[name] = pid;
            }
            cv.notify_all();
        }
        void participant_ended(const std::string&, const process::ExitStatus&) override {}
        void participant_manual(const std::string&, const std::vector<std::string>&, const std::string&,
                                const std::string&, const std::vector<std::pair<std::string, std::string>>&) override {}
        void control_link(const std::string&, std::string_view, std::optional<std::size_t>, std::optional<int>) override {}
        void scenario_step(const scenario::ScenarioStepRun&) override {}
        void log(const std::string&, const std::string&) override {}
        void can_status(std::string_view, const std::vector<std::string>&) override {}
        void can_batch(const std::vector<std::string>&, std::span<const vehicle_sil::runner::CapturedCanFrame>) override {}
        void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>&,
                         const std::vector<std::pair<std::string, std::uint64_t>>&) override {}
        void outside(const std::string&, std::uint64_t, std::uint64_t) override {}
        void finding(const std::string&, const config::Finding&) override {}
        void time(const vehicle_sil::runner::TimeEvent&) override {}
        [[nodiscard]] std::size_t waiting_events() const override { return 0; }

        bool wait_holding(std::chrono::milliseconds timeout = 30s)
        {
            std::unique_lock lock(mu);
            return cv.wait_for(lock, scaled_timeout(timeout), [&] { return holding_seen; });
        }
        long wait_pid(const std::string& name, std::chrono::milliseconds timeout = 30s)
        {
            std::unique_lock lock(mu);
            require(cv.wait_for(lock, scaled_timeout(timeout), [&] { return started_pids.count(name) != 0; }),
                    "missing participant_started PID for " + name);
            return started_pids.at(name);
        }
    };

    const auto sample_int = [](const control::Hub& hub, const std::string& peer, const control::Snapshot& snap,
                               const std::string& var) -> std::int64_t {
        for (const auto& info : hub.peers())
        {
            if (info.participant != peer)
            {
                continue;
            }
            for (std::size_t i = 0; i < info.schema.size() && i < snap.values.size(); ++i)
            {
                if (info.schema[i].name == var)
                {
                    return std::get<std::int64_t>(snap.values[i]);
                }
            }
        }
        throw std::runtime_error("variable '" + var + "' not found on peer '" + peer + "'");
    };

    const auto write_atomic_file = [](const fs::path& p, const std::string& text) {
        fs::path tmp = p;
        tmp += ".tmp";
        {
            std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
            out << text;
            out.flush();
        }
#ifdef _WIN32
        if (!MoveFileExW(tmp.c_str(), p.c_str(), MOVEFILE_REPLACE_EXISTING))
        {
            throw std::runtime_error("MoveFileExW failed for " + process::utf8_from_path(p));
        }
#else
        fs::rename(tmp, p);
#endif
    };

    const auto wait_pid_gone = [](long pid) {
#ifndef _WIN32
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(15s);
        while (std::chrono::steady_clock::now() < deadline)
        {
            if (::kill(static_cast<pid_t>(pid), 0) != 0 && errno == ESRCH)
            {
                return;
            }
            std::this_thread::sleep_for(5ms);
        }
        require(::kill(static_cast<pid_t>(pid), 0) != 0 && errno == ESRCH,
                "child PID " + std::to_string(pid) + " still alive after run ended");
#else
        (void)pid;
#endif
    };

    const auto assert_pid_alive = [](long pid, const std::string& label) {
#ifndef _WIN32
        require(pid > 0 && ::kill(static_cast<pid_t>(pid), 0) == 0,
                label + ": expected live OS process for PID " + std::to_string(pid));
#else
        require(pid > 0, label + ": expected positive PID");
#endif
    };

    // 1. Two ECUs (A 5 ms, B 10 ms) in both normal (A->B) and reversed (B->A) startup orders,
    //    released separately via Resume (runs to 50 ms), Step(10 ms), and run_until(0).
    //    Also tests single initial-input application at (t=0, seq=1), repeatable ordinary
    //    post-start writes, and duplicate Resume/Step idempotency/refusal.
    for (const bool reverse_order : {false, true})
    {
        for (const int release_mode : {0, 1, 2}) // 0=Resume, 1=Step(10ms), 2=run_until(0)
        {
            const std::string tag = std::string(reverse_order ? "rev_" : "fwd_") +
                                    (release_mode == 0 ? "resume" : (release_mode == 1 ? "step" : "until0"));
            const fs::path sub = dir / tag;
            fs::create_directories(sub);
            const fs::path gate_file = sub / "second.go";
            fs::remove(gate_file);

            std::string beh_a = "step-ms 5\npid\nrange-variables\nstep-variables\nu-setter-marker A.u_setter\n";
            std::string beh_b = "step-ms 10\npid\nrange-variables\nstep-variables\nu-setter-marker B.u_setter\n";
            // Keep step 0 unfinished until the duplicate command returns. Otherwise a
            // descheduled driver can find the run ended or already paused at 10 ms.
            const fs::path step_go = sub / "step0.go";
            if (release_mode != 2)
            {
                fs::remove(step_go);
                beh_a += "gate-at-ms 0 step0.in step0.go\n";
            }
            if (reverse_order)
            {
                beh_a += "wait-file-before-connect second.go\n";
            }
            else
            {
                beh_b += "wait-file-before-connect second.go\n";
            }
            write_atomic_file(sub / "A.behaviour", beh_a);
            write_atomic_file(sub / "B.behaviour", beh_b);
            write_atomic_file(sub / "sim.yaml",
                              "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                              "  - name: A\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                              "  - name: B\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");

            HoldEndpoint endpoint;
            PidAndStateSink sink;
            vehicle_sil::runner::StopRequests stops;
            vehicle_sil::runner::RunControls::Observers cobs;
            cobs.on_phase = [&](vehicle_sil::runner::Phase p) { sink.phase(p); };
            cobs.on_state = [&](const vehicle_sil::runner::RunState& st) { sink.state(st); };
            cobs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view src) { sink.command(c, src); };
            vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
            controls.set_control_server(true);

            launch::RunRequest asked = sim_of(sub);
            asked.intent.start_paused = true;
            if (release_mode == 0)
            {
                asked.intent.stop_at_ms = 50;
            }
            asked.intent.samples.mode = launch::SamplesSelection::Mode::EveryStep;

            std::atomic<bool> run_done{false};
            std::string driver_error;
            long pid_a = 0;
            long pid_b = 0;
            std::shared_ptr<control::Hub> kept_hub;
            std::map<std::string, control::Snapshot> first_stream_samples;

            std::thread driver([&] {
                try
                {
                    kept_hub = endpoint.wait_hub();
                    const std::string first_peer = reverse_order ? "B" : "A";
                    const std::string second_peer = reverse_order ? "A" : "B";
                    // Wait until the first peer connects its control hello before letting the second connect.
                    const auto hello_deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
                    while (std::chrono::steady_clock::now() < hello_deadline && !run_done.load())
                    {
                        const auto peers = kept_hub->peers();
                        if (std::any_of(peers.begin(), peers.end(),
                                        [&](const control::PeerInfo& pi) { return pi.participant == first_peer; }))
                        {
                            break;
                        }
                        std::this_thread::sleep_for(5ms);
                    }
                    write_atomic_file(gate_file, "go\n");

                    require(sink.wait_holding(), tag + ": never entered pre-start holding");
                    pid_a = sink.wait_pid("A");
                    pid_b = sink.wait_pid("B");
                    assert_pid_alive(pid_a, tag + " A");
                    assert_pid_alive(pid_b, tag + " B");

                    const auto st_hold = controls.state();
                    require(st_hold.holding && st_hold.paused && st_hold.paused_at_ns == std::optional<std::int64_t>(0),
                            tag + ": expected holding=true, paused=true, paused_at_ns=0");
                    require(kept_hub->peers().size() == 2, tag + ": expected both A and B in StartCatalog while holding");
                    std::error_code ec;
                    require(!fs::exists(sub / "A.pid", ec) && !fs::exists(sub / "B.pid", ec),
                            tag + ": step 0 marker written while holding");
                    require(!fs::exists(sub / "A.u_setter", ec) && !fs::exists(sub / "B.u_setter", ec),
                            tag + ": setter invoked while holding");
                    for (const auto& lv : kept_hub->latest_of({"A", "B"}))
                    {
                        require(lv.snapshot == nullptr, tag + ": sample emitted while holding for " + lv.participant);
                    }

                    // Subscribe before releasing to capture the exact live (t=0, seq=1) sample stream.
                    auto sub_stream = kept_hub->subscribe();

                    // Stage initial u=42 for both ECUs while holding before step 0.
                    control::OperationRequest req;
                    req.writes.push_back({"A", "u", control::Value{std::int64_t{42}}});
                    req.writes.push_back({"B", "u", control::Value{std::int64_t{42}}});
                    const std::uint64_t seq = kept_hub->write(std::move(req));
                    const auto queued = kept_hub->wait_queued(seq, scaled_timeout(20s));
                    require(queued.has_value() && queued->targets.size() == 2, tag + ": initial write not queued");
                    for (const auto& t : queued->targets)
                    {
                        require(t.status == control::TargetStatus::Queued, tag + ": initial write target not queued");
                    }
                    // Queued in Agent::commands_, setter still NOT called while holding!
                    require(!fs::exists(sub / "A.u_setter", ec) && !fs::exists(sub / "B.u_setter", ec),
                            tag + ": setter ran before release");

                    if (release_mode == 0)
                    {
                        require(controls.time().apply(resume_command(), "control_server").accepted,
                                tag + ": Resume refused");
                        // Duplicate Resume must not double-start or duplicate initial input.
                        const auto dup_resume = controls.time().apply(resume_command(), "control_server");
                        write_atomic_file(step_go, "go\n");
                        require(dup_resume.accepted, tag + ": duplicate Resume should be idempotent");
                    }
                    else if (release_mode == 1)
                    {
                        auto step_cmd = vehicle_sil::runner::Command::make("step");
                        step_cmd.ms = 10;
                        require(controls.time().apply(step_cmd, "control_server").accepted, tag + ": Step(10ms) refused");
                        // Immediate duplicate Step while advancing must be refused.
                        const auto dup_step = controls.time().apply(step_cmd, "control_server");
                        write_atomic_file(step_go, "go\n");
                        require(!dup_step.accepted && dup_step.reason == "not-paused",
                                tag + ": duplicate Step must be refused while advancing");
                    }
                    else
                    {
                        auto until0 = vehicle_sil::runner::Command::make("run_until");
                        until0.at_ms = 0;
                        require(controls.time().apply(until0, "control_server").accepted,
                                tag + ": run_until(0) refused");
                    }

                    // Capture the exact first live sample for both A and B from Hub subscription.
                    const auto sample_dl = std::chrono::steady_clock::now() + scaled_timeout(30s);
                    while (first_stream_samples.size() < 2 && std::chrono::steady_clock::now() < sample_dl)
                    {
                        const auto updates = sub_stream->poll(0, 200ms);
                        for (const auto& up : updates)
                        {
                            if (const auto* vu = std::get_if<control::ValuesUpdate>(&up);
                                vu != nullptr && vu->snapshot != nullptr &&
                                first_stream_samples.count(vu->peer) == 0)
                            {
                                first_stream_samples.emplace(vu->peer, *vu->snapshot);
                            }
                        }
                    }
                    sub_stream->close();
                    require(first_stream_samples.size() == 2, tag + ": did not receive live samples for A and B");

                    if (release_mode == 1 || release_mode == 2)
                    {
                        const SimTime expected_pause = release_mode == 1 ? (SimTime{} + 10ms) : SimTime{};
                        require(controls.time().wait_paused(scaled_timeout(30s)) == std::optional<SimTime>(expected_pause),
                                tag + ": did not pause at expected target");
                        // Ordinary post-start writes MUST remain repeatable (u=43, then u=44).
                        for (const std::int64_t v : {43, 44})
                        {
                            control::OperationRequest wreq;
                            wreq.writes.push_back({"A", "u", control::Value{v}});
                            const std::uint64_t wseq = kept_hub->write(std::move(wreq));
                            const auto wq = kept_hub->wait_queued(wseq, scaled_timeout(20s));
                            require(wq.has_value() && !wq->targets.empty() &&
                                        wq->targets[0].status == control::TargetStatus::Queued,
                                    tag + ": ordinary post-start write not queued");
                        }
                        auto next_step = vehicle_sil::runner::Command::make("step");
                        next_step.ms = 10;
                        require(controls.time().apply(next_step, "control_server").accepted,
                                tag + ": post-write step refused");
                        const SimTime post_target = expected_pause + 10ms;
                        require(controls.time().wait_paused(scaled_timeout(30s)) ==
                                    std::optional<SimTime>(post_target),
                                tag + ": post-write step did not pause");
                        control::SubscriptionOptions sopt_a;
                        sopt_a.peers = {"A"};
                        sopt_a.events = false;
                        sopt_a.operations = false;
                        auto sub_a = kept_hub->subscribe(sopt_a);
                        auto post_snap = kept_hub->latest("A");
                        const auto snap_dl = std::chrono::steady_clock::now() + scaled_timeout(20s);
                        while ((post_snap == nullptr || post_snap->time < post_target) &&
                               std::chrono::steady_clock::now() < snap_dl)
                        {
                            static_cast<void>(sub_a->poll(0, 100ms));
                            post_snap = kept_hub->latest("A");
                        }
                        sub_a->close();
                        require(post_snap != nullptr && post_snap->time >= post_target &&
                                    sample_int(*kept_hub, "A", *post_snap, "u") == 44 &&
                                    sample_int(*kept_hub, "A", *post_snap, "u_writes") == 3,
                                tag + ": ordinary repeatable writes expected u=44, u_writes=3");

                        auto stop_cmd = vehicle_sil::runner::Command::make("stop");
                        require(controls.time().apply(stop_cmd, "control_server", [&] {
                            stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                        }).accepted, tag + ": post-step stop refused");
                    }
                }
                catch (const std::exception& e)
                {
                    driver_error = e.what();
                    stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                    controls.publish();
                }
            });

            launch::RunLent lent;
            lent.controls = &controls;
            lent.events = &sink;
            lent.control_endpoint = &endpoint;
            vehicle_sil::runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            const launch::RunReport report = launch::run_file(asked, obs, lent);
            run_done.store(true, std::memory_order_release);
            endpoint.end();
            driver.join();
            require(driver_error.empty(), tag + " driver failed: " + driver_error + "\n" + launch::format_run_text(report));
            wait_pid_gone(pid_a);
            wait_pid_gone(pid_b);

            if (release_mode == 0)
            {
                require(report.result() == launch::RunResult::Passed && report.exit_code() == 0,
                        tag + ": expected Passed(0):\n" + launch::format_run_text(report));
                // Verify latest progressed past seq 1 so we know we are not just checking latest_of!
                require(kept_hub->latest("A")->sequence > 1 && kept_hub->latest("B")->sequence > 1,
                        tag + ": expected Resume to advance past seq 1");
            }
            else
            {
                require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                        tag + ": expected Stopped(0):\n" + launch::format_run_text(report));
            }
            require(report.run.has_value() && report.run->participants.size() == 2,
                    tag + ": expected 2 ParticipantRun rows");
            for (const auto& pr : report.run->participants)
            {
                require(pr.initial_sample.has_value(), tag + ": missing ParticipantRun::initial_sample for " + pr.name);
                const auto check_initial = [&](const control::Snapshot& snap, const char* src) {
                    require(to_ns(snap.time) == 0 && snap.sequence == 1,
                            tag + ": " + src + " for " + pr.name + " must be (t=0, seq=1)");
                    require(sample_int(*kept_hub, pr.name, snap, "u") == 42,
                            tag + ": " + src + " u != 42 for " + pr.name);
                    require(sample_int(*kept_hub, pr.name, snap, "u_writes") == 1,
                            tag + ": " + src + " u_writes != 1 for " + pr.name);
                    require(sample_int(*kept_hub, pr.name, snap, "first_step_ms") == 0 &&
                                sample_int(*kept_hub, pr.name, snap, "step_count") == 1,
                            tag + ": " + src + " step counters mismatch for " + pr.name);
                };
                check_initial(*pr.initial_sample, "initial_sample");
                if (release_mode == 2)
                {
                    // run_until(0) pauses right after step 0 so the coalescing subscription
                    // cannot advance past seq=1 before we read it.
                    check_initial(first_stream_samples.at(pr.name), "stream_sample");
                }
            }
        }
    }

    // 2. Global Stop while holding (both control-client stop -> Stopped(0) and Ctrl+C -> Interrupted(130))
    //    with 2 ECUs and Hub-staged initial input u=42 queued: 0 steps, 0 samples, 0 setter calls!
    for (const bool as_signal : {false, true})
    {
        const std::string tag = as_signal ? "stop_hold_sigint" : "stop_hold_operator";
        const fs::path sub = dir / tag;
        fs::create_directories(sub);
        write_atomic_file(sub / "A.behaviour", "step-ms 5\npid\nrange-variables\nstep-variables\nu-setter-marker A.u_setter\n");
        write_atomic_file(sub / "B.behaviour", "step-ms 10\npid\nrange-variables\nstep-variables\nu-setter-marker B.u_setter\n");
        write_atomic_file(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                          "  - name: A\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: B\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");

        HoldEndpoint endpoint;
        PidAndStateSink sink;
        vehicle_sil::runner::StopRequests stops;
        vehicle_sil::runner::RunControls::Observers cobs;
        cobs.on_phase = [&](vehicle_sil::runner::Phase p) { sink.phase(p); };
        cobs.on_state = [&](const vehicle_sil::runner::RunState& st) { sink.state(st); };
        cobs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view src) { sink.command(c, src); };
        vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
        controls.set_control_server(true);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        std::string driver_error;
        long pid_a = 0;
        long pid_b = 0;

        std::thread driver([&] {
            try
            {
                const auto hub = endpoint.wait_hub();
                require(sink.wait_holding(), tag + ": never entered holding");
                pid_a = sink.wait_pid("A");
                pid_b = sink.wait_pid("B");
                assert_pid_alive(pid_a, tag + " A");
                assert_pid_alive(pid_b, tag + " B");

                // Queue initial input u=42 on both ECUs during holding.
                control::OperationRequest req;
                req.writes.push_back({"A", "u", control::Value{std::int64_t{42}}});
                req.writes.push_back({"B", "u", control::Value{std::int64_t{42}}});
                const std::uint64_t seq = hub->write(std::move(req));
                const auto queued = hub->wait_queued(seq, scaled_timeout(20s));
                require(queued.has_value() && queued->targets.size() == 2, tag + ": write not queued");

                if (as_signal)
                {
                    stops.request(kAnySource);
                    controls.publish();
                }
                else
                {
                    auto stop_cmd = vehicle_sil::runner::Command::make("stop");
                    require(controls.time().apply(stop_cmd, "control_server", [&] {
                        stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                    }).accepted, tag + ": stop command refused");
                    // Subsequent Resume after Stop must be refused with not-running.
                    const auto late_resume = controls.time().apply(resume_command(), "control_server");
                    require(!late_resume.accepted && late_resume.reason == vehicle_sil::runner::reason::kNotRunning,
                            tag + ": Resume after Stop must be refused");
                }
            }
            catch (const std::exception& e)
            {
                driver_error = e.what();
                stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                controls.publish();
            }
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &sink;
        lent.control_endpoint = &endpoint;
        vehicle_sil::runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        obs.interrupt_name = [] { return std::string("SIGINT"); };
        const launch::RunReport report = launch::run_file(asked, obs, lent);
        endpoint.end();
        driver.join();
        require(driver_error.empty(), tag + " driver failed: " + driver_error);
        wait_pid_gone(pid_a);
        wait_pid_gone(pid_b);

        require(!sink.saw_running.load(std::memory_order_acquire), tag + ": Phase::Running must never open");
        require(report.run.has_value() &&
                    report.run->end.simulation == vehicle_sil::runner::SimulationEnd::NotStarted,
                tag + ": expected SimulationEnd::NotStarted:\n" + launch::format_run_text(report));
        if (as_signal)
        {
            require(report.result() == launch::RunResult::Interrupted &&
                        report.exit_code() == launch::kExitInterrupted,
                    tag + ": expected Interrupted(130):\n" + launch::format_run_text(report));
        }
        else
        {
            require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                    tag + ": expected Stopped(0):\n" + launch::format_run_text(report));
        }
        std::error_code ec;
        require(!fs::exists(sub / "A.pid", ec) && !fs::exists(sub / "B.pid", ec),
                tag + ": step 0 executed during Stop-while-holding");
        require(!fs::exists(sub / "A.u_setter", ec) && !fs::exists(sub / "B.u_setter", ec),
                tag + ": setter executed during Stop-while-holding");
        for (const auto& pr : report.run->participants)
        {
            require(pr.observed_samples == 0 && !pr.initial_sample.has_value(),
                    tag + ": expected 0 samples for " + pr.name);
        }
    }

    // 3. Prior child fault during hold followed immediately by global Stop:
    //    must preserve Failed(1), failed_participant == "B", ended-before-start, and 0 steps on A.
    {
        const fs::path sub = dir / "fault_during_hold_then_stop";
        fs::create_directories(sub);
        const fs::path die_file = sub / "b_die.go";
        fs::remove(die_file);
        write_atomic_file(sub / "A.behaviour", "step-ms 5\npid\nrange-variables\nu-setter-marker A.u_setter\n");
        write_atomic_file(sub / "B.behaviour",
                          "step-ms 10\npid\nrange-variables\nexit-on-file-before-start b_die.go 7\n");
        write_atomic_file(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                          "  - name: A\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: B\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");

        HoldEndpoint endpoint;
        PidAndStateSink sink;
        vehicle_sil::runner::StopRequests stops;
        vehicle_sil::runner::RunControls::Observers cobs;
        cobs.on_phase = [&](vehicle_sil::runner::Phase p) { sink.phase(p); };
        cobs.on_state = [&](const vehicle_sil::runner::RunState& st) { sink.state(st); };
        cobs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view src) { sink.command(c, src); };
        vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
        controls.set_control_server(true);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        std::string driver_error;
        long pid_a = 0;
        long pid_b = 0;

        std::thread driver([&] {
            try
            {
                const auto hub = endpoint.wait_hub();
                require(sink.wait_holding(), "fault_during_hold: never entered holding");
                pid_a = sink.wait_pid("A");
                pid_b = sink.wait_pid("B");

                // Trigger B crash while holding, wait until B's hub link drops, then send global Stop.
                write_atomic_file(die_file, "die\n");
                const auto dl = std::chrono::steady_clock::now() + scaled_timeout(20s);
                while (std::chrono::steady_clock::now() < dl)
                {
                    const auto lv = hub->latest_of({"B"});
                    if (lv.empty() || !lv.front().connected)
                    {
                        break;
                    }
                    std::this_thread::sleep_for(5ms);
                }
                stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                controls.publish();
            }
            catch (const std::exception& e)
            {
                driver_error = e.what();
                stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                controls.publish();
            }
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &sink;
        lent.control_endpoint = &endpoint;
        vehicle_sil::runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        const launch::RunReport report = launch::run_file(asked, obs, lent);
        endpoint.end();
        driver.join();
        require(driver_error.empty(), "fault_during_hold driver failed: " + driver_error);
        wait_pid_gone(pid_a);
        wait_pid_gone(pid_b);

        require(!sink.saw_running.load(std::memory_order_acquire), "fault_during_hold: Phase::Running must not open");
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1 &&
                    report.run.has_value() && report.run->end.failed_participant == "B" &&
                    report.run->end.interrupted_by.empty(),
                "fault_during_hold: prior fault must not be masked by Stop:\n" + launch::format_run_text(report));
        require(std::any_of(report.findings.begin(), report.findings.end(),
                            [](const config::Finding& f) { return f.code == "ended-before-start" && f.participant == "B"; }),
                "fault_during_hold: missing ended-before-start finding for B:\n" + launch::format_run_text(report));
        std::error_code ec;
        require(!fs::exists(sub / "A.pid", ec) && !fs::exists(sub / "A.u_setter", ec),
                "fault_during_hold: surviving ECU A must not run step 0");
    }

    // 4. Stop vs Release race (6 rounds), plus Availability after step 0 and immediate Pause / normal start.
    for (int round = 0; round < 6; ++round)
    {
        const fs::path sub = dir / ("race_" + std::to_string(round));
        fs::create_directories(sub);
        write_atomic_file(sub / "A.behaviour", "step-ms 5\npid\nrange-variables\n");
        write_atomic_file(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                          "  - name: A\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");

        HoldEndpoint endpoint;
        PidAndStateSink sink;
        vehicle_sil::runner::StopRequests stops;
        vehicle_sil::runner::RunControls::Observers cobs;
        cobs.on_phase = [&](vehicle_sil::runner::Phase p) { sink.phase(p); };
        cobs.on_state = [&](const vehicle_sil::runner::RunState& st) { sink.state(st); };
        cobs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view src) { sink.command(c, src); };
        vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
        controls.set_control_server(true);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        long pid_a = 0;
        std::string driver_error;

        std::thread driver([&] {
            try
            {
                static_cast<void>(endpoint.wait_hub());
                require(sink.wait_holding(), "race round: never entered holding");
                pid_a = sink.wait_pid("A");

                std::thread t_rel([&] {
                    if ((round % 2) == 0)
                    {
                        static_cast<void>(controls.time().apply(resume_command(), "control_server"));
                    }
                    else
                    {
                        auto step_cmd = vehicle_sil::runner::Command::make("step");
                        step_cmd.ms = 10;
                        static_cast<void>(controls.time().apply(step_cmd, "control_server"));
                    }
                });
                std::thread t_stop([&] {
                    if ((round % 3) == 1)
                    {
                        std::this_thread::yield();
                    }
                    auto stop_cmd = vehicle_sil::runner::Command::make("stop");
                    static_cast<void>(controls.time().apply(stop_cmd, "control_server", [&] {
                        stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                    }));
                });
                t_rel.join();
                t_stop.join();
            }
            catch (const std::exception& e)
            {
                driver_error = e.what();
                stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                controls.publish();
            }
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &sink;
        lent.control_endpoint = &endpoint;
        vehicle_sil::runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        const launch::RunReport report = launch::run_file(asked, obs, lent);
        endpoint.end();
        driver.join();
        require(driver_error.empty(), "Stop-vs-Release race driver failed: " + driver_error);
        wait_pid_gone(pid_a);

        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                "Stop-vs-Release race round " + std::to_string(round) + " failed:\n" +
                    launch::format_run_text(report));
    }

    const auto verify_availability_at_20ms = [](const std::shared_ptr<control::Hub>& hub, const std::string& label,
                                                std::int64_t stopped_at_ms) {
        // Third 10 ms step is at t = 20 ms, where availability transitions from Unknown
        // to Active (io.in0/io.out0) and Inactive (io.in1/io.out1). Under >= 1 s of virtual-time
        // progress (>= 1020 ms), AgentTransport's periodic kAvailabilityResend refreshes
        // LatestValues::availability_time; below 1020 ms it must equal 20 ms strictly.
        const SimTime decide_time = SimTime{} + 20ms;
        std::map<std::string, std::size_t> schema_index;
        for (const auto& peer : hub->peers())
        {
            if (peer.participant == "A")
            {
                for (std::size_t i = 0; i < peer.schema.size(); ++i)
                {
                    schema_index.emplace(peer.schema[i].name, i);
                }
                break;
            }
        }
        const std::array<std::pair<const char*, control::Availability>, 4> expected_vars{{
            {"io.in0", control::Availability::Active},
            {"io.out0", control::Availability::Active},
            {"io.in1", control::Availability::Inactive},
            {"io.out1", control::Availability::Inactive},
        }};
        for (const auto& [name, _] : expected_vars)
        {
            require(schema_index.count(name) != 0, label + ": missing schema variable " + name);
        }

        control::SubscriptionOptions av_opt;
        av_opt.peers = {"A"};
        av_opt.events = false;
        av_opt.operations = false;
        auto sub_av = hub->subscribe(av_opt);
        auto lv = hub->latest_of({"A"});
        const auto av_dl = std::chrono::steady_clock::now() + scaled_timeout(20s);
        while ((lv.empty() || lv.front().availability.empty() || !lv.front().availability_time.has_value() ||
                *lv.front().availability_time < decide_time) &&
               std::chrono::steady_clock::now() < av_dl)
        {
            static_cast<void>(sub_av->poll(0, 100ms));
            lv = hub->latest_of({"A"});
        }
        sub_av->close();
        const bool expect_exact = stopped_at_ms < 1020;
        require(!lv.empty() && !lv.front().availability.empty() && lv.front().availability_time.has_value() &&
                    (expect_exact ? (*lv.front().availability_time == decide_time)
                                  : (*lv.front().availability_time >= decide_time)),
                label + ": expected post-step-0 availability transition at 20 ms" +
                    (expect_exact ? "" : " (or >= 20 ms resend after >= 1020 ms)"));
        for (const auto& [name, expected_state] : expected_vars)
        {
            const std::size_t idx = schema_index.at(name);
            require(idx < lv.front().availability.size() && lv.front().availability[idx] == expected_state,
                    label + ": expected " + name + " availability mismatch after third step");
        }
    };

    const auto run_avail_subcase = [&](const std::string& sub_name, const std::string& label,
                                       std::optional<double> initial_speed,
                                       const std::function<void(const std::shared_ptr<control::Hub>&,
                                                                vehicle_sil::runner::RunControls&)>& drive) {
        const fs::path sub = dir / sub_name;
        fs::create_directories(sub);
        write_atomic_file(sub / "A.behaviour", "step-ms 10\npid\navailability\n");
        write_atomic_file(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                          "  - name: A\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");

        HoldEndpoint endpoint;
        PidAndStateSink sink;
        vehicle_sil::runner::StopRequests stops;
        vehicle_sil::runner::RunControls::Observers cobs;
        cobs.on_phase = [&](vehicle_sil::runner::Phase p) { sink.phase(p); };
        cobs.on_state = [&](const vehicle_sil::runner::RunState& st) { sink.state(st); };
        cobs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view src) { sink.command(c, src); };
        vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
        controls.set_control_server(true);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.samples.mode = launch::SamplesSelection::Mode::EveryStep;
        if (initial_speed.has_value())
        {
            asked.intent.speed = initial_speed;
        }
        std::string driver_error;
        long pid_a = 0;

        std::thread driver([&] {
            try
            {
                const auto hub = endpoint.wait_hub();
                require(sink.wait_holding(), label + ": never entered holding");
                pid_a = sink.wait_pid("A");

                drive(hub, controls);

                auto stop_cmd = vehicle_sil::runner::Command::make("stop");
                require(controls.time().apply(stop_cmd, "control_server", [&] {
                    stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                }).accepted, label + ": stop refused");
            }
            catch (const std::exception& e)
            {
                driver_error = e.what();
                stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                controls.publish();
            }
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &sink;
        lent.control_endpoint = &endpoint;
        vehicle_sil::runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        const launch::RunReport report = launch::run_file(asked, obs, lent);
        endpoint.end();
        driver.join();
        require(driver_error.empty(), label + " driver failed: " + driver_error);
        wait_pid_gone(pid_a);
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                label + " run failed:\n" + launch::format_run_text(report));
        return sub;
    };

    // 5. Availability transitions allowed after step 0 (not required during holding) + immediate Pause
    //    right after Resume + normal unpaused start.
    {
        const fs::path sub = run_avail_subcase(
            "availability_and_immediate_pause", "avail", std::nullopt,
            [&](const std::shared_ptr<control::Hub>& hub, vehicle_sil::runner::RunControls& controls) {
                // Resume and immediately issue Pause: must notify paused state cleanly.
                require(controls.time().apply(resume_command(), "control_server").accepted, "avail: Resume refused");
                require(controls.time().apply(vehicle_sil::runner::Command::make("pause"), "control_server").accepted,
                        "avail: immediate Pause refused");
                const auto paused_at = controls.time().wait_paused(scaled_timeout(30s));
                require(paused_at.has_value(), "avail: immediate Pause did not settle");
                const auto st_paused = controls.state();
                require(!st_paused.holding && st_paused.paused &&
                            st_paused.paused_at_ns == std::optional<std::int64_t>(to_ns(*paused_at)),
                        "avail: immediate Pause state mismatch");

                // Immediate Pause after max-speed Resume can legitimately settle at any 10 ms step
                // >= 0 ms depending on thread scheduling. Choose a reachable target strictly ahead
                // of paused_at (and >= 30 ms so step 2 at 20 ms has completed before pausing) so
                // run_until always advances and stops accurately without violating the past-target
                // rule (T < P -> out-of-range).
                const std::int64_t paused_ms =
                    std::chrono::duration_cast<std::chrono::milliseconds>(paused_at->time_since_epoch()).count();
                require(paused_ms >= 0 && (paused_ms % 10) == 0,
                        "avail: unexpected immediate Pause time " + std::to_string(paused_ms) + " ms");
                const std::int64_t target_ms = std::max<std::int64_t>(30, paused_ms + 10);
                auto ru = vehicle_sil::runner::Command::make("run_until");
                ru.at_ms = target_ms;
                const auto ru_res = controls.time().apply(ru, "control_server");
                require(ru_res.accepted && ru_res.at_ms == std::optional<std::int64_t>(target_ms),
                        "avail: run_until(" + std::to_string(target_ms) + ") from " + std::to_string(paused_ms) +
                            " ms refused (" + ru_res.reason + "): " + ru_res.message);
                const SimTime avail_target = SimTime{} + std::chrono::milliseconds(target_ms);
                require(controls.time().wait_paused(scaled_timeout(30s)) == std::optional<SimTime>(avail_target),
                        "avail: did not pause at " + std::to_string(target_ms) + " ms");

                verify_availability_at_20ms(hub, "avail", target_ms);
            });

        // Normal unpaused start advances automatically to stop_at_ms without holding.
        HoldEndpoint normal_ep;
        launch::RunRequest normal_req = sim_of(sub);
        normal_req.intent.start_paused = false;
        normal_req.intent.stop_at_ms = 30;
        launch::RunLent normal_lent;
        normal_lent.control_endpoint = &normal_ep;
        vehicle_sil::runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        const launch::RunReport normal_rep = launch::run_file(normal_req, obs, normal_lent);
        normal_ep.end();
        require(normal_rep.result() == launch::RunResult::Passed && normal_rep.exit_code() == 0 &&
                    normal_rep.run.has_value() &&
                    normal_rep.run->end.simulation == vehicle_sil::runner::SimulationEnd::ReachedStopAt,
                "normal unpaused start failed:\n" + launch::format_run_text(normal_rep));
    }

    // 5b. Deterministic paused_at vs run_until(30) boundary coverage across all three relations
    //     (< 30 ms, == 30 ms, > 30 ms), all well below kAvailabilityResend (1000 ms) so exact
    //     20 ms availability_time is strictly asserted alongside Active/Inactive states:
    //     - Subcase A (speed=1e-4 -> 100 s wall per 10 ms step): Resume + Pause from holding
    //       settles deterministically at 0 ms (< 30 ms); after restoring max speed, run_until(30)
    //       is accepted and stops accurately at 30 ms, then a second run_until(30) verifies the
    //       T == P (30 ms == 30 ms) acceptance boundary.
    //     - Subcase B (max speed, deterministic virtual-time boundary): run_until(40) from holding
    //       settles deterministically at 40 ms (> 30 ms); run_until(30) must be refused with
    //       out-of-range without disturbing 40 ms, while reachable run_until(50) is accepted and
    //       stops accurately at 50 ms.
    static_cast<void>(run_avail_subcase(
        "avail_pause_boundary_le_30ms", "avail_pause_boundary_le_30ms", std::optional<double>(0.0001),
        [&](const std::shared_ptr<control::Hub>& hub, vehicle_sil::runner::RunControls& controls) {
            const std::string tag = "avail_pause_boundary_le_30ms";
            require(controls.time().apply(resume_command(), "control_server").accepted, tag + ": Resume refused");
            require(controls.time().apply(vehicle_sil::runner::Command::make("pause"), "control_server").accepted,
                    tag + ": Pause refused");
            const auto paused_at = controls.time().wait_paused(scaled_timeout(30s));
            require(paused_at == std::optional<SimTime>(SimTime{}), tag + ": expected deterministic pause at 0 ms");
            const auto st_paused = controls.state();
            require(!st_paused.holding && st_paused.paused &&
                        st_paused.paused_at_ns == std::optional<std::int64_t>(0),
                    tag + ": paused state mismatch at 0 ms");

            auto spd = vehicle_sil::runner::Command::make("speed");
            spd.speed = std::nullopt; // restore max speed before advancing to 30 ms
            require(controls.time().apply(spd, "control_server").accepted, tag + ": speed max refused");

            // T > P (30 ms > 0 ms): must be accepted and stop accurately at 30 ms.
            auto ru30 = vehicle_sil::runner::Command::make("run_until");
            ru30.at_ms = 30;
            const auto ru30_res = controls.time().apply(ru30, "control_server");
            require(ru30_res.accepted && ru30_res.at_ms == std::optional<std::int64_t>(30),
                    tag + ": run_until(30) from 0 ms refused (" + ru30_res.reason + "): " + ru30_res.message);
            require(controls.time().wait_paused(scaled_timeout(30s)) ==
                        std::optional<SimTime>(SimTime{} + 30ms),
                    tag + ": did not pause at 30 ms");

            // T == P (30 ms == 30 ms): must be accepted and stay paused at 30 ms.
            const auto ru_eq_res = controls.time().apply(ru30, "control_server");
            require(ru_eq_res.accepted && ru_eq_res.at_ms == std::optional<std::int64_t>(30),
                    tag + ": run_until(30) at 30 ms refused (" + ru_eq_res.reason + "): " + ru_eq_res.message);
            require(controls.time().wait_paused(0ms) == std::optional<SimTime>(SimTime{} + 30ms),
                    tag + ": run_until(30) at 30 ms did not stay paused at 30 ms");

            verify_availability_at_20ms(hub, tag, 30);
        }));

    static_cast<void>(run_avail_subcase(
        "avail_pause_boundary_past_30ms", "avail_pause_boundary_past_30ms", std::nullopt,
        [&](const std::shared_ptr<control::Hub>& hub, vehicle_sil::runner::RunControls& controls) {
            const std::string tag = "avail_pause_boundary_past_30ms";
            // Deterministic virtual-time pause at 40 ms (> 30 ms) without wall-clock polling.
            auto ru40 = vehicle_sil::runner::Command::make("run_until");
            ru40.at_ms = 40;
            const auto ru40_res = controls.time().apply(ru40, "control_server");
            require(ru40_res.accepted && ru40_res.at_ms == std::optional<std::int64_t>(40),
                    tag + ": run_until(40) refused (" + ru40_res.reason + "): " + ru40_res.message);
            const SimTime paused_40 = SimTime{} + 40ms;
            const auto paused_at = controls.time().wait_paused(scaled_timeout(30s));
            require(paused_at == std::optional<SimTime>(paused_40), tag + ": did not pause at 40 ms");
            const auto st_paused = controls.state();
            require(!st_paused.holding && st_paused.paused &&
                        st_paused.paused_at_ns == std::optional<std::int64_t>(to_ns(paused_40)),
                    tag + ": paused state mismatch at 40 ms");

            // T < P (30 ms < 40 ms): must be refused with out-of-range without moving time.
            auto ru30 = vehicle_sil::runner::Command::make("run_until");
            ru30.at_ms = 30;
            const auto ru30_res = controls.time().apply(ru30, "control_server");
            require(!ru30_res.accepted && ru30_res.reason == vehicle_sil::runner::reason::kOutOfRange,
                    tag + ": expected out-of-range refusal for run_until(30) from 40 ms");
            require(controls.time().wait_paused(0ms) == std::optional<SimTime>(paused_40),
                    tag + ": refused run_until(30) disturbed paused time");

            // Subsequent reachable target strictly ahead of 40 ms must be accepted and stop accurately.
            auto ru50 = vehicle_sil::runner::Command::make("run_until");
            ru50.at_ms = 50;
            const auto ru50_res = controls.time().apply(ru50, "control_server");
            require(ru50_res.accepted && ru50_res.at_ms == std::optional<std::int64_t>(50),
                    tag + ": reachable run_until(50) refused (" + ru50_res.reason + "): " + ru50_res.message);
            require(controls.time().wait_paused(scaled_timeout(30s)) ==
                        std::optional<SimTime>(SimTime{} + 50ms),
                    tag + ": did not pause at 50 ms");

            verify_availability_at_20ms(hub, tag, 50);
        }));

    // 6. Post-release start_timeout_ms in autonomous batch-start mode (describe enabled on both ECUs):
    //    when B stalls in CommunicationInitialized after hold release, startup must fail at
    //    start_timeout_ms and Phase::Running must never open.
    {
        const fs::path sub = dir / "post_release_start_timeout_autonomous";
        fs::create_directories(sub);
        write_atomic_file(sub / "A.behaviour", "step-ms 5\npid\n");
        write_atomic_file(sub / "B.behaviour", "step-ms 10\npid\nstall-in-comm-ready\n");
        write_atomic_file(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                          "  - name: A\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: B\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");

        HoldEndpoint endpoint;
        PidAndStateSink sink;
        vehicle_sil::runner::StopRequests stops;
        vehicle_sil::runner::RunControls::Observers cobs;
        cobs.on_phase = [&](vehicle_sil::runner::Phase p) { sink.phase(p); };
        cobs.on_state = [&](const vehicle_sil::runner::RunState& st) { sink.state(st); };
        cobs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view src) { sink.command(c, src); };
        vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
        controls.set_control_server(true);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.stop_at_ms = 50;
        asked.host.start_timeout_ms = scaled_timeout(1000ms).count();
        asked.host.stop_timeout_ms = scaled_timeout(1000ms).count();

        std::string driver_error;
        long pid_a = 0;
        long pid_b = 0;
        std::thread driver([&] {
            try
            {
                static_cast<void>(endpoint.wait_hub());
                require(sink.wait_holding(), "post-release timeout: never entered holding");
                pid_a = sink.wait_pid("A");
                pid_b = sink.wait_pid("B");
                require(controls.time().apply(resume_command(), "control_server").accepted,
                        "post-release timeout: Resume refused");
            }
            catch (const std::exception& e)
            {
                driver_error = e.what();
                stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                controls.publish();
            }
        });
        struct JoinDriver
        {
            HoldEndpoint& ep;
            std::thread& t;
            ~JoinDriver()
            {
                ep.end();
                if (t.joinable())
                {
                    t.join();
                }
            }
        } join_driver{endpoint, driver};

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &sink;
        lent.control_endpoint = &endpoint;
        vehicle_sil::runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        const launch::RunReport report = launch::run_file(asked, obs, lent);
        endpoint.end();
        driver.join();
        require(driver_error.empty(), "post-release timeout driver failed: " + driver_error);
        wait_pid_gone(pid_a);
        wait_pid_gone(pid_b);

        require(!sink.saw_running.load(std::memory_order_acquire),
                "post-release timeout: Phase::Running must never open when B stalls past start_timeout_ms");
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1,
                "post-release timeout: expected Failed(1):\n" + launch::format_run_text(report));
        require(report.run.has_value() &&
                    report.run->end.simulation == vehicle_sil::runner::SimulationEnd::NotStarted &&
                    report.run->start.error.find("start_timeout_ms") != std::string::npos &&
                    report.run->start.error.find("after the run stopped standing still") != std::string::npos &&
                    report.run->start.error.find("B (") != std::string::npos,
                "post-release timeout: expected start_timeout_ms naming B after hold:\n" +
                    launch::format_run_text(report));
    }

    // 7. Stop (both kStopCommand and SIGINT) arriving synchronously on the holding true->false
    //    state notification inside TimeCommands::hold_before_start() (~EndHold) must NEVER be
    //    misclassified as RunResult::Failed (exit 1): it must end cleanly as Stopped(0) or
    //    Interrupted(130) with empty start.error, and if NotStarted then 0 steps executed.
    for (const bool use_sigint : {false, true})
    {
        for (const int on_state_delay_ms : {0, 15})
        {
            const std::string tag =
                std::string(use_sigint ? "on_state_sigint_" : "on_state_stop_") + std::to_string(on_state_delay_ms) + "ms";
            const fs::path sub = dir / tag;
            fs::create_directories(sub);
            write_atomic_file(sub / "A.behaviour", "step-ms 5\npid\n");
            write_atomic_file(sub / "B.behaviour", "step-ms 10\npid\n");
            write_atomic_file(sub / "sim.yaml",
                              "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                              "  - name: A\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                              "  - name: B\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");

            HoldEndpoint endpoint;
            PidAndStateSink sink;
            vehicle_sil::runner::StopRequests stops;
            std::atomic<bool> saw_holding_true{false};
            std::atomic<bool> injected_stop{false};
            vehicle_sil::runner::RunControls::Observers cobs;
            cobs.on_phase = [&](vehicle_sil::runner::Phase p) { sink.phase(p); };
            cobs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view src) { sink.command(c, src); };
            cobs.on_state = [&](const vehicle_sil::runner::RunState& st) {
                sink.state(st);
                if (st.holding)
                {
                    saw_holding_true.store(true, std::memory_order_release);
                }
                else if (saw_holding_true.load(std::memory_order_acquire) &&
                         !injected_stop.exchange(true, std::memory_order_acq_rel))
                {
                    stops.request(use_sigint ? 2 : vehicle_sil::runner::stop_source::kStopCommand);
                    if (on_state_delay_ms > 0)
                    {
                        // Give the caller thread's start_give_up() time to win pre-commit abort
                        // while ~EndHold() is still on the stack before hold_released is stored.
                        std::this_thread::sleep_for(std::chrono::milliseconds(on_state_delay_ms));
                    }
                }
            };
            vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
            controls.set_control_server(true);

            launch::RunRequest asked = sim_of(sub);
            asked.intent.start_paused = true;
            std::string driver_error;
            long pid_a = 0;
            long pid_b = 0;
            std::thread driver([&] {
                try
                {
                    static_cast<void>(endpoint.wait_hub());
                    require(sink.wait_holding(), tag + ": never entered holding");
                    pid_a = sink.wait_pid("A");
                    pid_b = sink.wait_pid("B");
                    require(controls.time().apply(resume_command(), "control_server").accepted,
                            tag + ": Resume refused");
                }
                catch (const std::exception& e)
                {
                    driver_error = e.what();
                    stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                    controls.publish();
                }
            });
            struct JoinDriver
            {
                HoldEndpoint& ep;
                std::thread& t;
                ~JoinDriver()
                {
                    ep.end();
                    if (t.joinable())
                    {
                        t.join();
                    }
                }
            } join_driver{endpoint, driver};

            launch::RunLent lent;
            lent.controls = &controls;
            lent.events = &sink;
            lent.control_endpoint = &endpoint;
            vehicle_sil::runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            obs.interrupt_name = [] { return std::string("SIGINT"); };
            const launch::RunReport report = launch::run_file(asked, obs, lent);
            endpoint.end();
            driver.join();
            require(driver_error.empty(), tag + " driver failed: " + driver_error);
            wait_pid_gone(pid_a);
            wait_pid_gone(pid_b);

            const launch::RunResult expected_result =
                use_sigint ? launch::RunResult::Interrupted : launch::RunResult::Stopped;
            const int expected_exit = use_sigint ? launch::kExitInterrupted : 0;
            require(report.result() == expected_result && report.exit_code() == expected_exit,
                    tag + ": expected clean Stopped(0)/Interrupted(130), never Failed(1):\n" +
                        launch::format_run_text(report));
            require(report.run.has_value() && report.run->start.error.empty() &&
                        !report.run->end.interrupted_by.empty(),
                    tag + ": expected empty start.error and populated interrupted_by:\n" +
                        launch::format_run_text(report));
            if (report.run->end.simulation == vehicle_sil::runner::SimulationEnd::NotStarted)
            {
                std::error_code ec;
                require(!fs::exists(sub / "A.pid", ec) && !fs::exists(sub / "B.pid", ec),
                        tag + ": NotStarted must have 0 steps executed");
            }
        }
    }

    // 8. Operator stop command on an interactive --start-paused hold without stop_at_ms
    //    (record_stop == false) racing with SIGINT arriving inside on_command (after
    //    TimeCommands::stop_requested is stored true while StopRequests::first() is still 0,
    //    before accepted() records kStopCommand) must NEVER fail with RunResult::Failed (exit 1):
    //    it must end cleanly as Stopped(0) or Interrupted(130) with empty start.error,
    //    populated interrupted_by, and 0 steps executed.
    for (const int on_cmd_delay_ms : {0, 20})
    {
        const std::string tag = "stop_cmd_sigint_on_command_" + std::to_string(on_cmd_delay_ms) + "ms";
        const fs::path sub = dir / tag;
        fs::create_directories(sub);
        write_atomic_file(sub / "A.behaviour", "step-ms 5\npid\n");
        write_atomic_file(sub / "B.behaviour", "step-ms 10\npid\n");
        write_atomic_file(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                          "  - name: A\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: B\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");

        HoldEndpoint endpoint;
        PidAndStateSink sink;
        vehicle_sil::runner::StopRequests stops;
        std::atomic<bool> injected_sigint{false};
        vehicle_sil::runner::RunControls::Observers cobs;
        cobs.on_phase = [&](vehicle_sil::runner::Phase p) { sink.phase(p); };
        cobs.on_state = [&](const vehicle_sil::runner::RunState& st) { sink.state(st); };
        cobs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view src) {
            sink.command(c, src);
            if (c.accepted && c.name == std::optional<std::string>("stop") &&
                !injected_sigint.exchange(true, std::memory_order_acq_rel))
            {
                if (on_cmd_delay_ms > 0)
                {
                    // Let ParticipantRuntime::start()'s give_up poll observe stop_requested == true
                    // while stops.first() == 0 ("stopped by a stop request") before SIGINT claims
                    // stops.first() != 0.
                    std::this_thread::sleep_for(std::chrono::milliseconds(on_cmd_delay_ms));
                }
                stops.request(2);
            }
        };
        vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
        controls.set_control_server(true);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        std::string driver_error;
        long pid_a = 0;
        long pid_b = 0;
        std::thread driver([&] {
            try
            {
                static_cast<void>(endpoint.wait_hub());
                require(sink.wait_holding(), tag + ": never entered holding");
                pid_a = sink.wait_pid("A");
                pid_b = sink.wait_pid("B");
                assert_pid_alive(pid_a, tag + " A");
                assert_pid_alive(pid_b, tag + " B");

                auto stop_cmd = vehicle_sil::runner::Command::make("stop");
                require(controls.time().apply(stop_cmd, "stdin", [&] {
                    stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                }).accepted, tag + ": stdin stop command refused");
                const auto late_resume = controls.time().apply(resume_command(), "control_server");
                require(!late_resume.accepted && late_resume.reason == vehicle_sil::runner::reason::kNotRunning,
                        tag + ": Resume after Stop+SIGINT must be refused");
            }
            catch (const std::exception& e)
            {
                driver_error = e.what();
                stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                controls.publish();
            }
        });
        struct JoinDriver
        {
            HoldEndpoint& ep;
            std::thread& t;
            ~JoinDriver()
            {
                ep.end();
                if (t.joinable())
                {
                    t.join();
                }
            }
        } join_driver{endpoint, driver};

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &sink;
        lent.control_endpoint = &endpoint;
        vehicle_sil::runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        obs.interrupt_name = [] { return std::string("SIGINT"); };
        const launch::RunReport report = launch::run_file(asked, obs, lent);
        endpoint.end();
        driver.join();
        require(driver_error.empty(), tag + " driver failed: " + driver_error);
        wait_pid_gone(pid_a);
        wait_pid_gone(pid_b);

        require(!sink.saw_running.load(std::memory_order_acquire), tag + ": Phase::Running must never open");
        const bool clean_stop_or_interrupt =
            (report.result() == launch::RunResult::Stopped && report.exit_code() == 0) ||
            (report.result() == launch::RunResult::Interrupted && report.exit_code() == launch::kExitInterrupted);
        require(clean_stop_or_interrupt,
                tag + ": expected clean Stopped(0) or Interrupted(130), never Failed(1):\n" +
                    launch::format_run_text(report));
        require(report.run.has_value() &&
                    report.run->end.simulation == vehicle_sil::runner::SimulationEnd::NotStarted &&
                    report.run->start.error.empty() && !report.run->end.interrupted_by.empty(),
                tag + ": expected NotStarted, empty start.error, and populated interrupted_by:\n" +
                    launch::format_run_text(report));
        std::error_code ec;
        require(!fs::exists(sub / "A.pid", ec) && !fs::exists(sub / "B.pid", ec),
                tag + ": expected 0 steps executed");
    }

    // 9. When --timeout-ms expires during hold_before_start() (hold_timed_out), a concurrent or
    //    post-release Stop (injected synchronously on holding true->false, synchronously on
    //    entering Phase::Running, or racing across post-release ReadyToRun startup) must preserve
    //    Failed(1) with timed_out && timed_out_while_holding rather than misclassifying the run as
    //    NotStarted / Stopped(0).
    for (const int stop_mode : {0, 1, 2})
    {
        const std::string tag = "hold_timeout_post_release_stop_mode_" + std::to_string(stop_mode);
        const fs::path sub = dir / tag;
        fs::create_directories(sub);
        write_atomic_file(sub / "A.behaviour", "step-ms 5\npid\n");
        write_atomic_file(sub / "B.behaviour", "step-ms 10\npid\n");
        write_atomic_file(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                          "  - name: A\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: B\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");

        HoldEndpoint endpoint;
        PidAndStateSink sink;
        vehicle_sil::runner::StopRequests stops;
        std::atomic<bool> saw_holding_true{false};
        std::atomic<bool> injected_stop{false};
        std::mutex stop_sync_mu;
        std::condition_variable stop_sync_cv;
        bool delayed_stop_done = false;
        std::thread delayed_stopper;
        struct JoinDelayedStopper
        {
            std::mutex& mu;
            std::condition_variable& cv;
            bool& done;
            std::thread& t;
            ~JoinDelayedStopper()
            {
                {
                    const std::lock_guard lock(mu);
                    done = true;
                }
                cv.notify_all();
                if (t.joinable())
                {
                    t.join();
                }
            }
        } join_delayed{stop_sync_mu, stop_sync_cv, delayed_stop_done, delayed_stopper};

        vehicle_sil::runner::RunControls::Observers cobs;
        cobs.on_phase = [&](vehicle_sil::runner::Phase p) {
            sink.phase(p);
            if (p == vehicle_sil::runner::Phase::Running)
            {
                if (stop_mode == 1 && !injected_stop.exchange(true, std::memory_order_acq_rel))
                {
                    stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                }
                else if (stop_mode == 2)
                {
                    // Gate Phase::Running -> RunWatch::settle() so the post-hold async Stop
                    // always lands during ReadyToRun or active startup/watch, never during
                    // Phase::Stopping child teardown.
                    std::unique_lock lock(stop_sync_mu);
                    stop_sync_cv.wait_for(lock, scaled_timeout(5s), [&] { return delayed_stop_done; });
                }
            }
        };
        cobs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view src) { sink.command(c, src); };
        cobs.on_state = [&](const vehicle_sil::runner::RunState& st) {
            sink.state(st);
            if (st.holding)
            {
                saw_holding_true.store(true, std::memory_order_release);
            }
            else if (stop_mode != 1 && saw_holding_true.load(std::memory_order_acquire) &&
                     !injected_stop.exchange(true, std::memory_order_acq_rel))
            {
                if (stop_mode == 0)
                {
                    stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                }
                else
                {
                    delayed_stopper = std::thread([&] {
                        std::this_thread::sleep_for(std::chrono::milliseconds(1));
                        stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                        {
                            const std::lock_guard lock(stop_sync_mu);
                            delayed_stop_done = true;
                        }
                        stop_sync_cv.notify_all();
                    });
                }
            }
        };
        vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
        controls.set_control_server(true);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.host.timeout = scaled_timeout(200ms);
        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &sink;
        lent.control_endpoint = &endpoint;
        vehicle_sil::runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        const launch::RunReport report = launch::run_file(asked, obs, lent);
        endpoint.end();
        if (delayed_stopper.joinable())
        {
            delayed_stopper.join();
        }

        require(saw_holding_true.load(std::memory_order_acquire), tag + ": never entered holding");
        require(injected_stop.load(std::memory_order_acquire), tag + ": stop was not injected");
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1,
                tag + ": expected Failed(1), never Stopped(0):\n" + launch::format_run_text(report));
        require(report.run.has_value() && report.run->end.timed_out && report.run->end.timed_out_while_holding &&
                    report.run->end.simulation == vehicle_sil::runner::SimulationEnd::Aborted &&
                    vehicle_sil::runner::end_reason(*report.run) == vehicle_sil::runner::EndReason::Failed &&
                    report.run->end.interrupted_by.empty(),
                tag + ": expected timed_out && timed_out_while_holding && Aborted && EndReason::Failed:\n" +
                    launch::format_run_text(report));
        const bool has_hold_timeout_finding = std::any_of(
            report.findings.begin(), report.findings.end(), [](const config::Finding& f) {
                return f.code == "timeout" &&
                       f.message.find("it stood still before its first step all that time") != std::string::npos;
            });
        require(has_hold_timeout_finding,
                tag + ": missing hold timeout finding:\n" + launch::format_run_text(report));
    }

    // 10. Under --start-paused with a control server, a confirmed before_start failure racing with
    //     a concurrent Stop (both immediately before throwing and with a pre-throw window so the
    //     main thread's pre-commit give_up poll can win first with 0 steps) must preserve Failed(1)
    //     with before_start_error and the before-start finding rather than masking it as Stopped(0).
    for (const int before_throw_delay_ms : {0, 25})
    {
        const std::string tag = "before_start_error_concurrent_stop_" + std::to_string(before_throw_delay_ms) + "ms";
        const fs::path sub = dir / tag;
        fs::create_directories(sub);
        write_atomic_file(sub / "A.behaviour", "step-ms 5\npid\n");
        write_atomic_file(sub / "B.behaviour", "step-ms 10\npid\n");
        write_atomic_file(sub / "sim.yaml",
                          "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                          "  - name: A\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n"
                          "  - name: B\n    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n");

        HoldEndpoint endpoint;
        PidAndStateSink sink;
        vehicle_sil::runner::StopRequests stops;
        vehicle_sil::runner::RunControls::Observers cobs;
        cobs.on_phase = [&](vehicle_sil::runner::Phase p) { sink.phase(p); };
        cobs.on_state = [&](const vehicle_sil::runner::RunState& st) { sink.state(st); };
        cobs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view src) { sink.command(c, src); };
        vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
        controls.set_control_server(true);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &sink;
        lent.control_endpoint = &endpoint;
        vehicle_sil::runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        obs.before_start = [&](const std::shared_ptr<control::Hub>&) {
            stops.request(vehicle_sil::runner::stop_source::kStopCommand);
            controls.publish();
            if (before_throw_delay_ms > 0)
            {
                std::this_thread::sleep_for(std::chrono::milliseconds(before_throw_delay_ms));
            }
            throw std::runtime_error("the scenario could not be set up");
        };
        const launch::RunReport report = launch::run_file(asked, obs, lent);
        endpoint.end();

        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1,
                tag + ": expected Failed(1), never Stopped(0):\n" + launch::format_run_text(report));
        require(report.run.has_value() &&
                    report.run->start.before_start_error == "the scenario could not be set up" &&
                    report.run->end.interrupted_by.empty(),
                tag + ": expected preserved before_start_error and empty interrupted_by:\n" +
                    launch::format_run_text(report));
        const bool has_before_start_finding = std::any_of(
            report.findings.begin(), report.findings.end(), [](const config::Finding& f) {
                return f.code == "before-start" &&
                       f.message.find("the scenario could not be set up") != std::string::npos;
            });
        require(has_before_start_finding,
                tag + ": missing before-start finding:\n" + launch::format_run_text(report));
        const auto refused =
            controls.allowed(vehicle_sil::runner::Operation::RunUntil, vehicle_sil::runner::Entry::ControlServer);
        require(!refused.ok &&
                    refused.message.find("what was to be done before it failed: the scenario could not be set up") !=
                        std::string::npos,
                tag + ": unexpected refusal message: " + refused.message);
        if (report.run->end.simulation == vehicle_sil::runner::SimulationEnd::NotStarted)
        {
            std::error_code ec;
            require(!fs::exists(sub / "A.pid", ec) && !fs::exists(sub / "B.pid", ec),
                    tag + ": pre-commit NotStarted must have 0 steps executed");
        }
    }
}

/// A scenario that the run refuses to begin (its ECU sends the values it reads less often than its
/// step) does not hold before the first step: nothing would run after the hold, so the run ends at
/// once with the finding, without a resume. (The launcher's command line refuses a scenario with
/// --start-paused; a caller of run_file() can ask for both.)
void a_refused_scenario_does_not_hold(const fs::path& ecu, const fs::path& dir)
{
    for (const bool with_concurrent_stop : {false, true})
    {
        std::ofstream(dir / "sim.yaml", std::ios::binary)
            << "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n  - name: Engine\n    command: ["
            << yaml_quote(process::shown_path(ecu)) << "]\n";
        std::ofstream(dir / "Engine.behaviour", std::ios::binary) << "sample-ms 10 scenario-variables\n";
        std::ofstream(dir / "test-ecu-step-ms", std::ios::binary) << "1\n";
        std::ofstream(dir / "test-ecu-own-sample-period", std::ios::binary) << "\n";
        std::ofstream(dir / "s.yaml", std::ios::binary)
            << "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 20\n    expect: { Engine.ticks: { ge: 0 } }\n";
        runner::StopRequests stops;
        runner::RunControls controls(stops, true, {}, true);
        controls.set_control_server(true); // the endpoint below is the run's control server
        launch::RunRequest asked = sim_of(dir);
        asked.host.start_timeout_ms = 5000;
        asked.intent.start_paused = true;
        asked.intent.scenario = process::utf8_from_path(dir / "s.yaml");
        asked.host.timeout = 20s; // a run that held would end by this, as a failure of another kind
        runner::RunObservers watching;
        launch::RunLent lent;
        lent.controls = &controls;
        struct NoServer final : launch::ControlEndpoint
        {
            runner::ControlServerInfo start(std::shared_ptr<control::Hub>) override { return {"(test)", false, false}; }
            void end() override {}
        } endpoint;
        lent.control_endpoint = &endpoint;
        std::string lines;
        watching.write_line = [&](std::string_view line) {
            lines += std::string(line) + "\n";
            if (with_concurrent_stop && line.find("scenario: not begun") != std::string_view::npos)
            {
                stops.request(runner::stop_source::kStopCommand);
            }
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent, runner::RunLimits{});
        fs::remove(dir / "test-ecu-step-ms");
        fs::remove(dir / "test-ecu-own-sample-period");
        fs::remove(dir / "Engine.behaviour");
        std::string codes;
        for (const config::Finding& f : report.findings)
        {
            codes += f.code + " ";
        }
        const std::string seen = "\nfindings: " + codes + "\n" + lines;
        require(lines.find("standing still before the first step") == std::string::npos, "the run did not hold" + seen);
        require(report.result() == launch::RunResult::Failed && codes.find("scenario-not-observed") != std::string::npos &&
                    codes.find("timeout") == std::string::npos,
                "the run failed for the scenario, not for a timeout" + seen);
        require(report.run && report.run->timing.sim_ms == 0 && report.run->end.interrupted_by.empty() &&
                    report.run->scenario.result &&
                    report.run->scenario.result->status == scenario::ScenarioStatus::Failed,
                "it ended at 0 ms with the scenario failed" + seen);
    }
}

/// A resume before the window: the run does not hold (and runs to stop_at_ms). It comes before
/// the run has read its configuration, so it waits for the run's time lock and is accepted then.
void a_resume_before_the_window_means_no_hold(const fs::path& ecu, const fs::path& helper, const fs::path& dir)
{
    vehicle_sil::runner::StopRequests stops;
    vehicle_sil::runner::RunControls controls(stops, true);
    vehicle_sil::runner::TimeCommands& commands = controls.time();
    const vehicle_sil::runner::Command early = commands.apply(resume_command(), "control_server");
    require(early.pending && !early.accepted, "the resume before the run was decided without the run's time lock");
    const HoldRun run = hold_run(ecu, helper, dir, false, true, controls, std::nullopt, [] {});
    require(!run.held && run.report.result() == launch::RunResult::Passed && run.report.run &&
                run.report.run->end.simulation == vehicle_sil::runner::SimulationEnd::ReachedStopAt,
            "no hold, and the run ran to its end" + shown(run));
}

/// A control server of the test: counts its starts, notes what it saw, and fails if told to.
struct CountingEndpoint final : launch::ControlEndpoint
{
    vehicle_sil::runner::ControlServerInfo start(std::shared_ptr<control::Hub> served) override
    {
        ++starts;
        hub = std::move(served);
        if (at_start)
        {
            at_start();
        }
        if (fail_with_no_exception_type)
        {
            throw 42; // not a std::exception: it leaves run_file()
        }
        if (fail)
        {
            throw std::runtime_error("no port\nto listen on");
        }
        return {"(test):1", false, false};
    }
    void end() override {}

    int starts = 0;
    bool fail = false;
    bool fail_with_no_exception_type = false;
    std::function<void()> at_start{};
    std::shared_ptr<control::Hub> hub;
};

/// run_file() starts the control server once, when the run's files are open and before the
/// registry; a start that fails starts nothing; a run that does not get to its files does not
/// start the server.
void the_control_server_is_started_after_the_runs_files_and_before_the_registry(const fs::path& ecu, const fs::path& dir)
{
    std::ofstream(dir / "sim.yaml", std::ios::binary)
        << "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n  - name: Engine\n    command: [" +
               yaml_quote(process::shown_path(ecu)) + "]\n";
    fs::remove(dir / "Engine.behaviour");
    const auto run = [](const launch::RunRequest& asked, const launch::RunLent& lent, std::string& lines) {
        vehicle_sil::runner::RunObservers watching;
        watching.write_line = [&lines](std::string_view line) { lines += std::string(line) + "\n"; };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        lines = "\n--- result ---\n" + launch::format_run_text(report) + "--- lines ---\n" + lines;
        return report;
    };
    const std::string server_line = "[vehicle_sil_launch] control server at (test):1\n";
    const std::string registry_line = "[vehicle_sil_launch] registry at ";
    {
        // It starts: the log directory is there, nothing has been said about a registry yet, and
        // the line about the server comes before the registry's.
        fs::remove_all(dir / "logs");
        CountingEndpoint endpoint;
        std::string lines;
        bool logs_open = false;
        bool registry_said = true;
        endpoint.at_start = [&] {
            logs_open = fs::exists(dir / "logs");
            registry_said = lines.find(registry_line) != std::string::npos;
        };
        launch::RunRequest asked = sim_of(dir);
        asked.intent.stop_at_ms = 200;
        launch::RunLent lent;
        asked.host.log_dir = dir / "logs";
        lent.control_endpoint = &endpoint;
        const launch::RunReport report = run(asked, lent, lines);
        require(report.result() == launch::RunResult::Passed, "the run passed" + lines);
        require(endpoint.starts == 1 && endpoint.hub != nullptr, "the server was started once, on a hub" + lines);
        require(logs_open, "the log directory was there when the server started" + lines);
        require(!registry_said, "the server was started before the registry" + lines);
        const std::size_t server = lines.find(server_line);
        const std::size_t registry = lines.find(registry_line);
        require(server != std::string::npos && registry != std::string::npos && server < registry,
                "the line of the server comes before the registry's" + lines);
        require(endpoint.hub->peers().size() == 1, "the hub of the server is the run's: it has the ECU's agent" + lines);
    }
    {
        // It cannot start: nothing is started, and the finding says why, in one line.
        CountingEndpoint endpoint;
        endpoint.fail = true;
        std::string lines;
        launch::RunRequest asked = sim_of(dir);
        asked.intent.stop_at_ms = 200;
        launch::RunLent lent;
        lent.control_endpoint = &endpoint;
        const launch::RunReport report = run(asked, lent, lines);
        require(endpoint.starts == 1, "the server was started once" + lines);
        require(report.run && report.run->setup.error == "the control server cannot be started: no port to listen on",
                "the outcome says why" + lines);
        require(report.findings.size() == 1 && report.findings[0].code == "setup" &&
                    report.findings[0].message ==
                        "cannot set up the simulation: the control server cannot be started: no port to listen on",
                "the finding says why" + lines);
        require(lines.find(registry_line) == std::string::npos && lines.find("control server at") == std::string::npos &&
                    report.run->setup.registry_uri.empty(),
                "no registry, and no line about a server" + lines);
    }
    {
        // Asked to stop before it began: the server is not started.
        CountingEndpoint endpoint;
        std::string lines;
        vehicle_sil::runner::StopRequests stops;
        stops.request(kAnySource);
        launch::RunRequest asked = sim_of(dir);
        asked.intent.stop_at_ms = 200;
        launch::RunLent lent;
        lent.stops = &stops;
        lent.control_endpoint = &endpoint;
        const launch::RunReport report = run(asked, lent, lines);
        require(endpoint.starts == 0, "the server of a run that was interrupted before it began was not started" + lines);
        require(report.result() == launch::RunResult::Interrupted, "the run was interrupted" + lines);
    }
    {
        // The log directory cannot be made (a file is in its place): the server is not started.
        std::ofstream(dir / "not-a-directory") << "x";
        CountingEndpoint endpoint;
        std::string lines;
        launch::RunRequest asked = sim_of(dir);
        asked.intent.stop_at_ms = 200;
        launch::RunLent lent;
        asked.host.log_dir = dir / "not-a-directory" / "logs";
        lent.control_endpoint = &endpoint;
        const launch::RunReport report = run(asked, lent, lines);
        require(endpoint.starts == 0, "the server of a run whose logs cannot be opened was not started" + lines);
        require(report.run && !report.run->setup.error.empty() && report.run->setup.registry_uri.empty(),
                "the run was not set up" + lines);
    }
}

/// What a control server's start throws that run_file() does not make a finding of leaves
/// run_file(), and the run has ended by then as every run does: the phase is ended, and the time
/// commands refuse a command, as after a run.
void what_leaves_run_file_between_the_stages_ends_the_time_commands(const fs::path& ecu, const fs::path& dir)
{
    std::ofstream(dir / "sim.yaml", std::ios::binary)
        << "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n  - name: Engine\n    command: [" +
               yaml_quote(process::shown_path(ecu)) + "]\n";
    fs::remove(dir / "Engine.behaviour");
    vehicle_sil::runner::StopRequests stops;
    vehicle_sil::runner::RunControls controls(stops, true);
    controls.set_control_server(true); // the endpoint below is the run's control server
    require(controls.time().apply(resume_command(), "control_server").pending,
            "a command before the run waits for the time lock");
    CountingEndpoint endpoint;
    endpoint.fail_with_no_exception_type = true;
    launch::RunRequest asked = sim_of(dir);
    asked.intent.stop_at_ms = 200;
    vehicle_sil::runner::RunObservers watching;
    launch::RunLent lent;
    vehicle_sil::runner::RunLimits limits;
    asked.intent.start_paused = true;
    lent.controls = &controls;
    lent.control_endpoint = &endpoint;
    watching.write_line = [](std::string_view) {};
    bool thrown = false;
    try
    {
        static_cast<void>(launch::run_file(asked, watching, lent, limits));
    }
    catch (int)
    {
        thrown = true;
    }
    require(thrown && endpoint.starts == 1, "what the start threw left run_file()");
    require(controls.phase() == vehicle_sil::runner::Phase::Ended,
            "the run ended as every run does: the phase is ended before the caller writes the result");
    require(!controls.time().apply(resume_command(), "control_server").accepted,
            "the time commands ended with the run: a command after it is refused");
}

/// A request for a control server (RunHost::control) is the run's to read: without the caller's
/// controls it is refused as a mistake of the caller, and one that is wrong is a usage error
/// before anything is checked or told (in a build without the control server: refused, as there
/// is none to make). The file is not read: it does not exist.
void a_request_for_a_control_server_is_read_before_any_check(const fs::path& dir)
{
    vehicle_sil::runner::RunObservers watching;
    watching.write_line = [](std::string_view) {};
    launch::RunRequest asked = sim_of(dir);
    asked.intent.stop_at_ms = 200;
    asked.host.control.emplace().listen = "not an address";
    {
        bool refused = false;
        try
        {
            static_cast<void>(launch::run_file(asked, watching));
        }
        catch (const std::invalid_argument& e)
        {
            refused = std::string(e.what()).find("RunLent::controls is null") != std::string::npos;
        }
        require(refused, "a control server without the caller's controls is refused, and the message says what to set");
    }
    vehicle_sil::runner::StopRequests stops;
    int told = 0;
    vehicle_sil::runner::RunControls::Observers observers;
    observers.on_phase = [&told](vehicle_sil::runner::Phase) { ++told; };
    observers.on_state = [&told](const vehicle_sil::runner::RunState&) { ++told; };
    observers.on_command = [&told](const vehicle_sil::runner::Command&, std::string_view) { ++told; };
    vehicle_sil::runner::RunControls controls(stops, false, std::move(observers), false);
    controls.set_control_server(true);
    launch::RunLent lent;
    lent.controls = &controls;
    try
    {
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        require(report.check.usage && !report.check.config && !report.run && report.check.findings.size() == 1,
                "a wrong address is a usage error of the run, and nothing ran");
        const config::Finding& finding = report.check.findings[0];
        require(finding.code == "usage" && finding.severity == config::Severity::Error &&
                    finding.message == "--control must be <port> (on 127.0.0.1; 0: any free port), <host>:<port> (a port from "
                                       "0 to 65535) or unix:<path>, not 'not an address'",
                "the finding says what an address is: " + finding.message);
        require(report.check.file == asked.host.config, "the report names the file");
    }
    catch (const std::invalid_argument& e)
    {
        require(std::string(e.what()).find("this build has no control server") != std::string::npos,
                std::string("a build without the control server says so: ") + e.what());
    }
    require(told == 0, "no phase, state or command was told: the check had not begun");
}

/// Pre-start pause inside StartWindow (after StartLifecycle() sets runtime().started() == true,
/// before Phase::Running / begin_step(0)) immediately reports state(paused: true, paused_at_ms: null,
/// paused_at_ns: null) and reliably pauses at t=0 (both with and without allow_scenarios: true).
void pre_start_pause_in_start_window_and_allow_scenarios(const fs::path& ecu, const fs::path& dir)
{
    for (const bool allow_scenarios : {false, true})
    {
        const fs::path sub = dir / (allow_scenarios ? "allow_scenarios" : "plain");
        fs::create_directories(sub);
        std::ofstream(sub / "Engine.behaviour") << "variables\n";
        std::ofstream(sub / "sim.yaml", std::ios::binary)
            << "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
            << "  - name: Engine\n    command: [" << yaml_quote(process::shown_path(ecu)) << "]\n";

        vehicle_sil::runner::StopRequests stops;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream(
            [](std::string_view bytes) { return launch::EventWrite{bytes.size(), false, {}}; }, {}, eopts);
        std::mutex mu;
        std::condition_variable cv;
        std::vector<vehicle_sil::runner::RunState> states;
        vehicle_sil::runner::RunControls::Observers obs;
        obs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view src) { stream.command(c, src); };
        obs.on_phase = [&](vehicle_sil::runner::Phase p) { stream.phase(p); };
        obs.on_state = [&](const vehicle_sil::runner::RunState& s) {
            stream.state(s);
            {
                const std::lock_guard lock(mu);
                states.push_back(s);
            }
            cv.notify_all();
        };
        vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/false, std::move(obs),
                                                  /*scenario=*/false, allow_scenarios);
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = false;
        asked.intent.allow_scenarios = allow_scenarios;

        bool saw_state4_paused_null = false;
        std::string stopper_error;
        std::thread stopper;
        vehicle_sil::runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>&) {
            // State 4: StartLifecycle() has already started, before Phase::Running and begin_step(0).
            const auto cmd = controls.time().apply(vehicle_sil::runner::Command::make("pause"), "stdin");
            require(cmd.accepted && cmd.time_epoch == std::optional<std::uint64_t>(1),
                    "before_start pause accepted at epoch 1");
            const auto st = controls.state();
            saw_state4_paused_null =
                st.paused && !st.paused_at_ms.has_value() && !st.paused_at_ns.has_value() && st.time_epoch == 1;
            require(saw_state4_paused_null, "State 4 must report paused=true, paused_at_ns=nullopt");

            // Background thread waits for State 5 arrival at t=0, checks paused_at_ns==0, then stops.
            stopper = std::thread([&] {
                try
                {
                    const auto paused = controls.time().wait_paused(scaled_timeout(30s));
                    require(paused == std::optional<SimTime>(SimTime{}),
                            "State 5 must pause at t=0 (not skip past step 0)");
                    std::unique_lock lock(mu);
                    const bool ok = cv.wait_for(lock, scaled_timeout(10s), [&] {
                        return !states.empty() && states.back().phase == vehicle_sil::runner::Phase::Running &&
                               states.back().paused && states.back().paused_at_ms == std::optional<std::int64_t>(0) &&
                               states.back().paused_at_ns == std::optional<std::int64_t>(0) &&
                               states.back().time_epoch == 1;
                    });
                    require(ok, "State 5 must emit Running state with paused_at_ns=0 and time_epoch=1");
                }
                catch (const std::exception& e)
                {
                    stopper_error = e.what();
                }
                stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                controls.publish();
            });
        };

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        if (stopper.joinable())
        {
            stopper.join();
        }
        require(stopper_error.empty(), "State 5 thread failed: " + stopper_error);
        require(saw_state4_paused_null,
                "before_start ran and verified State 4:\n" + launch::format_run_text(report));
        require(report.result() == launch::RunResult::Stopped,
                "run stopped cleanly after pausing at t=0:\n" + launch::format_run_text(report));
    }
}

/// External control-server / gRPC Step intervention between Stage 3 and Stage 4 invalidates a
/// stale stdin step(if_time_epoch: E) with epoch-mismatch and never double-steps.
void external_step_invalidates_stdin_if_time_epoch_cas(const fs::path& ecu, const fs::path& dir)
{
    std::ofstream(dir / "Engine.behaviour") << "variables\n";
    std::ofstream(dir / "sim.yaml", std::ios::binary)
        << "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
        << "  - name: Engine\n    command: [" << yaml_quote(process::shown_path(ecu)) << "]\n";

    vehicle_sil::runner::StopRequests stops;
    vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true);
    launch::RunRequest asked = sim_of(dir);
    asked.intent.start_paused = true;

#ifdef VEHICLE_SIL_TEST_HAS_CONTROL_GRPC
    controls.set_control_server(true);
    asked.host.control.emplace().listen = "127.0.0.1:0";
#endif

    std::mutex addr_mu;
    std::condition_variable addr_cv;
    std::string control_addr;
    vehicle_sil::runner::RunObservers watching;
    watching.write_line = [&](std::string_view line) {
        const std::string_view prefix = "[vehicle_sil_launch] control server at ";
        if (line.size() > prefix.size() && line.substr(0, prefix.size()) == prefix)
        {
            const std::lock_guard lock(addr_mu);
            control_addr = std::string(line.substr(prefix.size()));
            if (const auto sp = control_addr.find(' '); sp != std::string::npos)
            {
                control_addr.resize(sp);
            }
            addr_cv.notify_all();
        }
    };

    std::thread driver([&] {
        // Wait for initial stand-still at t=0 (hold when control server is enabled, or running step 0).
        const auto p0 = controls.time().wait_paused(scaled_timeout(30s));
        require(p0 == std::optional<SimTime>(SimTime{}), "initial pause at t=0");
        const std::uint64_t e0 = controls.time().time_epoch();

#ifdef VEHICLE_SIL_TEST_HAS_CONTROL_GRPC
        {
            std::unique_lock lock(addr_mu);
            require(addr_cv.wait_for(lock, scaled_timeout(10s), [&] { return !control_addr.empty(); }),
                    "control server address announced");
        }
        auto channel = grpc::CreateChannel(control_addr, grpc::InsecureChannelCredentials());
        auto stub = vehicle_sil::control::v1::ControlService::NewStub(channel);

        // Verify GetSnapshot reports holding=true, time_epoch==e0, and per-peer settled=true in hold.
        {
            grpc::ClientContext ctx;
            ctx.set_deadline(std::chrono::system_clock::now() + scaled_timeout(20s));
            vehicle_sil::control::v1::GetSnapshotRequest req;
            vehicle_sil::control::v1::GetSnapshotReply rep;
            require(stub->GetSnapshot(&ctx, req, &rep).ok(), "GetSnapshot in hold");
            require(rep.time().holding(), "TimeState.holding is true in pre-start hold");
            require(rep.time().time_epoch() == e0, "TimeState.time_epoch matches in hold");
            require(rep.consistent() && rep.settled(), "consistent and settled in hold");
            require(rep.values_size() == 1 && rep.values(0).settled(), "Engine peer settled in hold");
        }

        // External gRPC client steps by 20ms -> advances time_epoch to e0 + 1 and releases hold.
        {
            grpc::ClientContext ctx;
            ctx.set_deadline(std::chrono::system_clock::now() + scaled_timeout(20s));
            vehicle_sil::control::v1::StepRequest req;
            req.set_duration_ns(20'000'000);
            vehicle_sil::control::v1::TimeState rep;
            require(stub->Step(&ctx, req, &rep).ok(), "external gRPC Step");
            require(!rep.holding() && rep.time_epoch() == e0 + 1, "gRPC Step incremented time_epoch");
        }
        {
            grpc::ClientContext ctx;
            ctx.set_deadline(std::chrono::system_clock::now() + scaled_timeout(20s));
            vehicle_sil::control::v1::WaitPausedRequest req;
            req.set_timeout_ms(static_cast<std::uint32_t>(scaled_timeout(20s).count()));
            vehicle_sil::control::v1::TimeState rep;
            require(stub->WaitPaused(&ctx, req, &rep).ok(), "WaitPaused after external gRPC Step");
            require(rep.now_ns() == 20'000'000 && rep.time_epoch() == e0 + 1,
                    "paused at 20ms with time_epoch == e0 + 1");
        }
#else
        // Without gRPC control server compiled in, simulate external control_server step directly.
        auto ext = vehicle_sil::runner::Command::make("step");
        ext.ms = 20;
        const auto ext_res = controls.time().apply(ext, "control_server");
        require(ext_res.accepted && ext_res.time_epoch == std::optional<std::uint64_t>(e0 + 1),
                "control_server step accepted");
        require(controls.time().wait_paused(scaled_timeout(20s)) == std::optional<SimTime>(SimTime{} + 20ms),
                "paused at 20ms");
#endif

        // Stale stdin step with if_time_epoch == e0 must be atomically refused with epoch-mismatch
        // and must NOT advance the simulation past 20ms.
        auto stale = vehicle_sil::runner::Command::make("step");
        stale.ms = 10;
        stale.if_time_epoch = e0;
        const auto refused = controls.time().apply(stale, "stdin");
        require(!refused.accepted && refused.reason == vehicle_sil::runner::reason::kEpochMismatch &&
                    refused.time_epoch == std::optional<std::uint64_t>(e0 + 1),
                "stale stdin step refused with epoch-mismatch");

        // Fresh stdin step with if_time_epoch == e0 + 1 succeeds (+1 -> e0 + 2) and lands at 30ms.
        auto fresh = vehicle_sil::runner::Command::make("step");
        fresh.ms = 10;
        fresh.if_time_epoch = e0 + 1;
        const auto ok = controls.time().apply(fresh, "stdin");
        require(ok.accepted && ok.time_epoch == std::optional<std::uint64_t>(e0 + 2),
                "fresh stdin step accepted at e0 + 2");
        require(controls.time().wait_paused(scaled_timeout(20s)) == std::optional<SimTime>(SimTime{} + 30ms),
                "arrived at 30ms without double-stepping");

        stops.request(vehicle_sil::runner::stop_source::kStopCommand);
        controls.publish();
    });

    launch::RunLent lent;
    lent.controls = &controls;
    const launch::RunReport report = launch::run_file(asked, watching, lent);
    driver.join();
    require(report.result() == launch::RunResult::Stopped,
            "CAS test run stopped cleanly:\n" + launch::format_run_text(report));
}

/// Real-launcher regression for conditional step reservation refusal (future-pause) and
/// post-stop progression refusal (not-running) across pre-start holding (null -> 0) and running.
void conditional_step_future_pause_and_stop_refusal(const fs::path& ecu, const fs::path& dir)
{
    std::ofstream(dir / "Engine.behaviour") << "variables\n";
    std::ofstream(dir / "sim.yaml", std::ios::binary)
        << "vehicle_sil_simulation: 3\n"
        << "time_step_ms: 10\n"
        << "networks: []\n"
        << "participants:\n"
        << "  - name: Engine\n    command: [" << yaml_quote(process::shown_path(ecu)) << "]\n";

    vehicle_sil::runner::StopRequests stops;
    std::mutex state_mu;
    bool saw_pre_start_null_paused = false;
    std::vector<vehicle_sil::runner::RunState> states;
    vehicle_sil::runner::RunControls::Observers obs;
    obs.on_state = [&](const vehicle_sil::runner::RunState& s) {
        const std::lock_guard lock(state_mu);
        if (s.paused && !s.holding && !s.paused_at_ns.has_value())
        {
            saw_pre_start_null_paused = true;
        }
        states.push_back(s);
    };
    vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true, std::move(obs), false);
    launch::RunRequest asked = sim_of(dir);
    asked.intent.start_paused = true;

    std::thread driver([&] {
        // Wait for settled initial pause at t=0.
        const auto p0 = controls.time().wait_paused(scaled_timeout(30s));
        require(p0 == std::optional<SimTime>(SimTime{}), "initial pause at t=0");
        const auto s0 = controls.state();
        require(s0.paused && s0.paused_at_ns == std::optional<std::int64_t>(0),
                "settled pause at paused_at_ns == 0");

        // External control_server schedules future pause at 991 ms (rounded to 1000 ms).
        const std::uint64_t e0 = controls.time().time_epoch();
        auto pause_future = vehicle_sil::runner::Command::make("pause");
        pause_future.at_ms = 991;
        const auto c_pause = controls.time().apply(pause_future, "control_server");
        require(c_pause.accepted && c_pause.at_ms == std::optional<std::int64_t>(1000) &&
                    c_pause.time_epoch == std::optional<std::uint64_t>(e0 + 1),
                "control_server pause(991) accepted and rounded to 1000 ms");

        // Stale CAS step -> epoch-mismatch (wins over future-pause).
        auto stale = vehicle_sil::runner::Command::make("step");
        stale.ms = 1;
        stale.if_time_epoch = e0;
        const auto c_stale = controls.time().apply(stale, "stdin");
        require(!c_stale.accepted && c_stale.reason == vehicle_sil::runner::reason::kEpochMismatch &&
                    c_stale.time_epoch == std::optional<std::uint64_t>(e0 + 1),
                "stale CAS step refused with epoch-mismatch");

        // Fresh CAS step and unconditional steps (stdin, control_server, api) -> all refused with future-pause;
        // keeps t=0, reservation, and epoch e0+1.
        auto fresh = vehicle_sil::runner::Command::make("step");
        fresh.ms = 1;
        fresh.if_time_epoch = e0 + 1;
        const auto c_fresh = controls.time().apply(fresh, "stdin");
        require(!c_fresh.accepted && c_fresh.reason == vehicle_sil::runner::reason::kFuturePause &&
                    !c_fresh.at_ms.has_value() && c_fresh.time_epoch == std::optional<std::uint64_t>(e0 + 1),
                "fresh CAS step refused with future-pause");
        for (const char* const entry : {"stdin", "control_server", "api"})
        {
            auto uncond = vehicle_sil::runner::Command::make("step");
            uncond.ms = 10;
            const auto c_uncond = controls.time().apply(uncond, entry);
            require(!c_uncond.accepted && c_uncond.reason == vehicle_sil::runner::reason::kFuturePause &&
                        !c_uncond.at_ms.has_value() && c_uncond.time_epoch == std::optional<std::uint64_t>(e0 + 1),
                    std::string("unconditional step via ") + entry + " refused with future-pause");
        }
        require(controls.time().wait_paused(scaled_timeout(10s)) == std::optional<SimTime>(SimTime{}),
                "simulation remained paused at 0 ms after future-pause refusal");

        // Plain pause clears future reservation; fresh CAS step then advances cleanly to 10 ms.
        const auto c_clear = controls.time().apply(vehicle_sil::runner::Command::make("pause"), "stdin");
        require(c_clear.accepted && c_clear.time_epoch == std::optional<std::uint64_t>(e0 + 2),
                "plain pause cleared reservation");
        auto step_ok = vehicle_sil::runner::Command::make("step");
        step_ok.ms = 1;
        step_ok.if_time_epoch = e0 + 2;
        const auto c_step = controls.time().apply(step_ok, "stdin");
        require(c_step.accepted && c_step.at_ms == std::optional<std::int64_t>(10) &&
                    c_step.time_epoch == std::optional<std::uint64_t>(e0 + 3),
                "conditional step accepted after clearing reservation");
        require(controls.time().wait_paused(scaled_timeout(20s)) == std::optional<SimTime>(SimTime{} + 10ms),
                "simulation paused at 10 ms");

        // Accept stop, then immediately attempt step/run_until/resume with the latest time_epoch:
        // all must be refused with not-running and simulation must not advance past 10 ms.
        const auto c_stop = controls.time().apply(
            vehicle_sil::runner::Command::make("stop"), "stdin",
            [&] { stops.request(vehicle_sil::runner::stop_source::kStopCommand); });
        require(c_stop.accepted && c_stop.time_epoch.has_value(), "stop command accepted");
        const std::uint64_t stop_epoch = *c_stop.time_epoch;

        auto post_stop_step = vehicle_sil::runner::Command::make("step");
        post_stop_step.ms = 10;
        post_stop_step.if_time_epoch = stop_epoch;
        const auto c_post_step = controls.time().apply(post_stop_step, "stdin");
        require(!c_post_step.accepted && c_post_step.reason == vehicle_sil::runner::reason::kNotRunning,
                "post-stop conditional step with latest epoch refused with not-running");

        auto post_stop_ru = vehicle_sil::runner::Command::make("run_until");
        post_stop_ru.at_ms = 20;
        post_stop_ru.if_time_epoch = stop_epoch;
        const auto c_post_ru = controls.time().apply(post_stop_ru, "stdin");
        require(!c_post_ru.accepted && c_post_ru.reason == vehicle_sil::runner::reason::kNotRunning,
                "post-stop run_until with latest epoch refused with not-running");

        const auto c_post_resume = controls.time().apply(vehicle_sil::runner::Command::make("resume"), "stdin");
        require(!c_post_resume.accepted && c_post_resume.reason == vehicle_sil::runner::reason::kNotRunning,
                "post-stop resume refused with not-running");
    });

    launch::RunLent lent;
    lent.controls = &controls;
    const launch::RunReport report = launch::run_file(asked, {}, lent);
    driver.join();
    require(report.result() == launch::RunResult::Stopped,
            "reservation/stop test run stopped cleanly:\n" + launch::format_run_text(report));
    require(report.run && report.run->timing.sim_ms == 10,
            "simulation did not advance past 10 ms after stop (got " +
                (report.run ? std::to_string(report.run->timing.sim_ms) : std::string("null")) + " ms)");
    {
        const std::lock_guard lock(state_mu);
        require(saw_pre_start_null_paused, "observed pre-start paused=true with paused_at_ns=null before t=0");
    }
}

/// Deterministic immediate RunWatch wakeup, bounded active-scenario wake count, and strict live
/// CAN before settled paused `state` ordering across all paths:
///   (A) non-scenario step + paced pause while held
///   (B) active static scenario step + multi-step guard_from non-storm check + handover pause
///   (C) post-handover (after_scenario: pause) step
///   (D) pre-start holding -> step with zero startup poll lag
///   (E) active dynamic run_scenario with expect_can (ring_gated) mid-scenario steps + completion
/// Uses a huge injected RunLimits::poll (4s scaled) so waking via GateWakeGuard completes in << poll
/// deterministically even under 4x TSan / loaded CI without relying on tight wall-clock thresholds.
struct EventCapture
{
    std::mutex mu;
    std::condition_variable cv;
    std::vector<std::string> lines;
    std::string buf;

    launch::EventWrite write(std::string_view bytes)
    {
        {
            const std::lock_guard lock(mu);
            buf.append(bytes);
            for (std::size_t nl = buf.find('\n'); nl != std::string::npos; nl = buf.find('\n'))
            {
                lines.push_back(buf.substr(0, nl));
                buf.erase(0, nl + 1);
            }
        }
        cv.notify_all();
        return {bytes.size(), false, {}};
    }

    std::size_t wait_for(const std::vector<std::string>& needles, std::size_t from = 0,
                         std::chrono::milliseconds timeout = 20s)
    {
        std::unique_lock lock(mu);
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(timeout);
        while (true)
        {
            for (std::size_t i = from; i < lines.size(); ++i)
            {
                bool all = true;
                for (const auto& n : needles)
                {
                    if (lines[i].find(n) == std::string::npos)
                    {
                        all = false;
                        break;
                    }
                }
                if (all)
                {
                    return i;
                }
            }
            if (cv.wait_until(lock, deadline) == std::cv_status::timeout)
            {
                std::string msg = "timed out waiting for event containing [";
                for (std::size_t k = 0; k < needles.size(); ++k)
                {
                    msg += (k ? ", " : "") + needles[k];
                }
                msg += "] from=" + std::to_string(from) + " total=" + std::to_string(lines.size()) + "\nRecent:\n";
                for (std::size_t k = lines.size() > 12 ? lines.size() - 12 : 0; k < lines.size(); ++k)
                {
                    msg += "  [" + std::to_string(k) + "] " + lines[k] + "\n";
                }
                require(false, msg);
            }
        }
    }

    std::vector<std::string> snapshot()
    {
        const std::lock_guard lock(mu);
        return lines;
    }
};

void run_watch_zero_ms_wake_and_live_can_before_state(const fs::path& ecu, const fs::path& dir)
{

    const auto large_poll = scaled_timeout(4000ms);
    const auto wake_budget = scaled_timeout(1500ms); // strictly << large_poll (4000ms)

    const auto parse_int_field = [](std::string_view line, std::string_view key) -> std::int64_t {
        const auto pos = line.find(key);
        require(pos != std::string_view::npos, "missing field " + std::string(key) + " in: " + std::string(line));
        return std::stoll(std::string(line.substr(pos + key.size())));
    };

    const auto extract_can_batch_times_ms = [](std::string_view line) -> std::vector<double> {
        std::vector<double> out;
        if (line.find("\"event\":\"can_batch\"") == std::string_view::npos)
        {
            return out;
        }
        const std::string_view frames_key = "\"frames\":[";
        std::size_t pos = line.find(frames_key);
        if (pos == std::string_view::npos)
        {
            return out;
        }
        pos += frames_key.size();
        while (pos < line.size() && line[pos] != ']')
        {
            const std::size_t open = line.find('[', pos);
            if (open == std::string_view::npos)
            {
                break;
            }
            const std::size_t comma = line.find(',', open + 1);
            const std::size_t close = line.find(']', open + 1);
            if (comma == std::string_view::npos || close == std::string_view::npos || comma > close)
            {
                break;
            }
            const std::string_view tok = line.substr(open + 1, comma - (open + 1));
            if (tok != "null")
            {
                out.push_back(std::stod(std::string(tok)));
            }
            pos = close + 1;
            if (pos < line.size() && line[pos] == ',')
            {
                ++pos;
            }
        }
        return out;
    };

    struct CanCheckpoint
    {
        std::size_t state_idx = 0;
        std::int64_t paused_at_ms = 0;
        std::string label;
    };

    // Strict post-run ordering check:
    // 1. At least one frame from the step immediately preceding `paused_at_ms` (`< paused_at_ms`
    //    and `>= paused_at_ms - 10`) arrived in a `can_batch` strictly before `state_idx`.
    // 2. ZERO `can_batch` events emitted anywhere AFTER `state_idx` (through end of run) contain
    //    any frame with `at_ms < paused_at_ms`.
    const auto verify_can_checkpoints = [&](const std::vector<std::string>& lines,
                                            const std::vector<CanCheckpoint>& checkpoints) {
        for (const auto& cp : checkpoints)
        {
            bool saw_prior_before = false;
            double max_prior_before = -1.0;
            for (std::size_t i = 0; i < cp.state_idx; ++i)
            {
                for (const double at_ms : extract_can_batch_times_ms(lines[i]))
                {
                    if (at_ms < static_cast<double>(cp.paused_at_ms) - 1e-6)
                    {
                        saw_prior_before = true;
                        max_prior_before = std::max(max_prior_before, at_ms);
                    }
                }
            }
            require(saw_prior_before && max_prior_before >= static_cast<double>(cp.paused_at_ms - 10) - 1e-6,
                    cp.label + ": expected live can_batch with frame at " + std::to_string(cp.paused_at_ms - 10) +
                        " ms strictly before paused state at " + std::to_string(cp.paused_at_ms) +
                        " ms (max seen before=" + std::to_string(max_prior_before) + ")");

            for (std::size_t i = cp.state_idx + 1; i < lines.size(); ++i)
            {
                for (const double at_ms : extract_can_batch_times_ms(lines[i]))
                {
                    require(!(at_ms < static_cast<double>(cp.paused_at_ms) - 1e-6),
                            cp.label + ": live can_batch at index " + std::to_string(i) + " (after state index " +
                                std::to_string(cp.state_idx) + ") carried frame at " + std::to_string(at_ms) +
                                " ms < paused_at_ms " + std::to_string(cp.paused_at_ms));
                }
            }
        }
    };

    // (A) Non-scenario run with CAN traffic: step + paced pause while TimeGate holds a step.
    {
        const fs::path sub = dir / "non_scenario";
        fs::create_directories(sub);
        std::ofstream(sub / "Engine.behaviour") << "talk CAN0\n";
        std::ofstream(sub / "sim.yaml", std::ios::binary)
            << "vehicle_sil_simulation: 3\n"
            << "networks:\n"
            << "  - name: CAN0\n"
            << "    kind: can\n"
            << "participants:\n"
            << "  - name: Engine\n"
            << "    command: [" << yaml_quote(process::shown_path(ecu)) << "]\n";

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        vehicle_sil::runner::StopRequests stops;
        vehicle_sil::runner::RunControls::Observers cobs;
        cobs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](vehicle_sil::runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const vehicle_sil::runner::RunState& st) { stream.state(st); };
        vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.record_can = true;
        vehicle_sil::runner::RunLimits limits;
        limits.poll = large_poll;

        std::vector<CanCheckpoint> checkpoints;
        std::thread driver([&] {
            const std::size_t p0 = cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,",
                                                 "\"paused_at_ns\":0,"});
            auto stp = vehicle_sil::runner::Command::make("step");
            stp.ms = 20;
            const auto t0 = std::chrono::steady_clock::now();
            require(controls.time().apply(stp, "stdin").accepted, "non-scenario step accepted");
            const std::size_t p20 =
                cap.wait_for({"\"event\":\"state\"", "\"paused\":true,", "\"paused_at_ns\":20000000,"}, p0 + 1);
            const auto elapsed = std::chrono::steady_clock::now() - t0;
            require(elapsed < wake_budget,
                    "non-scenario RunWatch woke via poll instead of 0ms GateWakeGuard (" +
                        std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(elapsed).count()) + " ms)");
            checkpoints.push_back({p20, 20, "non-scenario step"});

            // Paced pause while TimeGate holds a step (held_ == true) with 4s poll interval:
            // RunWatch does not poll between steps, so live CAN frames from 20ms/30ms sit in
            // RunCanRecorder until the pre-state drain runs on `pause`.
            auto spd = vehicle_sil::runner::Command::make("speed");
            spd.speed = 0.1; // 100ms wall per 10ms step
            require(controls.time().apply(spd, "stdin").accepted, "paced speed accepted");
            require(controls.time().apply(vehicle_sil::runner::Command::make("resume"), "stdin").accepted,
                    "paced resume accepted");
            const std::size_t unpaused_idx =
                cap.wait_for({"\"event\":\"state\"", "\"paused\":false,", "\"paused_at_ns\":null,"}, p20 + 1);

            const auto wait_deadline = std::chrono::steady_clock::now() + scaled_timeout(20s);
            while (true)
            {
                SimTime now{};
                controls.time().inspect_time([&](const vehicle_sil::TimeView& v) { now = v.now; });
                if (now >= SimTime{} + 40ms)
                {
                    break;
                }
                require(std::chrono::steady_clock::now() < wait_deadline, "timed out waiting for paced run to reach 40ms");
                std::this_thread::sleep_for(5ms);
            }
            const auto t_pause = std::chrono::steady_clock::now();
            require(controls.time().apply(vehicle_sil::runner::Command::make("pause"), "stdin").accepted,
                    "paced pause accepted");
            const std::size_t p_paced =
                cap.wait_for({"\"event\":\"state\"", "\"paused\":true,", "\"paused_at_ms\":"}, unpaused_idx + 1);
            const auto pause_elapsed = std::chrono::steady_clock::now() - t_pause;
            require(pause_elapsed < wake_budget,
                    "paced pause state waited for poll (" +
                        std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(pause_elapsed).count()) +
                        " ms)");
            const std::int64_t paced_ms = parse_int_field(cap.snapshot().at(p_paced), "\"paused_at_ms\":");
            require(paced_ms >= 40, "paced pause landed at >= 40ms");
            checkpoints.push_back({p_paced, paced_ms, "non-scenario paced pause"});

            stops.request(vehicle_sil::runner::stop_source::kStopCommand);
            controls.publish();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        vehicle_sil::runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        const launch::RunReport report = launch::run_file(asked, watching, lent, limits);
        driver.join();
        require(report.result() == launch::RunResult::Stopped,
                "non-scenario 0ms wake run stopped cleanly:\n" + launch::format_run_text(report));
        verify_can_checkpoints(cap.snapshot(), checkpoints);
    }

    // (B) Static scenario + multi-step guard_from non-storm check + handover + (C) post-handover.
    {
        const fs::path sub = dir / "scenario_and_handover";
        fs::create_directories(sub);
        std::ofstream(sub / "Engine.behaviour") << "variables\ntalk CAN0\n";
        std::ofstream(sub / "sim.yaml", std::ios::binary)
            << "vehicle_sil_simulation: 3\n"
            << "networks:\n"
            << "  - name: CAN0\n"
            << "    kind: can\n"
            << "participants:\n"
            << "  - name: Engine\n"
            << "    command: [" << yaml_quote(process::shown_path(ecu)) << "]\n";
        std::ofstream(sub / "s.yaml", std::ios::binary)
            << "vehicle_sil_scenario: 2\n"
            << "name: wake_check\n"
            << "steps:\n"
            << "  - set: { Engine.level: 5 }\n"
            << "  - at_ms: 120\n"
            << "    expect: { Engine.level: 5 }\n";

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        vehicle_sil::runner::StopRequests stops;
        vehicle_sil::runner::RunControls::Observers cobs;
        cobs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](vehicle_sil::runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const vehicle_sil::runner::RunState& st) { stream.state(st); };
        vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/false, std::move(cobs), /*scenario=*/true);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.scenario = process::utf8_from_path(sub / "s.yaml");
        asked.intent.after_scenario = config::AfterScenario::Pause;
        asked.intent.speed = std::optional<double>(0.0001); // pin before step 0 so pause lands cleanly at t=0
        asked.intent.record_can = true;
        vehicle_sil::runner::RunLimits limits;
        limits.poll = large_poll;

        std::vector<CanCheckpoint> checkpoints;
        std::thread driver([&] {
            // Pause before t=0 during active static scenario.
            cap.wait_for({"\"event\":\"phase\"", "\"phase\":\"starting\""});
            require(controls.time().apply(vehicle_sil::runner::Command::make("pause"), "stdin").accepted,
                    "scenario pause accepted");
            const std::size_t p0 = cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,",
                                                 "\"paused_at_ns\":0,"});
            auto spd = vehicle_sil::runner::Command::make("speed");
            spd.speed = std::nullopt; // max
            require(controls.time().apply(spd, "stdin").accepted, "speed max accepted");

            // (B) Step 20ms while static scenario is active -> must wake immediately (< wake_budget << 4000ms)
            //     and drain live CAN frames strictly before emitting settled state at 20ms.
            auto stp = vehicle_sil::runner::Command::make("step");
            stp.ms = 20;
            const auto t_scen = std::chrono::steady_clock::now();
            require(controls.time().apply(stp, "stdin").accepted, "in-scenario step accepted");
            const std::size_t p20 =
                cap.wait_for({"\"event\":\"state\"", "\"paused\":true,", "\"paused_at_ns\":20000000,"}, p0 + 1);
            const auto scen_elapsed = std::chrono::steady_clock::now() - t_scen;
            require(scen_elapsed < wake_budget,
                    "in-scenario RunWatch woke via poll instead of 0ms GateWakeGuard (" +
                        std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(scen_elapsed).count()) +
                        " ms)");
            checkpoints.push_back({p20, 20, "in-scenario step"});

            // Resume across 10 scenario steps (20ms -> 120ms) to handover:
            // Wait for the paused 20ms guard_from() observer wake to finish before sampling
            // wake_before_resume so its post-unlock wake cannot cross into the unpaused window.
            // guard_from() must NOT trigger observer wakes while paused == false. Only `resume` (+1),
            // handover `guard_from(nullopt)` (+1), and `handover_from_scenario` wait_signal notify (+1)
            // fire (delta <= 3 vs >= 13 with a per-step wake storm).
            require(vehicle_sil::runner::detail::TimeCommandsAccess::wait_gate_observer_settled(
                        controls.time(), scaled_timeout(5s)),
                    "timed out waiting for 20ms paused-step gate observer wake to settle");
            const std::uint64_t wake_before_resume =
                vehicle_sil::runner::detail::TimeCommandsAccess::gate_wake_seq(controls.time());
            require(controls.time().apply(vehicle_sil::runner::Command::make("resume"), "stdin").accepted,
                    "resume to handover accepted");
            const std::size_t handed_idx =
                cap.wait_for({"\"event\":\"state\"", "\"handed_over\":true,", "\"paused\":true,"}, p20 + 1);
            const std::uint64_t wake_after_handover =
                vehicle_sil::runner::detail::TimeCommandsAccess::gate_wake_seq(controls.time());
            require(wake_after_handover - wake_before_resume <= 3,
                    "active scenario guard_from triggered observer wake storm while paused == false (delta=" +
                        std::to_string(wake_after_handover - wake_before_resume) + ")");

            const std::string handed_line = cap.snapshot().at(handed_idx);
            const std::int64_t handed_ns = parse_int_field(handed_line, "\"paused_at_ns\":");
            const std::int64_t handed_ms = parse_int_field(handed_line, "\"paused_at_ms\":");
            require(handed_ms >= 120, "handover landed at >= 120ms");
            checkpoints.push_back({handed_idx, handed_ms, "scenario handover"});

            // (C) Step 20ms AFTER handover (ctx_.scenario != nullptr still uses scenario watch path!)
            //     -> must wake immediately (< wake_budget << 4000ms) with live CAN before settled state.
            const auto t_post = std::chrono::steady_clock::now();
            require(controls.time().apply(stp, "stdin").accepted, "post-handover step accepted");
            const std::int64_t target_ns = handed_ns + 20'000'000;
            const std::size_t p_post = cap.wait_for(
                {"\"event\":\"state\"", "\"paused\":true,", "\"paused_at_ns\":" + std::to_string(target_ns) + ","},
                handed_idx + 1);
            const auto post_elapsed = std::chrono::steady_clock::now() - t_post;
            require(post_elapsed < wake_budget,
                    "post-handover RunWatch woke via poll instead of 0ms GateWakeGuard (" +
                        std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(post_elapsed).count()) +
                        " ms)");
            checkpoints.push_back({p_post, handed_ms + 20, "post-handover step"});

            stops.request(vehicle_sil::runner::stop_source::kStopCommand);
            controls.publish();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        vehicle_sil::runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        const launch::RunReport report = launch::run_file(asked, watching, lent, limits);
        driver.join();
        require(report.result() == launch::RunResult::Stopped,
                "scenario+handover 0ms wake run stopped cleanly:\n" + launch::format_run_text(report));
        verify_can_checkpoints(cap.snapshot(), checkpoints);
    }

    // (D) Pre-start holding -> step(10ms) at speed: max with 4s poll interval:
    //     must emit live CAN (t=0ms) strictly before settled paused state at 10ms and emit the
    //     10ms `time` event at 0ms without startup seenGateWake poll lag.
    {
        const fs::path sub = dir / "holding_step";
        fs::create_directories(sub);
        std::ofstream(sub / "Engine.behaviour") << "talk CAN0\n";
        std::ofstream(sub / "sim.yaml", std::ios::binary)
            << "vehicle_sil_simulation: 3\n"
            << "networks:\n"
            << "  - name: CAN0\n"
            << "    kind: can\n"
            << "participants:\n"
            << "  - name: Engine\n"
            << "    command: [" << yaml_quote(process::shown_path(ecu)) << "]\n";

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        vehicle_sil::runner::StopRequests stops;
        std::atomic<bool> step_sent{false};
        vehicle_sil::runner::RunControls::Observers cobs;
        cobs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](vehicle_sil::runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const vehicle_sil::runner::RunState& st) { stream.state(st); };
        vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
        controls.set_control_server(true);

        // Wait for hold_step(10ms) to settle during RunStart (immediately after
        // set_phase(Phase::Running) and release_startup_guard(), before notes_.note_time() and
        // RunWatch::watch() entry) without blocking inside on_phase under TimeCommands::State::mutex.
        struct PostReleaseLogSink final : launch::RunEventSink
        {
            launch::RunEventSink& inner;
            vehicle_sil::runner::RunControls& controls;
            std::atomic<bool>& step_sent;
            bool waited = false;

            PostReleaseLogSink(launch::RunEventSink& i, vehicle_sil::runner::RunControls& c, std::atomic<bool>& s) :
              inner(i), controls(c), step_sent(s)
            {
            }
            void phase(runner::Phase p) override { inner.phase(p); }
            void check(const launch::Checked& r) override { inner.check(r); }
            void command(const runner::Command& c, std::string_view s) override { inner.command(c, s); }
            void state(const runner::RunState& s) override { inner.state(s); }
            void enqueue_result(std::string m, bool seal) override { inner.enqueue_result(std::move(m), seal); }
            bool wait_result(const std::function<bool()>& g, bool seal) override { return inner.wait_result(g, seal); }
            void registry(const std::string& uri) override { inner.registry(uri); }
            void control_server(const std::string& a, bool t, bool c) override { inner.control_server(a, t, c); }
            void participant(const std::string& n, runner::ParticipantState s) override { inner.participant(n, s); }
            void participant_not_started(const std::string& n, const std::string& m) override
            {
                inner.participant_not_started(n, m);
            }
            void participant_failed(const std::string& n, std::string_view r, const std::string& m) override
            {
                inner.participant_failed(n, r, m);
            }
            void participant_started(const std::string& n, long p, const std::vector<std::string>& c,
                                     const std::string& l) override
            {
                inner.participant_started(n, p, c, l);
            }
            void participant_ended(const std::string& n, const process::ExitStatus& s) override
            {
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
            void log(const std::string& src, const std::string& line) override
            {
                if (!waited && src == "vehicle_sil_launch" && line == "simulation running" &&
                    step_sent.load(std::memory_order_acquire))
                {
                    waited = true;
                    const auto settled = controls.time().wait_paused(scaled_timeout(20s));
                    require(settled == std::optional(SimTime{} + 10ms),
                            "timed out waiting for hold_step(10ms) settle before RunWatch::watch() entry");
                }
                inner.log(src, line);
            }
            void can_status(std::string_view s, const std::vector<std::string>& n) override { inner.can_status(s, n); }
            void can_status_with_budget(std::string_view s, const std::vector<std::string>& n,
                                        std::optional<std::uint64_t> b) override
            {
                inner.can_status_with_budget(s, n, b);
            }
            void can_batch(const std::vector<std::string>& n, std::span<const runner::CapturedCanFrame> f) override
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
            [[nodiscard]] std::size_t waiting_events() const override { return inner.waiting_events(); }
        } sink(stream, controls, step_sent);

        struct NoServer final : launch::ControlEndpoint
        {
            vehicle_sil::runner::ControlServerInfo start(std::shared_ptr<control::Hub>) override
            {
                return {"(test)", false, false};
            }
            void end() override {}
        } endpoint;

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.speed = std::optional<double>{}; // speed: max
        asked.intent.record_can = true;
        vehicle_sil::runner::RunLimits limits;
        limits.poll = large_poll;

        std::vector<CanCheckpoint> checkpoints;
        std::thread driver([&] {
            const std::size_t hold_idx = cap.wait_for({"\"event\":\"state\"", "\"phase\":\"waiting\"",
                                                       "\"holding\":true,", "\"paused\":true,", "\"paused_at_ns\":0,"});
            auto stp = vehicle_sil::runner::Command::make("step");
            stp.ms = 10;
            step_sent.store(true, std::memory_order_release);
            const auto t0 = std::chrono::steady_clock::now();
            require(controls.time().apply(stp, "stdin").accepted, "holding step(10ms) accepted");
            const std::size_t p10 = cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,",
                                                  "\"paused_at_ns\":10000000,"},
                                                 hold_idx + 1);
            cap.wait_for({"\"event\":\"time\"", "\"sim_ms\":10,"}, hold_idx + 1);
            const auto elapsed = std::chrono::steady_clock::now() - t0;
            require(elapsed < wake_budget,
                    "holding->step suffered startup RunWatch poll lag (" +
                        std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(elapsed).count()) + " ms)");
            checkpoints.push_back({p10, 10, "holding->step"});

            stops.request(vehicle_sil::runner::stop_source::kStopCommand);
            controls.publish();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &sink;
        lent.control_endpoint = &endpoint;
        vehicle_sil::runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        const launch::RunReport report = launch::run_file(asked, watching, lent, limits);
        driver.join();
        require(report.result() == launch::RunResult::Stopped,
                "holding->step 0ms wake run stopped cleanly:\n" + launch::format_run_text(report));
        verify_can_checkpoints(cap.snapshot(), checkpoints);
    }

    // (E) Active dynamic run_scenario with expect_can (ring_gated == true): mid-scenario steps
    //     must wake at 0ms, emit live CAN (< paused_at_ms) strictly before settled paused state,
    //     preserve expect_can assertion completion without frame loss, and avoid guard_from wake storms.
    {
        const fs::path sub = dir / "dynamic_expect_can";
        fs::create_directories(sub);
        std::ofstream(sub / "Engine.behaviour") << "j1939 CAN0 16\n";
        std::ofstream(sub / "bus.yaml", std::ios::binary)
            << "vehicle_sil_codec: 1\n"
            << "messages:\n"
            << "  - name: TickMsg\n"
            << "    pgn: 0xFF20\n"
            << "    length: 1\n"
            << "    signals:\n"
            << "      - name: Tick\n"
            << "        start_bit: 0\n"
            << "        length: 8\n";
        std::ofstream(sub / "sim.yaml", std::ios::binary)
            << "vehicle_sil_simulation: 3\n"
            << "networks:\n"
            << "  - name: CAN0\n"
            << "    kind: can\n"
            << "    codecs: [bus.yaml]\n"
            << "participants:\n"
            << "  - name: Engine\n"
            << "    command: [" << yaml_quote(process::shown_path(ecu)) << "]\n";

        const std::string dyn_yaml =
            "vehicle_sil_scenario: 2\n"
            "name: dyn_can_wake_check\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    within_ms: 120\n"
            "    expect_can:\n"
            "      network: CAN0\n"
            "      j1939: { message: TickMsg, sa: 0x10 }\n"
            "      match: any\n"
            "      expect:\n"
            "        Tick: 10\n";

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        vehicle_sil::runner::StopRequests stops;
        vehicle_sil::runner::RunControls::Observers cobs;
        cobs.on_command = [&](const vehicle_sil::runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](vehicle_sil::runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const vehicle_sil::runner::RunState& st) { stream.state(st); };
        vehicle_sil::runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs),
                                                  /*scenario=*/false, /*allow_scenarios=*/true);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.allow_scenarios = true;
        asked.intent.speed = std::optional<double>{}; // speed: max
        asked.intent.record_can = true;
        vehicle_sil::runner::RunLimits limits;
        limits.poll = large_poll;

        std::vector<CanCheckpoint> checkpoints;
        std::thread driver([&] {
            const std::size_t p0 = cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,",
                                                 "\"paused_at_ns\":0,"});

            vehicle_sil::runner::DynamicScenarioRequest dyn_req;
            dyn_req.command_id = 1;
            dyn_req.yaml = dyn_yaml;
            const vehicle_sil::runner::Command sub_res = controls.submit_dynamic_scenario(dyn_req, "stdin");
            require(sub_res.accepted, "dynamic expect_can scenario accepted: " + sub_res.reason + " " + sub_res.message);
            const std::size_t sc_start =
                cap.wait_for({"\"event\":\"state\"", "\"scenario\":true,", "\"paused\":true,"}, p0 + 1);

            auto stp30 = vehicle_sil::runner::Command::make("step", 2);
            stp30.ms = 30;
            const auto t_s30 = std::chrono::steady_clock::now();
            require(controls.time().apply(stp30, "stdin").accepted, "dynamic expect_can step(30ms) accepted");
            const std::size_t p30 = cap.wait_for(
                {"\"event\":\"state\"", "\"scenario\":true,", "\"paused\":true,", "\"paused_at_ns\":30000000,"},
                sc_start + 1);
            const auto e30 = std::chrono::steady_clock::now() - t_s30;
            require(e30 < wake_budget,
                    "dynamic expect_can step(30ms) woke via poll (" +
                        std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(e30).count()) + " ms)");
            checkpoints.push_back({p30, 30, "dynamic expect_can step(30ms)"});

            auto stp20 = vehicle_sil::runner::Command::make("step", 3);
            stp20.ms = 20;
            const auto t_s50 = std::chrono::steady_clock::now();
            require(controls.time().apply(stp20, "stdin").accepted, "dynamic expect_can step(20ms->50ms) accepted");
            const std::size_t p50 = cap.wait_for(
                {"\"event\":\"state\"", "\"scenario\":true,", "\"paused\":true,", "\"paused_at_ns\":50000000,"},
                p30 + 1);
            const auto e50 = std::chrono::steady_clock::now() - t_s50;
            require(e50 < wake_budget,
                    "dynamic expect_can step(20ms->50ms) woke via poll (" +
                        std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(e50).count()) + " ms)");
            checkpoints.push_back({p50, 50, "dynamic expect_can step(50ms)"});

            // Resume until Tick == 10 completes the dynamic scenario (around 100ms):
            // Wait for the paused 50ms guard_from() observer wake to finish before sampling
            // wake_before_resume so its post-unlock wake cannot cross into the unpaused window.
            // Verify expect_can passes and guard_from produces no observer wake storm while unpaused
            // (only `resume` (+1) and `end_dynamic_scenario` (+1), delta <= 2).
            require(vehicle_sil::runner::detail::TimeCommandsAccess::wait_gate_observer_settled(
                        controls.time(), scaled_timeout(5s)),
                    "timed out waiting for 50ms paused-step gate observer wake to settle");
            const std::uint64_t wake_before_resume =
                vehicle_sil::runner::detail::TimeCommandsAccess::gate_wake_seq(controls.time());
            require(controls.time().apply(vehicle_sil::runner::Command::make("resume", 4), "stdin").accepted,
                    "dynamic expect_can resume accepted");
            const std::size_t res_idx =
                cap.wait_for({"\"event\":\"scenario_result\"", "\"status\":\"passed\""}, p50 + 1);
            const std::uint64_t wake_after_result =
                vehicle_sil::runner::detail::TimeCommandsAccess::gate_wake_seq(controls.time());
            require(wake_after_result - wake_before_resume <= 2,
                    "dynamic expect_can guard_from triggered observer wake storm while paused == false (delta=" +
                        std::to_string(wake_after_result - wake_before_resume) + ")");

            // Wait for post-scenario state transition back to scenario: false, then stop cleanly.
            cap.wait_for({"\"event\":\"state\"", "\"scenario\":false,"}, res_idx + 1);
            stops.request(vehicle_sil::runner::stop_source::kStopCommand);
            controls.publish();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        vehicle_sil::runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        const launch::RunReport report = launch::run_file(asked, watching, lent, limits);
        driver.join();
        require(report.result() == launch::RunResult::Stopped,
                "dynamic expect_can 0ms wake run stopped cleanly:\n" + launch::format_run_text(report));
        verify_can_checkpoints(cap.snapshot(), checkpoints);
    }
}

std::int64_t int_value_of(const control::Hub& hub, const std::string& peer, const std::string& name)
{
    const control::Value v = value_of(hub, peer, name);
    require(std::holds_alternative<std::int64_t>(v), peer + "." + name + " is not int64");
    return std::get<std::int64_t>(v);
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
    throw std::runtime_error("timed out waiting for PID file " + path.string());
}

#ifndef _WIN32
#ifdef __linux__
bool is_zombie_linux(pid_t pid) noexcept
{
    std::ifstream in("/proc/" + std::to_string(pid) + "/stat");
    std::string line;
    if (!std::getline(in, line))
    {
        return false;
    }
    const auto rparen = line.rfind(')');
    return rparen != std::string::npos && rparen + 2 < line.size() && line[rparen + 2] == 'Z';
}

bool all_threads_stopped_linux(pid_t pid, std::vector<std::string>& tids_out)
{
    tids_out.clear();
    std::error_code ec;
    const fs::path task_dir("/proc/" + std::to_string(pid) + "/task");
    std::size_t stopped_count = 0;
    for (const fs::directory_entry& entry : fs::directory_iterator(task_dir, ec))
    {
        if (ec)
        {
            return false;
        }
        std::ifstream in(entry.path() / "stat");
        std::string line;
        if (!std::getline(in, line))
        {
            return false;
        }
        const auto rparen = line.rfind(')');
        if (rparen == std::string::npos || rparen + 2 >= line.size())
        {
            return false;
        }
        const char state = line[rparen + 2];
        if (state == 'T' || state == 't')
        {
            ++stopped_count;
            tids_out.push_back(entry.path().filename().string());
        }
        else if (state == 'Z')
        {
            tids_out.push_back(entry.path().filename().string());
        }
        else
        {
            return false;
        }
    }
    if (ec || stopped_count == 0)
    {
        return false;
    }
    std::sort(tids_out.begin(), tids_out.end());
    return true;
}
#endif

void freeze_process_group_posix(long pid, const std::string& what)
{
    require(pid > 0 && ::kill(-static_cast<pid_t>(pid), SIGSTOP) == 0, what);
#ifdef __linux__
    // On Linux, kill(-pgid, SIGSTOP) queues SIGSTOP in shared_pending and returns before
    // every sibling thread (such as SIL Kit's background I/O thread) enters TASK_STOPPED.
    // Wait for two consecutive /proc/<pid>/task snapshots with the same thread set stopped.
    const pid_t target = static_cast<pid_t>(pid);
    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
    std::vector<std::string> prev_tids;
    std::vector<std::string> curr_tids;
    while (std::chrono::steady_clock::now() < deadline)
    {
        if (all_threads_stopped_linux(target, curr_tids))
        {
            if (!prev_tids.empty() && curr_tids == prev_tids)
            {
                return;
            }
            prev_tids = curr_tids;
        }
        else
        {
            prev_tids.clear();
        }
        std::this_thread::sleep_for(1ms);
    }
    throw std::runtime_error(what + " (timed out waiting for all threads to stop)");
#endif
}

#endif

control::LatestValues connected_peer_of(const control::Hub& hub, const std::string& name)
{
    const auto latest = hub.latest_of({name});
    require(!latest.empty() && latest.front().connected && latest.front().connection_id != 0,
            "hub peer '" + name + "' is not connected");
    return latest.front();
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

void write_abc_sim_yaml(const fs::path& dir, const fs::path& ecu, const std::vector<std::string>& names)
{
    std::ofstream out(dir / "sim.yaml", std::ios::binary);
    out << "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n";
    for (const std::string& name : names)
    {
        out << "  - name: " << name << "\n"
            << "    command: [" << yaml_quote(process::shown_path(ecu)) << "]\n";
    }
}

void write_trigger_file(const fs::path& path)
{
    const fs::path tmp = path.string() + ".tmp";
    {
        std::ofstream out(tmp, std::ios::binary);
        out << "go\n";
    }
    fs::rename(tmp, path);
}

/// Stop three paused ECUs in different orders. Survivors keep their processes,
/// connections and step counters. Stopping the last ECU leaves the paused run
/// available for global Stop. A new run must still start normally.
void individual_stop_batch_orders_and_zero_ecu_pause(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
    const auto run_order = [&](const std::string& tag, const std::vector<std::string>& stop_order) {
        const fs::path sub = dir / tag;
        fs::create_directories(sub);
        const std::vector<std::string> names{"A", "B", "C"};
        for (const std::string& n : names)
        {
            std::ofstream(sub / (n + ".behaviour")) << "pid\nvariables\nstep-variables\n";
        }
        write_abc_sim_yaml(sub, ecu, names);

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;

        std::thread driver([&] {
            const std::size_t p0 = cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,",
                                                 "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        tag + ": before_start hub not captured");
                h = hub;
            }
            require(h->wait_settled(names, SimTime{}, scaled_timeout(30s)), tag + ": not settled at 0ms");

            // Verify 0 ms once each, no extra step while paused.
            std::map<std::string, long> pids;
            std::map<std::string, control::ConnectionId> conns;
            std::map<std::string, std::string> incs;
            std::map<std::string, std::int64_t> prev_steps;
            std::map<std::string, std::int64_t> prev_ticks;
            for (const std::string& n : names)
            {
                pids[n] = read_pid_file(sub / (n + ".pid"));
                const auto lv = connected_peer_of(*h, n);
                conns[n] = lv.connection_id;
                incs[n] = lv.incarnation;
                require(int_value_of(*h, n, "first_step_ms") == 0, tag + ": " + n + " first_step_ms != 0");
                require(int_value_of(*h, n, "step_count") == 1, tag + ": " + n + " initial step_count != 1");
                prev_steps[n] = int_value_of(*h, n, "step_count");
                prev_ticks[n] = int_value_of(*h, n, "ticks");
            }

            std::vector<std::string> alive = names;
            std::size_t cursor = p0;
            std::int64_t expected_ms = 0;

            const auto step_20_and_verify = [&] {
                auto stp = runner::Command::make("step");
                stp.ms = 20;
                require(controls.time().apply(stp, "stdin").accepted, tag + ": step 20ms accepted");
                expected_ms += 20;
                cursor = cap.wait_for({"\"event\":\"state\"", "\"paused\":true,",
                                       "\"paused_at_ns\":" + std::to_string(expected_ms * 1'000'000) + ","},
                                      cursor + 1);
                require(h->wait_settled(alive, SimTime{} + std::chrono::milliseconds(expected_ms), scaled_timeout(30s)),
                        tag + ": alive peers not settled at " + std::to_string(expected_ms) + "ms");
                for (const std::string& n : alive)
                {
                    const auto lv = connected_peer_of(*h, n);
                    require(lv.connection_id == conns[n] && lv.incarnation == incs[n],
                            tag + ": surviving " + n + " connection changed");
#ifndef _WIN32
                    require(process_alive_posix(pids[n]), tag + ": surviving " + n + " PID not alive");
#endif
                    const std::int64_t sc = int_value_of(*h, n, "step_count");
                    const std::int64_t tk = int_value_of(*h, n, "ticks");
                    const std::int64_t lm = int_value_of(*h, n, "last_step_ms");
                    require(sc == prev_steps[n] + 2, tag + ": " + n + " step_count discontinuous (" +
                                                         std::to_string(prev_steps[n]) + " -> " + std::to_string(sc) + ")");
                    require(tk == prev_ticks[n] + 2, tag + ": " + n + " ticks discontinuous");
                    require(lm == expected_ms, tag + ": " + n + " last_step_ms mismatch");
                    prev_steps[n] = sc;
                    prev_ticks[n] = tk;
                }
            };

            step_20_and_verify();

            for (std::size_t idx = 0; idx < stop_order.size(); ++idx)
            {
                const std::string& victim = stop_order[idx];
                std::optional<runner::PeerStopDecision> decision;
                const runner::PeerStopOutcome out =
                    stop_peer_and_wait(controls, victim, conns[victim], incs[victim], &decision);
                require(decision && decision->accepted, tag + ": stop decision for " + victim + " not accepted");
                require(out.completion == runner::PeerStopCompletion::Stopped && !out.forced && !out.reap_unconfirmed,
                        tag + ": individual stop for " + victim + " failed: " + out.detail);
                require(out.exit && !out.exit->signal && out.exit->code == 0,
                        tag + ": individual stop exit code != 0 for " + victim);
#ifndef _WIN32
                require(!process_alive_posix(pids[victim]), tag + ": victim " + victim + " PID still alive");
#endif
                alive.erase(std::remove(alive.begin(), alive.end(), victim), alive.end());
                // The paused run stays open after the last ECU stops.
                require(controls.phase() == runner::Phase::Running,
                        tag + ": run closed prematurely after stopping " + victim);
                if (!alive.empty())
                {
                    step_20_and_verify();
                }
            }

            // 0 ECUs left while Paused: Run stays open; global Stop ends it cleanly.
            require(controls.phase() == runner::Phase::Running, tag + ": 0-ECU run did not stay open");
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();

        const std::string text = launch::format_run_text(report);
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                tag + ": expected Stopped (0), got:\n" + text);
        require(report.errors() == 0 && report.warnings() == 0, tag + ": unexpected findings:\n" + text);
        require(text.find("stopped, exit code 0") != std::string::npos,
                tag + ": expected cooperative 'stopped, exit code 0' wording:\n" + text);
        require(text.find("stopped (" + std::string(runner::stop_request_name()) + "), exit code 0") == std::string::npos,
                tag + ": misleading SIGTERM/Ctrl+Break wording leaked:\n" + text);
    };

    run_order("b_a_c", {"B", "A", "C"});
    run_order("c_b_a", {"C", "B", "A"});

    // With stop_at_ms: stop B after Pause at 20 ms, resume -> A & C continue cleanly to 60 ms (Passed).
    {
        const fs::path sub = dir / "with_stop_at";
        fs::create_directories(sub);
        const std::vector<std::string> names{"A", "B", "C"};
        for (const std::string& n : names)
        {
            std::ofstream(sub / (n + ".behaviour")) << "pid\nvariables\nstep-variables\n";
        }
        write_abc_sim_yaml(sub, ecu, names);

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.stop_at_ms = 60;

        std::thread driver([&] {
            const std::size_t p0 = cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,",
                                                 "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        "stop_at: hub not captured");
                h = hub;
            }
            require(h->wait_settled(names, SimTime{}, scaled_timeout(30s)), "stop_at: not settled at 0ms");
            auto stp = runner::Command::make("step");
            stp.ms = 20;
            require(controls.time().apply(stp, "stdin").accepted, "stop_at: step 20ms accepted");
            cap.wait_for({"\"event\":\"state\"", "\"paused\":true,", "\"paused_at_ns\":20000000,"}, p0 + 1);

            const auto lvA = connected_peer_of(*h, "A");
            const auto lvB = connected_peer_of(*h, "B");
            const auto outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
            require(outB.completion == runner::PeerStopCompletion::Stopped, "stop_at: B stop failed");
            require(controls.time().apply(runner::Command::make("resume"), "stdin").accepted,
                    "stop_at: resume accepted");
            cap.wait_for({"\"event\":\"phase\"", "\"phase\":\"stopping\""});
            // Late individual stop after natural stop_at end must be rejected (NotRunning).
            const auto late = stop_peer_and_wait(controls, "A", lvA.connection_id, lvA.incarnation);
            require(late.completion == runner::PeerStopCompletion::Rejected &&
                        late.decision.rejection == runner::PeerStopRejection::NotRunning,
                    "stop_at: late stop after stop_at not rejected as NotRunning");
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(report.result() == launch::RunResult::Passed && report.exit_code() == 0,
                "stop_at: expected Passed (0):\n" + text);
        require(report.run && report.run->end.simulation == runner::SimulationEnd::ReachedStopAt,
                "stop_at: expected ReachedStopAt");
        require(report.run->timing.sim_ms == 60, "stop_at: expected sim_ms == 60");
    }
}

/// Unpaused free-run with CAN traffic: stopping the first-started ECU keeps
/// surviving ECUs advancing and exchanging CAN frames; stopping the last ECU
/// (cooperatively or by force, with or without an event stream) transitions to
/// 0-ECU pause without recording a user time command; pre-start holding rejects
/// individual stop with NotRunning without disturbing the hold or step 0.
void individual_stop_freerun_can_zero_ecu_pause_and_hold(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
    const auto try_int_value = [](const control::Hub& hub, const std::string& peer,
                                  const std::string& name) -> std::optional<std::int64_t> {
        const auto snapshot = hub.latest(peer);
        if (!snapshot)
        {
            return std::nullopt;
        }
        for (const auto& info : hub.peers())
        {
            if (info.participant != peer)
            {
                continue;
            }
            for (std::size_t i = 0; i < info.schema.size() && i < snapshot->values.size(); ++i)
            {
                if (info.schema[i].name == name && std::holds_alternative<std::int64_t>(snapshot->values[i]))
                {
                    return std::get<std::int64_t>(snapshot->values[i]);
                }
            }
        }
        return std::nullopt;
    };

    const auto wait_for_cond = [&](const std::function<bool()>& pred, const std::string& what) {
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
        while (std::chrono::steady_clock::now() < deadline)
        {
            if (pred())
            {
                return;
            }
            std::this_thread::sleep_for(5ms);
        }
        require(false, "timed out waiting for " + what);
    };

    // 1. Pure SIL FreeRun (start_paused = false) + CAN0 network:
    //    - Stop first-started ECU A -> A reaped & Stopped
    //    - Double-stop stopped A -> UnknownParticipant; wrong incarnation on B -> ConnectionMismatch
    //    - Surviving B & C keep connections, PIDs, virtual time, computation, and CAN TX->RX
    //    - Stop B -> C continues; stop last ECU C -> automatic 0-ECU pause -> global Stop (0)
    {
        const fs::path sub = dir / "freerun_can_zero_ecu_pause";
        fs::create_directories(sub);
        const std::vector<std::string> names{"A", "B", "C"};
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\nstep-variables\ntalk CAN0\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\nstep-variables\ntalk CAN0\n";
        std::ofstream(sub / "C.behaviour") << "pid\nvariables\nstep-variables\nhear-count CAN0\n";
        {
            std::ofstream out(sub / "sim.yaml", std::ios::binary);
            out << "vehicle_sil_simulation: 3\n"
                << "networks:\n"
                << "  - name: CAN0\n"
                << "    kind: can\n"
                << "participants:\n";
            for (const std::string& name : names)
            {
                out << "  - name: " << name << "\n"
                    << "    command: [" << yaml_quote(process::shown_path(ecu)) << "]\n";
            }
        }

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/false, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = false;

        std::string driver_error;
        std::thread driver([&] {
            try
            {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":false,",
                          "\"paused_at_ns\":null,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        "freerun_can: hub missing");
                h = hub;
            }
            wait_for_cond(
                [&] {
                    const auto sa = try_int_value(*h, "A", "step_count");
                    const auto sb = try_int_value(*h, "B", "step_count");
                    const auto sc = try_int_value(*h, "C", "step_count");
                    const auto hc = try_int_value(*h, "C", "heard_frames");
                    return sa && *sa >= 2 && sb && *sb >= 2 && sc && *sc >= 2 && hc && *hc >= 1;
                },
                "freerun_can: initial steps and CAN frames");

            std::map<std::string, long> pids;
            std::map<std::string, control::ConnectionId> conns;
            std::map<std::string, std::string> incs;
            for (const std::string& n : names)
            {
                pids[n] = read_pid_file(sub / (n + ".pid"));
                const auto lv = connected_peer_of(*h, n);
                conns[n] = lv.connection_id;
                incs[n] = lv.incarnation;
            }

            // Stop first-started ECU A while unpaused.
            std::optional<runner::PeerStopDecision> decA;
            const auto outA = stop_peer_and_wait(controls, "A", conns["A"], incs["A"], &decA);
            require(decA && decA->accepted, "freerun_can: A stop not accepted");
            require(outA.completion == runner::PeerStopCompletion::Stopped && !outA.forced && !outA.reap_unconfirmed,
                    "freerun_can: A stop failed: " + outA.detail);
            require(outA.exit && !outA.exit->signal && outA.exit->code == 0, "freerun_can: A exit != 0");
#ifndef _WIN32
            require(!process_alive_posix(pids["A"]), "freerun_can: A PID still alive");
#endif

            // Consecutive double-stop of already-stopped A -> UnknownParticipant.
            {
                std::optional<runner::PeerStopDecision> dup_dec;
                const auto dup = stop_peer_and_wait(controls, "A", conns["A"], incs["A"], &dup_dec);
                require(dup_dec && !dup_dec->accepted &&
                            dup_dec->rejection == runner::PeerStopRejection::UnknownParticipant,
                        "freerun_can: double-stop A expected UnknownParticipant");
                require(dup.completion == runner::PeerStopCompletion::Rejected &&
                            dup.decision.rejection == runner::PeerStopRejection::UnknownParticipant,
                        "freerun_can: double-stop A outcome mismatch");
            }

            // Matching connection_id + mismatched incarnation on live B -> ConnectionMismatch.
            {
                std::optional<runner::PeerStopDecision> mis_dec;
                const auto mis =
                    stop_peer_and_wait(controls, "B", conns["B"], incs["B"] + "-wrong-incarnation", &mis_dec);
                require(mis_dec && !mis_dec->accepted &&
                            mis_dec->rejection == runner::PeerStopRejection::ConnectionMismatch,
                        "freerun_can: wrong incarnation B expected ConnectionMismatch");
                require(mis.completion == runner::PeerStopCompletion::Rejected &&
                            mis.decision.rejection == runner::PeerStopRejection::ConnectionMismatch,
                        "freerun_can: wrong incarnation B outcome mismatch");
            }

            // Surviving B & C continue advancing virtual time, computation, and CAN TX->RX.
            const std::int64_t b_steps_0 = int_value_of(*h, "B", "step_count");
            const std::int64_t b_ticks_0 = int_value_of(*h, "B", "ticks");
            const std::int64_t b_ms_0 = int_value_of(*h, "B", "last_step_ms");
            const std::int64_t c_steps_0 = int_value_of(*h, "C", "step_count");
            const std::int64_t c_ticks_0 = int_value_of(*h, "C", "ticks");
            const std::int64_t c_ms_0 = int_value_of(*h, "C", "last_step_ms");
            const std::int64_t c_heard_0 = int_value_of(*h, "C", "heard_frames");
            wait_for_cond(
                [&] {
                    const auto bs = try_int_value(*h, "B", "step_count");
                    const auto bt = try_int_value(*h, "B", "ticks");
                    const auto bm = try_int_value(*h, "B", "last_step_ms");
                    const auto cs = try_int_value(*h, "C", "step_count");
                    const auto ct = try_int_value(*h, "C", "ticks");
                    const auto cm = try_int_value(*h, "C", "last_step_ms");
                    const auto ch = try_int_value(*h, "C", "heard_frames");
                    return bs && *bs >= b_steps_0 + 3 && bt && *bt >= b_ticks_0 + 3 && bm && *bm > b_ms_0 && cs &&
                           *cs >= c_steps_0 + 3 && ct && *ct >= c_ticks_0 + 3 && cm && *cm > c_ms_0 && ch &&
                           *ch >= c_heard_0 + 3;
                },
                "freerun_can: B and C continuation and CAN TX->RX after A stop");
            for (const char* name_c : {"B", "C"})
            {
                const std::string n(name_c);
                const auto lv = connected_peer_of(*h, n);
                require(lv.connection_id == conns[n] && lv.incarnation == incs[n],
                        "freerun_can: surviving " + n + " connection changed");
#ifndef _WIN32
                require(process_alive_posix(pids[n]), "freerun_can: surviving " + n + " PID not alive");
#endif
            }
            require(!controls.state().paused, "freerun_can: must remain unpaused while B and C run");

            // Stop B while unpaused; C still continues unpaused.
            const auto outB = stop_peer_and_wait(controls, "B", conns["B"], incs["B"]);
            require(outB.completion == runner::PeerStopCompletion::Stopped && !outB.forced,
                    "freerun_can: B stop failed: " + outB.detail);
#ifndef _WIN32
            require(!process_alive_posix(pids["B"]), "freerun_can: B PID still alive");
#endif
            const std::int64_t c_steps_1 = int_value_of(*h, "C", "step_count");
            wait_for_cond(
                [&] {
                    const auto cs = try_int_value(*h, "C", "step_count");
                    return cs && *cs >= c_steps_1 + 3;
                },
                "freerun_can: C continuation after B stop");
            {
                const auto lvC = connected_peer_of(*h, "C");
                require(lvC.connection_id == conns["C"] && lvC.incarnation == incs["C"],
                        "freerun_can: surviving C connection changed");
#ifndef _WIN32
                require(process_alive_posix(pids["C"]), "freerun_can: surviving C PID not alive");
#endif
                require(!controls.state().paused, "freerun_can: must remain unpaused while C runs");
            }

            // Stop last remaining ECU C while unpaused -> must automatically enter settled 0-ECU pause.
            const std::size_t before_last_stop = cap.snapshot().size();
            const auto outC = stop_peer_and_wait(controls, "C", conns["C"], incs["C"]);
            require(outC.completion == runner::PeerStopCompletion::Stopped && !outC.forced,
                    "freerun_can: C stop failed: " + outC.detail);
#ifndef _WIN32
            require(!process_alive_posix(pids["C"]), "freerun_can: C PID still alive");
#endif

            const auto paused_at = controls.time().wait_paused(scaled_timeout(10s));
            require(paused_at.has_value(),
                    "freerun_can: stopping last ECU while unpaused did not enter settled 0-ECU pause");
            const std::int64_t paused_ns = to_ns(*paused_at);
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,",
                          "\"paused_at_ns\":" + std::to_string(paused_ns) + ","},
                         before_last_stop);

            const auto st0 = controls.state();
            require(st0.phase == runner::Phase::Running && st0.paused && st0.paused_at_ns == paused_ns,
                    "freerun_can: RunControls::state() did not reflect settled 0-ECU pause");
            SimTime seen_now{};
            bool seen_paused = false;
            const auto stage = controls.time().inspect_time([&](const vehicle_sil::TimeView& v) {
                seen_now = v.now;
                seen_paused = v.paused;
            });
            require(stage == runner::TimeCommands::Stage::Attached && seen_paused && seen_now == *paused_at,
                    "freerun_can: virtual time did not stay paused at 0-ECU pause boundary");
            require(!controls.time().first_time_change().has_value(),
                    "freerun_can: automatic 0-ECU pause must not record first_time_change");
            for (const std::string& line : cap.snapshot())
            {
                require(line.find("\"event\":\"command\"") == std::string::npos,
                        "freerun_can: automatic 0-ECU pause must not emit a command event: " + line);
            }

            // Global Stop ends the 0-ECU paused run cleanly.
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
            }
            catch (const std::exception& e)
            {
                driver_error = e.what();
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
            }
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        require(driver_error.empty(), driver_error);

        const std::string text = launch::format_run_text(report);
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                "freerun_can: expected Stopped (0), got:\n" + text);
        require(report.errors() == 0 && report.warnings() == 0, "freerun_can: unexpected findings:\n" + text);
        require(report.run && !report.run->time_changed.has_value(),
                "freerun_can: run outcome unexpectedly recorded time_changed");
    }

#ifndef _WIN32
    // 2. Unpaused ForcedStop of the last ECU without an EventStream (on_state observer only):
    //    must still publish settled 0-ECU pause and complete cleanly on global Stop.
    {
        const fs::path sub = dir / "freerun_forced_last_ecu_zero_ecu_pause";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\nstep-variables\n";
        write_abc_sim_yaml(sub, ecu, {"A"});

        std::mutex state_mu;
        std::condition_variable state_cv;
        bool saw_running_unpaused = false;
        std::optional<std::int64_t> settled_paused_ns;

        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_state = [&](const runner::RunState& st) {
            {
                const std::lock_guard lock(state_mu);
                if (st.phase == runner::Phase::Running && !st.paused)
                {
                    saw_running_unpaused = true;
                }
                if (saw_running_unpaused && st.phase == runner::Phase::Running && st.paused &&
                    st.paused_at_ns.has_value())
                {
                    settled_paused_ns = *st.paused_at_ns;
                }
            }
            state_cv.notify_all();
        };
        runner::RunControls controls(stops, /*start_paused=*/false, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = false;
        asked.intent.record_events = true;
        asked.host.timeline = process::utf8_from_path(sub / "forced.timeline.json");
        // Short stop timeout scoped exclusively to this unresponsive-child forced-stop case.
        asked.host.stop_timeout_ms = scaled_timeout(400ms).count();

        std::string driver_error;
        std::thread driver([&] {
            try
            {
            {
                std::unique_lock lock(state_mu);
                require(state_cv.wait_for(lock, scaled_timeout(30s), [&] { return saw_running_unpaused; }),
                        "freerun_forced: never observed running unpaused state");
            }
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        "freerun_forced: hub missing");
                h = hub;
            }
            wait_for_cond(
                [&] {
                    const auto sa = try_int_value(*h, "A", "step_count");
                    return sa && *sa >= 2;
                },
                "freerun_forced: A initial steps");
            const long pidA = read_pid_file(sub / "A.pid");
            const auto lvA = connected_peer_of(*h, "A");

            freeze_process_group_posix(pidA, "freerun_forced: SIGSTOP A failed");
            const auto outA = stop_peer_and_wait(controls, "A", lvA.connection_id, lvA.incarnation);
            require(outA.completion == runner::PeerStopCompletion::ForcedStop && outA.forced && !outA.reap_unconfirmed,
                    "freerun_forced: expected ForcedStop for A, got " + outA.detail);
            require(!process_alive_posix(pidA), "freerun_forced: A PID still alive after ForcedStop");

            const auto paused_at = controls.time().wait_paused(scaled_timeout(10s));
            require(paused_at.has_value(),
                    "freerun_forced: ForcedStop of last unpaused ECU did not enter settled 0-ECU pause");
            {
                std::unique_lock lock(state_mu);
                require(state_cv.wait_for(lock, scaled_timeout(10s), [&] { return settled_paused_ns.has_value(); }),
                        "freerun_forced: on_state did not receive settled 0-ECU pause without EventStream");
                require(*settled_paused_ns == to_ns(*paused_at),
                        "freerun_forced: on_state paused_at_ns diverged from wait_paused");
            }
            require(!controls.time().first_time_change().has_value(),
                    "freerun_forced: automatic 0-ECU pause must not record first_time_change");

            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
            }
            catch (const std::exception& e)
            {
                driver_error = e.what();
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
            }
        });

        launch::RunLent lent;
        lent.controls = &controls;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        require(driver_error.empty(), driver_error);

        const std::string text = launch::format_run_text(report);
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                "freerun_forced: expected Stopped (0), got:\n" + text);
        require(report.errors() == 0 && report.warnings() == 1,
                "freerun_forced: expected 0 errors and 1 forced-stop warning:\n" + text);
    }
#endif

    // 3. Pre-start holding (start_paused + control server):
    //    request_peer_stop while holding == true is rejected with NotRunning without disturbing
    //    holding or step 0; releasing the hold allows normal individual stop and 0-ECU pause.
    {
        struct HoldEndpoint final : launch::ControlEndpoint
        {
            std::mutex mu;
            std::condition_variable cv;
            std::shared_ptr<control::Hub> hub;

            runner::ControlServerInfo start(std::shared_ptr<control::Hub> served) override
            {
                {
                    const std::lock_guard lock(mu);
                    hub = std::move(served);
                }
                cv.notify_all();
                return {"127.0.0.1:0", false, false};
            }
            void end() override {}
            std::shared_ptr<control::Hub> wait_hub()
            {
                std::unique_lock lock(mu);
                require(cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        "hold_reject: hub not started");
                return hub;
            }
        };

        const fs::path sub = dir / "pre_start_holding_rejects_individual_stop";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\nstep-variables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\nstep-variables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        HoldEndpoint endpoint;
        std::mutex state_mu;
        std::condition_variable state_cv;
        bool saw_holding = false;
        bool saw_running = false;

        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_state = [&](const runner::RunState& st) {
            {
                const std::lock_guard lock(state_mu);
                if (st.phase == runner::Phase::Waiting && st.holding)
                {
                    saw_holding = true;
                }
                if (st.phase == runner::Phase::Running)
                {
                    saw_running = true;
                }
            }
            state_cv.notify_all();
        };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
        controls.set_control_server(true);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;

        std::string driver_error;
        std::thread driver([&] {
            try
            {
            const auto h = endpoint.wait_hub();
            {
                std::unique_lock lock(state_mu);
                require(state_cv.wait_for(lock, scaled_timeout(30s), [&] { return saw_holding; }),
                        "hold_reject: never entered pre-start holding");
            }
            const auto st_before = controls.state();
            require(st_before.phase == runner::Phase::Waiting && st_before.holding && st_before.paused &&
                        st_before.paused_at_ns == std::optional<std::int64_t>(0),
                    "hold_reject: expected holding at Waiting/0ns");
            std::error_code ec;
            require(!fs::exists(sub / "A.pid", ec) && !fs::exists(sub / "B.pid", ec),
                    "hold_reject: step 0 executed while holding");

            // Individual stop while holding == true must be rejected synchronously as NotRunning.
            const auto lvA_hold = connected_peer_of(*h, "A");
            int decided = 0;
            int completed = 0;
            runner::PeerStopRequest req;
            req.participant = "A";
            req.connection_id = lvA_hold.connection_id;
            req.incarnation = lvA_hold.incarnation;
            req.on_decision = [&](const runner::PeerStopDecision& d) {
                ++decided;
                require(!d.accepted && d.rejection == runner::PeerStopRejection::NotRunning,
                        "hold_reject: expected NotRunning decision while holding");
            };
            req.on_complete = [&](const runner::PeerStopOutcome& o) {
                ++completed;
                require(o.completion == runner::PeerStopCompletion::Rejected &&
                            o.decision.rejection == runner::PeerStopRejection::NotRunning,
                        "hold_reject: expected Rejected/NotRunning completion while holding");
            };
            const auto intake = controls.request_peer_stop(std::move(req));
            require(!intake.accepted_for_watch && intake.rejection == runner::PeerStopRejection::NotRunning,
                    "hold_reject: intake was not rejected as NotRunning");
            require(decided == 1 && completed == 1, "hold_reject: expected exactly 1 decision and 1 completion");

            // Holding and step-0 suppression remain intact after rejection.
            const auto st_after = controls.state();
            require(st_after.phase == runner::Phase::Waiting && st_after.holding && st_after.paused &&
                        st_after.paused_at_ns == std::optional<std::int64_t>(0),
                    "hold_reject: holding state was disturbed by rejected peer stop");
            require(!fs::exists(sub / "A.pid", ec) && !fs::exists(sub / "B.pid", ec),
                    "hold_reject: step 0 ran after rejected peer stop");

            // Release the hold with resume -> Running -> individual stops succeed cleanly.
            require(controls.time().apply(runner::Command::make("resume"), "stdin").accepted,
                    "hold_reject: resume to release hold failed");
            {
                std::unique_lock lock(state_mu);
                require(state_cv.wait_for(lock, scaled_timeout(30s), [&] { return saw_running; }),
                        "hold_reject: never reached Running after release");
            }
            wait_for_cond(
                [&] {
                    const auto sa = try_int_value(*h, "A", "step_count");
                    const auto sb = try_int_value(*h, "B", "step_count");
                    return sa && *sa >= 2 && sb && *sb >= 2;
                },
                "hold_reject: A and B steps after release");
#ifndef _WIN32
            const long pidA = read_pid_file(sub / "A.pid");
            const long pidB = read_pid_file(sub / "B.pid");
#endif
            const auto lvA = connected_peer_of(*h, "A");
            const auto lvB = connected_peer_of(*h, "B");

            const auto outA = stop_peer_and_wait(controls, "A", lvA.connection_id, lvA.incarnation);
            require(outA.completion == runner::PeerStopCompletion::Stopped && !outA.forced,
                    "hold_reject: A stop after release failed: " + outA.detail);
#ifndef _WIN32
            require(!process_alive_posix(pidA), "hold_reject: A PID still alive");
#endif
            const std::int64_t b_steps_0 = int_value_of(*h, "B", "step_count");
            wait_for_cond(
                [&] {
                    const auto sb = try_int_value(*h, "B", "step_count");
                    return sb && *sb >= b_steps_0 + 3;
                },
                "hold_reject: B continuation after A stop");

            const auto outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
            require(outB.completion == runner::PeerStopCompletion::Stopped && !outB.forced,
                    "hold_reject: B stop after release failed: " + outB.detail);
#ifndef _WIN32
            require(!process_alive_posix(pidB), "hold_reject: B PID still alive");
#endif
            const auto paused_at = controls.time().wait_paused(scaled_timeout(10s));
            require(paused_at.has_value(), "hold_reject: last unpaused ECU stop did not enter 0-ECU pause");

            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
            }
            catch (const std::exception& e)
            {
                driver_error = e.what();
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
            }
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.control_endpoint = &endpoint;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        require(driver_error.empty(), driver_error);

        const std::string text = launch::format_run_text(report);
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                "hold_reject: expected Stopped (0), got:\n" + text);
        require(report.errors() == 0 && report.warnings() == 0, "hold_reject: unexpected findings:\n" + text);
    }
}

/// A required ECU that exits or stops itself before acceptance fails the run,
/// even when a peer stop or global Stop is pending. After acceptance a global
/// Stop takes over the same child. Busy and stale requests have no side effects.
void individual_stop_preceding_faults_and_global_races(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
    // Before acceptance, losing B is a failure even when B exits with code 0.
    for (const int code : {0, 7})
    {
        const fs::path sub = dir / ("early_exit_" + std::to_string(code));
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\nexit-on-file b.go " << code << "\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;

        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "hub missing");
                h = hub;
            }
            const long pidB = read_pid_file(sub / "B.pid");
            const auto lvB = connected_peer_of(*h, "B");
            // Trigger B's unexpected exit and wait until OS confirms B exited BEFORE sending Stop.
            write_trigger_file(sub / "b.go");
            wait_pid_gone(pidB, 30s);
            const auto outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
            require(outB.completion == runner::PeerStopCompletion::Rejected,
                    "early_exit_" + std::to_string(code) + ": B stop must be rejected");
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1,
                "early_exit_" + std::to_string(code) + ": expected run failure:\n" + text);
        require(report.run && report.run->end.failed_participant == "B",
                "early_exit_" + std::to_string(code) + ": failed_participant != B:\n" + text);
    }

    // A required ECU that stops itself before acceptance fails the run.
    {
        const fs::path sub = dir / "self_stop_before_accept";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\nclean-stop-on-file b.selfstop\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;

        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "hub missing");
                h = hub;
            }
            const long pidB = read_pid_file(sub / "B.pid");
            const auto lvB = connected_peer_of(*h, "B");
            write_trigger_file(sub / "b.selfstop");
            wait_pid_gone(pidB, 30s);
            const auto outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
            require(outB.completion == runner::PeerStopCompletion::Rejected, "self_stop: B stop must be rejected");
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1,
                "self_stop: expected run failure:\n" + text);
        require(report.run && report.run->end.failed_participant == "B", "self_stop: failed_participant != B");
    }

    // A has already failed. Neither a pending stop for B nor a global Stop can erase that fault.
    {
        const fs::path sub = dir / "a_fault_b_stop_global_stop_same_round";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\nexit-on-file a.die 7\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        runner::RunLimits limits;
        limits.poll = 200ms;

        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "hub missing");
                h = hub;
            }
            const long pidA = read_pid_file(sub / "A.pid");
            const auto lvB = connected_peer_of(*h, "B");
            // Wait for A to exit before submitting both stop requests.
            write_trigger_file(sub / "a.die");
            wait_pid_gone(pidA, 30s);
            std::promise<runner::PeerStopOutcome> b_done;
            auto b_fut = b_done.get_future();
            runner::PeerStopRequest req;
            req.participant = "B";
            req.connection_id = lvB.connection_id;
            req.incarnation = lvB.incarnation;
            req.on_complete = [&b_done](const runner::PeerStopOutcome& o) { b_done.set_value(o); };
            static_cast<void>(controls.request_peer_stop(std::move(req)));
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
            require(b_fut.wait_for(scaled_timeout(30s)) == std::future_status::ready, "B outcome missing");
            const auto outB = b_fut.get();
            require(outB.completion == runner::PeerStopCompletion::Rejected,
                    "a_fault+b_stop+global: B stop must be rejected, not accepted");
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent, limits);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1,
                "a_fault+b_stop+global: expected the run to fail after A exited:\n" + text);
        require(report.run && report.run->end.failed_participant == "A",
                "a_fault+b_stop+global: failed_participant != A:\n" + text);
    }

    // Keep B in flight to check rejection of stale and concurrent requests.
    // Global Stop then takes over B exactly once. A and C both exit 0.
    {
        const fs::path sub = dir / "stop_first_busy_and_handover";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\nlinger-ms 400\n";
        std::ofstream(sub / "C.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B", "C"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;

        std::atomic<int> b_decision_calls{0};
        std::atomic<int> b_complete_calls{0};
        runner::PeerStopOutcome b_outcome;

        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "hub missing");
                h = hub;
            }
            const auto lvB = connected_peer_of(*h, "B");
            const auto lvC = connected_peer_of(*h, "C");

            // Wrong connection_id rejected with ConnectionMismatch.
            const auto bad_conn = stop_peer_and_wait(controls, "B", lvB.connection_id + 999, lvB.incarnation);
            require(bad_conn.completion == runner::PeerStopCompletion::Rejected &&
                        bad_conn.decision.rejection == runner::PeerStopRejection::ConnectionMismatch,
                    "wrong connection_id must reject with ConnectionMismatch");

            // Accept B stop first; wait on on_decision barrier, verify Busy for C, then trigger global Stop.
            std::promise<runner::PeerStopDecision> b_decided;
            auto b_decided_fut = b_decided.get_future();
            std::promise<runner::PeerStopOutcome> b_done;
            auto b_done_fut = b_done.get_future();
            runner::PeerStopRequest reqB;
            reqB.participant = "B";
            reqB.connection_id = lvB.connection_id;
            reqB.incarnation = lvB.incarnation;
            reqB.on_decision = [&](const runner::PeerStopDecision& d) {
                b_decision_calls.fetch_add(1);
                b_decided.set_value(d);
            };
            reqB.on_complete = [&](const runner::PeerStopOutcome& o) {
                b_complete_calls.fetch_add(1);
                b_done.set_value(o);
            };
            require(controls.request_peer_stop(std::move(reqB)).accepted_for_watch, "B intake accepted");
            require(b_decided_fut.wait_for(scaled_timeout(30s)) == std::future_status::ready, "B decision timeout");
            require(b_decided_fut.get().accepted, "B must be accepted first");

            // Concurrent C stop while B is lingering -> immediate Busy rejection!
            const auto busyC = stop_peer_and_wait(controls, "C", lvC.connection_id, lvC.incarnation);
            require(busyC.completion == runner::PeerStopCompletion::Rejected &&
                        busyC.decision.rejection == runner::PeerStopRejection::Busy,
                    "concurrent C stop while B active must be rejected as Busy");

            // Global Stop arrives before B's 400ms linger finishes -> single HandedOver!
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
            require(b_done_fut.wait_for(scaled_timeout(30s)) == std::future_status::ready, "B handover timeout");
            b_outcome = b_done_fut.get();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(b_decision_calls.load() == 1 && b_complete_calls.load() == 1,
                "single-shot decision & completion violated");
        require(b_outcome.completion == runner::PeerStopCompletion::HandedOver,
                "expected HandedOver when global Stop arrived during linger, got " +
                    std::to_string(static_cast<int>(b_outcome.completion)));
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                "handover run must stop cleanly:\n" + text);
        for (const auto& p : report.run->participants)
        {
            require(p.exit && !p.exit->signal && p.exit->code == 0,
                    "participant " + p.name + " did not exit 0 cleanly:\n" + text);
        }
    }
}

/// Confirmed forced termination produces one warning and lets the remaining ECUs
/// continue. An unexplained exit, a surviving descendant or an OS refusal to
/// terminate the child fails the run. All waits have a deadline.
void individual_stop_unresponsive_forced_and_unconfirmed(const fs::path& ecu, const fs::path& helper,
                                                         const fs::path& dir)
{
#ifndef _WIN32
    // After a confirmed forced stop of B, retain its output and issue one warning.
    // A and C still reach 20 ms and C can stop cooperatively.
    {
        const fs::path sub = dir / "forced_stop_warning_and_continue";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\nstep-variables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\nchatter 1\n";
        std::ofstream(sub / "C.behaviour") << "pid\nvariables\nstep-variables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B", "C"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.record_events = true;
        asked.host.timeline = process::utf8_from_path(sub / "forced.timeline.json");
        // Short stop timeout scoped exclusively to this unresponsive-child fault case.
        asked.host.stop_timeout_ms = scaled_timeout(400ms).count();

        std::thread driver([&] {
            const std::size_t p0 = cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,",
                                                 "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "hub missing");
                h = hub;
            }
            require(h->wait_settled({"A", "B", "C"}, SimTime{}, scaled_timeout(30s)), "not settled at 0ms");
            const long pidB = read_pid_file(sub / "B.pid");
            const auto lvB = connected_peer_of(*h, "B");
            const auto lvC = connected_peer_of(*h, "C");
            const std::int64_t a_steps_0 = int_value_of(*h, "A", "step_count");
            const std::int64_t c_steps_0 = int_value_of(*h, "C", "step_count");

            // Wait until B's step-0 chatter line is already observed (verifying output retention).
            cap.wait_for({"\"event\":\"log\"", "\"source\":\"B\"", "chatter 0.0"});

            // Freeze B with SIGSTOP so it cannot respond to stdin EOF.
            freeze_process_group_posix(pidB, "SIGSTOP B failed");
            const auto outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
            require(outB.completion == runner::PeerStopCompletion::ForcedStop && outB.forced && !outB.reap_unconfirmed,
                    "expected confirmed ForcedStop for frozen B, got " + outB.detail);
            require(!process_alive_posix(pidB), "frozen B PID still alive after ForcedStop");

            // Remaining A & C continue cleanly across step 20ms!
            auto stp = runner::Command::make("step");
            stp.ms = 20;
            require(controls.time().apply(stp, "stdin").accepted, "step 20ms after forced B accepted");
            cap.wait_for({"\"event\":\"state\"", "\"paused\":true,", "\"paused_at_ns\":20000000,"}, p0 + 1);
            require(h->wait_settled({"A", "C"}, SimTime{} + 20ms, scaled_timeout(30s)), "A,C not settled at 20ms");
            require(int_value_of(*h, "A", "step_count") == a_steps_0 + 2, "A step_count discontinuous after forced B");
            require(int_value_of(*h, "C", "step_count") == c_steps_0 + 2, "C step_count discontinuous after forced B");

            // Subsequent normal cooperative stop of C succeeds cleanly!
            const auto outC = stop_peer_and_wait(controls, "C", lvC.connection_id, lvC.incarnation);
            require(outC.completion == runner::PeerStopCompletion::Stopped && !outC.forced,
                    "subsequent normal stop of C failed: " + outC.detail);

            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(report.run && report.run->scenario.timeline_record, "missing forced-stop timeline");
        const auto& events = report.run->scenario.timeline_record->events();
        require(std::count_if(events.begin(), events.end(), [](const auto& e) {
                    return e.participant == "B" && e.at == SimTime{} && e.level == control::EventLevel::Warning &&
                           e.text == "Runner: forced ECU stop confirmed";
                }) == 1, "expected one confirmed forced stop at 0 ms");
        require(std::count_if(events.begin(), events.end(), [](const auto& e) {
                    return e.text == "Runner: ECU stop confirmed";
                }) == 1 && std::any_of(events.begin(), events.end(), [](const auto& e) {
                    return e.participant == "C" && e.at == SimTime{} + 20ms && e.level == control::EventLevel::Info &&
                           e.text == "Runner: ECU stop confirmed";
                }), "only C stopped cooperatively, at 20 ms");
        require(report.errors() == 0 && report.warnings() == 1,
                "forced stop must have 0 errors and 1 warning:\n" + text);
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                "normal mode forced stop must be Stopped (0):\n" + text);
        // Strict mode turns the same warning into exit code 1.
        launch::RunReport strict_copy = report;
        strict_copy.strict = true;
        require(strict_copy.result() == launch::RunResult::Failed && strict_copy.exit_code() == 1,
                "--strict forced stop must be Failed (1)");
    }
#endif

    // An exit code of 0 without SIL Kit Shutdown is a failure.
    {
        const fs::path sub = dir / "exit_zero_without_shutdown";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\nexit-on-stop 0\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;

        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "hub missing");
                h = hub;
            }
            const auto lvB = connected_peer_of(*h, "B");
            const auto outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
            require(outB.completion == runner::PeerStopCompletion::Failed && !outB.forced,
                    "exit-on-stop 0 must Fail without forced warning, got " + outB.detail);
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1,
                "exit-on-stop 0 expected run failure:\n" + text);
        require(report.warnings() == 0, "exit-on-stop 0 must NOT emit forced-stop warning:\n" + text);
    }

    // A surviving grandchild prevents confirmation. Global cleanup still reaps it.
    {
        const fs::path sub = dir / "surviving_grandchild";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\ngrandchild " << process::shown_path(helper) << "\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.host.stop_timeout_ms = scaled_timeout(400ms).count();

        long grandchild_pid = 0;
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "hub missing");
                h = hub;
            }
            grandchild_pid = read_pid_file(sub / "B-grandchild.pid");
            const auto lvB = connected_peer_of(*h, "B");
            const auto outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
            require(outB.completion == runner::PeerStopCompletion::Failed && outB.reap_unconfirmed,
                    "surviving grandchild must fail with reap_unconfirmed, got " + outB.detail);
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1,
                "surviving grandchild expected run failure:\n" + text);
        require(report.run && report.run->participants[1].reap_unconfirmed,
                "surviving grandchild must set ParticipantRun::reap_unconfirmed");
        wait_pid_gone(grandchild_pid, 10s);
    }

#ifndef _WIN32
    // If the OS refuses termination, report unconfirmed reaping and bound the wait.
    {
        const fs::path sub = dir / "os_eperm_rejection";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.host.stop_timeout_ms = scaled_timeout(300ms).count();

        static std::atomic<pid_t> g_eperm_target{0};
        g_eperm_target.store(0);
        const process::detail::ScopedPosixKillHook eperm_hook([](pid_t p, int sig) noexcept -> int {
            const pid_t target = g_eperm_target.load(std::memory_order_acquire);
            if (target > 0 && (p == target || p == -target) && (sig == SIGKILL || sig == 0))
            {
                errno = EPERM;
                return -1;
            }
            return ::kill(p, sig);
        });

        long pidB = 0;
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "hub missing");
                h = hub;
            }
            pidB = read_pid_file(sub / "B.pid");
            const auto lvB = connected_peer_of(*h, "B");
            freeze_process_group_posix(pidB, "SIGSTOP B failed");
            g_eperm_target.store(static_cast<pid_t>(pidB), std::memory_order_release);

            const auto outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
            require(outB.completion == runner::PeerStopCompletion::Failed && outB.reap_unconfirmed,
                    "EPERM rejection must fail with reap_unconfirmed, got " + outB.detail);
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        g_eperm_target.store(0, std::memory_order_release);
        if (pidB > 0)
        {
            static_cast<void>(::kill(-static_cast<pid_t>(pidB), SIGKILL));
            int status = 0;
            while (::waitpid(static_cast<pid_t>(pidB), &status, 0) < 0 && errno == EINTR)
            {
            }
            wait_pid_gone(pidB, 10s);
        }
        const std::string text = launch::format_run_text(report);
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1,
                "EPERM rejection expected run failure:\n" + text);
        require(report.warnings() == 0, "EPERM rejection must NOT emit forced-stop warning:\n" + text);
        require(report.run && report.run->participants[1].reap_unconfirmed,
                "EPERM rejection must mark reap_unconfirmed");
    }
#endif
}

/// A direct SIGTERM to a required ECU fails the run (child 130, launcher 1).
/// SIGINT to the launcher interrupts the run (launcher 130, normal children 0).
void individual_stop_signals_and_cooperative_exit_codes(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
#ifndef _WIN32
    // Signal B directly while the launcher is still running.
    {
        const fs::path sub = dir / "direct_sigterm";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;

        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            const long pidB = read_pid_file(sub / "B.pid");
            require(::kill(static_cast<pid_t>(pidB), SIGTERM) == 0, "direct SIGTERM to B failed");
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1,
                "direct SIGTERM to ECU must FAIL Launcher with exit 1:\n" + text);
        require(report.run && report.run->participants[1].exit && !report.run->participants[1].exit->signal &&
                    report.run->participants[1].exit->code == 130,
                "direct SIGTERM must make child exit 130:\n" + text);
    }
#endif

    // Signal the launcher and let it stop the children normally.
    {
        const fs::path sub = dir / "launcher_sigint";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\nstep-variables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\nstep-variables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;

        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "hub missing");
                h = hub;
            }
            require(h->wait_settled({"A", "B"}, SimTime{}, scaled_timeout(30s)), "not settled at 0ms");
            require(int_value_of(*h, "A", "step_count") == 1 && int_value_of(*h, "B", "step_count") == 1,
                    "expected step 0 once each while paused");
            stops.request(SIGINT);
            controls.publish();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.interrupt_name = [] { return std::string("SIGINT"); };
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(report.result() == launch::RunResult::Interrupted && report.exit_code() == 130,
                "SIGINT must make Launcher exit 130:\n" + text);
        for (const auto& p : report.run->participants)
        {
            require(p.exit && !p.exit->signal && p.exit->code == 0,
                    "normal child " + p.name + " must exit 0 on Launcher SIGINT:\n" + text);
        }
    }
}

/// Exercise the boundaries between acceptance, child exit, confirmation and
/// global shutdown. A stop already in progress has one owner and one final
/// notification even if an observer fails or shutdown wins the race.
void individual_stop_handover_and_boundary_races(const fs::path& ecu, const fs::path& helper, const fs::path& dir)
{
    static_cast<void>(helper);
    // The Running notification may immediately request a stop, even when paused.
    for (int trial = 0; trial < 3; ++trial)
    {
        const fs::path sub = dir / ("phase_running_immediate_" + std::to_string(trial));
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        std::promise<void> running_p;
        auto running_f = running_p.get_future();
        std::atomic<bool> running_set{false};

        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_phase = [&](runner::Phase p) {
            if (p == runner::Phase::Running && !running_set.exchange(true))
            {
                running_p.set_value();
            }
        };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;

        runner::PeerStopIntake intake;
        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "immediate stop: hub missing");
                h = hub;
            }
            const auto lvB = connected_peer_of(*h, "B");
            require(running_f.wait_for(scaled_timeout(30s)) == std::future_status::ready, "immediate stop: Phase::Running timeout");
            std::promise<runner::PeerStopOutcome> done_p;
            auto done_f = done_p.get_future();
            runner::PeerStopRequest req;
            req.participant = "B";
            req.connection_id = lvB.connection_id;
            req.incarnation = lvB.incarnation;
            req.on_complete = [&](const runner::PeerStopOutcome& o) { done_p.set_value(o); };
            intake = controls.request_peer_stop(std::move(req));
            require(done_f.wait_for(scaled_timeout(60s)) == std::future_status::ready, "immediate stop: stop B timeout");
            outB = done_f.get();
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(intake.accepted_for_watch,
                "immediate stop trial " + std::to_string(trial) + ": immediate request_peer_stop rejected (" + intake.detail + ")");
        require(outB.completion == runner::PeerStopCompletion::Stopped && !outB.forced,
                "immediate stop trial " + std::to_string(trial) + ": expected Stopped, got " + outB.detail);
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0 && report.warnings() == 0,
                "immediate stop trial " + std::to_string(trial) + ": expected clean Stopped:\n" + text);
    }

    // Natural completion takes over a cooperative stop while B is still exiting.
    {
        const fs::path sub = dir / "coop_handover_stop_at";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\nlinger-ms " << scaled_timeout(600ms).count() << "\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.stop_at_ms = 80;
        asked.host.stop_timeout_ms = scaled_timeout(2000ms).count();

        std::optional<runner::PeerStopDecision> decB;
        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            const std::size_t p0 =
                cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "cooperative handover at stop_at: hub missing");
                h = hub;
            }
            const auto lvB = connected_peer_of(*h, "B");
            auto stp = runner::Command::make("step");
            stp.ms = 60;
            require(controls.time().apply(stp, "stdin").accepted, "cooperative handover at stop_at: step 60 refused");
            cap.wait_for({"\"event\":\"state\"", "\"paused\":true,", "\"paused_at_ns\":60000000,"}, p0 + 1);

            std::promise<void> acc_p;
            auto acc_f = acc_p.get_future();
            std::promise<runner::PeerStopOutcome> done_p;
            auto done_f = done_p.get_future();
            runner::PeerStopRequest req;
            req.participant = "B";
            req.connection_id = lvB.connection_id;
            req.incarnation = lvB.incarnation;
            req.on_decision = [&](const runner::PeerStopDecision& d) {
                decB = d;
                acc_p.set_value();
            };
            req.on_complete = [&](const runner::PeerStopOutcome& o) { done_p.set_value(o); };
            require(controls.request_peer_stop(std::move(req)).accepted_for_watch, "cooperative handover at stop_at: intake rejected");
            require(acc_f.wait_for(scaled_timeout(30s)) == std::future_status::ready, "cooperative handover at stop_at: accept timeout");
            require(controls.time().apply(runner::Command::make("resume"), "stdin").accepted, "cooperative handover at stop_at: resume refused");
            require(done_f.wait_for(scaled_timeout(60s)) == std::future_status::ready, "cooperative handover at stop_at: complete timeout");
            outB = done_f.get();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(decB && decB->accepted, "cooperative handover at stop_at: B stop must be accepted");
        require(outB.completion == runner::PeerStopCompletion::HandedOver && !outB.forced,
                "cooperative handover at stop_at: expected cooperative HandedOver, got " + outB.detail);
        require(report.result() == launch::RunResult::Passed && report.exit_code() == 0 && report.warnings() == 0,
                "cooperative handover at stop_at: expected Passed (0 warnings):\n" + text);
        require(report.run && report.run->end.simulation == runner::SimulationEnd::ReachedStopAt,
                "cooperative handover at stop_at: expected ReachedStopAt:\n" + text);
    }

#ifndef _WIN32
    // Request global Stop just after SIGKILL. A confirmed forced exit produces
    // one warning, so only strict mode fails.
    {
        const fs::path sub = dir / "forced_handover_global_stop";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.host.stop_timeout_ms = scaled_timeout(300ms).count();

        static std::atomic<pid_t> g_global_stop_target{0};
        static std::atomic<bool> g_global_stop_triggered{false};
        static runner::StopRequests* g_global_stop_stops = nullptr;
        static runner::RunControls* g_global_stop_controls = nullptr;
        g_global_stop_target.store(0);
        g_global_stop_triggered.store(false);
        g_global_stop_stops = &stops;
        g_global_stop_controls = &controls;

        const process::detail::ScopedPosixKillHook hook([](pid_t p, int sig) noexcept -> int {
            const int rc = ::kill(p, sig);
            const pid_t t = g_global_stop_target.load(std::memory_order_acquire);
            if (t > 0 && sig == SIGKILL && (p == -t || p == t) && !g_global_stop_triggered.exchange(true))
            {
                if (g_global_stop_stops != nullptr)
                {
                    g_global_stop_stops->request(runner::stop_source::kStopCommand);
                }
                if (g_global_stop_controls != nullptr)
                {
                    g_global_stop_controls->publish();
                }
            }
            return rc;
        });

        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "force then global Stop: hub missing");
                h = hub;
            }
            const long pidB = read_pid_file(sub / "B.pid");
            const auto lvB = connected_peer_of(*h, "B");
            freeze_process_group_posix(pidB, "force then global Stop: SIGSTOP B failed");
            g_global_stop_target.store(static_cast<pid_t>(pidB), std::memory_order_release);
            outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        g_global_stop_target.store(0, std::memory_order_release);
        g_global_stop_stops = nullptr;
        g_global_stop_controls = nullptr;

        const std::string text = launch::format_run_text(report);
        require(g_global_stop_triggered.load(), "force then global Stop: SIGKILL hook did not fire");
        require(outB.completion == runner::PeerStopCompletion::HandedOver && outB.forced,
                "force then global Stop: expected forced HandedOver, got " + outB.detail);
        require(report.errors() == 0 && report.warnings() == 1,
                "force then global Stop: expected 0 errors and 1 warning:\n" + text);
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                "force then global Stop: normal mode must be Stopped (0):\n" + text);
        launch::RunReport strict_copy = report;
        strict_copy.strict = true;
        require(strict_copy.result() == launch::RunResult::Failed && strict_copy.exit_code() == 1,
                "force then global Stop: --strict must be Failed (1)");
    }

    // Terminating B lets A advance to 80 ms while confirmation is pending.
    // Keep the natural end and report exactly one forced-stop warning.
    {
        const fs::path sub = dir / "forced_handover_at_stop_time";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.stop_at_ms = 80;
        asked.host.stop_timeout_ms = scaled_timeout(400ms).count();

        std::optional<runner::PeerStopDecision> decB;
        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            const std::size_t p0 =
                cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "forced stop at stop_at: hub missing");
                h = hub;
            }
            const long pidB = read_pid_file(sub / "B.pid");
            const auto lvB = connected_peer_of(*h, "B");
            auto stp = runner::Command::make("step");
            stp.ms = 60;
            require(controls.time().apply(stp, "stdin").accepted, "forced stop at stop_at: step 60 refused");
            cap.wait_for({"\"event\":\"state\"", "\"paused\":true,", "\"paused_at_ns\":60000000,"}, p0 + 1);

            freeze_process_group_posix(pidB, "forced stop at stop_at: SIGSTOP B failed");
            std::promise<void> acc_p;
            auto acc_f = acc_p.get_future();
            std::promise<runner::PeerStopOutcome> done_p;
            auto done_f = done_p.get_future();
            runner::PeerStopRequest req;
            req.participant = "B";
            req.connection_id = lvB.connection_id;
            req.incarnation = lvB.incarnation;
            req.on_decision = [&](const runner::PeerStopDecision& d) {
                decB = d;
                acc_p.set_value();
            };
            req.on_complete = [&](const runner::PeerStopOutcome& o) { done_p.set_value(o); };
            require(controls.request_peer_stop(std::move(req)).accepted_for_watch, "forced stop at stop_at: intake rejected");
            require(acc_f.wait_for(scaled_timeout(30s)) == std::future_status::ready, "forced stop at stop_at: accept timeout");
            require(controls.time().apply(runner::Command::make("resume"), "stdin").accepted, "forced stop at stop_at: resume refused");
            require(done_f.wait_for(scaled_timeout(60s)) == std::future_status::ready, "forced stop at stop_at: complete timeout");
            outB = done_f.get();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(decB && decB->accepted, "forced stop at stop_at: B stop must be accepted");
        require((outB.completion == runner::PeerStopCompletion::HandedOver ||
                 outB.completion == runner::PeerStopCompletion::ForcedStop) &&
                    outB.forced,
                "forced stop at stop_at: expected forced HandedOver/ForcedStop, got " + outB.detail);
        require(report.errors() == 0 && report.warnings() == 1,
                "forced stop at stop_at: expected 0 errors and 1 forced-stop warning:\n" + text);
        require(report.result() == launch::RunResult::Passed && report.exit_code() == 0,
                "forced stop at stop_at: normal mode must be Passed (0):\n" + text);
        require(report.run && report.run->end.simulation == runner::SimulationEnd::ReachedStopAt,
                "forced stop at stop_at: expected ReachedStopAt:\n" + text);
        launch::RunReport strict_copy = report;
        strict_copy.strict = true;
        require(strict_copy.result() == launch::RunResult::Failed && strict_copy.exit_code() == 1,
                "forced stop at stop_at: --strict must be Failed (1)");
    }

#ifdef __linux__
    // B exits 7 between the final poll and SIGKILL. Its exit status proves a failure.
    {
        const fs::path sub = dir / "zombie_crash_exit7";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\nexit-on-stop 7\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.host.stop_timeout_ms = scaled_timeout(300ms).count();

        static std::atomic<pid_t> g_crash_target{0};
        static std::atomic<bool> g_crash_injected{false};
        g_crash_target.store(0);
        g_crash_injected.store(false);

        const process::detail::ScopedPosixKillHook hook([](pid_t p, int sig) noexcept -> int {
            const pid_t t = g_crash_target.load(std::memory_order_acquire);
            if (t > 0 && sig == SIGKILL && (p == -t || p == t) && !g_crash_injected.exchange(true))
            {
                static_cast<void>(::kill(-t, SIGCONT));
                const auto dl = std::chrono::steady_clock::now() + scaled_timeout(5s);
                while (std::chrono::steady_clock::now() < dl && !is_zombie_linux(t))
                {
                    std::this_thread::sleep_for(2ms);
                }
            }
            return ::kill(p, sig);
        });

        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "crash before force: hub missing");
                h = hub;
            }
            const long pidB = read_pid_file(sub / "B.pid");
            const auto lvB = connected_peer_of(*h, "B");
            freeze_process_group_posix(pidB, "crash before force: SIGSTOP B failed");
            g_crash_target.store(static_cast<pid_t>(pidB), std::memory_order_release);
            outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
            if (outB.completion != runner::PeerStopCompletion::Failed)
            {
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
            }
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        g_crash_target.store(0, std::memory_order_release);
        const std::string text = launch::format_run_text(report);
        require(g_crash_injected.load(), "crash before force: zombie hook did not fire");
        require(outB.completion == runner::PeerStopCompletion::Failed && !outB.forced,
                "crash before force: zombie crash exit 7 must Fail without forced warning, got " + outB.detail);
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1 && report.warnings() == 0,
                "crash before force: zombie crash exit 7 must FAIL Run with 0 warnings:\n" + text);
    }

    // B reaches Shutdown and exits 0 between the final poll and SIGKILL.
    // The actual exit proves a cooperative stop and carries no warning.
    {
        const fs::path sub = dir / "zombie_clean_exit0";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.host.stop_timeout_ms = scaled_timeout(300ms).count();

        static std::atomic<pid_t> g_clean_shutdown_target{0};
        static std::atomic<bool> g_clean_shutdown_injected{false};
        g_clean_shutdown_target.store(0);
        g_clean_shutdown_injected.store(false);

        const process::detail::ScopedPosixKillHook hook([](pid_t p, int sig) noexcept -> int {
            const pid_t t = g_clean_shutdown_target.load(std::memory_order_acquire);
            if (t > 0 && sig == SIGKILL && (p == -t || p == t) && !g_clean_shutdown_injected.exchange(true))
            {
                static_cast<void>(::kill(-t, SIGCONT));
                const auto dl = std::chrono::steady_clock::now() + scaled_timeout(5s);
                while (std::chrono::steady_clock::now() < dl && !is_zombie_linux(t))
                {
                    std::this_thread::sleep_for(2ms);
                }
            }
            return ::kill(p, sig);
        });

        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "clean exit before force: hub missing");
                h = hub;
            }
            const long pidB = read_pid_file(sub / "B.pid");
            const auto lvB = connected_peer_of(*h, "B");
            freeze_process_group_posix(pidB, "clean exit before force: SIGSTOP B failed");
            g_clean_shutdown_target.store(static_cast<pid_t>(pidB), std::memory_order_release);
            outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        g_clean_shutdown_target.store(0, std::memory_order_release);
        const std::string text = launch::format_run_text(report);
        require(g_clean_shutdown_injected.load(), "clean exit before force: zombie hook did not fire");
        require(outB.completion == runner::PeerStopCompletion::Stopped && !outB.forced,
                "clean exit before force: clean zombie exit 0 must complete as Stopped without forced warning, got " + outB.detail);
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0 && report.warnings() == 0,
                "clean exit before force: clean zombie exit 0 must produce 0 warnings and exit 0:\n" + text);
    }
#endif
#endif

    // Observe OS exit before the first poll at the stop deadline. Delay
    // disconnect confirmation until a later poll to exercise the bounded
    // grace period after a clean exit.
    {
        const fs::path sub = dir / "clean_exit_at_deadline";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        const auto stop_to = scaled_timeout(400ms);
        asked.host.stop_timeout_ms = stop_to.count();
        runner::RunLimits limits;
        limits.poll = stop_to;

        std::atomic<int> checks{0};
        const vehicle_sil::detail::MonitorConnectedProbe probe = [&](const std::string& name, bool connected) {
            // step_active_peer_stop can query once for refresh and once for confirmation.
            return (name == "B" && ++checks <= 2) || connected;
        };
        struct ProbeReset
        {
            ~ProbeReset() { vehicle_sil::detail::set_monitor_connected_probe(nullptr); }
        } const reset;
        vehicle_sil::detail::set_monitor_connected_probe(&probe);

        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "clean exit at deadline: hub missing");
                h = hub;
            }
            const auto lvB = connected_peer_of(*h, "B");
            std::promise<runner::PeerStopOutcome> done;
            auto result = done.get_future();
            runner::PeerStopRequest req;
            req.participant = "B";
            req.connection_id = lvB.connection_id;
            req.incarnation = lvB.incarnation;
            req.on_decision = [&](const runner::PeerStopDecision& decision) {
                require(decision.accepted, "clean exit at deadline: B must be accepted");
#ifdef __linux__
                const auto pid = static_cast<pid_t>(read_pid_file(sub / "B.pid"));
                const auto until = std::chrono::steady_clock::now() + scaled_timeout(30s);
                while (!is_zombie_linux(pid) && std::chrono::steady_clock::now() < until)
                {
                    std::this_thread::sleep_for(5ms);
                }
                require(is_zombie_linux(pid), "clean exit at deadline: B must exit before the first poll");
#elif defined(_WIN32)
                wait_pid_gone(read_pid_file(sub / "B.pid"), 30s);
#endif
            };
            req.on_complete = [&](const runner::PeerStopOutcome& o) { done.set_value(o); };
            static_cast<void>(controls.request_peer_stop(std::move(req)));
            require(result.wait_for(scaled_timeout(60s)) == std::future_status::ready, "clean exit at deadline: missing completion");
            outB = result.get();
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent, limits);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(checks > 2, "clean exit at deadline: expected a later confirmation poll");
        require(outB.completion == runner::PeerStopCompletion::Stopped && !outB.forced,
                "clean exit at deadline: clean exit at deadline must drain cleanly as Stopped, got " + outB.detail);
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0 && report.warnings() == 0,
                "clean exit at deadline: expected Stopped (0 warnings):\n" + text);
    }

#ifndef _WIN32
    // If the OS refuses the descendant check after handover, reaping is
    // unconfirmed. Fail the run without publishing a forced-stop warning.
    {
        const fs::path sub = dir / "handover_forced_reap_unconfirmed";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        static std::atomic<pid_t> g_unconfirmed_target{0};
        static std::atomic<bool> g_unconfirmed_sent{false};
        static runner::StopRequests* g_unconfirmed_stops = nullptr;
        static runner::RunControls* g_unconfirmed_controls = nullptr;
        std::optional<launch::RunReport> report_opt;
        {
            launch::EventStreamOptions eopts;
            eopts.heartbeat = 0ms;
            launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
            runner::StopRequests stops;
            runner::RunControls::Observers cobs;
            cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
            cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
            cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

            std::shared_ptr<control::Hub> hub;
            std::mutex hub_mu;
            std::condition_variable hub_cv;
            launch::RunRequest asked = sim_of(sub);
            asked.intent.start_paused = true;
            asked.host.stop_timeout_ms = scaled_timeout(300ms).count();

            g_unconfirmed_target.store(0);
            g_unconfirmed_sent.store(false);
            g_unconfirmed_stops = &stops;
            g_unconfirmed_controls = &controls;

            const process::detail::ScopedPosixKillHook hook([](pid_t p, int sig) noexcept -> int {
                const pid_t t = g_unconfirmed_target.load(std::memory_order_acquire);
                if (t > 0 && (p == -t || p == t))
                {
                    if (sig == SIGKILL && p == -t && !g_unconfirmed_sent.exchange(true))
                    {
                        const int rc = ::kill(p, sig);
                        if (g_unconfirmed_stops != nullptr)
                        {
                            g_unconfirmed_stops->request(runner::stop_source::kStopCommand);
                        }
                        if (g_unconfirmed_controls != nullptr)
                        {
                            g_unconfirmed_controls->publish();
                        }
                        return rc;
                    }
                    if (g_unconfirmed_sent.load(std::memory_order_acquire) && p == -t)
                    {
                        errno = EPERM;
                        return -1;
                    }
                }
                return ::kill(p, sig);
            });

            runner::PeerStopOutcome outB;
            std::thread driver([&] {
                cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
                std::shared_ptr<control::Hub> h;
                {
                    std::unique_lock lock(hub_mu);
                    require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "unconfirmed tree after handover: hub missing");
                    h = hub;
                }
                const long pidB = read_pid_file(sub / "B.pid");
                const auto lvB = connected_peer_of(*h, "B");
                freeze_process_group_posix(pidB, "unconfirmed tree after handover: SIGSTOP B failed");
                g_unconfirmed_target.store(static_cast<pid_t>(pidB), std::memory_order_release);
                outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
            });

            launch::RunLent lent;
            lent.controls = &controls;
            lent.events = &stream;
            runner::RunObservers watching;
            watching.write_line = [](std::string_view) {};
            watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
                {
                    const std::lock_guard lock(hub_mu);
                    hub = h;
                }
                hub_cv.notify_all();
            };
            report_opt.emplace(launch::run_file(asked, watching, lent));
            driver.join();
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"ended\""});
            require(stream.wait_written(scaled_timeout(20s)), "unconfirmed tree after handover: event stream failed to flush all events");
            require(stream.shutdown(), "unconfirmed tree after handover: event stream failed to shut down cleanly");
            g_unconfirmed_target.store(0, std::memory_order_release);
            g_unconfirmed_stops = nullptr;
            g_unconfirmed_controls = nullptr;
        }

        const launch::RunReport& report = *report_opt;
        const std::string text = launch::format_run_text(report);
        require(g_unconfirmed_sent.load(), "unconfirmed tree after handover: SIGKILL hook did not fire");
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1 && report.warnings() == 0,
                "unconfirmed tree after handover: handed-over forced stop with reap_unconfirmed must FAIL (0 warnings):\n" + text);
        require(report.run && report.run->participants[1].reap_unconfirmed,
                "unconfirmed tree after handover: expected reap_unconfirmed == true:\n" + text);
        for (const std::string& line : cap.snapshot())
        {
            require(line.find("\"participant-forced-stop\"") == std::string::npos,
                    "unconfirmed tree after handover: premature live participant-forced-stop warning emitted: " + line);
            require(line.find("\"left-processes\"") == std::string::npos,
                    "unconfirmed tree after handover: EPERM descendant query error must not emit left-processes warning: " + line);
        }
    }

    // The leader exits after handover. Keep its actual exit status. Both
    // exit 7 and exit 0 without Shutdown fail the run without a warning.
    for (const int exit_code : {7, 0})
    {
        const fs::path sub = dir / ("exit_after_handover_" + std::to_string(exit_code));
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\nexit-on-stop " << exit_code << "\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.host.stop_timeout_ms = scaled_timeout(300ms).count();

        static std::atomic<pid_t> g_late_exit_target{0};
        static std::atomic<bool> g_late_exit_triggered{false};
        static runner::StopRequests* g_late_exit_stops = nullptr;
        static runner::RunControls* g_late_exit_controls = nullptr;
        g_late_exit_target.store(0);
        g_late_exit_triggered.store(false);
        g_late_exit_stops = &stops;
        g_late_exit_controls = &controls;

        std::thread resume_thread;
        static std::thread* g_late_exit_resume = nullptr;
        g_late_exit_resume = &resume_thread;

        const process::detail::ScopedPosixKillHook hook([](pid_t p, int sig) noexcept -> int {
            const pid_t t = g_late_exit_target.load(std::memory_order_acquire);
            if (t > 0 && sig == SIGKILL && (p == -t || p == t))
            {
                if (!g_late_exit_triggered.exchange(true))
                {
                    if (g_late_exit_resume != nullptr)
                    {
                        *g_late_exit_resume = std::thread([t] {
                            std::this_thread::sleep_for(150ms);
                            static_cast<void>(::kill(-t, SIGCONT));
                        });
                    }
                    if (g_late_exit_stops != nullptr)
                    {
                        g_late_exit_stops->request(runner::stop_source::kStopCommand);
                    }
                    if (g_late_exit_controls != nullptr)
                    {
                        g_late_exit_controls->publish();
                    }
                }
                return 0;
            }
            return ::kill(p, sig);
        });

        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "exit after handover: hub missing");
                h = hub;
            }
            const long pidB = read_pid_file(sub / "B.pid");
            const auto lvB = connected_peer_of(*h, "B");
            freeze_process_group_posix(pidB, "exit after handover: SIGSTOP B failed");
            g_late_exit_target.store(static_cast<pid_t>(pidB), std::memory_order_release);
            outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        if (resume_thread.joinable())
        {
            resume_thread.join();
        }
        g_late_exit_target.store(0, std::memory_order_release);
        g_late_exit_stops = nullptr;
        g_late_exit_controls = nullptr;
        g_late_exit_resume = nullptr;

        const std::string text = launch::format_run_text(report);
        require(g_late_exit_triggered.load(), "exit after handover(" + std::to_string(exit_code) + "): hook did not fire");
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1 && report.warnings() == 0,
                "exit after handover(" + std::to_string(exit_code) + "): expected failure with no warnings:\n" + text);
        require(report.run && report.run->participants[1].ending == runner::Ending::Exited &&
                    report.run->participants[1].exit && !report.run->participants[1].exit->signal &&
                    report.run->participants[1].exit->code == exit_code &&
                    !report.run->participants[1].forced_individual_stop,
                "exit after handover(" + std::to_string(exit_code) + "): expected restored Ending::Exited:\n" + text);
    }

    // A descendant holds stdout across handover. Both cooperative and forced
    // stops must fail with unconfirmed reaping and no forced-stop warning.
    for (const bool forced_mode : {false, true})
    {
        const std::string tag = forced_mode ? "held_stdout_forced_handover" : "held_stdout_coop_handover";
        const fs::path sub = dir / tag;
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\ndetached-pipe-only-holder "
                                           << process::shown_path(helper) << "\n"
                                           << (forced_mode ? "" : "stop-linger-ms 400\n");
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.host.stop_timeout_ms = scaled_timeout(300ms).count();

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
        } const holder_cleanup{holder_pid};

        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), tag + ": hub missing");
                h = hub;
            }
            const long pidB = read_pid_file(sub / "B.pid");
            holder_pid.store(read_pid_file(sub / "B-stdout-holder.pid"), std::memory_order_release);
            const auto lvB = connected_peer_of(*h, "B");
            if (forced_mode)
            {
                freeze_process_group_posix(pidB, tag + ": SIGSTOP B failed");
            }
            std::promise<runner::PeerStopDecision> dec_p;
            auto dec_f = dec_p.get_future();
            std::promise<runner::PeerStopOutcome> done_p;
            auto done_f = done_p.get_future();
            runner::PeerStopRequest req;
            req.participant = "B";
            req.connection_id = lvB.connection_id;
            req.incarnation = lvB.incarnation;
            req.on_decision = [&dec_p](const runner::PeerStopDecision& d) { dec_p.set_value(d); };
            req.on_complete = [&done_p](const runner::PeerStopOutcome& o) { done_p.set_value(o); };
            require(controls.request_peer_stop(std::move(req)).accepted_for_watch, tag + ": intake rejected");
            require(dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready && dec_f.get().accepted,
                    tag + ": B stop not accepted");
            if (forced_mode)
            {
                // Wait until forced-stop kill was issued (participant killed/ending) before global Stop handover.
                cap.wait_for({"\"event\":\"log\"", "by force (it did not respond to individual stop)"});
            }
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
            require(done_f.wait_for(scaled_timeout(30s)) == std::future_status::ready, tag + ": outcome timeout");
            outB = done_f.get();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        cap.wait_for({"\"event\":\"state\"", "\"phase\":\"ended\""});
        require(stream.wait_written(scaled_timeout(20s)), tag + ": event stream flush failed");
        require(stream.shutdown(), tag + ": event stream shutdown failed");

        const std::string text = launch::format_run_text(report);
        require(outB.completion == runner::PeerStopCompletion::HandedOver,
                tag + ": expected HandedOver, got " + outB.detail);
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1 &&
                    report.errors() == 1 && report.warnings() == 0,
                tag + ": unconfirmed output reap expected 1 error and 0 warnings:\n" + text);
        require(report.run && report.run->participants[1].reap_unconfirmed,
                tag + ": expected reap_unconfirmed == true:\n" + text);
        for (const std::string& line : cap.snapshot())
        {
            require(line.find("\"participant-forced-stop\"") == std::string::npos,
                    tag + ": unexpected participant-forced-stop warning: " + line);
        }
    }
#endif

    // Rethrow a HandedOver callback error only after reaping both children.
    // The failed delivery must never be retried.
    {
        struct CallbackBoom : std::runtime_error
        {
            using std::runtime_error::runtime_error;
        };
        const fs::path sub = dir / "throwing_handover_callback";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\nstop-linger-ms 400\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;

        std::atomic<int> complete_calls{0};
        std::atomic<long> pidA{0};
        std::atomic<long> pidB{0};
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        "handover callback failure: hub missing");
                h = hub;
            }
            pidA.store(read_pid_file(sub / "A.pid"), std::memory_order_release);
            pidB.store(read_pid_file(sub / "B.pid"), std::memory_order_release);
            const auto lvB = connected_peer_of(*h, "B");
            std::promise<runner::PeerStopDecision> dec_p;
            auto dec_f = dec_p.get_future();
            runner::PeerStopRequest req;
            req.participant = "B";
            req.connection_id = lvB.connection_id;
            req.incarnation = lvB.incarnation;
            req.on_decision = [&dec_p](const runner::PeerStopDecision& d) { dec_p.set_value(d); };
            req.on_complete = [&complete_calls](const runner::PeerStopOutcome& o) {
                complete_calls.fetch_add(1, std::memory_order_acq_rel);
                if (o.completion == runner::PeerStopCompletion::HandedOver)
                {
                    throw CallbackBoom("intentional handover callback exception");
                }
            };
            require(controls.request_peer_stop(std::move(req)).accepted_for_watch, "handover callback failure: intake rejected");
            require(dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready && dec_f.get().accepted,
                    "handover callback failure: B stop not accepted");
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        bool caught = false;
        try
        {
            static_cast<void>(launch::run_file(asked, watching, lent));
        }
        catch (const CallbackBoom& e)
        {
            caught = std::string_view(e.what()) == "intentional handover callback exception";
        }
        driver.join();
        require(caught, "handover callback failure: expected CallbackBoom to propagate cleanly without std::terminate");
        require(complete_calls.load(std::memory_order_acquire) == 1,
                "handover callback failure: expected exactly 1 on_complete call (no duplicate)");
        wait_pid_gone(pidA.load(std::memory_order_acquire), 30s);
        wait_pid_gone(pidB.load(std::memory_order_acquire), 30s);
    }

    // An accepted time command to stop the run closes individual admission.
    // A later request receives NotRunning and cannot enter handover.
    {
        const fs::path sub = dir / "global_stop_apply_precedes_individual_stop";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;

        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        "global Stop already accepted: hub missing");
                h = hub;
            }
            const auto lvB = connected_peer_of(*h, "B");
            auto stop_cmd = runner::Command::make("stop");
            const auto res = controls.time().apply(stop_cmd, "stdin", [&] {
                stops.request(runner::stop_source::kStopCommand);
            });
            require(res.accepted, "global Stop already accepted: global stop command must be accepted");
            outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(outB.completion == runner::PeerStopCompletion::Rejected &&
                    outB.decision.rejection == runner::PeerStopRejection::NotRunning,
                "global Stop already accepted: global stop preceding individual stop must reject as NotRunning, got " + outB.detail);
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                "global Stop already accepted: expected clean global stop (Stopped/0):\n" + text);
    }

#ifndef _WIN32
    // A descendant keeps stdout open after forced termination. A throwing
    // handover callback must not skip cleanup or publish a premature warning.
    {
        struct HandoverFailure : std::runtime_error
        {
            using std::runtime_error::runtime_error;
        };
        const fs::path sub = dir / "forced_held_stdout_throwing_handover";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\ndetached-pipe-only-holder "
                                           << process::shown_path(helper) << "\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.host.stop_timeout_ms = scaled_timeout(300ms).count();

        std::atomic<long> pidA{0};
        std::atomic<long> pidB{0};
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
        } const holder_cleanup{holder_pid};

        std::atomic<int> complete_calls{0};
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }), "handover with stdout held: hub missing");
                h = hub;
            }
            pidA.store(read_pid_file(sub / "A.pid"), std::memory_order_release);
            pidB.store(read_pid_file(sub / "B.pid"), std::memory_order_release);
            holder_pid.store(read_pid_file(sub / "B-stdout-holder.pid"), std::memory_order_release);
            const auto lvB = connected_peer_of(*h, "B");
            freeze_process_group_posix(pidB.load(std::memory_order_acquire),
                                       "handover with stdout held: SIGSTOP B failed");
            std::promise<runner::PeerStopDecision> dec_p;
            auto dec_f = dec_p.get_future();
            runner::PeerStopRequest req;
            req.participant = "B";
            req.connection_id = lvB.connection_id;
            req.incarnation = lvB.incarnation;
            req.on_decision = [&dec_p](const runner::PeerStopDecision& d) { dec_p.set_value(d); };
            req.on_complete = [&complete_calls](const runner::PeerStopOutcome& o) {
                complete_calls.fetch_add(1, std::memory_order_acq_rel);
                if (o.completion == runner::PeerStopCompletion::HandedOver)
                {
                    throw HandoverFailure("forced handover callback failed");
                }
            };
            require(controls.request_peer_stop(std::move(req)).accepted_for_watch, "handover with stdout held: intake rejected");
            require(dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready && dec_f.get().accepted,
                    "handover with stdout held: B stop not accepted");
            cap.wait_for({"\"event\":\"log\"", "by force (it did not respond to individual stop)"});
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        bool caught = false;
        try
        {
            static_cast<void>(launch::run_file(asked, watching, lent));
        }
        catch (const HandoverFailure& e)
        {
            caught = std::string_view(e.what()) == "forced handover callback failed";
        }
        driver.join();
        require(stream.wait_written(scaled_timeout(20s)), "handover with stdout held: event stream flush failed");
        require(stream.shutdown(), "handover with stdout held: event stream shutdown failed");
        require(caught, "handover with stdout held: expected HandoverFailure to propagate cleanly");
        require(complete_calls.load(std::memory_order_acquire) == 1, "handover with stdout held: expected 1 on_complete call");
        for (const std::string& line : cap.snapshot())
        {
            require(line.find("\"participant-forced-stop\"") == std::string::npos,
                    "handover with stdout held: premature live participant-forced-stop emitted: " + line);
        }
        wait_pid_gone(pidA.load(std::memory_order_acquire), 30s);
        wait_pid_gone(pidB.load(std::memory_order_acquire), 30s);
    }
#endif

    // A global Stop can win after process exit and both disconnects have been
    // verified but before individual completion commits. Report HandedOver
    // once and leave the remaining cleanup to global shutdown.
    {
        const fs::path sub = dir / "global_stop_right_before_completion_commit";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::atomic<bool> injected_stop{false};
        const vehicle_sil::detail::MonitorConnectedProbe probe =
            [&](const std::string& who, bool real_connected) -> bool {
            if (who == "B" && !real_connected && !injected_stop.exchange(true, std::memory_order_acq_rel))
            {
                // All exit/descendant/output/Hub/Monitor evidence is ready; inject global Stop
                // right before check_individual_stop_commit().
                stops.request(runner::stop_source::kStopCommand);
                controls.publish();
            }
            return real_connected;
        };
        struct ProbeReset
        {
            ~ProbeReset() { vehicle_sil::detail::set_monitor_connected_probe(nullptr); }
        } const probe_reset;
        vehicle_sil::detail::set_monitor_connected_probe(&probe);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;

        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        "global Stop before completion: hub missing");
                h = hub;
            }
            const auto lvB = connected_peer_of(*h, "B");
            outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        require(injected_stop.load(std::memory_order_acquire), "global Stop before completion: probe did not fire");
        require(outB.completion == runner::PeerStopCompletion::HandedOver,
                "global Stop before completion: global Stop right before commit must HandedOver, got " + outB.detail);
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                "global Stop before completion: expected clean Stopped/0:\n" + launch::format_run_text(report));
    }

    // Monitor errors leave the disconnect unconfirmed. A later successful
    // query permits completion, while a persistent error must fail the run.
    {
        // A transient error clears. Also check that ecu_main consumed the
        // stdin opt-in so a subprocess cannot inherit it.
        const fs::path sub = dir / "transient_monitor_error_and_stdin_opt_in";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\ndump-coop-env\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::atomic<int> monitor_errors{0};
        const vehicle_sil::detail::MonitorConnectedProbe probe =
            [&](const std::string& who, bool real_connected) -> bool {
            if (who == "B" && !real_connected)
            {
                if (monitor_errors.fetch_add(1, std::memory_order_acq_rel) < 2)
                {
                    throw std::runtime_error("transient monitor query error");
                }
            }
            return real_connected;
        };
        struct ProbeReset
        {
            ~ProbeReset() { vehicle_sil::detail::set_monitor_connected_probe(nullptr); }
        } const probe_reset;
        vehicle_sil::detail::set_monitor_connected_probe(&probe);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;

        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        "transient monitor error: hub missing");
                h = hub;
            }
            const auto lvB = connected_peer_of(*h, "B");
            outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        require(monitor_errors.load(std::memory_order_acquire) >= 3,
                "transient monitor error: expected >=2 injected monitor errors followed by recovery");
        require(outB.completion == runner::PeerStopCompletion::Stopped,
                "transient monitor error: expected Stopped after transient monitor error recovery, got " + outB.detail);
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0 && report.warnings() == 0,
                "transient monitor error: expected clean Stopped/0:\n" + launch::format_run_text(report));
        std::string coop_env;
        {
            std::ifstream f(sub / "A.coop-env");
            std::getline(f, coop_env);
        }
        require(coop_env == "unset",
                "stdin opt-in: managed ECU must clear VEHICLE_SIL_COOPERATIVE_STOP_STDIN, saw: " + coop_env);
    }
    {
        // B reconnects with a new connection ID but the same incarnation.
        // Its stop can complete only after that replacement connection closes.
        struct DummyLink : control::AgentLink
        {
            bool send(const control::Command&) override { return true; }
        };
        const fs::path sub = dir / "reconnect_same_incarnation";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        std::string b_incarnation;
        std::atomic<control::ConnectionId> replacement_id{0};
        std::atomic<int> probe_calls{0};
        const vehicle_sil::detail::MonitorConnectedProbe probe =
            [&](const std::string& who, bool real_connected) -> bool {
            if (who == "B" && !real_connected)
            {
                const int n = probe_calls.fetch_add(1, std::memory_order_acq_rel) + 1;
                std::shared_ptr<control::Hub> h;
                {
                    const std::lock_guard lock(hub_mu);
                    h = hub;
                }
                if (n == 1 && h != nullptr && !b_incarnation.empty())
                {
                    control::PeerHello hello;
                    hello.participant = "B";
                    hello.incarnation = b_incarnation;
                    hello.max_pending = 16;
                    const control::ConnectionId connection_id = h->agent_connected(std::move(hello), std::make_shared<DummyLink>());
                    replacement_id.store(connection_id, std::memory_order_release);
                }
                else if (n == 3 && h != nullptr)
                {
                    const control::ConnectionId connection_id = replacement_id.exchange(0, std::memory_order_acq_rel);
                    if (connection_id != 0)
                    {
                        h->agent_disconnected(connection_id);
                    }
                }
            }
            return real_connected;
        };
        struct ProbeReset
        {
            ~ProbeReset() { vehicle_sil::detail::set_monitor_connected_probe(nullptr); }
        } const probe_reset;
        vehicle_sil::detail::set_monitor_connected_probe(&probe);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;

        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        "same-incarnation reconnect: hub missing");
                h = hub;
            }
            const auto lvB = connected_peer_of(*h, "B");
            b_incarnation = lvB.incarnation;
            outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
            stops.request(runner::stop_source::kStopCommand);
            controls.publish();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        require(probe_calls.load(std::memory_order_acquire) >= 3,
                "a replacement connection from the same process must keep its stop pending");
        require(outB.completion == runner::PeerStopCompletion::Stopped,
                "same-incarnation reconnect: expected Stopped after the replacement connection closed, got " + outB.detail);
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                "same-incarnation reconnect: expected clean Stopped/0:\n" + launch::format_run_text(report));
    }
    {
        // Persistent Monitor query exception until deadline -> Failed, Run fails exit 1, 0 warnings.
        const fs::path sub = dir / "persistent_monitor_error";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        const vehicle_sil::detail::MonitorConnectedProbe probe =
            [](const std::string& who, bool real_connected) -> bool {
            if (who == "B")
            {
                throw std::runtime_error("persistent monitor query error");
            }
            return real_connected;
        };
        struct ProbeReset
        {
            ~ProbeReset() { vehicle_sil::detail::set_monitor_connected_probe(nullptr); }
        } const probe_reset;
        vehicle_sil::detail::set_monitor_connected_probe(&probe);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.host.stop_timeout_ms = scaled_timeout(250ms).count();

        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        "persistent monitor error: hub missing");
                h = hub;
            }
            const auto lvB = connected_peer_of(*h, "B");
            outB = stop_peer_and_wait(controls, "B", lvB.connection_id, lvB.incarnation);
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        require(outB.completion == runner::PeerStopCompletion::Failed,
                "persistent monitor error: persistent monitor query error must fail individual stop, got " + outB.detail);
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1 && report.warnings() == 0,
                "persistent monitor error: persistent monitor query error must fail Run with 0 warnings:\n" +
                    launch::format_run_text(report));
    }

    // Once a request is pending, a failed observer must leave the decision,
    // completion and child cleanup intact, including before RunWatch starts.
    {
        struct DecisionBoom : std::runtime_error
        {
            using std::runtime_error::runtime_error;
        };
        // A throwing decision callback still gets one completion. Accepted
        // requests transfer to global shutdown and refused requests stay rejected.
        for (const bool accepted_throw : {true, false})
        {
            const std::string tag = accepted_throw ? "throw_accept_decision" : "throw_reject_decision";
            const fs::path sub = dir / tag;
            fs::create_directories(sub);
            std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
            std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
            write_abc_sim_yaml(sub, ecu, {"A", "B"});

            EventCapture cap;
            launch::EventStreamOptions eopts;
            eopts.heartbeat = 0ms;
            launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
            runner::StopRequests stops;
            runner::RunControls::Observers cobs;
            cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
            cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
            cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

            std::shared_ptr<control::Hub> hub;
            std::mutex hub_mu;
            std::condition_variable hub_cv;
            launch::RunRequest asked = sim_of(sub);
            asked.intent.start_paused = true;

            std::atomic<long> pidA{0};
            std::atomic<long> pidB{0};
            std::atomic<int> complete_calls{0};
            std::atomic<runner::PeerStopCompletion> got_completion{runner::PeerStopCompletion::Failed};
            std::thread driver([&] {
                cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
                std::shared_ptr<control::Hub> h;
                {
                    std::unique_lock lock(hub_mu);
                    require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                            tag + ": hub missing");
                    h = hub;
                }
                pidA.store(read_pid_file(sub / "A.pid"), std::memory_order_release);
                pidB.store(read_pid_file(sub / "B.pid"), std::memory_order_release);
                const auto lvB = connected_peer_of(*h, "B");
                runner::PeerStopRequest req;
                req.participant = "B";
                req.connection_id = accepted_throw ? lvB.connection_id : (lvB.connection_id + 999);
                req.incarnation = lvB.incarnation;
                req.on_decision = [](const runner::PeerStopDecision&) {
                    throw DecisionBoom("intentional decision throw");
                };
                req.on_complete = [&](const runner::PeerStopOutcome& o) {
                    complete_calls.fetch_add(1, std::memory_order_acq_rel);
                    got_completion.store(o.completion, std::memory_order_release);
                };
                require(controls.request_peer_stop(std::move(req)).accepted_for_watch, tag + ": intake rejected");
            });

            launch::RunLent lent;
            lent.controls = &controls;
            lent.events = &stream;
            runner::RunObservers watching;
            watching.write_line = [](std::string_view) {};
            watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
                {
                    const std::lock_guard lock(hub_mu);
                    hub = h;
                }
                hub_cv.notify_all();
            };
            bool caught = false;
            try
            {
                static_cast<void>(launch::run_file(asked, watching, lent));
            }
            catch (const DecisionBoom& e)
            {
                caught = std::string_view(e.what()) == "intentional decision throw";
            }
            driver.join();
            require(caught, tag + ": expected DecisionBoom to propagate cleanly");
            require(complete_calls.load(std::memory_order_acquire) == 1,
                    tag + ": on_complete must still be attempted exactly once when on_decision throws");
            const auto expected_comp =
                accepted_throw ? runner::PeerStopCompletion::HandedOver : runner::PeerStopCompletion::Rejected;
            require(got_completion.load(std::memory_order_acquire) == expected_comp,
                    tag + ": unexpected completion kind");
            wait_pid_gone(pidA.load(std::memory_order_acquire), 30s);
            wait_pid_gone(pidB.load(std::memory_order_acquire), 30s);
        }

        // If the run ends after publishing Running but before entering the
        // watch, reject a pending request exactly once and close intake.
        {
            struct EarlyExitBoom : std::runtime_error
            {
                using std::runtime_error::runtime_error;
            };
            // The ECUs normally write PID files in their first step, which
            // early shutdown can preempt. Capture both PIDs at launch instead.
            struct EarlyExitEvents final : launch::EventStream
            {
                using EventStream::EventStream;
                std::map<std::string, long> pids;
                std::function<void()> on_running;

                void participant_started(const std::string& name, long pid, const std::vector<std::string>&,
                                         const std::string&) override
                {
                    pids.emplace(name, pid);
                }
                void log(const std::string& source, const std::string& line) override
                {
                    if (source == "vehicle_sil_launch" && line == "simulation running")
                    {
                        on_running();
                    }
                }
            };
            const fs::path sub = dir / "early_exit_after_running";
            fs::create_directories(sub);
            std::ofstream(sub / "A.behaviour") << "variables\n";
            std::ofstream(sub / "B.behaviour") << "variables\n";
            write_abc_sim_yaml(sub, ecu, {"A", "B"});

            EarlyExitEvents stream(
                [](std::string_view bytes) { return launch::EventWrite{bytes.size(), false, {}}; }, {});
            runner::StopRequests stops;
            runner::RunControls::Observers cobs;
            cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
            cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
            cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);
            std::vector<runner::PeerStopDecision> decisions;
            std::vector<runner::PeerStopCompletion> completions;
            stream.on_running = [&] {
                // Queue outside the controls lock, then fail before RunWatch enters.
                runner::PeerStopRequest req;
                req.participant = "B";
                req.connection_id = 1;
                req.on_decision = [&](const runner::PeerStopDecision& d) { decisions.push_back(d); };
                req.on_complete = [&](const runner::PeerStopOutcome& o) { completions.push_back(o.completion); };
                const auto intake = controls.request_peer_stop(std::move(req));
                require(intake.accepted_for_watch, "exit before watch: intake must be open right after Phase::Running");
                throw EarlyExitBoom("boom before RunWatch entry");
            };

            launch::RunRequest asked = sim_of(sub);
            asked.intent.start_paused = true;
            launch::RunLent lent;
            lent.controls = &controls;
            lent.events = &stream;
            bool caught = false;
            try
            {
                static_cast<void>(launch::run_file(asked, {}, lent));
            }
            catch (const EarlyExitBoom& e)
            {
                caught = std::string_view(e.what()) == "boom before RunWatch entry";
            }
            require(caught, "exit before watch: expected EarlyExitBoom to propagate cleanly");
            // An assertion thrown from a callback could be masked by EarlyExitBoom.
            require(decisions.size() == 1 && !decisions.front().accepted &&
                        decisions.front().rejection == runner::PeerStopRejection::NotRunning,
                    "exit before watch: expected one NotRunning decision");
            require(completions.size() == 1 && completions.front() == runner::PeerStopCompletion::Rejected,
                    "exit before watch: expected one Rejected completion");
            require(controls.request_peer_stop(runner::PeerStopRequest{"B", 1, {}, {}, {}}).rejection ==
                        runner::PeerStopRejection::NotRunning,
                    "exit before watch: expected NotRunning after early exit");
            require(stream.pids.size() == 2 && stream.pids.at("A") != stream.pids.at("B"),
                    "exit before watch: expected two distinct ECU process IDs");
            wait_pid_gone(stream.pids.at("A"), 30s);
            wait_pid_gone(stream.pids.at("B"), 30s);
        }

        // A failing acceptance log must not delay stdin EOF or lose either
        // callback. The first exception survives a failing final snapshot and
        // exit log. Explicit escalation for A proves cleanup continued past B.
        for (const bool secondary : {false, true})
        {
            struct LogBoom : std::runtime_error
            {
                using std::runtime_error::runtime_error;
            };
            const fs::path sub = dir / (secondary ? "throw_during_handover" : "throw_accept_log");
            fs::create_directories(sub);
            std::ofstream(sub / "A.behaviour") << "pid variables " << (secondary ? "hang-after-end ignore-stop" : "");
            std::ofstream(sub / "B.behaviour") << "pid variables " << (secondary ? "exit-on-stop 7" : "");
            write_abc_sim_yaml(sub, ecu, {"B", "A"});

            runner::StopRequests stops;
            std::mutex state_mu;
            std::condition_variable state_cv;
            bool running_paused = false;
            runner::RunControls::Observers cobs;
            cobs.on_phase = [&](runner::Phase p) {
                if (p == runner::Phase::Running)
                {
                    {
                        const std::lock_guard lock(state_mu);
                        running_paused = true;
                    }
                    state_cv.notify_all();
                }
            };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

            std::shared_ptr<control::Hub> hub;
            std::mutex hub_mu;
            std::condition_variable hub_cv;
            launch::RunRequest asked = sim_of(sub);
            asked.intent.start_paused = true;
            int detach_calls = 0;
            if (secondary)
            {
                asked.host.stop_timeout_ms = scaled_timeout(500ms).count();
                controls.time().set_on_detach([&](const auto&) {
                    ++detach_calls;
                    throw LogBoom("secondary detach boom");
                });
            }

            std::atomic<long> pidA{0};
            std::atomic<long> pidB{0};
            std::atomic<int> decision_calls{0};
            std::atomic<int> complete_calls{0};
            std::atomic<bool> decided_accepted{false};
            std::atomic<bool> b_exited_during_decision{false};
            std::atomic<bool> busy_during_decision{false};
            std::atomic<bool> not_busy_at_complete{false};
            std::atomic<runner::PeerStopCompletion> got_completion{runner::PeerStopCompletion::Failed};
            std::thread driver([&] {
                {
                    std::unique_lock lock(state_mu);
                    require(state_cv.wait_for(lock, scaled_timeout(30s), [&] { return running_paused; }),
                            "acceptance log failure: timed out waiting for running paused state");
                }
                std::shared_ptr<control::Hub> h;
                {
                    std::unique_lock lock(hub_mu);
                    require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                            "acceptance log failure: hub missing");
                    h = hub;
                }
                pidA.store(read_pid_file(sub / "A.pid"), std::memory_order_release);
                pidB.store(read_pid_file(sub / "B.pid"), std::memory_order_release);
                const auto lvB = connected_peer_of(*h, "B");
                runner::PeerStopRequest req;
                req.participant = "B";
                req.connection_id = lvB.connection_id;
                req.incarnation = lvB.incarnation;
                req.on_decision = [&, h](const runner::PeerStopDecision& d) {
                    decision_calls.fetch_add(1, std::memory_order_acq_rel);
                    decided_accepted.store(d.accepted && d.participant == "B", std::memory_order_release);
                    // Active op is still in-flight until watch() unwinds: busy must be true here.
                    const auto busy_probe = controls.request_peer_stop(runner::PeerStopRequest{"A", 1, {}, {}, {}});
                    busy_during_decision.store(busy_probe.rejection == runner::PeerStopRejection::Busy,
                                               std::memory_order_release);
                    // Controller is still Running & paused at 0 ns and end_children() has NOT run
                    // yet. B disconnecting from the hub and exiting (zombie before parent waitpid)
                    // here proves stdin closed before the acceptance log failed.
                    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
                    bool exited = false;
                    while (std::chrono::steady_clock::now() < deadline)
                    {
                        const auto latest = h->latest_of({"B"});
                        const bool hub_gone = latest.empty() || !latest.front().connected;
#ifdef __linux__
                        const bool os_done = is_zombie_linux(static_cast<pid_t>(pidB.load(std::memory_order_acquire))) ||
                                             !process_alive_posix(pidB.load(std::memory_order_acquire));
#else
                        const bool os_done = true;
#endif
                        if (hub_gone && os_done)
                        {
                            exited = true;
                            break;
                        }
                        std::this_thread::sleep_for(5ms);
                    }
                    b_exited_during_decision.store(exited, std::memory_order_release);
                };
                req.on_complete = [&](const runner::PeerStopOutcome& o) {
                    complete_calls.fetch_add(1, std::memory_order_acq_rel);
                    got_completion.store(o.completion, std::memory_order_release);
                    const auto after_probe = controls.request_peer_stop(runner::PeerStopRequest{"A", 1, {}, {}, {}});
                    not_busy_at_complete.store(after_probe.rejection != runner::PeerStopRejection::Busy,
                                               std::memory_order_release);
                };
                require(controls.request_peer_stop(std::move(req)).accepted_for_watch, "acceptance log failure: intake rejected");
            });

            launch::RunLent lent;
            lent.controls = &controls;
            runner::RunObservers watching;
            std::atomic<bool> threw_once{false};
            std::atomic<int> cleanup_errors{0};
            std::atomic<int> escalations{0};
            watching.write_line = [&](std::string_view line) {
                if (secondary && line.find("B exited with code 7") != std::string_view::npos)
                {
                    ++cleanup_errors;
                    throw LogBoom("secondary exit log boom");
                }
                if (line.find("ending A (it did not stop)") != std::string_view::npos ||
                    line.find("cannot ask A to stop: ending it") != std::string_view::npos)
                {
                    ++escalations;
                }
                if (line.find("stopping B (individual stop)") != std::string_view::npos &&
                    !threw_once.exchange(true, std::memory_order_acq_rel))
                {
                    throw LogBoom("accept log boom");
                }
            };
            watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
                {
                    const std::lock_guard lock(hub_mu);
                    hub = h;
                }
                hub_cv.notify_all();
            };
            bool caught = false;
            try
            {
                static_cast<void>(launch::run_file(asked, watching, lent));
            }
            catch (const LogBoom& e)
            {
                caught = std::string_view(e.what()) == "accept log boom";
            }
            catch (...)
            {
                driver.join();
                throw;
            }
            driver.join();
            if (secondary)
            {
                require(detach_calls == 1, "controller must be detached exactly once");
                require(cleanup_errors == 1, "expected exactly one exception during handover cleanup");
                require(escalations == 1, "cleanup stopped before A was ended");
            }
            require(caught, "acceptance log failure: expected the original acceptance exception");
            require(decision_calls.load(std::memory_order_acquire) == 1 && decided_accepted.load(std::memory_order_acquire),
                    "acceptance log failure: expected on_decision(Accepted) exactly once");
            require(b_exited_during_decision.load(std::memory_order_acquire),
                    "acceptance log failure: close_input() must run before out_.say throws");
            require(busy_during_decision.load(std::memory_order_acquire),
                    "acceptance log failure: busy must remain set while accepted op is active");
            require(complete_calls.load(std::memory_order_acquire) == 1 &&
                        got_completion.load(std::memory_order_acquire) == runner::PeerStopCompletion::HandedOver,
                    "acceptance log failure: expected on_complete(HandedOver) exactly once");
            require(not_busy_at_complete.load(std::memory_order_acquire),
                    "acceptance log failure: busy must be cleared before HandedOver completion");
            wait_pid_gone(pidA.load(std::memory_order_acquire), 30s);
            wait_pid_gone(pidB.load(std::memory_order_acquire), 30s);
        }

        // A committed clean stop survives a throwing exit log. A failed stop
        // must deliver its callback even if copying its target would throw.
        for (const bool failed : {false, true})
        {
            struct NoCopy
            {
                NoCopy() = default;
                NoCopy(NoCopy&&) = default;
                NoCopy(const NoCopy&) { throw std::runtime_error("copied a peer stop completion"); }
            };
            struct LogBoom : std::runtime_error
            {
                using std::runtime_error::runtime_error;
            };
            const fs::path sub = dir / (failed ? "failed_stop_callback" : "throw_stopped_log");
            fs::create_directories(sub);
            std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
            std::ofstream(sub / "B.behaviour") << "pid variables " << (failed ? "exit-on-stop 7" : "");
            write_abc_sim_yaml(sub, ecu, {"A", "B"});

            runner::StopRequests stops;
            std::mutex state_mu;
            std::condition_variable state_cv;
            bool running_paused = false;
            runner::RunControls::Observers cobs;
            cobs.on_phase = [&](runner::Phase p) {
                if (p == runner::Phase::Running)
                {
                    {
                        const std::lock_guard lock(state_mu);
                        running_paused = true;
                    }
                    state_cv.notify_all();
                }
            };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

            std::shared_ptr<control::Hub> hub;
            std::mutex hub_mu;
            std::condition_variable hub_cv;
            launch::RunRequest asked = sim_of(sub);
            asked.intent.start_paused = true;

            std::atomic<long> pidA{0};
            std::atomic<long> pidB{0};
            std::atomic<int> decision_calls{0};
            std::atomic<int> complete_calls{0};
            std::atomic<runner::PeerStopCompletion> got_completion{runner::PeerStopCompletion::Failed};
            std::atomic<bool> busy_before_probe{true};
            std::atomic<bool> ended_refusal_before_probe{false};
            std::atomic<bool> probe_accepted_for_watch{false};
            std::atomic<runner::PeerStopRejection> probe_intake_rejection{runner::PeerStopRejection::None};
            std::mutex probe_mu;
            std::string probe_intake_detail;
            std::string probe_decision_detail;
            std::string probe_complete_detail;
            std::atomic<int> probe_decision_calls{0};
            std::atomic<int> probe_complete_calls{0};
            std::atomic<int> probe_sync_decision_calls{-1};
            std::atomic<int> probe_sync_complete_calls{-1};
            std::atomic<bool> probe_decision_not_running{false};
            std::atomic<bool> probe_complete_rejected_not_running{false};
            std::thread driver([&] {
                {
                    std::unique_lock lock(state_mu);
                    require(state_cv.wait_for(lock, scaled_timeout(30s), [&] { return running_paused; }),
                            "committed stop: timed out waiting for running paused state");
                }
                std::shared_ptr<control::Hub> h;
                {
                    std::unique_lock lock(hub_mu);
                    require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                            "committed stop: hub missing");
                    h = hub;
                }
                pidA.store(read_pid_file(sub / "A.pid"), std::memory_order_release);
                pidB.store(read_pid_file(sub / "B.pid"), std::memory_order_release);
                const auto lvB = connected_peer_of(*h, "B");
                runner::PeerStopRequest req;
                req.participant = "B";
                req.connection_id = lvB.connection_id;
                req.incarnation = lvB.incarnation;
                req.on_decision = [&](const runner::PeerStopDecision& d) {
                    decision_calls.fetch_add(1, std::memory_order_acq_rel);
                    require(d.accepted, "committed stop: expected Accepted");
                };
                req.on_complete = [&, guard = NoCopy{}](const runner::PeerStopOutcome& o) {
                    static_cast<void>(guard);
                    complete_calls.fetch_add(1, std::memory_order_acq_rel);
                    got_completion.store(o.completion, std::memory_order_release);
                    // Both clean and failed stops clear peer_op_busy() before on_complete. On a
                    // clean stop, TimeCommands stays attached until watch() unwinds so the probe is
                    // accepted for watch and later rejected NotRunning during unwind. On a failed
                    // stop, complete_peer_stop() detaches TimeCommands before releasing busy so the
                    // probe is synchronously rejected NotRunning inside request_peer_stop().
                    busy_before_probe.store(controls.peer_op_busy(), std::memory_order_release);
                    ended_refusal_before_probe.store(controls.time().ended_refusal("stop_peer").has_value(),
                                                     std::memory_order_release);
                    runner::PeerStopRequest probe;
                    probe.participant = "__busy_probe__";
                    probe.connection_id = 1;
                    probe.on_decision = [&](const runner::PeerStopDecision& pd) {
                        probe_decision_calls.fetch_add(1, std::memory_order_acq_rel);
                        probe_decision_not_running.store(!pd.accepted &&
                                                             pd.rejection == runner::PeerStopRejection::NotRunning &&
                                                             pd.participant == "__busy_probe__" &&
                                                             pd.connection_id == 1,
                                                         std::memory_order_release);
                        const std::lock_guard lock(probe_mu);
                        probe_decision_detail = pd.detail;
                    };
                    probe.on_complete = [&](const runner::PeerStopOutcome& po) {
                        probe_complete_calls.fetch_add(1, std::memory_order_acq_rel);
                        probe_complete_rejected_not_running.store(
                            po.completion == runner::PeerStopCompletion::Rejected && !po.decision.accepted &&
                                po.decision.rejection == runner::PeerStopRejection::NotRunning &&
                                po.decision.participant == "__busy_probe__" && po.decision.connection_id == 1 &&
                                po.detail == po.decision.detail,
                            std::memory_order_release);
                        const std::lock_guard lock(probe_mu);
                        probe_complete_detail = po.detail;
                    };
                    const auto intake = controls.request_peer_stop(std::move(probe));
                    probe_accepted_for_watch.store(intake.accepted_for_watch, std::memory_order_release);
                    probe_intake_rejection.store(intake.rejection, std::memory_order_release);
                    {
                        const std::lock_guard lock(probe_mu);
                        probe_intake_detail = intake.detail;
                    }
                    probe_sync_decision_calls.store(probe_decision_calls.load(std::memory_order_acquire),
                                                    std::memory_order_release);
                    probe_sync_complete_calls.store(probe_complete_calls.load(std::memory_order_acquire),
                                                    std::memory_order_release);
                };
                require(controls.request_peer_stop(std::move(req)).accepted_for_watch, "committed stop: intake rejected");
            });

            launch::RunLent lent;
            lent.controls = &controls;
            runner::RunObservers watching;
            std::atomic<bool> threw_once{false};
            watching.write_line = [&](std::string_view line) {
                if (!failed && line.find("B exited with code 0") != std::string_view::npos &&
                    !threw_once.exchange(true, std::memory_order_acq_rel))
                {
                    throw LogBoom("stopped log boom");
                }
            };
            watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
                {
                    const std::lock_guard lock(hub_mu);
                    hub = h;
                }
                hub_cv.notify_all();
            };
            bool caught = false;
            try
            {
                const auto report = launch::run_file(asked, watching, lent);
                require(failed && report.run && report.run->end.failed_participant == "B" && report.exit_code() == 1,
                        "B's abnormal exit must fail the run");
            }
            catch (const LogBoom& e)
            {
                caught = std::string_view(e.what()) == "stopped log boom";
            }
            catch (...)
            {
                driver.join();
                throw;
            }
            driver.join();
            require(caught == !failed, "unexpected exception result at individual completion");
            require(decision_calls.load(std::memory_order_acquire) == 1, "committed stop: expected 1 on_decision");
            require(complete_calls.load(std::memory_order_acquire) == 1 &&
                        got_completion.load(std::memory_order_acquire) ==
                            (failed ? runner::PeerStopCompletion::Failed : runner::PeerStopCompletion::Stopped),
                    "committed stop: committed outcome was lost or changed");
            require(!busy_before_probe.load(std::memory_order_acquire),
                    "committed stop: peer_op_busy() must be cleared before on_complete");
            require(ended_refusal_before_probe.load(std::memory_order_acquire) == failed,
                    "committed stop: TimeCommands must be detached before on_complete iff stop failed");
            require(probe_decision_calls.load(std::memory_order_acquire) == 1 &&
                        probe_complete_calls.load(std::memory_order_acquire) == 1,
                    "committed stop: probe must deliver on_decision and on_complete exactly once");
            require(probe_decision_not_running.load(std::memory_order_acquire) &&
                        probe_complete_rejected_not_running.load(std::memory_order_acquire),
                    "committed stop: probe callbacks must report Rejected/NotRunning");
            std::string intake_detail;
            std::string decision_detail;
            std::string complete_detail;
            {
                const std::lock_guard lock(probe_mu);
                intake_detail = probe_intake_detail;
                decision_detail = probe_decision_detail;
                complete_detail = probe_complete_detail;
            }
            if (!failed)
            {
                require(probe_accepted_for_watch.load(std::memory_order_acquire) &&
                            probe_intake_rejection.load(std::memory_order_acquire) == runner::PeerStopRejection::None &&
                            intake_detail.empty(),
                        "committed stop (clean): probe must be accepted for watch while run is still attached");
                require(probe_sync_decision_calls.load(std::memory_order_acquire) == 0 &&
                            probe_sync_complete_calls.load(std::memory_order_acquire) == 0,
                        "committed stop (clean): probe rejection must happen on watch unwind, not synchronously");
                require(decision_detail == "the simulation is stopping or has ended" &&
                            complete_detail == decision_detail,
                        "committed stop (clean): unexpected unwind rejection detail: " + decision_detail);
            }
            else
            {
                require(!probe_accepted_for_watch.load(std::memory_order_acquire) &&
                            probe_intake_rejection.load(std::memory_order_acquire) ==
                                runner::PeerStopRejection::NotRunning &&
                            intake_detail == "the simulation is not running or a global stop has already been requested",
                        "committed stop (failed): probe must be synchronously rejected NotRunning after fault detach");
                require(probe_sync_decision_calls.load(std::memory_order_acquire) == 1 &&
                            probe_sync_complete_calls.load(std::memory_order_acquire) == 1,
                        "committed stop (failed): probe on_decision and on_complete must fire synchronously");
                require(decision_detail == intake_detail && complete_detail == intake_detail,
                        "committed stop (failed): probe callback details must match synchronous intake detail");
            }
            wait_pid_gone(pidA.load(std::memory_order_acquire), 30s);
            wait_pid_gone(pidB.load(std::memory_order_acquire), 30s);
        }

#ifndef _WIN32
        // Once forced termination is confirmed, either the log or the finding
        // observer can fail. Deliver ForcedStop once before propagating the error.
        for (const bool throw_on_finding : {false, true})
        {
            struct ForcedBoom : std::runtime_error
            {
                using std::runtime_error::runtime_error;
            };
            class ThrowingFindingEvents final : public launch::RunEventSink
            {
            public:
                ThrowingFindingEvents(launch::RunEventSink& inner, std::atomic<bool>& threw)
                  : inner_(inner), threw_(threw)
                {
                }
                void phase(runner::Phase p) override { inner_.phase(p); }
                void check(const launch::Checked& r) override { inner_.check(r); }
                void command(const runner::Command& c, std::string_view s) override { inner_.command(c, s); }
                void state(const runner::RunState& s) override { inner_.state(s); }
                void registry(const std::string& uri) override { inner_.registry(uri); }
                void control_server(const std::string& a, bool t, bool c) override { inner_.control_server(a, t, c); }
                void participant(const std::string& n, runner::ParticipantState s) override { inner_.participant(n, s); }
                void participant_not_started(const std::string& n, const std::string& m) override
                {
                    inner_.participant_not_started(n, m);
                }
                void participant_failed(const std::string& n, std::string_view r, const std::string& m) override
                {
                    inner_.participant_failed(n, r, m);
                }
                void participant_started(const std::string& n, long p, const std::vector<std::string>& c,
                                         const std::string& l) override
                {
                    inner_.participant_started(n, p, c, l);
                }
                void participant_ended(const std::string& n, const process::ExitStatus& s) override
                {
                    inner_.participant_ended(n, s);
                }
                void participant_manual(const std::string& n, const std::vector<std::string>& c, const std::string& w,
                                        const std::string& cl,
                                        const std::vector<std::pair<std::string, std::string>>& e) override
                {
                    inner_.participant_manual(n, c, w, cl, e);
                }
                void control_link(const std::string& n, std::string_view s, std::optional<std::size_t> v,
                                  std::optional<int> ver) override
                {
                    inner_.control_link(n, s, v, ver);
                }
                void scenario_step(const scenario::ScenarioStepRun& s) override { inner_.scenario_step(s); }
                void log(const std::string& src, const std::string& line) override { inner_.log(src, line); }
                void can_status(std::string_view s, const std::vector<std::string>& n) override
                {
                    inner_.can_status(s, n);
                }
                void can_batch(const std::vector<std::string>& n,
                               std::span<const runner::CapturedCanFrame> f) override
                {
                    inner_.can_batch(n, f);
                }
                void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>& q,
                                 const std::vector<std::pair<std::string, std::uint64_t>>& u) override
                {
                    inner_.can_dropped(q, u);
                }
                void outside(const std::string& n, std::uint64_t t, std::uint64_t f) override
                {
                    inner_.outside(n, t, f);
                }
                void finding(const std::string& file, const config::Finding& f) override
                {
                    if (f.code == "participant-forced-stop" && !threw_.exchange(true, std::memory_order_acq_rel))
                    {
                        throw ForcedBoom("forced finding boom");
                    }
                    inner_.finding(file, f);
                }
                void time(const runner::TimeEvent& t) override { inner_.time(t); }
                std::size_t waiting_events() const override { return inner_.waiting_events(); }

            private:
                launch::RunEventSink& inner_;
                std::atomic<bool>& threw_;
            };

            const std::string tag = throw_on_finding ? "throw_forced_finding" : "throw_forced_log";
            const fs::path sub = dir / tag;
            fs::create_directories(sub);
            std::ofstream(sub / "A.behaviour") << "pid\nvariables\n";
            std::ofstream(sub / "B.behaviour") << "pid\nvariables\n";
            write_abc_sim_yaml(sub, ecu, {"A", "B"});

            EventCapture cap;
            launch::EventStreamOptions eopts;
            eopts.heartbeat = 0ms;
            launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
            std::atomic<bool> threw_once{false};
            ThrowingFindingEvents throwing_events(stream, threw_once);

            runner::StopRequests stops;
            std::mutex state_mu;
            std::condition_variable state_cv;
            bool running_paused = false;
            runner::RunControls::Observers cobs;
            if (throw_on_finding)
            {
                cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
            }
            cobs.on_phase = [&](runner::Phase p) {
                if (throw_on_finding)
                {
                    stream.phase(p);
                }
                if (p == runner::Phase::Running)
                {
                    {
                        const std::lock_guard lock(state_mu);
                        running_paused = true;
                    }
                    state_cv.notify_all();
                }
            };
            cobs.on_state = [&](const runner::RunState& st) {
                if (throw_on_finding)
                {
                    stream.state(st);
                }
            };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

            std::shared_ptr<control::Hub> hub;
            std::mutex hub_mu;
            std::condition_variable hub_cv;
            launch::RunRequest asked = sim_of(sub);
            asked.intent.start_paused = true;
            asked.host.stop_timeout_ms = scaled_timeout(250ms).count();

            std::atomic<long> pidA{0};
            std::atomic<long> pidB{0};
            std::atomic<int> decision_calls{0};
            std::atomic<int> complete_calls{0};
            std::atomic<runner::PeerStopCompletion> got_completion{runner::PeerStopCompletion::Failed};
            std::atomic<bool> busy_before_probe{true};
            std::atomic<bool> probe_not_busy{false};
            std::atomic<int> probe_decision_calls{0};
            std::atomic<int> probe_complete_calls{0};
            std::atomic<bool> probe_rejected_not_running{false};
            std::atomic<bool> probe_complete_rejected_not_running{false};
            std::thread driver([&] {
                {
                    std::unique_lock lock(state_mu);
                    require(state_cv.wait_for(lock, scaled_timeout(30s), [&] { return running_paused; }),
                            tag + ": timed out waiting for running paused state");
                }
                std::shared_ptr<control::Hub> h;
                {
                    std::unique_lock lock(hub_mu);
                    require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                            tag + ": hub missing");
                    h = hub;
                }
                pidA.store(read_pid_file(sub / "A.pid"), std::memory_order_release);
                pidB.store(read_pid_file(sub / "B.pid"), std::memory_order_release);
                const auto lvB = connected_peer_of(*h, "B");
                freeze_process_group_posix(pidB.load(std::memory_order_acquire), tag + ": SIGSTOP B failed");
                runner::PeerStopRequest req;
                req.participant = "B";
                req.connection_id = lvB.connection_id;
                req.incarnation = lvB.incarnation;
                req.on_decision = [&](const runner::PeerStopDecision& d) {
                    decision_calls.fetch_add(1, std::memory_order_acq_rel);
                    require(d.accepted, tag + ": expected Accepted");
                };
                req.on_complete = [&](const runner::PeerStopOutcome& o) {
                    complete_calls.fetch_add(1, std::memory_order_acq_rel);
                    got_completion.store(o.completion, std::memory_order_release);
                    busy_before_probe.store(controls.peer_op_busy(), std::memory_order_release);
                    runner::PeerStopRequest probe;
                    probe.participant = "__busy_probe__";
                    probe.connection_id = 1;
                    probe.on_decision = [&](const runner::PeerStopDecision& pd) {
                        probe_decision_calls.fetch_add(1, std::memory_order_acq_rel);
                        probe_rejected_not_running.store(!pd.accepted && pd.rejection == runner::PeerStopRejection::NotRunning,
                                                         std::memory_order_release);
                    };
                    probe.on_complete = [&](const runner::PeerStopOutcome& po) {
                        probe_complete_calls.fetch_add(1, std::memory_order_acq_rel);
                        probe_complete_rejected_not_running.store(
                            po.completion == runner::PeerStopCompletion::Rejected && !po.decision.accepted &&
                                po.decision.rejection == runner::PeerStopRejection::NotRunning,
                            std::memory_order_release);
                    };
                    const auto intake = controls.request_peer_stop(std::move(probe));
                    probe_not_busy.store(intake.accepted_for_watch, std::memory_order_release);
                };
                require(controls.request_peer_stop(std::move(req)).accepted_for_watch, tag + ": intake rejected");
            });

            launch::RunLent lent;
            lent.controls = &controls;
            if (throw_on_finding)
            {
                lent.events = &throwing_events;
            }
            runner::RunObservers watching;
            watching.write_line = [&](std::string_view line) {
                if (!throw_on_finding &&
                    line.find("B was ended by force (did not respond to individual stop)") != std::string_view::npos &&
                    !threw_once.exchange(true, std::memory_order_acq_rel))
                {
                    throw ForcedBoom("forced log boom");
                }
            };
            watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
                {
                    const std::lock_guard lock(hub_mu);
                    hub = h;
                }
                hub_cv.notify_all();
            };
            bool caught = false;
            const std::string expected_msg = throw_on_finding ? "forced finding boom" : "forced log boom";
            try
            {
                static_cast<void>(launch::run_file(asked, watching, lent));
            }
            catch (const ForcedBoom& e)
            {
                caught = std::string_view(e.what()) == expected_msg;
            }
            catch (...)
            {
                driver.join();
                throw;
            }
            driver.join();
            require(caught, tag + ": expected ForcedBoom to propagate cleanly");
            require(decision_calls.load(std::memory_order_acquire) == 1, tag + ": expected 1 on_decision");
            require(complete_calls.load(std::memory_order_acquire) == 1 &&
                        got_completion.load(std::memory_order_acquire) == runner::PeerStopCompletion::ForcedStop,
                    tag + ": committed ForcedStop must NOT be lost or converted to HandedOver");
            require(!busy_before_probe.load(std::memory_order_acquire) &&
                        probe_not_busy.load(std::memory_order_acquire) &&
                        probe_decision_calls.load(std::memory_order_acquire) == 1 &&
                        probe_complete_calls.load(std::memory_order_acquire) == 1 &&
                        probe_rejected_not_running.load(std::memory_order_acquire) &&
                        probe_complete_rejected_not_running.load(std::memory_order_acquire),
                    tag + ": busy must be cleared before on_complete(ForcedStop)");
            wait_pid_gone(pidA.load(std::memory_order_acquire), 30s);
            wait_pid_gone(pidB.load(std::memory_order_acquire), 30s);
        }
#endif
    }
}

/// When a coarser-step ECU has already announced a task past stop_at + 1 ns and
/// stops responding before an accepted individual stop completes, natural stop
/// blocks in SIL Kit's participant-reply barrier until RunWatch reaps the child.
void individual_stop_natural_stop_reaps_frozen_peer(const fs::path& ecu, const fs::path& helper, const fs::path& dir)
{
#ifdef _WIN32
    static_cast<void>(ecu);
    static_cast<void>(helper);
    static_cast<void>(dir);
#else
    // 1. Deterministic natural stop vs frozen individual stop, followed by an
    //    immediate normal run in the same directory with zero leftover state.
    {
        const fs::path sub = dir / "coarse_step_frozen_reap_and_followup_run";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "step-ms 10\npid\nvariables\nstep-variables\n";
        std::ofstream(sub / "B.behaviour") << "step-ms 50\npid\nvariables\nstep-variables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.stop_at_ms = 80;
        asked.host.stop_timeout_ms = scaled_timeout(1000ms).count();

        std::atomic<int> decision_calls{0};
        std::atomic<int> complete_calls{0};
        std::atomic<long> pidA{0};
        std::atomic<long> pidB{0};
        std::optional<runner::PeerStopDecision> decB;
        runner::PeerStopOutcome outB;

        std::thread driver([&] {
            const std::size_t p0 =
                cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        "deterministic natural stop reap: hub missing");
                h = hub;
            }
            require(h->wait_settled({"A", "B"}, SimTime{}, scaled_timeout(30s)),
                    "deterministic natural stop reap: not settled at 0ms");
            pidA.store(read_pid_file(sub / "A.pid"), std::memory_order_release);
            pidB.store(read_pid_file(sub / "B.pid"), std::memory_order_release);
            const auto lvB = connected_peer_of(*h, "B");

            // At t = 50 ms, B executes its 50 ms step and announces NextSimTask(100 ms) > 80 ms + 1 ns.
            auto stp = runner::Command::make("step");
            stp.ms = 60;
            require(controls.time().apply(stp, "stdin").accepted,
                    "deterministic natural stop reap: step 60 refused");
            cap.wait_for({"\"event\":\"state\"", "\"paused\":true,", "\"paused_at_ns\":60000000,"}, p0 + 1);
            require(h->wait_settled({"A", "B"}, SimTime{} + 60ms, scaled_timeout(30s)),
                    "deterministic natural stop reap: not settled at 60ms");

            freeze_process_group_posix(pidB.load(std::memory_order_acquire),
                                       "deterministic natural stop reap: SIGSTOP B failed");
            std::promise<void> acc_p;
            auto acc_f = acc_p.get_future();
            std::promise<runner::PeerStopOutcome> done_p;
            auto done_f = done_p.get_future();
            runner::PeerStopRequest req;
            req.participant = "B";
            req.connection_id = lvB.connection_id;
            req.incarnation = lvB.incarnation;
            req.on_decision = [&](const runner::PeerStopDecision& d) {
                if (decision_calls.fetch_add(1, std::memory_order_acq_rel) == 0)
                {
                    decB = d;
                    acc_p.set_value();
                }
            };
            req.on_complete = [&](const runner::PeerStopOutcome& o) {
                if (complete_calls.fetch_add(1, std::memory_order_acq_rel) == 0)
                {
                    done_p.set_value(o);
                }
            };
            require(controls.request_peer_stop(std::move(req)).accepted_for_watch,
                    "deterministic natural stop reap: intake rejected");
            require(acc_f.wait_for(scaled_timeout(30s)) == std::future_status::ready,
                    "deterministic natural stop reap: accept timeout");
            require(controls.time().apply(runner::Command::make("resume"), "stdin").accepted,
                    "deterministic natural stop reap: resume refused");
            require(done_f.wait_for(scaled_timeout(20s)) == std::future_status::ready,
                    "deterministic natural stop reap: complete timeout");
            outB = done_f.get();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(decision_calls.load(std::memory_order_acquire) == 1 &&
                    complete_calls.load(std::memory_order_acquire) == 1,
                "deterministic natural stop reap: expected exactly 1 decision and 1 completion");
        require(decB && decB->accepted, "deterministic natural stop reap: B stop must be accepted");
        require(outB.completion == runner::PeerStopCompletion::HandedOver && outB.forced && !outB.reap_unconfirmed,
                "deterministic natural stop reap: expected confirmed forced HandedOver, got " + outB.detail);
        require(!process_alive_posix(pidB.load(std::memory_order_acquire)),
                "deterministic natural stop reap: frozen B PID still alive");
        wait_pid_gone(pidA.load(std::memory_order_acquire), 10s);
        require(report.errors() == 0 && report.warnings() == 1,
                "deterministic natural stop reap: expected 0 errors and 1 warning:\n" + text);
        require(report.result() == launch::RunResult::Passed && report.exit_code() == 0,
                "deterministic natural stop reap: normal mode must be Passed (0):\n" + text);
        require(report.run && report.run->end.simulation == runner::SimulationEnd::ReachedStopAt,
                "deterministic natural stop reap: expected ReachedStopAt:\n" + text);
        launch::RunReport strict_copy = report;
        strict_copy.strict = true;
        require(strict_copy.result() == launch::RunResult::Failed && strict_copy.exit_code() == 1,
                "deterministic natural stop reap: --strict must be Failed (1)");

        // Follow-up normal run in the same directory (using normal timeouts) must start and complete cleanly.
        std::error_code ec;
        fs::remove(sub / "A.pid", ec);
        fs::remove(sub / "B.pid", ec);
        launch::RunRequest followup = sim_of(sub);
        followup.intent.stop_at_ms = 100;
        runner::RunObservers followup_obs;
        followup_obs.write_line = [](std::string_view) {};
        const launch::RunReport followup_report = launch::run_file(followup, followup_obs);
        const std::string followup_text = launch::format_run_text(followup_report);
        require(followup_report.result() == launch::RunResult::Passed && followup_report.exit_code() == 0 &&
                    followup_report.errors() == 0 && followup_report.warnings() == 0,
                "follow-up run after forced natural-stop reap failed:\n" + followup_text);
        require(followup_report.run && followup_report.run->end.simulation == runner::SimulationEnd::ReachedStopAt,
                "follow-up run expected ReachedStopAt:\n" + followup_text);
        wait_pid_gone(read_pid_file(sub / "A.pid"), 10s);
        wait_pid_gone(read_pid_file(sub / "B.pid"), 10s);
    }

    // 2. An operator global Stop arriving after natural stop_at already claimed the
    //    final sync step must not block reaping of the frozen individual-stop peer.
    {
        using vehicle_sil::detail::StartProbe;
        using vehicle_sil::detail::StartProbePoint;

        const fs::path sub = dir / "operator_stop_after_final_sync";
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "step-ms 10\npid\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "step-ms 50\npid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        std::atomic<bool> sync_hit{false};
        std::atomic<bool> sync_wait_ok{false};
        std::promise<void> sync_entered_p;
        auto sync_entered_f = sync_entered_p.get_future();
        std::mutex sync_mu;
        std::condition_variable sync_cv;
        bool operator_stop_sent = false;
        bool cleanup_aborted = false;
        const auto release_sync_wait = [&] {
            {
                const std::lock_guard lock(sync_mu);
                operator_stop_sent = true;
            }
            sync_cv.notify_all();
        };
        const auto abort_sync_wait = [&] {
            {
                const std::lock_guard lock(sync_mu);
                cleanup_aborted = true;
            }
            sync_cv.notify_all();
        };
        const StartProbe probe = [&](StartProbePoint point) {
            if (point == StartProbePoint::AfterStopSync && !sync_hit.exchange(true, std::memory_order_acq_rel))
            {
                sync_entered_p.set_value();
                std::unique_lock lock(sync_mu);
                const bool synced =
                    sync_cv.wait_for(lock, scaled_timeout(15s), [&] { return operator_stop_sent || cleanup_aborted; });
                sync_wait_ok.store(synced && operator_stop_sent, std::memory_order_release);
            }
        };
        vehicle_sil::detail::set_start_probe(&probe);
        struct ResetProbe
        {
            std::function<void()> abort_wait;
            ~ResetProbe()
            {
                abort_wait();
                vehicle_sil::detail::set_start_probe(nullptr);
            }
        } const reset_probe{abort_sync_wait};

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.stop_at_ms = 80;
        asked.host.stop_timeout_ms = scaled_timeout(1000ms).count();

        std::atomic<int> complete_calls{0};
        std::atomic<long> pidA{0};
        std::atomic<long> pidB{0};
        runner::PeerStopOutcome outB;

        std::thread driver([&] {
            const std::size_t p0 =
                cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        "operator stop after final sync: hub missing");
                h = hub;
            }
            require(h->wait_settled({"A", "B"}, SimTime{}, scaled_timeout(30s)),
                    "operator stop after final sync: not settled at 0ms");
            pidA.store(read_pid_file(sub / "A.pid"), std::memory_order_release);
            pidB.store(read_pid_file(sub / "B.pid"), std::memory_order_release);
            const auto lvB = connected_peer_of(*h, "B");

            auto stp = runner::Command::make("step");
            stp.ms = 60;
            require(controls.time().apply(stp, "stdin").accepted,
                    "operator stop after final sync: step 60 refused");
            cap.wait_for({"\"event\":\"state\"", "\"paused\":true,", "\"paused_at_ns\":60000000,"}, p0 + 1);
            require(h->wait_settled({"A", "B"}, SimTime{} + 60ms, scaled_timeout(30s)),
                    "operator stop after final sync: not settled at 60ms");

            freeze_process_group_posix(pidB.load(std::memory_order_acquire),
                                       "operator stop after final sync: SIGSTOP B failed");
            std::promise<void> acc_p;
            auto acc_f = acc_p.get_future();
            std::promise<runner::PeerStopOutcome> done_p;
            auto done_f = done_p.get_future();
            runner::PeerStopRequest req;
            req.participant = "B";
            req.connection_id = lvB.connection_id;
            req.incarnation = lvB.incarnation;
            req.on_decision = [&](const runner::PeerStopDecision& d) {
                require(d.accepted, "operator stop after final sync: B stop not accepted");
                acc_p.set_value();
            };
            req.on_complete = [&](const runner::PeerStopOutcome& o) {
                if (complete_calls.fetch_add(1, std::memory_order_acq_rel) == 0)
                {
                    done_p.set_value(o);
                }
            };
            require(controls.request_peer_stop(std::move(req)).accepted_for_watch,
                    "operator stop after final sync: intake rejected");
            require(acc_f.wait_for(scaled_timeout(30s)) == std::future_status::ready,
                    "operator stop after final sync: accept timeout");
            require(controls.time().apply(runner::Command::make("resume"), "stdin").accepted,
                    "operator stop after final sync: resume refused");

            require(sync_entered_f.wait_for(scaled_timeout(30s)) == std::future_status::ready,
                    "operator stop after final sync: final sync timeout");
            require(controls.time()
                        .apply(runner::Command::make("stop"), "stdin",
                               [&] { stops.request(runner::stop_source::kStopCommand); })
                        .accepted,
                    "operator stop after final sync: operator stop refused");
            controls.publish();
            release_sync_wait();

            require(done_f.wait_for(scaled_timeout(20s)) == std::future_status::ready,
                    "operator stop after final sync: complete timeout");
            outB = done_f.get();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(sync_hit.load(std::memory_order_acquire) && sync_wait_ok.load(std::memory_order_acquire),
                "operator stop after final sync: AfterStopSync wait timed out before operator stop was sent");
        require(complete_calls.load(std::memory_order_acquire) == 1,
                "operator stop after final sync: expected exactly 1 completion");
        require(outB.completion == runner::PeerStopCompletion::HandedOver && outB.forced && !outB.reap_unconfirmed,
                "operator stop after final sync: expected confirmed forced HandedOver, got " + outB.detail);
        require(!process_alive_posix(pidB.load(std::memory_order_acquire)),
                "operator stop after final sync: frozen B PID still alive");
        wait_pid_gone(pidA.load(std::memory_order_acquire), 10s);
        require(report.errors() == 0 && report.warnings() == 1 &&
                    report.result() == launch::RunResult::Passed && report.exit_code() == 0,
                "operator stop after final sync: expected Passed with 1 warning:\n" + text);
        require(report.run && report.run->end.simulation == runner::SimulationEnd::ReachedStopAt,
                "operator stop after final sync: expected ReachedStopAt:\n" + text);
    }

    // 3. A required fault on A (either before stop_at or right as stop_at claims the
    //    final sync step) must never be masked while B is frozen under individual stop.
    for (const bool fault_after_final_sync : {false, true})
    {
        using vehicle_sil::detail::StartProbe;
        using vehicle_sil::detail::StartProbePoint;

        const std::string tag =
            fault_after_final_sync ? "required_fault_after_final_sync" : "required_fault_before_stop_at";
        const fs::path sub = dir / tag;
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "step-ms 10\npid\nvariables\nexit-on-file a.die 7\n";
        std::ofstream(sub / "B.behaviour") << "step-ms 50\npid\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        std::atomic<bool> sync_triggered{false};
        const StartProbe probe = [&](StartProbePoint point) {
            if (fault_after_final_sync && point == StartProbePoint::AfterStopSync &&
                !sync_triggered.exchange(true, std::memory_order_acq_rel))
            {
                write_trigger_file(sub / "a.die");
            }
        };
        if (fault_after_final_sync)
        {
            vehicle_sil::detail::set_start_probe(&probe);
        }
        struct ResetProbe
        {
            ~ResetProbe() { vehicle_sil::detail::set_start_probe(nullptr); }
        } const reset_probe;

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.stop_at_ms = 80;
        asked.host.stop_timeout_ms = scaled_timeout(1000ms).count();

        std::atomic<int> complete_calls{0};
        std::atomic<long> pidA{0};
        std::atomic<long> pidB{0};
        runner::PeerStopOutcome outB;

        std::thread driver([&] {
            const std::size_t p0 =
                cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        tag + ": hub missing");
                h = hub;
            }
            require(h->wait_settled({"A", "B"}, SimTime{}, scaled_timeout(30s)), tag + ": not settled at 0ms");
            pidA.store(read_pid_file(sub / "A.pid"), std::memory_order_release);
            pidB.store(read_pid_file(sub / "B.pid"), std::memory_order_release);
            const auto lvB = connected_peer_of(*h, "B");

            auto stp = runner::Command::make("step");
            stp.ms = 60;
            require(controls.time().apply(stp, "stdin").accepted, tag + ": step 60 refused");
            cap.wait_for({"\"event\":\"state\"", "\"paused\":true,", "\"paused_at_ns\":60000000,"}, p0 + 1);
            require(h->wait_settled({"A", "B"}, SimTime{} + 60ms, scaled_timeout(30s)), tag + ": not settled at 60ms");

            freeze_process_group_posix(pidB.load(std::memory_order_acquire), tag + ": SIGSTOP B failed");
            std::promise<void> acc_p;
            auto acc_f = acc_p.get_future();
            std::promise<runner::PeerStopOutcome> done_p;
            auto done_f = done_p.get_future();
            runner::PeerStopRequest req;
            req.participant = "B";
            req.connection_id = lvB.connection_id;
            req.incarnation = lvB.incarnation;
            req.on_decision = [&](const runner::PeerStopDecision& d) {
                require(d.accepted, tag + ": B stop not accepted");
                acc_p.set_value();
            };
            req.on_complete = [&](const runner::PeerStopOutcome& o) {
                if (complete_calls.fetch_add(1, std::memory_order_acq_rel) == 0)
                {
                    done_p.set_value(o);
                }
            };
            require(controls.request_peer_stop(std::move(req)).accepted_for_watch, tag + ": intake rejected");
            require(acc_f.wait_for(scaled_timeout(30s)) == std::future_status::ready, tag + ": accept timeout");

            if (!fault_after_final_sync)
            {
                write_trigger_file(sub / "a.die");
                wait_pid_gone(pidA.load(std::memory_order_acquire), 30s);
            }

            static_cast<void>(controls.time().apply(runner::Command::make("resume"), "stdin"));
            require(done_f.wait_for(scaled_timeout(20s)) == std::future_status::ready, tag + ": complete timeout");
            outB = done_f.get();
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(complete_calls.load(std::memory_order_acquire) == 1, tag + ": expected 1 completion");
        require(outB.completion == runner::PeerStopCompletion::HandedOver,
                tag + ": expected HandedOver for B, got " + outB.detail);
        require(!process_alive_posix(pidB.load(std::memory_order_acquire)), tag + ": frozen B PID still alive");
        wait_pid_gone(pidA.load(std::memory_order_acquire), 10s);
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1 && report.errors() >= 1,
                tag + ": expected A fault to fail the run:\n" + text);
        if (!fault_after_final_sync)
        {
            require(report.run && report.run->end.failed_participant == "A",
                    tag + ": expected failed_participant == A:\n" + text);
        }
        else
        {
            require(sync_triggered.load(std::memory_order_acquire), tag + ": AfterStopSync probe did not fire");
            require(report.run && report.run->participants[0].exit &&
                        report.run->participants[0].exit->code == 7,
                    tag + ": expected A exit code 7 recorded:\n" + text);
        }
    }

    // 4. When a detached child holds B's inherited stdout/stderr pipes (and SIL Kit sockets) open
    //    across natural stop_at:
    //    - If B is frozen or exits abruptly without SIL Kit Shutdown, B blocks SIL Kit's shutdown
    //      barrier and RunWatch fails the individual stop at op.force_deadline with reap_unconfirmed.
    //    - If B completes clean SIL Kit Shutdown before stop_at while its output pipes remain held,
    //      Controller genuinely reaches Shutdown before op.force_deadline, RunWatch hands the
    //      pending individual stop over to global run end, and end_children() still fails RunReport
    //      with reap_unconfirmed == true (no false pass).
    enum class HolderNatstopMode
    {
        ForcedFrozen,
        UncleanSelfExit,
        CleanShutdownHandover,
    };
    for (const HolderNatstopMode mode :
         {HolderNatstopMode::ForcedFrozen, HolderNatstopMode::UncleanSelfExit, HolderNatstopMode::CleanShutdownHandover})
    {
        const bool forced_mode = mode == HolderNatstopMode::ForcedFrozen;
        const bool handover_mode = mode == HolderNatstopMode::CleanShutdownHandover;
        const std::string tag = forced_mode     ? "detached_stdout_holder_forced_natstop"
                                : handover_mode ? "detached_stdout_holder_handover_natstop"
                                                : "detached_stdout_holder_self_exit_natstop";
        const fs::path sub = dir / tag;
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "step-ms 10\npid\nvariables\n";
        std::ofstream(sub / "B.behaviour")
            << "step-ms 50\npid\nvariables\n"
            << (handover_mode ? "detached-pipe-only-holder " : "detached-stdout-holder ")
            << process::shown_path(helper) << "\n"
            << (mode == HolderNatstopMode::UncleanSelfExit ? "exit-on-stop 0\n" : "");
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { stream.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { stream.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { stream.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), false);

        std::shared_ptr<control::Hub> hub;
        std::mutex hub_mu;
        std::condition_variable hub_cv;
        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.stop_at_ms = 80;
        asked.host.stop_timeout_ms = scaled_timeout(handover_mode ? 5000ms : 1000ms).count();

        std::atomic<int> complete_calls{0};
        std::atomic<long> pidA{0};
        std::atomic<long> pidB{0};
        std::atomic<long> holder_pid{0};
        struct HolderCleanup
        {
            std::atomic<long>& pid;
            ~HolderCleanup()
            {
                const long p = pid.exchange(0, std::memory_order_acq_rel);
                if (p > 0)
                {
                    static_cast<void>(::kill(static_cast<pid_t>(p), SIGKILL));
                    try
                    {
                        wait_pid_gone(p, 10s);
                    }
                    catch (...)
                    {
                    }
                }
            }
        } const holder_cleanup{holder_pid};

        runner::PeerStopOutcome outB;
        std::thread driver([&] {
            const std::size_t p0 =
                cap.wait_for({"\"event\":\"state\"", "\"phase\":\"running\"", "\"paused\":true,", "\"paused_at_ns\":0,"});
            std::shared_ptr<control::Hub> h;
            {
                std::unique_lock lock(hub_mu);
                require(hub_cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr; }),
                        tag + ": hub missing");
                h = hub;
            }
            require(h->wait_settled({"A", "B"}, SimTime{}, scaled_timeout(30s)), tag + ": not settled at 0ms");
            pidA.store(read_pid_file(sub / "A.pid"), std::memory_order_release);
            pidB.store(read_pid_file(sub / "B.pid"), std::memory_order_release);
            holder_pid.store(read_pid_file(sub / "B-stdout-holder.pid"), std::memory_order_release);
            const auto lvB = connected_peer_of(*h, "B");

            auto stp = runner::Command::make("step");
            stp.ms = 60;
            require(controls.time().apply(stp, "stdin").accepted, tag + ": step 60 refused");
            cap.wait_for({"\"event\":\"state\"", "\"paused\":true,", "\"paused_at_ns\":60000000,"}, p0 + 1);
            require(h->wait_settled({"A", "B"}, SimTime{} + 60ms, scaled_timeout(30s)), tag + ": not settled at 60ms");

            if (forced_mode)
            {
                freeze_process_group_posix(pidB.load(std::memory_order_acquire), tag + ": SIGSTOP B failed");
            }
            std::promise<void> acc_p;
            auto acc_f = acc_p.get_future();
            std::promise<runner::PeerStopOutcome> done_p;
            auto done_f = done_p.get_future();
            runner::PeerStopRequest req;
            req.participant = "B";
            req.connection_id = lvB.connection_id;
            req.incarnation = lvB.incarnation;
            req.on_decision = [&](const runner::PeerStopDecision& d) {
                require(d.accepted, tag + ": B stop not accepted");
                acc_p.set_value();
            };
            req.on_complete = [&](const runner::PeerStopOutcome& o) {
                if (complete_calls.fetch_add(1, std::memory_order_acq_rel) == 0)
                {
                    done_p.set_value(o);
                }
            };
            require(controls.request_peer_stop(std::move(req)).accepted_for_watch, tag + ": intake rejected");
            require(acc_f.wait_for(scaled_timeout(30s)) == std::future_status::ready, tag + ": accept timeout");

            if (!forced_mode)
            {
                // Wait for B to exit on stdin EOF (either std::_Exit(0) without SIL Kit Shutdown,
                // or clean SIL Kit Shutdown while holder keeps stdout/stderr open) before resume.
                wait_pid_gone(pidB.load(std::memory_order_acquire), 30s);
            }

            require(controls.time().apply(runner::Command::make("resume"), "stdin").accepted,
                    tag + ": resume refused");
            require(done_f.wait_for(scaled_timeout(20s)) == std::future_status::ready,
                    tag + ": complete timeout (deadlocked on open output streams)");
            outB = done_f.get();
            if (!handover_mode)
            {
                // RunWatch has already committed Failed + reap_unconfirmed at op.force_deadline
                // while holder kept B's pipes and SIL Kit sockets open. Release holder now so A
                // and Controller shut down cleanly without post-failure SIL Kit socket stalls.
                const long hp = holder_pid.exchange(0, std::memory_order_acq_rel);
                if (hp > 0)
                {
                    static_cast<void>(::kill(static_cast<pid_t>(hp), SIGKILL));
                    wait_pid_gone(hp, 10s);
                }
            }
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &stream;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        watching.before_start = [&](const std::shared_ptr<control::Hub>& h) {
            {
                const std::lock_guard lock(hub_mu);
                hub = h;
            }
            hub_cv.notify_all();
        };
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        driver.join();
        const std::string text = launch::format_run_text(report);
        require(complete_calls.load(std::memory_order_acquire) == 1, tag + ": expected 1 completion");
        if (handover_mode)
        {
            require(outB.completion == runner::PeerStopCompletion::HandedOver && !outB.forced &&
                        !outB.reap_unconfirmed,
                    tag + ": expected cooperative HandedOver without mid-run reap_unconfirmed, got " + outB.detail);
            require(outB.detail == "handed over to global run end",
                    tag + ": expected handed over detail, got: " + outB.detail);
            require(report.run && report.run->end.simulation == runner::SimulationEnd::ReachedStopAt,
                    tag + ": expected ReachedStopAt:\n" + text);
        }
        else
        {
            require(outB.completion == runner::PeerStopCompletion::Failed && outB.reap_unconfirmed,
                    tag + ": expected Failed with reap_unconfirmed, got " + outB.detail);
            const std::string expected_detail =
                forced_mode ? "output stream closure" : "output streams still open";
            require(outB.detail.find(expected_detail) != std::string::npos,
                    tag + ": expected detail containing '" + expected_detail + "', got: " + outB.detail);
        }
        require(!process_alive_posix(pidB.load(std::memory_order_acquire)), tag + ": B PID still alive");
        wait_pid_gone(pidA.load(std::memory_order_acquire), 10s);
        require(report.result() == launch::RunResult::Failed && report.exit_code() == 1 &&
                    report.errors() == 1 && report.warnings() == 0,
                tag + ": expected Failed (1) with 1 error and 0 warnings:\n" + text);
        require(report.run && report.run->participants[1].reap_unconfirmed,
                tag + ": expected participant B reap_unconfirmed == true:\n" + text);
    }
#endif
}

/// Deterministic CV-barrier regression test for the startup Phase::Waiting -> Phase::Running
/// synchronization boundary across:
///  - Subtest A (Gap 1 / CI failure): autonomous_batch_start=true, allow_scenarios=false,
///    start_paused=true, speed=max -> step(10ms) -> barrier inside RunStart::note_control()
///    -> wait_paused(30ms) stays blocked -> release barrier -> wait_paused() returns 10ms ->
///    immediate request_peer_stop completes Stopped.
///  - Subtest B (Gap 2 / run_until(0)): both allow_scenarios=false and allow_scenarios=true ->
///    run_until(0) -> barrier -> wait_paused(30ms) == nullopt & inspect_time() reports
///    !paused && !running -> release barrier -> wait_paused() returns 0ms -> immediate
///    request_peer_stop (and submit_dynamic_scenario when allow_scenarios=true) succeeds.
///  - Subtest C (Negative control): while holding == true, request_peer_stop is rejected
///    NotRunning without breaking initial hold.
void startup_phase_running_barrier_step_run_until_zero_and_hold(const fs::path& ecu, const fs::path&,
                                                                const fs::path& dir)
{
    struct HoldEndpoint final : launch::ControlEndpoint
    {
        std::mutex mu;
        std::condition_variable cv;
        std::shared_ptr<control::Hub> hub;
        bool closed = false;

        runner::ControlServerInfo start(std::shared_ptr<control::Hub> served) override
        {
            {
                const std::lock_guard lock(mu);
                hub = std::move(served);
            }
            cv.notify_all();
            return {"127.0.0.1:0", false, false};
        }
        void end() override
        {
            {
                const std::lock_guard lock(mu);
                closed = true;
            }
            cv.notify_all();
        }
        std::shared_ptr<control::Hub> wait_hub()
        {
            std::unique_lock lock(mu);
            require(cv.wait_for(lock, scaled_timeout(30s), [&] { return hub != nullptr || closed; }) && hub != nullptr,
                    "HoldEndpoint::start was not called");
            return hub;
        }
    };

    struct ControlLinkBarrierSink final : launch::RunEventSink
    {
        explicit ControlLinkBarrierSink(launch::RunEventSink& inner) : inner_(inner) {}

        void phase(runner::Phase p) override { inner_.phase(p); }
        void check(const launch::Checked& r) override { inner_.check(r); }
        void command(const runner::Command& c, std::string_view s) override { inner_.command(c, s); }
        void state(const runner::RunState& st) override
        {
            inner_.state(st);
            if (st.holding)
            {
                {
                    const std::lock_guard lock(mu_);
                    holding_seen_ = true;
                }
                cv_.notify_all();
            }
        }
        void enqueue_result(std::string members, bool seal) override { inner_.enqueue_result(std::move(members), seal); }
        bool wait_result(const std::function<bool()>& give_up, bool seal) override
        {
            return inner_.wait_result(give_up, seal);
        }
        void registry(const std::string& uri) override { inner_.registry(uri); }
        void control_server(const std::string& a, bool t, bool c) override { inner_.control_server(a, t, c); }
        void participant(const std::string& n, runner::ParticipantState s) override { inner_.participant(n, s); }
        void participant_not_started(const std::string& n, const std::string& m) override
        {
            inner_.participant_not_started(n, m);
        }
        void participant_failed(const std::string& n, std::string_view r, const std::string& m) override
        {
            inner_.participant_failed(n, r, m);
        }
        void participant_started(const std::string& n, long p, const std::vector<std::string>& c,
                                 const std::string& l) override
        {
            inner_.participant_started(n, p, c, l);
        }
        void participant_ended(const std::string& n, const process::ExitStatus& s) override
        {
            inner_.participant_ended(n, s);
        }
        void participant_manual(const std::string& n, const std::vector<std::string>& c, const std::string& w,
                                const std::string& cl,
                                const std::vector<std::pair<std::string, std::string>>& e) override
        {
            inner_.participant_manual(n, c, w, cl, e);
        }
        void control_link(const std::string& n, std::string_view s, std::optional<std::size_t> v,
                          std::optional<int> ver) override
        {
            inner_.control_link(n, s, v, ver);
            std::unique_lock lock(mu_);
            if (!barrier_triggered_)
            {
                barrier_triggered_ = true;
                cv_.notify_all();
                cv_.wait(lock, [&] { return barrier_released_; });
            }
        }
        void scenario_step(const scenario::ScenarioStepRun& s) override { inner_.scenario_step(s); }
        void dynamic_scenario_start(const runner::DynamicScenarioStart& s) override
        {
            inner_.dynamic_scenario_start(s);
        }
        void dynamic_scenario_step(std::uint64_t id, const scenario::ScenarioStepRun& s) override
        {
            inner_.dynamic_scenario_step(id, s);
        }
        void dynamic_scenario_result(std::uint64_t id, const scenario::ScenarioRun& r) override
        {
            inner_.dynamic_scenario_result(id, r);
            {
                const std::lock_guard lock(mu_);
                ++dynamic_results_;
            }
            cv_.notify_all();
        }
        void log(const std::string& src, const std::string& line) override { inner_.log(src, line); }
        void can_status(std::string_view s, const std::vector<std::string>& n) override { inner_.can_status(s, n); }
        void can_status_with_budget(std::string_view s, const std::vector<std::string>& n,
                                    std::optional<std::uint64_t> b) override
        {
            inner_.can_status_with_budget(s, n, b);
        }
        void can_batch(const std::vector<std::string>& n, std::span<const runner::CapturedCanFrame> f) override
        {
            inner_.can_batch(n, f);
        }
        void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>& q,
                         const std::vector<std::pair<std::string, std::uint64_t>>& u) override
        {
            inner_.can_dropped(q, u);
        }
        void outside(const std::string& n, std::uint64_t t, std::uint64_t f) override { inner_.outside(n, t, f); }
        void fault(const runner::FaultRun& f) override { inner_.fault(f); }
        void finding(const std::string& file, const config::Finding& f) override { inner_.finding(file, f); }
        void time(const runner::TimeEvent& t) override { inner_.time(t); }
        [[nodiscard]] std::size_t waiting_events() const override { return inner_.waiting_events(); }

        void wait_holding(const std::string& tag)
        {
            std::unique_lock lock(mu_);
            require(cv_.wait_for(lock, scaled_timeout(30s), [&] { return holding_seen_; }),
                    tag + ": never entered pre-start holding");
        }
        void wait_barrier_entered(const std::string& tag)
        {
            std::unique_lock lock(mu_);
            require(cv_.wait_for(lock, scaled_timeout(30s), [&] { return barrier_triggered_; }),
                    tag + ": control_link barrier was not entered");
        }
        void release_barrier()
        {
            {
                const std::lock_guard lock(mu_);
                barrier_released_ = true;
            }
            cv_.notify_all();
        }
        void wait_dynamic_result(const std::string& tag, std::size_t expected_count = 1)
        {
            std::unique_lock lock(mu_);
            require(cv_.wait_for(lock, scaled_timeout(30s), [&] { return dynamic_results_ >= expected_count; }),
                    tag + ": dynamic_scenario_result did not arrive");
        }

    private:
        launch::RunEventSink& inner_;
        std::mutex mu_;
        std::condition_variable cv_;
        bool holding_seen_ = false;
        bool barrier_triggered_ = false;
        bool barrier_released_ = false;
        std::size_t dynamic_results_ = 0;
    };

    const auto find_peer_info = [](const control::Hub& hub, const std::string& name, const std::string& tag) {
        for (const auto& pi : hub.peers())
        {
            if (pi.participant == name && pi.connected && pi.connection_id != 0)
            {
                return pi;
            }
        }
        throw std::runtime_error(tag + ": connected peer '" + name + "' not found in hub.peers()");
    };

    const auto stop_run = [](runner::RunControls& controls, runner::StopRequests& stops, const std::string& tag) {
        const runner::Command cmd = controls.time().apply(
            runner::Command::make("stop"), "control_server",
            [&] { stops.request(runner::stop_source::kStopCommand); });
        require(cmd.accepted, tag + ": stop command refused (" + cmd.reason + ": " + cmd.message + ")");
    };

    // Subtest A (Gap 1 / CI failure) + Subtest C (Negative control while holding == true).
    {
        const std::string tag = "subtest_a_gap1_step10_and_hold_negative_control";
        const fs::path sub = dir / tag;
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "step-ms 5\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "step-ms 10\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        ControlLinkBarrierSink sink(stream);
        HoldEndpoint endpoint;

        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { sink.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { sink.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { sink.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), /*scenario=*/false,
                                     /*allow_scenarios=*/false);
        controls.set_control_server(true);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.allow_scenarios = false;
        asked.intent.speed = std::optional<double>{}; // speed: max

        std::exception_ptr driver_err;
        std::thread driver([&] {
            bool stop_sent = false;
            struct Guard
            {
                ControlLinkBarrierSink& sink;
                runner::StopRequests& stops;
                runner::RunControls& controls;
                bool& stop_sent;
                ~Guard()
                {
                    sink.release_barrier();
                    if (!stop_sent)
                    {
                        stops.request(runner::stop_source::kStopCommand);
                        controls.publish();
                    }
                }
            } guard{sink, stops, controls, stop_sent};
            try
            {
                const auto hub = endpoint.wait_hub();
                sink.wait_holding(tag);

                // Subtest C (Negative control): while holding == true, request_peer_stop is
                // rejected NotRunning without breaking initial hold.
                const auto peerA_hold = find_peer_info(*hub, "A", tag);
                {
                    int dec_calls = 0;
                    int done_calls = 0;
                    runner::PeerStopRequest hold_req;
                    hold_req.participant = "A";
                    hold_req.connection_id = peerA_hold.connection_id;
                    hold_req.incarnation = peerA_hold.incarnation;
                    hold_req.on_decision = [&](const runner::PeerStopDecision& d) {
                        ++dec_calls;
                        require(!d.accepted && d.rejection == runner::PeerStopRejection::NotRunning,
                                tag + ": expected NotRunning decision while holding");
                    };
                    hold_req.on_complete = [&](const runner::PeerStopOutcome& o) {
                        ++done_calls;
                        require(o.completion == runner::PeerStopCompletion::Rejected,
                                tag + ": expected Rejected completion while holding");
                    };
                    const runner::PeerStopIntake intake = controls.request_peer_stop(std::move(hold_req));
                    require(!intake.accepted_for_watch && intake.rejection == runner::PeerStopRejection::NotRunning,
                            tag + ": expected NotRunning intake while holding");
                    require(dec_calls == 1 && done_calls == 1, tag + ": expected rejection callbacks once");
                }
                require(controls.state().holding, tag + ": initial hold broke after rejected request_peer_stop");
                TimeView hold_view;
                require(controls.time().inspect_time([&](const TimeView& v) { hold_view = v; }) ==
                            runner::TimeCommands::Stage::Attached,
                        tag + ": inspect_time not attached during hold");
                require(hold_view.holding && hold_view.paused && !hold_view.running,
                        tag + ": inspect_time changed during hold");
                require(controls.time().wait_paused(scaled_timeout(5s)) == std::optional(SimTime{}),
                        tag + ": wait_paused during hold did not return 0 ms");

                // Subtest A (Gap 1): step(10 ms) releases hold; while main thread is paused at
                // RunStart::note_control() before Phase::Running, wait_paused(30ms) MUST return nullopt.
                runner::Command stp = runner::Command::make("step");
                stp.ms = 10;
                require(controls.time().apply(stp, "control_server").accepted, tag + ": step(10ms) refused");
                sink.wait_barrier_entered(tag);

                const auto early = controls.time().wait_paused(30ms); // unscaled negative wait
                require(!early.has_value(),
                        tag + ": wait_paused returned early before Phase::Running at " +
                            std::to_string(early ? to_ns(*early) : -1) + " ns");

                sink.release_barrier();

                const auto settled = controls.time().wait_paused(scaled_timeout(10s));
                require(settled == std::optional(SimTime{} + 10ms),
                        tag + ": wait_paused after barrier did not return 10 ms");

                // Immediate request_peer_stop with no extra phase polling must succeed.
                const auto peerA = find_peer_info(*hub, "A", tag);
                std::optional<runner::PeerStopDecision> decision;
                const runner::PeerStopOutcome outcome =
                    stop_peer_and_wait(controls, "A", peerA.connection_id, peerA.incarnation, &decision);
                require(decision.has_value() && decision->accepted,
                        tag + ": immediate request_peer_stop after step(10ms) was rejected: " +
                            (decision ? decision->detail : std::string("no decision")));
                require(outcome.completion == runner::PeerStopCompletion::Stopped,
                        tag + ": expected Stopped completion, got " + outcome.detail);

                stop_run(controls, stops, tag);
                stop_sent = true;
            }
            catch (...)
            {
                driver_err = std::current_exception();
            }
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &sink;
        lent.control_endpoint = &endpoint;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        endpoint.end();
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                tag + ": expected Stopped (0):\n" + launch::format_run_text(report));
    }

    // Subtest B (Gap 2 / run_until(0)) for both allow_scenarios=false and allow_scenarios=true.
    for (const bool allow_scenarios : {false, true})
    {
        const std::string tag = allow_scenarios ? "subtest_b_gap2_run_until0_allow_scenarios_true"
                                                : "subtest_b_gap2_run_until0_allow_scenarios_false";
        const fs::path sub = dir / tag;
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "step-ms 5\nvariables\n";
        std::ofstream(sub / "B.behaviour") << "step-ms 10\nvariables\n";
        write_abc_sim_yaml(sub, ecu, {"A", "B"});

        EventCapture cap;
        launch::EventStreamOptions eopts;
        eopts.heartbeat = 0ms;
        launch::EventStream stream([&](std::string_view b) { return cap.write(b); }, {}, eopts);
        ControlLinkBarrierSink sink(stream);
        HoldEndpoint endpoint;

        runner::StopRequests stops;
        runner::RunControls::Observers cobs;
        cobs.on_command = [&](const runner::Command& c, std::string_view s) { sink.command(c, s); };
        cobs.on_phase = [&](runner::Phase p) { sink.phase(p); };
        cobs.on_state = [&](const runner::RunState& st) { sink.state(st); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(cobs), /*scenario=*/false,
                                     /*allow_scenarios=*/allow_scenarios);
        controls.set_control_server(true);

        launch::RunRequest asked = sim_of(sub);
        asked.intent.start_paused = true;
        asked.intent.allow_scenarios = allow_scenarios;
        asked.intent.speed = std::optional<double>{}; // speed: max

        std::exception_ptr driver_err;
        std::thread driver([&] {
            bool stop_sent = false;
            struct Guard
            {
                ControlLinkBarrierSink& sink;
                runner::StopRequests& stops;
                runner::RunControls& controls;
                bool& stop_sent;
                ~Guard()
                {
                    sink.release_barrier();
                    if (!stop_sent)
                    {
                        stops.request(runner::stop_source::kStopCommand);
                        controls.publish();
                    }
                }
            } guard{sink, stops, controls, stop_sent};
            try
            {
                const auto hub = endpoint.wait_hub();
                sink.wait_holding(tag);

                runner::Command ru = runner::Command::make("run_until");
                ru.at_ms = 0;
                require(controls.time().apply(ru, "control_server").accepted, tag + ": run_until(0) refused");
                sink.wait_barrier_entered(tag);

                // While held at the barrier before Phase::Running, wait_paused(30ms) MUST return
                // nullopt and inspect_time() MUST mask paused=false, running=false.
                const auto early = controls.time().wait_paused(30ms); // unscaled negative wait
                require(!early.has_value(),
                        tag + ": wait_paused returned early before Phase::Running at " +
                            std::to_string(early ? to_ns(*early) : -1) + " ns");
                TimeView mid_view;
                require(controls.time().inspect_time([&](const TimeView& v) { mid_view = v; }) ==
                            runner::TimeCommands::Stage::Attached,
                        tag + ": inspect_time not attached at barrier");
                require(!mid_view.holding && !mid_view.paused && !mid_view.running,
                        tag + ": inspect_time leaked paused=" + std::to_string(mid_view.paused) +
                            " running=" + std::to_string(mid_view.running) + " before Phase::Running");

                sink.release_barrier();

                const auto settled = controls.time().wait_paused(scaled_timeout(10s));
                require(settled == std::optional(SimTime{}),
                        tag + ": wait_paused after barrier did not return 0 ms");

                if (allow_scenarios)
                {
                    // Immediate submit_dynamic_scenario after wait_paused(0ms) must succeed.
                    runner::DynamicScenarioRequest dreq;
                    dreq.command_id = 1;
                    dreq.yaml =
                        "vehicle_sil_scenario: 2\n"
                        "name: barrier_dyn_check\n"
                        "steps:\n"
                        "  - at_ms: 10\n"
                        "    set: { A.level: 2 }\n";
                    const runner::Command sub_res = controls.submit_dynamic_scenario(dreq, "api");
                    require(sub_res.accepted,
                            tag + ": immediate submit_dynamic_scenario rejected: " + sub_res.reason + " " +
                                sub_res.message);

                    runner::Command stp = runner::Command::make("step");
                    stp.ms = 20;
                    require(controls.time().apply(stp, "control_server").accepted,
                            tag + ": step(20ms) for dynamic scenario refused");
                    sink.wait_dynamic_result(tag);
                    require(controls.time().wait_paused(scaled_timeout(10s)) == std::optional(SimTime{} + 20ms),
                            tag + ": wait_paused after dynamic scenario did not return 20 ms");
                }

                // Immediate request_peer_stop (directly after 0ms for allow_scenarios=false, and
                // after dynamic scenario completion for allow_scenarios=true) must succeed.
                const auto peerA = find_peer_info(*hub, "A", tag);
                std::optional<runner::PeerStopDecision> decision;
                const runner::PeerStopOutcome outcome =
                    stop_peer_and_wait(controls, "A", peerA.connection_id, peerA.incarnation, &decision);
                require(decision.has_value() && decision->accepted,
                        tag + ": immediate request_peer_stop was rejected: " +
                            (decision ? decision->detail : std::string("no decision")));
                require(outcome.completion == runner::PeerStopCompletion::Stopped,
                        tag + ": expected Stopped completion, got " + outcome.detail);

                stop_run(controls, stops, tag);
                stop_sent = true;
            }
            catch (...)
            {
                driver_err = std::current_exception();
            }
        });

        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &sink;
        lent.control_endpoint = &endpoint;
        runner::RunObservers watching;
        watching.write_line = [](std::string_view) {};
        const launch::RunReport report = launch::run_file(asked, watching, lent);
        endpoint.end();
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                tag + ": expected Stopped (0):\n" + launch::format_run_text(report));
    }
}

// Coordinated runs (autonomous_batch_start == false, via external registry) must preserve an
// already-confirmed required participant failure (process non-zero exit or SIL Kit Error) when an
// operator Stop arrives before the next RunWatch poll, while still letting a healthy coordinated
// run stop cleanly as Stopped.
void coordinated_prior_fault_preserved_before_operator_stop(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
    auto registry = SilKit::Vendor::Vector::CreateSilKitRegistry(
        SilKit::Config::ParticipantConfigurationFromString(std::string(default_registry_configuration())));
    const std::string listened = registry->StartListening("silkit://127.0.0.1:0");

    const auto run_fault_race = [&](const std::string& tag, const std::string& a_behaviour) {
        const fs::path sub = dir / tag;
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << a_behaviour;
        std::ofstream(sub / "B.behaviour") << "step-ms 10\n";
        std::ofstream(sub / "sim.yaml")
            << "vehicle_sil_simulation: 3\n"
               "networks: []\n"
               "participants:\n"
               "  - name: A\n"
               "    command: [" << yaml_quote(process::shown_path(ecu)) << "]\n"
               "  - name: B\n"
               "    command: [" << yaml_quote(process::shown_path(ecu)) << "]\n";

        std::mutex mu;
        std::condition_variable cv;
        bool entered_barrier = false;
        bool release_barrier = false;
        bool entered_running = false;
        bool run_done = false;

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false);
        runner::RunObservers watching;
        watching.write_line = [&](std::string_view line) {
            if (line == "[vehicle_sil_launch] simulation running")
            {
                std::unique_lock lock(mu);
                entered_running = true;
                entered_barrier = true;
                cv.notify_all();
                cv.wait(lock, [&] { return release_barrier; });
            }
        };

        std::string driver_error;
        std::jthread driver([&] {
            struct ReleaseOnExit
            {
                std::mutex& mu;
                std::condition_variable& cv;
                bool& release;
                runner::StopRequests& stops;
                runner::RunControls& controls;
                ~ReleaseOnExit()
                {
                    {
                        const std::lock_guard lock(mu);
                        release = true;
                    }
                    cv.notify_all();
                    stops.request(runner::stop_source::kControlStop);
                    controls.publish();
                }
            } const guard{mu, cv, release_barrier, stops, controls};
            try
            {
                {
                    std::unique_lock lock(mu);
                    require(cv.wait_for(lock, scaled_timeout(30s), [&] { return entered_barrier || run_done; }) &&
                                entered_barrier,
                            tag + ": never reached simulation running barrier");
                }
                // Wait until A has actually failed and left the simulation while the main thread
                // is held right before RunWatch::watch().
                const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
                bool a_left = false;
                while (!a_left && std::chrono::steady_clock::now() < deadline)
                {
                    const auto stage = controls.time().inspect_left_participant(
                        [&](const std::optional<LeftParticipant>& left) {
                            if (left && left->name == "A")
                            {
                                a_left = true;
                            }
                        });
                    if (stage == runner::TimeCommands::Stage::Detached)
                    {
                        break;
                    }
                    if (!a_left)
                    {
                        std::this_thread::sleep_for(5ms);
                    }
                }
                require(a_left, tag + ": required participant A did not leave before barrier release");
                // Send an operator Stop BEFORE releasing the barrier so both interrupt_pending()
                // and A's confirmed failure are already present when RunWatch::watch() begins.
                const auto stop_res = controls.time().apply(
                    runner::Command::make("stop"), "control_server",
                    [&] { stops.request(runner::stop_source::kControlStop); });
                require(stop_res.accepted, tag + ": operator stop was refused: " + stop_res.message);
                {
                    const std::lock_guard lock(mu);
                    release_barrier = true;
                }
                cv.notify_all();
            }
            catch (const std::exception& e)
            {
                driver_error = e.what();
            }
        });

        launch::RunRequest asked = sim_of(sub);
        asked.host.external_registry_uri = listened;
        launch::RunLent lent;
        lent.controls = &controls;
        runner::RunLimits limits;
        const launch::RunReport report = launch::run_file(asked, watching, lent, limits);
        {
            const std::lock_guard lock(mu);
            run_done = true;
            release_barrier = true;
        }
        cv.notify_all();
        driver.join();
        require(driver_error.empty(), tag + " driver failed: " + driver_error);
        require(entered_running, tag + ": simulation never reached running");
        require(report.run.has_value(), tag + ": missing run outcome");
        require(report.result() == launch::RunResult::Failed,
                tag + ": expected RunResult::Failed (prior fault preserved over Stop):\n" +
                    launch::format_run_text(report));
        require(report.run->end.simulation == runner::SimulationEnd::Aborted,
                tag + ": expected SimulationEnd::Aborted");
        require(report.run->end.failed_participant == "A",
                tag + ": expected failed_participant 'A', got '" + report.run->end.failed_participant + "'");
        const bool has_participant_failed =
            std::any_of(report.findings.begin(), report.findings.end(), [](const config::Finding& f) {
                return f.code == "participant-failed" && f.participant == "A";
            });
        require(has_participant_failed, tag + ": missing participant-failed finding for A");
    };

    // 1. Required participant exits non-zero before operator Stop arrives.
    run_fault_race("coordinated_exit_before_stop", "step-ms 10\nexit-at-ms 20 7\n");
    // 2. Required participant throws (SIL Kit Error) before operator Stop arrives.
    run_fault_race("coordinated_throw_before_stop", "step-ms 10\nthrow-at-ms 20\n");

    // 3. Positive contrast: healthy coordinated run stopped by operator Stop still ends Stopped.
    {
        const std::string tag = "coordinated_healthy_stop";
        const fs::path sub = dir / tag;
        fs::create_directories(sub);
        std::ofstream(sub / "A.behaviour") << "step-ms 10\n";
        std::ofstream(sub / "B.behaviour") << "step-ms 10\n";
        std::ofstream(sub / "sim.yaml")
            << "vehicle_sil_simulation: 3\n"
               "networks: []\n"
               "participants:\n"
               "  - name: A\n"
               "    command: [" << yaml_quote(process::shown_path(ecu)) << "]\n"
               "  - name: B\n"
               "    command: [" << yaml_quote(process::shown_path(ecu)) << "]\n";

        std::mutex mu;
        std::condition_variable cv;
        bool running = false;
        bool run_done = false;
        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false);
        runner::RunObservers watching;
        watching.write_line = [&](std::string_view line) {
            if (line == "[vehicle_sil_launch] simulation running")
            {
                const std::lock_guard lock(mu);
                running = true;
                cv.notify_all();
            }
        };

        std::string driver_error;
        std::jthread driver([&] {
            try
            {
                {
                    std::unique_lock lock(mu);
                    require(cv.wait_for(lock, scaled_timeout(30s), [&] { return running || run_done; }) && running,
                            tag + ": never reached simulation running");
                }
                const auto stop_res = controls.time().apply(
                    runner::Command::make("stop"), "control_server",
                    [&] { stops.request(runner::stop_source::kControlStop); });
                require(stop_res.accepted, tag + ": healthy operator stop refused: " + stop_res.message);
            }
            catch (const std::exception& e)
            {
                driver_error = e.what();
                stops.request(runner::stop_source::kControlStop);
                controls.publish();
            }
        });

        launch::RunRequest asked = sim_of(sub);
        asked.host.external_registry_uri = listened;
        launch::RunLent lent;
        lent.controls = &controls;
        runner::RunLimits limits;
        const launch::RunReport report = launch::run_file(asked, watching, lent, limits);
        {
            const std::lock_guard lock(mu);
            run_done = true;
        }
        cv.notify_all();
        driver.join();
        require(driver_error.empty(), tag + " driver failed: " + driver_error);
        require(report.run.has_value(), tag + ": missing run outcome");
        require(report.result() == launch::RunResult::Stopped && report.exit_code() == 0,
                tag + ": healthy coordinated stop expected Stopped(0):\n" + launch::format_run_text(report));
        require(report.run->end.simulation == runner::SimulationEnd::Interrupted,
                tag + ": expected SimulationEnd::Interrupted");
        require(report.run->end.failed_participant.empty(),
                tag + ": unexpected failed_participant '" + report.run->end.failed_participant + "'");
    }
}

} // namespace

static int run_case(int argc, char** argv)
{
    try
    {
        (void)vehicle_sil::test::timeout_scale_of_process();
        if (const auto warning = vehicle_sil::test::timeout_scale_warning())
        {
            std::printf("%s\n", warning->c_str());
        }
    }
    catch (const std::exception& e)
    {
        std::fprintf(stderr, "%s\n", e.what());
        return 1;
    }

    // Each part is a test of its own (they run side by side), in a directory of its own.
    using Part = std::function<void(const fs::path& ecu, const fs::path& helper, const fs::path& dir)>;
    const std::vector<std::pair<std::string, Part>> parts = {
        {"a_write_in_the_start_window_reaches_each_process_before_its_first_step",
         [](const fs::path& ecu, const fs::path&, const fs::path& dir) {
             for (int round = 1; round <= 5; ++round)
             {
                 one_run(ecu, dir, round);
                 std::printf("round %d ok\n", round);
                 std::fflush(stdout);
             }
         }},
        {"what_fails_before_the_start_aborts_the_simulation", [](const fs::path& ecu, const fs::path&, const fs::path& dir) { failing_start(ecu, dir); }},
        {"a_stop_while_what_is_done_before_the_start_fails_does_not_cut_the_end_short",
         [](const fs::path& ecu, const fs::path&, const fs::path& dir) { failing_start_with_a_stop(ecu, dir); }},
        {"a_hello_without_an_answer_and_what_is_no_message_are_reported", [](const fs::path& ecu, const fs::path&, const fs::path& dir) { hello_without_an_answer(ecu, dir); }},
        {"an_ecu_without_variables_is_waited_for", [](const fs::path& ecu, const fs::path&, const fs::path& dir) { an_ecu_without_variables_is_waited_for(ecu, dir); }},
        {"a_mapping_that_does_not_fit_is_reported_for_a_hello_after_the_look_in_the_window",
         [](const fs::path& ecu, const fs::path&, const fs::path& dir) { a_late_hello(ecu, dir, true); }},
        {"a_mapping_that_does_not_fit_is_reported_for_a_hello_after_the_start",
         [](const fs::path& ecu, const fs::path&, const fs::path& dir) { a_late_hello(ecu, dir, false); }},
        {"the_start_is_limited_before_and_after_the_hold_but_not_in_it", the_start_is_limited_before_and_after_the_hold_but_not_in_it},
        {"the_ecus_wait_as_long_as_the_run_stands_still", the_ecus_wait_as_long_as_the_run_stands_still},
        {"timeout_counts_the_hold", timeout_counts_the_hold},
        {"an_interrupt_ends_the_hold", an_interrupt_ends_the_hold},
        {"a_resume_before_the_window_means_no_hold", a_resume_before_the_window_means_no_hold},
        {"a_refused_scenario_does_not_hold",
         [](const fs::path& ecu, const fs::path&, const fs::path& dir) { a_refused_scenario_does_not_hold(ecu, dir); }},
        {"pre_start_hold_multi_ecu_release_stop_and_races", pre_start_hold_multi_ecu_release_stop_and_races},
        {"the_control_server_is_started_after_the_runs_files_and_before_the_registry",
         [](const fs::path& ecu, const fs::path&, const fs::path& dir) {
             the_control_server_is_started_after_the_runs_files_and_before_the_registry(ecu, dir);
         }},
        {"what_leaves_run_file_between_the_stages_ends_the_time_commands",
         [](const fs::path& ecu, const fs::path&, const fs::path& dir) {
             what_leaves_run_file_between_the_stages_ends_the_time_commands(ecu, dir);
         }},
        {"a_request_for_a_control_server_is_read_before_any_check",
         [](const fs::path&, const fs::path&, const fs::path& dir) { a_request_for_a_control_server_is_read_before_any_check(dir); }},
        {"pre_start_pause_in_start_window_and_allow_scenarios",
         [](const fs::path& ecu, const fs::path&, const fs::path& dir) {
             pre_start_pause_in_start_window_and_allow_scenarios(ecu, dir);
         }},
        {"external_step_invalidates_stdin_if_time_epoch_cas",
         [](const fs::path& ecu, const fs::path&, const fs::path& dir) {
             external_step_invalidates_stdin_if_time_epoch_cas(ecu, dir);
         }},
        {"conditional_step_future_pause_and_stop_refusal",
         [](const fs::path& ecu, const fs::path&, const fs::path& dir) {
             conditional_step_future_pause_and_stop_refusal(ecu, dir);
         }},
        {"run_watch_zero_ms_wake_and_live_can_before_state",
         [](const fs::path& ecu, const fs::path&, const fs::path& dir) {
             run_watch_zero_ms_wake_and_live_can_before_state(ecu, dir);
         }},
        {"individual_stop_batch_orders_and_zero_ecu_pause", individual_stop_batch_orders_and_zero_ecu_pause},
        {"individual_stop_freerun_can_zero_ecu_pause_and_hold", individual_stop_freerun_can_zero_ecu_pause_and_hold},
        {"individual_stop_preceding_faults_and_global_races", individual_stop_preceding_faults_and_global_races},
        {"individual_stop_unresponsive_forced_and_unconfirmed", individual_stop_unresponsive_forced_and_unconfirmed},
        {"individual_stop_signals_and_cooperative_exit_codes", individual_stop_signals_and_cooperative_exit_codes},
        {"individual_stop_handover_and_boundary_races", individual_stop_handover_and_boundary_races},
        {"individual_stop_natural_stop_reaps_frozen_peer", individual_stop_natural_stop_reaps_frozen_peer},
        {"individual_initial_start_standalone_and_registered_standby",
         launch::test_individual_start::individual_initial_start_standalone_and_registered_standby},
        {"individual_initial_start_unregistered_bus_revalidation_and_inputs",
         launch::test_individual_start::individual_initial_start_unregistered_bus_revalidation_and_inputs},
        {"individual_initial_start_pre_commit_exits_stop_and_zero_hold",
         launch::test_individual_start::individual_initial_start_pre_commit_exits_stop_and_zero_hold},
        {"individual_initial_start_post_running_optional_and_scenario_exits",
         launch::test_individual_start::individual_initial_start_post_running_optional_and_scenario_exits},
        {"individual_initial_start_stop_reaping_and_ordinary_stdin",
         launch::test_individual_start::individual_initial_start_stop_reaping_and_ordinary_stdin},
        {"startup_phase_running_barrier_step_run_until_zero_and_hold",
         startup_phase_running_barrier_step_run_until_zero_and_hold},
        {"coordinated_prior_fault_preserved_before_operator_stop",
         coordinated_prior_fault_preserved_before_operator_stop},
    };
    std::string names;
    for (const auto& [name, part] : parts)
    {
        names += (names.empty() ? "" : "|") + name;
    }
    if (argc != 5)
    {
        std::fprintf(stderr, "usage: %s <test ECU executable> <scratch directory> <process helper> <%s>\n",
                     argc > 0 ? argv[0] : "launch_control_test", names.c_str());
        return 2;
    }
    const auto it = std::find_if(parts.begin(), parts.end(), [&](const auto& p) { return p.first == argv[4]; });
    if (it == parts.end())
    {
        std::fprintf(stderr, "launch_control_test: no part %s (the parts: %s)\n", argv[4], names.c_str());
        return 2;
    }
    try
    {
        const fs::path ecu = process::path_from_utf8(argv[1]);
        const fs::path dir = process::path_from_utf8(argv[2]) / it->first;
        const fs::path helper = process::path_from_utf8(argv[3]);
        fs::remove_all(dir);
        fs::create_directories(dir);
        it->second(ecu, helper, dir);
        std::printf("%s ok\n", it->first.c_str());
        return 0;
    }
    catch (const std::exception& e)
    {
        std::fprintf(stderr, "FAIL: %s\n", e.what());
        return 1;
    }
}

int main(int argc, char** argv)
{
    vehicle_sil::test::FailureTrace capture("launch_control", argc > 1 ? argv[argc - 1] : "unknown");
    return capture.finish(run_case(argc, argv));
}
