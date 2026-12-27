// SPDX-License-Identifier: MIT
//
// The runtime tests of a run's controls (RunControls) with a SimulationController, a
// ParticipantRuntime, or a started control server.
// The pure tests without SIL Kit runtime are in tests/launch/test_run_controls_local.cpp;
// the controls by themselves are in tests/runner/test_run_controls.cpp.

#include "run_controls_fixture.hpp"
#include "test_harness.hpp"
#include "silkit_test_util.hpp"

#include "endpoints/run_control_server.hpp"
#include "time_commands_internal.hpp"

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"

#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/runner/run_controls.hpp"

#include <chrono>
#include <cstddef>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>

namespace {

using namespace std::chrono_literals;
using vehicle_sil::launch::RunLent;
using vehicle_sil::launch::RunRequest;
using vehicle_sil::launch::test::Told;
using vehicle_sil::launch::test::command;
using vehicle_sil::launch::test::request_of;
using vehicle_sil::runner::RunControls;
using vehicle_sil::runner::StopRequests;

} // namespace

TEST_CASE(the_state_says_what_is_taken_before_during_and_after_the_simulation)
{
    Told t;
    t.controls.publish();
    // Setting up: nothing stands still, the speed is not known, a step needs the controller.
    vehicle_sil::runner::RunState s = t.states.back();
    CHECK(!s.paused && !s.holding && !s.speed && !s.scenario);
    CHECK(s.pacing == vehicle_sil::runner::Pacing::NotPaced);
    CHECK(s.allowed.pause.ok && s.allowed.resume.ok && s.allowed.speed.ok && s.allowed.stop.ok && s.allowed.write.ok);
    CHECK(!s.allowed.step.ok && s.allowed.step.reason == "not-set-up");
    CHECK(!s.allowed.run_until.ok && s.allowed.run_until.reason == "not-set-up");
    CHECK(!s.allowed.step.message.empty());
    // The ranges are there whether the operation is taken or not.
    CHECK(s.allowed.step.range.has_value() && s.allowed.speed.range.has_value());
    CHECK(!s.allowed.pause.range && !s.allowed.pause.caution);
    // A speed command before the controller is the speed set.
    vehicle_sil::runner::Command speed = command("speed");
    speed.speed = 0.5;
    CHECK(t.controls.time().apply(speed, "stdin").accepted);
    CHECK(t.states.back().speed == std::optional<std::optional<double>>(std::optional<double>(0.5)));

    vehicle_sil::unit::InProcessRegistry registry;
    vehicle_sil::SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = vehicle_sil::TimeControlOptions{.step = std::chrono::milliseconds(10)};
    vehicle_sil::SimulationController controller(options);
    const std::size_t before = t.states.size();
    vehicle_sil::runner::detail::attach_controller(t.controls.time(), controller, 10, std::optional<double>(2.0));
    // Attached: one more state; a run_until is taken, a step only while paused.
    CHECK_EQ(t.states.size(), before + 1);
    s = t.states.back();
    CHECK(s.allowed.run_until.ok);
    CHECK(!s.allowed.step.ok && s.allowed.step.reason == "not-paused");
    CHECK(!s.paused);
    CHECK(t.controls.time().apply(command("pause"), "stdin").accepted);
    s = t.states.back();
    CHECK(!s.allowed.step.ok && s.allowed.step.reason == "not-paused");
    // As fast as possible: the speed is max (the inner empty), and there is nothing to keep up with.
    vehicle_sil::runner::Command max = command("speed");
    CHECK(t.controls.time().apply(max, "stdin").accepted);
    s = t.states.back();
    CHECK(s.speed.has_value() && !s.speed->has_value());
    t.controls.set_pacing(vehicle_sil::runner::Pacing::Late);
    t.controls.publish();
    CHECK(t.states.back().pacing == vehicle_sil::runner::Pacing::NotPaced);
    // The pacing counts only while the simulation runs and goes at a speed that is a number.
    speed.speed = 1.0;
    CHECK(t.controls.time().apply(speed, "stdin").accepted);
    CHECK(t.controls.time().apply(command("resume"), "stdin").accepted);
    s = t.states.back();
    CHECK(!s.paused);
    CHECK(s.pacing == vehicle_sil::runner::Pacing::NotPaced); // attached, but the simulation has not started
    t.controls.set_phase(vehicle_sil::runner::Phase::Running);
    CHECK(t.states.back().pacing == vehicle_sil::runner::Pacing::Late);
    // What the watch saw while there was nothing to keep up with says nothing: on time until
    // it sees otherwise.
    t.controls.set_pacing(vehicle_sil::runner::Pacing::NotPaced);
    t.controls.publish();
    CHECK(t.states.back().pacing == vehicle_sil::runner::Pacing::OnTime);
    t.controls.set_pacing(vehicle_sil::runner::Pacing::Late);
    t.controls.publish();
    CHECK(t.states.back().pacing == vehicle_sil::runner::Pacing::Late);
    CHECK(t.controls.time().apply(max, "stdin").accepted);
    CHECK(t.states.back().pacing == vehicle_sil::runner::Pacing::NotPaced);
    CHECK(t.controls.time().apply(speed, "stdin").accepted);
    // Over: one more state; the time commands are refused, a stop and a write are not, the speed
    // stays as it was, nothing stands still.
    const std::size_t attached = t.states.size();
    t.controls.time().detach();
    CHECK_EQ(t.states.size(), attached + 1);
    s = t.states.back();
    CHECK(!s.paused && !s.holding);
    CHECK(s.speed == std::optional<std::optional<double>>(std::optional<double>(1.0)));
    for (const auto* a : {&s.allowed.pause, &s.allowed.resume, &s.allowed.step, &s.allowed.speed, &s.allowed.run_until})
    {
        CHECK(!a->ok && a->reason == "not-running");
    }
    CHECK(s.allowed.stop.ok && s.allowed.write.ok);
    t.controls.time().detach();
    CHECK_EQ(t.states.size(), attached + 1);
}

TEST_CASE(ended_control_server_survives_controls_destruction_after_start_and_end)
{
    // Case 1: Started ControlEndpoint ended, then RunControls/StopRequests destroyed before endpoint.
    {
        auto stops = std::make_unique<StopRequests>();
        auto controls = std::make_unique<RunControls>(*stops);
        controls->set_control_server(true);
        controls->set_time_lock({});
        vehicle_sil::launch::ControlHost host;
        host.listen = "127.0.0.1:0";
        std::shared_ptr<vehicle_sil::launch::ControlEndpoint> endpoint;
        try
        {
            auto made = vehicle_sil::launch::detail::make_control_server_of_run(host, *controls);
            CHECK(made.findings.empty() && made.server != nullptr);
            endpoint = std::move(made.server);
        }
        catch (const std::invalid_argument& e)
        {
            CHECK(std::string(e.what()).find("this build has no control server") != std::string::npos);
            return;
        }
        auto hub = std::make_shared<vehicle_sil::control::Hub>();
        const auto info = endpoint->start(hub);
        CHECK(!info.address.empty());
        // Let SimulationMonitor's 50 ms polling loop run more than twice before ending.
        std::this_thread::sleep_for(120ms);
        endpoint->end();
        controls.reset();
        stops.reset();
        // Wait more than 2x SimulationMonitor's period after controls are gone: no thread may read them.
        std::this_thread::sleep_for(150ms);
        endpoint->end(); // idempotent even after controls are destroyed
        endpoint.reset();
    }
    // Case 2: Unstarted ControlEndpoint from run_file() (check failed before start()), RunControls destroyed before report.
    {
        vehicle_sil::launch::RunReport report;
        auto stops = std::make_unique<StopRequests>();
        auto controls = std::make_unique<RunControls>(*stops);
        controls->set_control_server(true);
        RunRequest asked = request_of("no-such-directory/sim.yaml");
        asked.host.control.emplace().listen = "127.0.0.1:0";
        RunLent lent;
        lent.controls = controls.get();
        report = vehicle_sil::launch::run_file(asked, {}, lent);
        CHECK(!report.run.has_value());
        CHECK(report.ended_control_server != nullptr);
        controls.reset();
        stops.reset();
        report.ended_control_server.reset();
    }
    // Case 3: end() clears set_on_detach({}) so detaching TimeCommands later does not touch a destroyed LaunchTimeControl.
    {
        vehicle_sil::unit::InProcessRegistry registry;
        vehicle_sil::SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"NeverJoins"};
        options.time_control = vehicle_sil::TimeControlOptions{.step = 10ms};
        vehicle_sil::SimulationController controller(options);

        auto stops = std::make_unique<StopRequests>();
        auto controls = std::make_unique<RunControls>(*stops);
        controls->set_control_server(true);
        controls->set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(controls->time(), controller, 10, std::nullopt);

        vehicle_sil::launch::ControlHost host;
        host.listen = "127.0.0.1:0";
        auto made = vehicle_sil::launch::detail::make_control_server_of_run(host, *controls);
        CHECK(made.findings.empty() && made.server != nullptr);
        auto hub = std::make_shared<vehicle_sil::control::Hub>();
        static_cast<void>(made.server->start(hub));
        made.server->end();
        made.server.reset();
        controls->time().detach();
    }
}

TEST_CASE(launch_time_control_reports_ended_only_after_detach)
{
    auto stops = std::make_unique<StopRequests>();
    auto controls = std::make_unique<RunControls>(*stops);
    controls->set_control_server(true);
    controls->set_time_lock({});
    vehicle_sil::launch::ControlHost host;
    host.listen = "127.0.0.1:0";
    std::shared_ptr<vehicle_sil::launch::ControlEndpoint> endpoint;
    try
    {
        auto made = vehicle_sil::launch::detail::make_control_server_of_run(host, *controls);
        CHECK(made.findings.empty() && made.server != nullptr);
        endpoint = std::move(made.server);
    }
    catch (const std::invalid_argument& e)
    {
        CHECK(std::string(e.what()).find("this build has no control server") != std::string::npos);
        return;
    }

    vehicle_sil::unit::InProcessRegistry registry;
    vehicle_sil::SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Member"};
    options.time_control = vehicle_sil::TimeControlOptions{.step = 10ms};
    vehicle_sil::SimulationController controller(options);
    auto peer = std::make_unique<vehicle_sil::ParticipantRuntime>(
        vehicle_sil::unit::coordinated_options("Member", registry.uri, vehicle_sil::VirtualTimeOptions{10ms, std::nullopt}));
    peer->set_step_handler([](vehicle_sil::SimTime, vehicle_sil::SimDuration) {});

    vehicle_sil::runner::detail::attach_controller(controls->time(), controller, 10, std::nullopt);
    vehicle_sil::unit::start_together(controller, {peer.get()}, vehicle_sil::test::scaled_timeout(30s));

    // Abort the controller while TimeCommands is still Attached: LaunchTimeControl::state().ended
    // must stay false until TimeCommands::detach() has recorded how the simulation ended.
    controller.abort();
    CHECK(controller.wait_until_finished(vehicle_sil::test::scaled_timeout(10s)).has_value());
    CHECK(!vehicle_sil::launch::detail::launch_time_ended_for_test(*endpoint));

    controls->time().detach("it was aborted because participant 'Member' failed");
    CHECK(vehicle_sil::launch::detail::launch_time_ended_for_test(*endpoint));

    endpoint->end();
    endpoint.reset();
    static_cast<void>(peer->wait_until_finished(vehicle_sil::test::scaled_timeout(10s)));
    peer.reset();
}
