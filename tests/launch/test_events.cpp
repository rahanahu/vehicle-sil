// SPDX-License-Identifier: MIT
//
// TimeCommands attached to a live SimulationController (with an in-process SIL Kit registry) and
// the event lines emitted for those commands, plus duplicate-key parser enforcement against an
// attached controller.
#include "event_sink_fixture.hpp"
#include "launch_test_util.hpp"
#include "silkit_test_util.hpp"
#include "time_commands_internal.hpp"

#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/ecu/describe.hpp"
#include "vehicle_sil/launch/command_input.hpp"
#include "vehicle_sil/launch/events.hpp"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::launch;
using namespace vehicle_sil::runner;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::check_text;
using vehicle_sil::launch::test::shape;
using vehicle_sil::launch::test::Sink;

TEST_CASE(time_commands_between_the_controller_and_the_start_take_effect_at_the_start)
{
    // The run has made its controller (attach()), the participants have not joined yet: a step
    // is accepted now (how far it goes is known) and waits in the gate for the start.
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    const auto command = [](const std::string& line) { return *parse_command(line); };
    TimeCommands commands(true);
    commands.set_time_lock({});
    CHECK(commands.apply(command(R"({"command":"speed","value":0.5})"), "stdin").accepted);
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::optional<double>(2.0));
    // The speed command before attach() wins over the configuration's speed; the run starts paused.
    TimeState s = controller.time_state();
    CHECK(s.speed == std::optional<double>(0.5));
    CHECK(s.pause_target == std::optional<SimTime>(SimTime{}));
    // Before the first step (neither holding nor actually paused): step is refused with not-paused
    // and leaves pause_target(0) untouched; explicit run_until works and rounds to whole steps.
    Command step = commands.apply(command(R"({"command":"step","ms":25})"), "stdin");
    CHECK(!step.accepted);
    CHECK(step.reason == "not-paused");
    CHECK(!step.at_ms.has_value());
    CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{}));
    Command until = commands.apply(command(R"({"command":"run_until","at_ms":25})"), "stdin");
    CHECK(until.accepted);
    CHECK(until.at_ms == std::optional<std::int64_t>(30));
    CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(30)));
    CHECK(commands.apply(command(R"({"command":"speed","value":"max"})"), "stdin").accepted);
    CHECK(!controller.time_state().speed);
    // Nothing ran: nothing is counted.
    s = controller.time_state();
    CHECK(s.paced_steps == 0 && s.running_for.count() == 0 && s.paused_for.count() == 0 && !s.paused);
    commands.detach();
    CHECK(!commands.apply(command(R"({"command":"resume"})"), "stdin").accepted);
}

TEST_CASE(an_accepted_step_says_where_it_ends_in_its_command_event)
{
    // The command event of a step has "at_ms": the virtual time at which the simulation stands
    // still after it, known when the step is accepted, and the gate is sent to that same time.
    // Steps are accepted only when actually paused (or in the initial hold) with no future pause target.
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Peer"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10), .start_paused = true};
    SimulationController controller(options);
    ParticipantRuntime peer(
        vehicle_sil::unit::coordinated_options("Peer", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
    peer.set_step_handler([](SimTime, SimDuration) {});
    const auto command = [](const std::string& line) { return *parse_command(line); };
    const auto at = [](std::int64_t ms) { return std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(ms)); };
    Sink sink;
    EventStream& events = sink.start();
    TimeCommands commands(true, [&events](const Command& c, std::string_view source) { events.command(c, source); });
    commands.set_time_lock({});
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    // Attached before start (not holding, not actually paused): step is refused (not-paused), no "at_ms".
    Command step = commands.apply(command(R"({"command":"step","ms":10,"id":1})"), "stdin");
    CHECK(!step.accepted && !step.at_ms && step.reason == "not-paused");
    vehicle_sil::unit::start_together(controller, {&peer}, vehicle_sil::test::scaled_timeout(30s));
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == at(0));
    // Actually paused at 0 ms: step rounds to 20 ms and reports at_ms=20.
    step = commands.apply(command(R"({"command":"step","ms":15,"id":2})"), "stdin");
    CHECK(step.accepted && step.ms == std::optional<std::int64_t>(20) && step.at_ms == std::optional<std::int64_t>(20));
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == at(20));
    // Paused at 20 ms: control_server step by 30 ms reports at_ms=50.
    step = commands.apply(command(R"({"command":"step","ms":30,"id":3})"), "control_server");
    CHECK(step.accepted && step.at_ms == std::optional<std::int64_t>(50));
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == at(50));
    // After run_until arrives at 200 ms: step by 10 ms reports at_ms=210.
    CHECK(commands.apply(command(R"({"command":"run_until","at_ms":195})"), "stdin").at_ms == std::optional<std::int64_t>(200));
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == at(200));
    step = commands.apply(command(R"({"command":"step","ms":10})"), "stdin");
    CHECK(step.accepted && step.at_ms == std::optional<std::int64_t>(210));
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == at(210));
    // A resume ends the pause: the next step is refused and has no "at_ms".
    CHECK(commands.apply(command(R"({"command":"resume"})"), "stdin").accepted);
    CHECK(!commands.apply(command(R"({"command":"step","ms":10})"), "stdin").at_ms);
    commands.detach();
    controller.stop("test done");
    peer.stop("test done");
    CHECK(events.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    const std::string refused = R"x(,"accepted":false,"message":"step works while the simulation is paused: pause it first","reason":"not-paused")x";
    check_text(shape(sink.lines()), R"(command "command":"step","source":"stdin")" + refused + R"(,"id":1,"time_epoch":0}
command "command":"step","source":"stdin","accepted":true,"message":null,"reason":null,"ms":20,"at_ms":20,"id":2,"time_epoch":1}
command "command":"step","source":"control_server","accepted":true,"message":null,"reason":null,"ms":30,"at_ms":50,"id":3,"time_epoch":2}
command "command":"run_until","source":"stdin","accepted":true,"message":null,"reason":null,"at_ms":200,"id":null,"time_epoch":3}
command "command":"step","source":"stdin","accepted":true,"message":null,"reason":null,"ms":10,"at_ms":210,"id":null,"time_epoch":4}
command "command":"resume","source":"stdin","accepted":true,"message":null,"reason":null,"id":null,"time_epoch":5}
command "command":"step","source":"stdin")" + refused + R"(,"id":null,"time_epoch":5}
)");
}

TEST_CASE(a_step_after_a_pause_counts_from_the_pause_and_not_from_the_run_until_it_ended)
{
    // A run_until is in progress, a pause is accepted before the simulation has actually paused:
    // the pause clears the run_until target, and a step before the simulation actually pauses is
    // refused with not-paused (leaving target cleared and pause_next intact).
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    const auto command = [](const std::string& line) { return *parse_command(line); };
    const auto target = [&controller] { return controller.time_state().pause_target; };
    const auto at = [](std::int64_t ms) { return std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(ms)); };
    TimeCommands commands(false);
    commands.set_time_lock({});
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    CHECK(commands.apply(command(R"({"command":"run_until","at_ms":100000})"), "stdin").accepted);
    CHECK(target() == at(100000));
    CHECK(commands.apply(command(R"({"command":"pause"})"), "stdin").accepted);
    CHECK(!controller.time_state().paused);
    CHECK(!target());
    Command step = commands.apply(command(R"({"command":"step","ms":10})"), "stdin");
    CHECK(!step.accepted && step.reason == "not-paused" && !step.at_ms.has_value());
    CHECK(!target());
    CHECK(controller.time_state().pause_next);
    commands.detach();
}

TEST_CASE(a_step_after_a_pause_counts_from_where_the_simulation_stands_and_not_from_a_pause_time_ahead)
{
    // A simulation that runs (the controller and one participant) and stands still at 50 ms. A pause with a
    // time ahead leaves it standing there; a pause gives that time up; the step then counts from
    // 50 ms (not from 0, and not from the time ahead), and the simulation arrives where it said.
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Peer"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10), .start_paused = true};
    SimulationController controller(options);
    ParticipantRuntime peer(vehicle_sil::unit::coordinated_options("Peer", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
    peer.set_step_handler([](SimTime, SimDuration) {});
    const auto command = [](const std::string& line) { return *parse_command(line); };
    const auto at = [](std::int64_t ms) { return std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(ms)); };
    TimeCommands commands(true);
    commands.set_time_lock({});
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    vehicle_sil::unit::start_together(controller, {&peer}, vehicle_sil::test::scaled_timeout(30s));
    CHECK(commands.apply(command(R"({"command":"run_until","at_ms":50})"), "stdin").accepted);
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == at(50));
    Command ahead;
    ahead.name = "pause";
    ahead.accepted = true; // as the control server hands it over
    ahead.at_ms = 100000;
    CHECK(commands.apply(ahead, "control_server").accepted);
    CHECK(controller.time_state().paused);
    CHECK(controller.time_state().pause_target == at(100000));
    CHECK(commands.apply(command(R"({"command":"pause"})"), "stdin").accepted);
    CHECK(!controller.time_state().pause_target);
    const Command step = commands.apply(command(R"({"command":"step","ms":10})"), "stdin");
    CHECK(step.accepted && step.at_ms == std::optional<std::int64_t>(60));
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == at(60));
    commands.detach();
    controller.stop("test done");
    peer.stop("test done");
}

TEST_CASE(time_commands_from_another_thread_never_reach_a_controller_that_is_gone)
{
    // The thread that reads the commands applies them while the run attaches its controller,
    // detaches it and destroys it (under ThreadSanitizer and AddressSanitizer this is the test).
    const auto command = [](const std::string& line) { return *parse_command(line); };
    const std::vector<Command> lines{command(R"({"command":"pause"})"), command(R"({"command":"step","ms":10})"),
                                     command(R"({"command":"speed","value":2})"), command(R"({"command":"resume"})"),
                                     command(R"({"command":"speed","value":"max"})")};
    for (int round = 0; round < 3; ++round)
    {
        vehicle_sil::unit::InProcessRegistry registry;
        TimeCommands commands(round % 2 == 0);
        commands.set_time_lock({});
        std::atomic<bool> done{false};
        std::atomic<int> refused_after_detach{0};
        std::atomic<bool> detached{false};
        std::mutex sync_mutex;
        std::condition_variable sync_cv;
        std::atomic<int> calls{0};
        std::atomic<int> notify_at{0};
        const auto wait_calls = [&](int n) {
            const int target = calls.load(std::memory_order_acquire) + n;
            std::unique_lock lock(sync_mutex);
            notify_at.store(target, std::memory_order_release);
            CHECK(sync_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s), [&] {
                return calls.load(std::memory_order_acquire) >= target;
            }));
        };
        std::jthread reader([&](const std::stop_token& stop) {
            std::size_t i = 0;
            while (!stop.stop_requested() && !done.load())
            {
                const bool after = detached.load();
                const Command out = commands.apply(lines[i++ % lines.size()], "stdin");
                const int c = calls.fetch_add(1, std::memory_order_acq_rel) + 1;
                if (const int target = notify_at.load(std::memory_order_acquire); target > 0 && c >= target)
                {
                    const std::lock_guard lock(sync_mutex);
                    notify_at.store(0, std::memory_order_relaxed);
                    sync_cv.notify_all();
                }
                if (after && !out.accepted)
                {
                    ++refused_after_detach;
                }
                else if (after)
                {
                    refused_after_detach = -1000000; // accepted after the end
                }
            }
        });
        {
            SimulationControllerOptions options;
            options.registry_uri = registry.uri;
            options.required_participants = {"NeverJoins"};
            options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
            SimulationController controller(options);
            struct DetachController
            {
                TimeCommands& commands;
                ~DetachController() { commands.detach(); }
            } const detach_controller{commands};
            wait_calls(20);
            vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
            wait_calls(20);
            commands.detach();
            detached = true;
        } // the controller goes while the reader still applies commands
        wait_calls(20);
        done = true;
        reader.join();
        CHECK(refused_after_detach.load() > 0);
    }
}

TEST_CASE(time_commands_of_a_control_server_run_until_and_pause_at_a_time_and_are_checked)
{
    // What a control server sends (run_until, pause with at_ms, numbers that no line of standard
    // input could carry) goes the same way, with the same event.
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    Sink sink;
    EventStream& e = sink.start(Sink::quiet());
    TimeCommands commands(false, [&e](const Command& command, std::string_view source) { e.command(command, source); });
    commands.set_time_lock({});
    const auto command = [](const char* name) {
        Command c;
        c.name = name;
        c.accepted = true;
        return c;
    };
    Command until = command("run_until");
    until.at_ms = 25;
    CHECK(!commands.apply(until, "control_server").accepted); // no controller yet
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    until = commands.apply(until, "control_server");
    CHECK(until.accepted && until.at_ms == std::optional<std::int64_t>(30));
    CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(30)));
    // Not yet actually paused (run_until is in progress before start): step is refused with not-paused,
    // leaving pause_target(30 ms) and time_epoch untouched.
    Command step = command("step");
    step.ms = 1;
    const Command step_refused = commands.apply(step, "control_server");
    CHECK(!step_refused.accepted && step_refused.reason == "not-paused");
    CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(30)));
    Command at = command("pause");
    at.at_ms = 101;
    CHECK(commands.apply(at, "control_server").at_ms == std::optional<std::int64_t>(110));
    CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(110)));
    Command speed = command("speed");
    speed.speed = 0.0;
    check_text(commands.apply(speed, "control_server").message,
               "the speed must be from 0.000001 to 1000000 simulation seconds per wall-clock second, or max");
    step.ms = 0;
    check_text(commands.apply(step, "control_server").message, "step needs a time from 1 to 1000000000000 ms");
    at.at_ms = -1;
    check_text(commands.apply(at, "control_server").message, "pause at a time needs a time from 0 to 1000000000000 ms");
    commands.detach();
    CHECK(e.wait_written(vehicle_sil::test::scaled_timeout(10s)));
    check_text(shape(sink.lines()),
               R"(command "command":"run_until","source":"control_server","accepted":false,"message":"the simulation has not been set up yet: run_until at a time works once the participants have been started","reason":"not-set-up","id":null,"time_epoch":0}
command "command":"run_until","source":"control_server","accepted":true,"message":null,"reason":null,"at_ms":30,"id":null,"time_epoch":1}
command "command":"step","source":"control_server","accepted":false,"message":"step works while the simulation is paused: pause it first","reason":"not-paused","id":null,"time_epoch":1}
command "command":"pause","source":"control_server","accepted":true,"message":null,"reason":null,"at_ms":110,"id":null,"time_epoch":2}
command "command":"speed","source":"control_server","accepted":false,"message":"the speed must be from 0.000001 to 1000000 simulation seconds per wall-clock second, or max","reason":"out-of-range","id":null,"time_epoch":2}
command "command":"step","source":"control_server","accepted":false,"message":"step needs a time from 1 to 1000000000000 ms","reason":"out-of-range","id":null,"time_epoch":2}
command "command":"pause","source":"control_server","accepted":false,"message":"pause at a time needs a time from 0 to 1000000000000 ms","reason":"out-of-range","id":null,"time_epoch":2}
)");
}

TEST_CASE(time_commands_note_the_first_that_changed_how_the_time_goes)
{
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    const auto command = [](const std::string& line) { return *parse_command(line); };
    // Starting paused, a resume, a speed of 1, a stop and a refused command change nothing.
    {
        TimeCommands stopped(true);
        stopped.set_time_lock({});
        CHECK(stopped.apply(command(R"({"command":"stop"})"), "stdin").accepted);
        CHECK(!stopped.first_time_change());
    }
    TimeCommands commands(true);
    commands.set_time_lock({});
    CHECK(commands.apply(command(R"({"command":"resume"})"), "stdin").accepted);
    CHECK(commands.apply(command(R"({"command":"speed","value":1})"), "stdin").accepted);
    CHECK(!commands.apply(command(R"({"command":"step","ms":10})"), "stdin").accepted);
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    CHECK(!commands.apply(command(R"({"command":"step","ms":10})"), "stdin").accepted); // not paused
    CHECK(!commands.first_time_change());
    // The first that does is kept, with where it was to stand still.
    Command at;
    at.name = "pause";
    at.accepted = true;
    at.at_ms = 25;
    CHECK(commands.apply(at, "control_server").accepted);
    CHECK(commands.apply(command(R"({"command":"speed","value":2})"), "stdin").accepted);
    commands.detach();
    const std::optional<TimeChange> first = commands.first_time_change();
    CHECK(first && first->command == "pause" && first->source == "control_server" && first->sim_ms == 0);
    CHECK(first->at_ms == std::optional<std::int64_t>(30) && !first->ms && !first->speed);
    // A step (while in the initial hold), with how far it goes in whole steps and where it was to stand after it.
    TimeCommands stepped(true);
    stepped.set_time_lock({});
    vehicle_sil::runner::detail::attach_controller(stepped, controller, 10, std::nullopt);
    std::atomic<bool> holding{false};
    std::jthread hold_thread([&] {
        static_cast<void>(stepped.hold_before_start([] { return false; }, std::chrono::milliseconds(5),
                                                    [&] { holding.store(true, std::memory_order_release); }));
    });
    struct DetachStepped
    {
        TimeCommands& commands;
        ~DetachStepped() { commands.detach(); }
    } const detach_stepped{stepped};
    while (!holding.load(std::memory_order_acquire))
    {
        std::this_thread::yield();
    }
    CHECK(stepped.apply(command(R"({"command":"step","ms":25})"), "stdin").accepted);
    hold_thread.join();
    stepped.detach();
    const std::optional<TimeChange> step = stepped.first_time_change();
    CHECK(step && step->command == "step" && step->ms == std::optional<std::int64_t>(30) &&
          step->at_ms == std::optional<std::int64_t>(30));
    // A speed before the controller: max, and any other than 1.
    TimeCommands fastest(false);
    fastest.set_time_lock({});
    CHECK(fastest.apply(command(R"({"command":"speed","value":"max"})"), "stdin").accepted);
    const std::optional<TimeChange> max = fastest.first_time_change();
    CHECK(max && max->command == "speed" && !max->speed && max->sim_ms == 0 && max->source == "stdin");
    TimeCommands slower(false);
    slower.set_time_lock({});
    CHECK(slower.apply(command(R"({"command":"speed","value":0.5})"), "stdin").accepted);
    CHECK(slower.first_time_change() && slower.first_time_change()->speed == std::optional<double>(0.5));
}

TEST_CASE(the_hold_before_the_start_ends_with_resume_step_or_run_until_a_give_up_or_the_detach)
{
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    const auto command = [](const std::string& line) { return *parse_command(line); };
    using Hold = TimeCommands::Hold;
    for (const char* release : {R"({"command":"resume"})", R"({"command":"step","ms":10})", "run_until", "pause_at"})
    {
        TimeCommands commands(true);
        commands.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
        std::atomic<int> result{-1};
        std::atomic<int> began{0};
        std::jthread window([&] {
            result = static_cast<int>(commands.hold_before_start([] { return false; }, std::chrono::milliseconds(5), [&] { ++began; }));
        });
        struct DetachWindow
        {
            TimeCommands& commands;
            ~DetachWindow() { commands.detach(); }
        } const detach_window{commands};
        // In the hold: it stands still at 0, and neither a pause nor a speed lets it go.
        CHECK(commands.wait_paused(std::chrono::seconds(10)) == std::optional<SimTime>(SimTime{}));
        TimeView view;
        CHECK(commands.inspect_time([&view](const TimeView& current) { view = current; }) == TimeCommands::Stage::Attached);
        CHECK(view.available && view.paused && !view.running && !view.ended && view.now == SimTime{});
        bool held = false;
        commands.look([&held](const TimeFacts& facts) { held = facts.holding; });
        CHECK(held);
        std::vector<std::pair<std::string, std::string>> participants;
        CHECK(commands.inspect_participants([&participants](const std::vector<std::pair<std::string, std::string>>& current) {
                  participants = current;
              }) == TimeCommands::Stage::Attached);
        CHECK(participants.size() == 1 && participants[0].first == "NeverJoins");
        bool saw_left_callback = false;
        std::optional<LeftParticipant> left;
        CHECK(commands.inspect_left_participant([&](const std::optional<LeftParticipant>& current) {
                  saw_left_callback = true;
                  left = current;
              }) == TimeCommands::Stage::Attached);
        CHECK(saw_left_callback && !left.has_value());
        CHECK(commands.apply(command(R"({"command":"pause"})"), "stdin").accepted);
        CHECK(commands.apply(command(R"({"command":"speed","value":2})"), "stdin").accepted);
        std::this_thread::sleep_for(std::chrono::milliseconds(30));
        CHECK(result.load() == -1);
        Command go;
        if (std::string(release) == "run_until" || std::string(release) == "pause_at")
        {
            go.name = std::string(release) == "run_until" ? "run_until" : "pause";
            go.accepted = true;
            go.at_ms = 50;
        }
        else
        {
            go = command(release);
        }
        CHECK(commands.apply(go, "control_server").accepted);
        window.join();
        CHECK(result.load() == static_cast<int>(Hold::Released));
        CHECK(began.load() == 1);
        commands.detach();
    }
    // A give-up ends it, and so does the end of the run.
    TimeCommands commands(true);
    commands.set_time_lock({});
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    std::atomic<bool> give_up{false};
    std::atomic<int> result{-1};
    std::jthread window([&] { result = static_cast<int>(commands.hold_before_start([&] { return give_up.load(); }, std::chrono::milliseconds(5))); });
    give_up = true;
    window.join();
    CHECK(result.load() == static_cast<int>(Hold::GaveUp));
    bool held = true;
    commands.look([&held](const TimeFacts& facts) { held = facts.holding; });
    CHECK(!held); // not left holding
    TimeView after_hold;
    CHECK(commands.inspect_time([&after_hold](const TimeView& current) { after_hold = current; }) ==
          TimeCommands::Stage::Attached);
    CHECK(after_hold.available && !after_hold.paused && !after_hold.ended);
    std::promise<void> again_holding;
    auto again_holding_future = again_holding.get_future();
    std::jthread again([&] {
        result = static_cast<int>(commands.hold_before_start([] { return false; }, std::chrono::milliseconds(5),
                                                             [&] { again_holding.set_value(); }));
    });
    int detached = 0;
    ControllerSnapshot detached_snapshot;
    struct DetachAgain
    {
        TimeCommands& commands;
        ~DetachAgain() { commands.detach(); }
    } const detach_again{commands};
    CHECK(again_holding_future.wait_for(vehicle_sil::test::scaled_timeout(std::chrono::seconds(10))) ==
          std::future_status::ready);
    commands.set_on_detach([&](const ControllerSnapshot& snapshot) {
        ++detached;
        detached_snapshot = snapshot;
    });
    commands.detach();
    again.join();
    CHECK(result.load() == static_cast<int>(Hold::GaveUp));
    commands.detach();
    CHECK(detached == 1); // the last look, once, while the controller is there
    CHECK(detached_snapshot.time.available && detached_snapshot.time.ended && !detached_snapshot.time.paused &&
          !detached_snapshot.time.running && !detached_snapshot.time.pause_target.has_value());
    CHECK(detached_snapshot.participants.size() == 1 && detached_snapshot.participants[0].first == "NeverJoins");
    CHECK(!detached_snapshot.left_participant.has_value());
    CHECK(!commands.wait_paused(std::chrono::seconds(10)));
    CHECK(commands.inspect_time([](const TimeView&) {}) == TimeCommands::Stage::Detached);
    CHECK(commands.inspect_participants([](const std::vector<std::pair<std::string, std::string>>&) {}) ==
          TimeCommands::Stage::Detached);
    CHECK(commands.inspect_left_participant([](const std::optional<LeftParticipant>&) {}) ==
          TimeCommands::Stage::Detached);
    CHECK(commands.hold_before_start([] { return false; }, std::chrono::milliseconds(5)) == Hold::GaveUp);
    // A stop of a control server is refused once the run is over (its result stays).
    Command stop;
    stop.name = "stop";
    stop.accepted = true;
    CHECK(!commands.apply(stop, "control_server").accepted);
}

TEST_CASE(wait_paused_waits_for_detach_after_controller_abort_and_respects_timeout)
{
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Member"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    auto peer = std::make_unique<ParticipantRuntime>(
        vehicle_sil::unit::coordinated_options("Member", registry.uri, VirtualTimeOptions{std::chrono::milliseconds(10), std::nullopt}));
    peer->set_step_handler([](SimTime, SimDuration) {});

    TimeCommands commands(false);
    commands.set_time_lock({});
    vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
    vehicle_sil::unit::start_together(controller, {peer.get()}, std::chrono::seconds(30));

    std::atomic<bool> waiter_done{false};
    std::optional<SimTime> waiter_result;
    std::optional<Decision> waiter_refusal;
    std::jthread waiter([&] {
        waiter_result = commands.wait_paused(std::chrono::seconds(10));
        waiter_refusal = commands.ended_refusal("wait_paused");
        waiter_done.store(true);
    });
    struct DetachWaiter
    {
        TimeCommands& commands;
        ~DetachWaiter() { commands.detach("cleanup"); }
    } const detach_waiter{commands};
    // Abort the controller BEFORE detach(): wait_paused() must not wake early without ended_refusal().
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
    controller.abort();
    std::this_thread::sleep_for(std::chrono::milliseconds(40));
    CHECK(!waiter_done.load());
    // A short wait_paused() without detach() still respects its timeout (never deadlocks).
    CHECK(!commands.wait_paused(std::chrono::milliseconds(20)).has_value());
    CHECK(!commands.ended_refusal("wait_paused").has_value());

    const std::string cause = "it was aborted because participant 'Bms' failed: its process exited with code 1";
    commands.detach(cause);
    waiter.join();
    CHECK(waiter_done.load());
    CHECK(!waiter_result.has_value());
    CHECK(waiter_refusal.has_value());
    if (waiter_refusal)
    {
        CHECK(!waiter_refusal->ok);
        CHECK(waiter_refusal->reason == "not-running");
        CHECK(waiter_refusal->message ==
              "the simulation is not running: " + cause + "; wait_paused works from the start of the run until the simulation ends");
    }
    static_cast<void>(peer->wait_until_finished(vehicle_sil::test::scaled_timeout(std::chrono::seconds(10))));
    peer.reset();
}

TEST_CASE(the_commands_before_the_window_decide_whether_the_run_holds)
{
    // Started paused, the run holds only if, when the window opens, it is to stand still at 0:
    // a resume, step or run_until (or pause at a later time) before it lets it go on without a
    // hold; a pause after them asks for the hold again. The same for every source.
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"NeverJoins"};
    options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
    SimulationController controller(options);
    const auto command = [](const std::string& line) { return *parse_command(line); };
    using Hold = TimeCommands::Hold;
    const auto hold = [](TimeCommands& commands) {
        // Gives up at once if it holds (the window would wait for a command).
        return commands.hold_before_start([] { return true; }, std::chrono::milliseconds(1));
    };
    {
        // A resume before attach() and one after it.
        TimeCommands before(true);
        before.set_time_lock({});
        CHECK(before.apply(command(R"({"command":"resume"})"), "control_server").accepted);
        vehicle_sil::runner::detail::attach_controller(before, controller, 10, std::nullopt);
        CHECK(hold(before) == Hold::None);
        CHECK(!controller.time_state().pause_target); // it goes on from 0
        before.detach();
        TimeCommands after(true);
        after.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(after, controller, 10, std::nullopt);
        CHECK(after.apply(command(R"({"command":"resume"})"), "stdin").accepted);
        CHECK(hold(after) == Hold::None);
        after.detach();
    }
    {
        // A step before the hold begins is refused (not yet holding or paused), so the run still holds;
        // an explicit run_until before the window goes on (stands still at 20), without a hold.
        TimeCommands commands(true);
        commands.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
        const Command early_step = commands.apply(command(R"({"command":"step","ms":15})"), "stdin");
        CHECK(!early_step.accepted && early_step.reason == "not-paused");
        CHECK(hold(commands) == Hold::GaveUp);
        CHECK(commands.apply(command(R"({"command":"run_until","at_ms":15})"), "stdin").accepted);
        CHECK(hold(commands) == Hold::None);
        CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(20)));
        commands.detach();
    }
    {
        // A resume and then a pause: it holds again.
        TimeCommands commands(true);
        commands.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
        CHECK(commands.apply(command(R"({"command":"resume"})"), "stdin").accepted);
        CHECK(commands.apply(command(R"({"command":"pause"})"), "control_server").accepted);
        CHECK(hold(commands) == Hold::GaveUp);
        commands.detach();
    }
    {
        // Not started paused, a pause before the window: it holds.
        TimeCommands commands(false);
        commands.set_time_lock({});
        CHECK(commands.apply(command(R"({"command":"pause"})"), "stdin").accepted);
        vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
        CHECK(hold(commands) == Hold::GaveUp);
        commands.detach();
    }
    {
        // Not started paused, nothing asked: no hold.
        TimeCommands commands(false);
        commands.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
        CHECK(hold(commands) == Hold::None);
        commands.detach();
    }
}

TEST_CASE(command_parser_rejects_duplicate_keys_and_preserves_siblings)
{
    // 1. Duplicate "command" (both orders, identical value, JSON escape collision, mixed scalar type):
    //    always rejected with invalid-command and empty command name so no ambiguous command executes.
    for (const char* line : {
             R"({"command":"stop","command":"pause","id":11})",
             R"({"command":"pause","command":"stop","id":11})",
             R"({"command":"stop","command":"stop","id":11})",
             R"({"com\u006dand":"stop","command":"pause","id":11})",
             R"({"command":"stop","com\u006dand":"pause","id":11})",
             R"({"command":"stop","command":123,"id":11})",
             R"({"command":123,"command":"stop","id":11})",
         })
    {
        const auto single = parse_command(line);
        CHECK(single.has_value());
        CHECK(!single->accepted);
        CHECK(!single->is_stop());
        CHECK(!single->is_time());
        CHECK(!single->name.has_value());
        CHECK(single->id == std::optional<std::int64_t>(11));
        CHECK(single->reason == runner::reason::kInvalidCommand);
        CHECK(single->message.find("duplicate key \"command\"") != std::string::npos);

        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value());
        CHECK(!srv->command.accepted);
        CHECK(!srv->command.name.has_value());
        CHECK(srv->command.id == std::optional<std::int64_t>(11));
        CHECK(srv->command.reason == runner::reason::kInvalidCommand);
    }

    // Correlation when "command" is duplicated alongside unique vs duplicated "run" / "id".
    {
        const auto unique_meta =
            parse_serve_command(R"({"command":"stop","command":"pause","run":"r-1","id":12})");
        CHECK(unique_meta.has_value() && !unique_meta->command.accepted);
        CHECK(!unique_meta->command.name.has_value());
        CHECK(unique_meta->run == std::optional<std::string>("r-1"));
        CHECK(unique_meta->command.id == std::optional<std::int64_t>(12));
        CHECK(unique_meta->command.reason == runner::reason::kInvalidCommand);

        const auto dup_run =
            parse_serve_command(R"({"command":"stop","command":"pause","run":"r-1","run":"r-2","id":13})");
        CHECK(dup_run.has_value() && !dup_run->command.accepted);
        CHECK(!dup_run->command.name.has_value());
        CHECK(!dup_run->run.has_value());
        CHECK(dup_run->command.id == std::optional<std::int64_t>(13));

        const auto dup_id =
            parse_serve_command(R"({"command":"stop","command":"pause","run":"r-1","id":14,"id":15})");
        CHECK(dup_id.has_value() && !dup_id->command.accepted);
        CHECK(!dup_id->command.name.has_value());
        CHECK(dup_id->run == std::optional<std::string>("r-1"));
        CHECK(!dup_id->command.id.has_value());
    }

    // 2. Duplicate force, run, ms, id (both orders, identical values, JSON escape collisions).
    for (const char* line : {
             R"({"command":"stop","run":"r-1","force":true,"force":false,"id":20})",
             R"({"command":"stop","run":"r-1","force":false,"force":true,"id":20})",
             R"({"command":"stop","run":"r-1","force":false,"force":false,"id":20})",
             R"({"command":"stop","run":"r-1","\u0066orce":true,"force":false,"id":20})",
             R"({"command":"stop","run":"r-1","force":false,"\u0066orce":true,"id":20})",
         })
    {
        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value() && !srv->command.accepted && !srv->command.is_stop());
        CHECK(srv->command.name == std::optional<std::string>("stop"));
        CHECK(srv->run == std::optional<std::string>("r-1"));
        CHECK(srv->command.id == std::optional<std::int64_t>(20));
        CHECK(srv->command.reason == runner::reason::kInvalidArgument);
        CHECK(srv->command.message.find("duplicate key \"force\"") != std::string::npos);
    }

    for (const char* line : {
             R"({"command":"stop","run":"r-1","run":"r-2","force":false,"id":21})",
             R"({"command":"stop","run":"r-2","run":"r-1","force":false,"id":21})",
             R"({"command":"stop","run":"r-1","run":"r-1","force":false,"id":21})",
             R"({"command":"stop","r\u0075n":"r-1","run":"r-2","force":false,"id":21})",
         })
    {
        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value() && !srv->command.accepted && !srv->command.is_stop());
        CHECK(srv->command.name == std::optional<std::string>("stop"));
        CHECK(!srv->run.has_value()); // ambiguous run must not be echoed
        CHECK(srv->command.id == std::optional<std::int64_t>(21));
        CHECK(srv->command.reason == runner::reason::kInvalidArgument);
        CHECK(srv->command.message.find("duplicate key \"run\"") != std::string::npos);
    }

    for (const char* line : {
             R"({"command":"step","ms":10,"ms":50,"id":22})",
             R"({"command":"step","ms":50,"ms":10,"id":22})",
             R"({"command":"step","ms":10,"ms":10,"id":22})",
             R"({"command":"step","m\u0073":10,"ms":50,"id":22})",
         })
    {
        const auto single = parse_command(line);
        CHECK(single.has_value() && !single->accepted && !single->is_time());
        CHECK(single->name == std::optional<std::string>("step"));
        CHECK(single->id == std::optional<std::int64_t>(22));
        CHECK(single->reason == runner::reason::kInvalidArgument);
        CHECK(single->message.find("duplicate key \"ms\"") != std::string::npos);

        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value() && !srv->command.accepted && !srv->command.is_time());
        CHECK(srv->command.reason == runner::reason::kInvalidArgument);
    }

    for (const char* line : {
             R"({"command":"pause","run":"r-1","id":1,"id":2})",
             R"({"command":"pause","run":"r-1","id":2,"id":1})",
             R"({"command":"pause","run":"r-1","id":1,"id":1})",
             R"({"command":"pause","run":"r-1","\u0069d":1,"id":2})",
         })
    {
        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value() && !srv->command.accepted);
        CHECK(srv->command.name == std::optional<std::string>("pause"));
        CHECK(srv->run == std::optional<std::string>("r-1"));
        CHECK(!srv->command.id.has_value()); // ambiguous id must not be echoed
        CHECK(srv->command.reason == runner::reason::kInvalidArgument);
        CHECK(srv->command.message.find("duplicate key \"id\"") != std::string::npos);
    }

    // 3. Duplicate keys in nested objects (intent, intent.params, intent.faults[0], run_scenario.params/cli_params,
    //    and empty-string keys).
    for (const char* line : {
             R"({"command":"run","id":30,"intent":{"start_paused":true,"start_paused":false}})",
             R"({"command":"run","id":30,"intent":{"start_paused":false,"start_paused":true}})",
             R"({"command":"run","id":30,"intent":{"start_paused":true,"start_paused":true}})",
             R"({"command":"run","id":30,"intent":{"\u0073tart_paused":true,"start_paused":false}})",
             R"({"command":"run","id":30,"intent":{"params":{"rpm":1000,"rpm":2000}}})",
             R"({"command":"run","id":30,"intent":{"cli_params":{"\u0072pm":"1000","rpm":"2000"}}})",
             R"({"command":"run","id":30,"intent":{"faults":[{"network":"CAN1","network":"CAN2"}]}})",
             R"({"command":"run_scenario","id":30,"scenario":"a.yaml","params":{"rpm":1000,"rpm":2000}})",
             R"({"command":"run_scenario","id":30,"scenario":"a.yaml","cli_params":{"rpm":"1000","rpm":"1000"}})",
             R"({"command":"stop","id":30,"":1,"":2})",
         })
    {
        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value() && !srv->command.accepted);
        CHECK(srv->command.id == std::optional<std::int64_t>(30));
        CHECK(srv->command.reason == runner::reason::kInvalidArgument);
        CHECK(srv->command.message.find("duplicate key") != std::string::npos);
    }

    // 3b. UTF-16 surrogate-pair key collisions (U+1F600, U+10000, U+10FFFF) in both orders, top-level,
    //     nested intent, and nested arrays; lone surrogates stay safe; long multi-byte UTF-8 keys and long
    //     unknown command names are bounded cleanly on UTF-8 boundaries.
    for (const std::string& line : {
             std::string(R"({"command":"stop","id":31,"\ud83d\ude00":1,")") + "\xF0\x9F\x98\x80" + R"(":2})",
             std::string(R"({"command":"stop","id":31,")") + "\xF0\x9F\x98\x80" + R"(":1,"\uD83D\uDE00":2})",
             std::string(R"({"command":"run","id":31,"intent":{"\ud83d\ude00":1,")") + "\xF0\x9F\x98\x80" + R"(":2}})",
             std::string(R"({"command":"run","id":31,"intent":{"a":[{"\ud800\udc00":1,")") + "\xF0\x90\x80\x80" + R"(":2}]}})",
             std::string(R"({"command":"run","id":31,"intent":{"\udbff\udfff":1,")") + "\xF4\x8F\xBF\xBF" + R"(":2}})",
             std::string(R"({"command":"stop","id":31,"\ud83d\ude00":1,"\uD83D\uDE00":2})"),
             std::string(R"({"command":"stop","id":31,"\ud83d":1,"\ud83d":2})"),
         })
    {
        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value() && !srv->command.accepted);
        CHECK(srv->command.id == std::optional<std::int64_t>(31));
        CHECK(srv->command.reason == runner::reason::kInvalidArgument);
        CHECK(srv->command.message.find("duplicate key") != std::string::npos);
        // Normalized diagnostic for U+1F600 must carry valid UTF-8, not raw CESU-8.
        if (line.find("d83d") != std::string::npos && line.find("de00") != std::string::npos)
        {
            CHECK(srv->command.message.find("\xF0\x9F\x98\x80") != std::string::npos);
        }
    }
    {
        // Multi-byte UTF-8 key truncation must not split a 3-byte UTF-8 character, and long unknown command
        // names are bounded in duplicate-key messages.
        std::string multibyte;
        for (int i = 0; i < 25; ++i)
        {
            multibyte += "\xE3\x81\x82"; // "あ" (3 bytes x 25 = 75 bytes)
        }
        const std::string long_cmd(200, 'c');
        const std::string line =
            R"({"command":")" + long_cmd + R"(","id":32,")" + multibyte + R"(":1,")" + multibyte + R"(":2})";
        const auto srv = parse_serve_command(line);
        CHECK(srv.has_value() && !srv->command.accepted);
        CHECK(srv->command.reason == runner::reason::kInvalidArgument);
        CHECK(srv->command.message.size() < 200);
        CHECK(vehicle_sil::detail::is_utf8(srv->command.message));
    }

    // 4. Sibling objects with identical key names remain valid.
    {
        const auto run_sib = parse_serve_command(
            R"({"command":"run","id":40,"intent":{"params":{"rpm":1000,"mode":"a"},"cli_params":{"rpm":"2000","mode":"b"},"faults":[{"network":"CAN1","participant":"Engine","direction":"tx","from_ms":0,"until_ms":10},{"network":"CAN1","participant":"Engine","direction":"rx","from_ms":20,"until_ms":30}]}})");
        CHECK(run_sib.has_value() && run_sib->command.accepted && run_sib->intent_json.has_value());
        CHECK(run_sib->command.id == std::optional<std::int64_t>(40));

        const auto dyn_sib = parse_command(
            R"({"command":"run_scenario","id":41,"scenario":"a.yaml","params":{"rpm":1000},"cli_params":{"rpm":"2000"}})");
        CHECK(dyn_sib.has_value() && dyn_sib->accepted && dyn_sib->id == std::optional<std::int64_t>(41));
    }

    // 5. Side effects through TimeCommands (single-run): rejected duplicate commands cause 0 stops / 0 advances,
    //    and the immediately following valid command executes once.
    {
        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"NeverJoins"};
        options.time_control = TimeControlOptions{.step = std::chrono::milliseconds(10)};
        SimulationController controller(options);

        TimeCommands commands(true);
        commands.set_time_lock({});
        vehicle_sil::runner::detail::attach_controller(commands, controller, 10, std::nullopt);
        int stop_calls = 0;

        for (const char* bad : {
                 R"({"command":"stop","command":"pause","id":50})",
                 R"({"command":"stop","command":"stop","id":51})",
                 R"({"command":"run_until","at_ms":20,"at_ms":40,"id":52})",
                 R"({"command":"run_until","at_ms":40,"at_ms":20,"id":53})",
                 R"({"command":"run_until","at_ms":20,"at_ms":20,"id":54})",
                 R"({"command":"step","ms":10,"ms":50,"id":55})",
             })
        {
            const Command parsed = *parse_command(bad);
            CHECK(!parsed.accepted);
            const Command applied = commands.apply(parsed, "stdin", [&] { ++stop_calls; });
            CHECK(!applied.accepted);
        }
        CHECK_EQ(stop_calls, 0);
        CHECK_EQ(commands.time_epoch(), std::uint64_t{0});
        CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{}));

        // Immediately following valid run_until executes once.
        const Command ok_until = commands.apply(*parse_command(R"({"command":"run_until","at_ms":20,"id":56})"), "stdin");
        CHECK(ok_until.accepted);
        CHECK_EQ(commands.time_epoch(), std::uint64_t{1});
        CHECK(controller.time_state().pause_target == std::optional<SimTime>(SimTime{} + std::chrono::milliseconds(20)));

        // Immediately following valid stop executes once.
        const Command ok_stop =
            commands.apply(*parse_command(R"({"command":"stop","id":57})"), "stdin", [&] { ++stop_calls; });
        CHECK(ok_stop.accepted);
        CHECK_EQ(stop_calls, 1);
        commands.detach();
    }
}
