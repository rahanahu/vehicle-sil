// SPDX-License-Identifier: MIT
//
// The window before the start, with real SIL Kit participants (in-process registry): a
// participant that holds its communication-ready handler open keeps everyone before the first
// step until it completes; the controller's start window runs a function there; the observer of
// the other participants' lifecycle states.
#include "participant_runtime_probe.hpp"
#include "silkit_test_util.hpp"
#include "test_harness.hpp"
#include "time_gate.hpp"

#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <functional>
#include <future>
#include <map>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {

using namespace std::chrono_literals;
using vehicle_sil::test::scaled_timeout;
using namespace vehicle_sil;
namespace orch = SilKit::Services::Orchestration;
using vehicle_sil::unit::coordinated_options;
using vehicle_sil::unit::eventually;
using vehicle_sil::unit::InProcessRegistry;
using vehicle_sil::unit::throws;

} // namespace

TEST_CASE(start_window_an_open_communication_ready_keeps_every_participant_before_its_first_step)
{
    const InProcessRegistry registry;
    SimulationControllerOptions c;
    c.registry_uri = registry.uri;
    c.required_participants = {"A", "B"};
    c.stop_at = 50ms;
    SimulationController controller(c);
    ParticipantRuntime a(coordinated_options("A", registry.uri, VirtualTimeOptions{1ms}));
    ParticipantRuntime b(coordinated_options("B", registry.uri, VirtualTimeOptions{1ms}));
    std::atomic<int> steps_a{0};
    std::atomic<int> steps_b{0};
    a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });
    b.set_step_handler([&](SimTime, SimDuration) { ++steps_b; });

    std::atomic<bool> open{false};
    a.set_communication_ready_handler_async([&] { open.store(true); });
    // Nothing to complete before the handler was called.
    CHECK(!a.complete_communication_ready());

    std::atomic<int> started{0};
    std::thread start_a([&] {
        a.start(60s);
        ++started;
    });
    std::thread start_b([&] {
        b.start(60s);
        ++started;
    });
    std::thread start_controller([&] {
        controller.start(60s);
        ++started;
    });
    CHECK(eventually([&] { return open.load(); }, 30s));
    // The window is open: nobody starts, nobody steps, however long it stays open.
    std::this_thread::sleep_for(60ms);
    CHECK_EQ(started.load(), 0);
    CHECK_EQ(steps_a.load(), 0);
    CHECK_EQ(steps_b.load(), 0);
    CHECK(a.state() == orch::ParticipantState::CommunicationInitialized);
    CHECK(b.state() != orch::ParticipantState::Running);

    CHECK(a.complete_communication_ready());
    CHECK(!a.complete_communication_ready()); // once
    start_a.join();
    start_b.join();
    start_controller.join();
    CHECK_EQ(started.load(), 3);
    CHECK(controller.wait_until_finished(scaled_timeout(30s)) == orch::ParticipantState::Shutdown);
    CHECK(steps_a.load() >= 50);
    CHECK(steps_b.load() >= 50);

    // Only before start().
    CHECK(throws<std::logic_error>([&] { a.set_communication_ready_handler_async([] {}); }));
    CHECK(throws<std::logic_error>([&] { a.set_peer_status_observer([](const std::string&, const PeerStatus&) {}); }));
}

TEST_CASE(start_window_the_controllers_function_runs_before_any_step_and_on_its_own_thread)
{
    const InProcessRegistry registry;
    SimulationControllerOptions c;
    c.registry_uri = registry.uri;
    c.required_participants = {"A"};
    c.stop_at = 20ms;
    SimulationController controller(c);
    ParticipantRuntime a(coordinated_options("A", registry.uri, VirtualTimeOptions{1ms}));
    std::atomic<int> steps{0};
    a.set_step_handler([&](SimTime, SimDuration) { ++steps; });

    std::thread::id window_thread;
    int steps_in_window = -1;
    bool cancelled_in_window = true;
    bool deadline_ahead = false;
    orch::ParticipantState state_of_a = orch::ParticipantState::Invalid;
    const auto begin = std::chrono::steady_clock::now();
    controller.set_start_window([&](const StartWindow& window) {
        window_thread = std::this_thread::get_id();
        std::this_thread::sleep_for(60ms);
        steps_in_window = steps.load();
        cancelled_in_window = window.cancelled();
        deadline_ahead = window.deadline() > std::chrono::steady_clock::now() + 30s && window.deadline() <= begin + 61s;
        state_of_a = a.state();
    });
    std::thread::id starter_thread;
    std::thread start_a([&] { a.start(60s); });
    std::thread start_controller([&] {
        starter_thread = std::this_thread::get_id();
        controller.start(60s);
    });
    start_controller.join();
    start_a.join();
    // start() returned after the function did: what it wrote is ours to read.
    CHECK_EQ(steps_in_window, 0);
    CHECK(!cancelled_in_window);
    CHECK(deadline_ahead);
    CHECK(window_thread != std::thread::id{});
    CHECK(window_thread != starter_thread);
    CHECK(state_of_a != orch::ParticipantState::Running);
    CHECK(std::chrono::steady_clock::now() - begin >= 60ms);
    CHECK(controller.wait_until_finished(scaled_timeout(30s)) == orch::ParticipantState::Shutdown);
    CHECK(steps.load() >= 20);
    // After the start there is no window to set.
    CHECK(throws<std::logic_error>([&] { controller.set_start_window([](const StartWindow&) {}); }));
}

TEST_CASE(start_window_the_peer_status_observer_sees_the_other_participants_states)
{
    const InProcessRegistry registry;
    SimulationControllerOptions c;
    c.registry_uri = registry.uri;
    c.required_participants = {"A"};
    c.stop_at = 10ms;
    SimulationController controller(c);
    ParticipantRuntime a(coordinated_options("A", registry.uri, VirtualTimeOptions{1ms}));
    a.set_step_handler([](SimTime, SimDuration) {});

    std::mutex mutex;
    std::map<std::string, std::vector<orch::ParticipantState>> seen;
    std::atomic<int> concurrent{0};
    std::atomic<bool> overlapped{false};
    controller.runtime().set_peer_status_observer([&](const std::string& name, const PeerStatus& status) {
        overlapped.store(overlapped.load() || concurrent.fetch_add(1) != 0);
        if (status.state)
        {
            const std::lock_guard lock(mutex);
            seen[name].push_back(*status.state);
        }
        concurrent.fetch_sub(1);
    });
    std::thread start_a([&] { a.start(60s); });
    controller.start(60s);
    start_a.join();
    CHECK(controller.wait_until_finished(scaled_timeout(30s)) == orch::ParticipantState::Shutdown);
    a.stop("done");
    const auto has = [&](const std::string& name, orch::ParticipantState state) {
        const std::lock_guard lock(mutex);
        const auto& states = seen[name];
        return std::find(states.begin(), states.end(), state) != states.end();
    };
    CHECK(eventually([&] { return has("A", orch::ParticipantState::Shutdown); }, 30s));
    CHECK(has("A", orch::ParticipantState::Running));
    CHECK(!is_running(controller.runtime().peer_status("A")));
    CHECK(controller.runtime().peer_first_running("A"));
    CHECK(has("SimulationController", orch::ParticipantState::Running)); // its own states too
    CHECK(!overlapped.load()); // one call at a time
    {
        // What the observer was told last is what peer_status() says.
        const std::lock_guard lock(mutex);
        CHECK(seen["A"].back() == *controller.runtime().peer_status("A").state);
    }
}

TEST_CASE(start_window_that_opens_after_start_gave_up_is_completed_without_its_function)
{
    // The controller's start() gives up before the window opens (here: at once, with every
    // required participant already waiting). The window then opens with nobody waiting for it:
    // it is completed all the same (without the function), so that everyone gets to the first
    // step and the controller's stop ends the simulation in order, as without a window.
    for (const bool destroy_at_once : {false, true})
    {
        int late_windows = 0;
        for (int round = 0; round < 20 && late_windows < 3; ++round)
        {
            const InProcessRegistry registry;
            SimulationControllerOptions c;
            c.registry_uri = registry.uri;
            c.required_participants = {"A"};
            c.time_control = TimeControlOptions{};
            c.shutdown_timeout = scaled_timeout(5s);
            auto controller = std::make_unique<SimulationController>(c);
            ParticipantRuntime a(coordinated_options("A", registry.uri, VirtualTimeOptions{1ms}));
            a.set_step_handler([](SimTime, SimDuration) {});
            std::atomic<int> calls{0};
            controller->set_start_window([&](const StartWindow&) { ++calls; });

            std::atomic<bool> started{false};
            std::thread start_a([&] {
                try
                {
                    a.start(scaled_timeout(30s));
                    started.store(true);
                }
                catch (const std::exception&)
                {
                    // Stopped before it was seen running (the controller went at once).
                }
            });
            // Whatever a check below throws, the thread is joined (after the controller has gone,
            // which lets "A" start or fail).
            struct Join
            {
                std::unique_ptr<SimulationController>& controller;
                std::thread& thread;
                ~Join()
                {
                    controller.reset();
                    if (thread.joinable())
                    {
                        thread.join();
                    }
                }
            } const join{controller, start_a};
            CHECK(eventually([&] { return controller->missing_participants().empty(); }, 30s));
            // Publishes the workflow and gives up at once: as a rule the window has not opened yet
            // (it takes messages to and fro). If this thread is kept from running for about a
            // millisecond right after the lifecycle was started (seen on Windows under load),
            // the window opens and the simulation runs before start() looks at the time: start()
            // then returns, having called the function. That round shows nothing about a late
            // window and is not counted.
            std::string gave_up;
            bool returned = false;
            try
            {
                controller->start(0ms);
                returned = true;
            }
            catch (const StartTimeoutError&)
            {
            }
            catch (const std::exception& e)
            {
                gave_up = std::string("start(0 ms) threw another exception: ") + e.what();
            }
            if (!gave_up.empty())
            {
                throw vehicle_sil::unit::Failure(gave_up);
            }
            if (returned)
            {
                CHECK_EQ(calls.load(), 1); // start() returns only after the window's function did
            }
            if (!destroy_at_once)
            {
                // The window opens and is completed: "A" gets to run.
                CHECK(eventually([&] { return started.load(); }, 30s));
            }
            const auto begin = std::chrono::steady_clock::now();
            controller.reset(); // its stop ends the simulation in order, without waiting out its shutdown timeout
            CHECK(std::chrono::steady_clock::now() - begin < scaled_timeout(4s));
            start_a.join();
            // In order: Shutdown, not an Error after a lost connection.
            CHECK(a.wait_until_finished(scaled_timeout(30s)) == orch::ParticipantState::Shutdown);
            late_windows += calls.load() == 0 ? 1 : 0;
        }
        // The window did open after start() had given up, and its function was not called.
        CHECK(late_windows >= 1);
    }
}

TEST_CASE(peer_statuses_can_be_re_read_from_several_threads_at_once)
{
    // refresh_peer_statuses() and wait_for_peer() add a status handler and remove it again. SIL
    // Kit's C++ API keeps the handlers of a system monitor in a table without a lock, so the
    // runtime must let only one thread at a time do that (ThreadSanitizer sees it otherwise).
    InProcessRegistry registry;
    ParticipantRuntimeOptions options;
    options.participant_name = "Watcher";
    options.registry_uri = registry.uri;
    ParticipantRuntime runtime(options);
    std::vector<std::thread> threads;
    for (int t = 0; t < 4; ++t)
    {
        threads.emplace_back([&runtime] {
            for (int i = 0; i < 500; ++i)
            {
                runtime.refresh_peer_statuses();
            }
        });
    }
    // wait_for_peer() re-reads too (every 200 ms while it waits).
    CHECK(!runtime.wait_for_peer("Nobody", [](const auto& status) { return status.state.has_value(); }, 250ms));
    for (auto& thread : threads)
    {
        thread.join();
    }
}

TEST_CASE(start_window_immediate_abort_after_start_lets_every_required_participant_start_cleanly)
{
    // A coordinated simulation with several virtual-time participants that the controller aborts
    // as soon as start() returns (as vehicle_sil_launch does when before_start fails): every
    // required participant must have reached Running before the abort arrives, so its start()
    // returns cleanly and its lifecycle reaches Shutdown rather than throwing "failed to start".
    for (int round = 0; round < 5; ++round)
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.time_control = TimeControlOptions{10ms};
        SimulationController controller(c);
        controller.set_start_window([](const StartWindow&) {});

        ParticipantRuntime a(coordinated_options("A", registry.uri, VirtualTimeOptions{10ms}));
        ParticipantRuntime b(coordinated_options("B", registry.uri, VirtualTimeOptions{10ms}));
        a.set_step_handler([](SimTime, SimDuration) {});
        b.set_step_handler([](SimTime, SimDuration) {});

        std::string errorA;
        std::string errorB;
        std::thread startA([&] {
            try
            {
                a.start(scaled_timeout(60s));
            }
            catch (const std::exception& e)
            {
                errorA = e.what();
            }
        });
        std::thread startB([&] {
            try
            {
                b.start(scaled_timeout(60s));
            }
            catch (const std::exception& e)
            {
                errorB = e.what();
            }
        });

        controller.start(scaled_timeout(60s));
        controller.abort();

        startA.join();
        startB.join();
        const auto endA = a.wait_until_finished(scaled_timeout(30s));
        const auto endB = b.wait_until_finished(scaled_timeout(30s));
        a.stop("test");
        b.stop("test");

        if (!errorA.empty() || !errorB.empty())
        {
            throw vehicle_sil::unit::Failure("round " + std::to_string(round) + ": start() threw after immediate abort: A=\"" +
                                             errorA + "\", B=\"" + errorB + "\"");
        }
        CHECK(endA == std::optional(orch::ParticipantState::Shutdown));
        CHECK(endB == std::optional(orch::ParticipantState::Shutdown));
    }
}

namespace {

ParticipantRuntimeOptions autonomous_batch_options(std::string name, std::string uri, SimDuration step,
                                                   std::string controller = "SimulationController")
{
    ParticipantRuntimeOptions o;
    o.participant_name = std::move(name);
    o.registry_uri = std::move(uri);
    o.lifecycle_mode = LifecycleMode::Autonomous;
    o.virtual_time = VirtualTimeOptions{step, std::nullopt};
    o.wait_for_controller_ready = std::move(controller);
    return o;
}

std::string format_times(const std::vector<std::int64_t>& times)
{
    std::string out = "[";
    for (std::size_t i = 0; i < times.size(); ++i)
    {
        if (i > 0)
        {
            out += ", ";
        }
        out += std::to_string(times[i]);
    }
    out += "]";
    return out;
}

void check_times_eq(const char* label, const std::vector<std::int64_t>& actual,
                    const std::vector<std::int64_t>& expected)
{
    if (actual != expected)
    {
        throw vehicle_sil::unit::Failure(std::string(label) + ": actual " + format_times(actual) + " != expected " +
                                         format_times(expected));
    }
}

} // namespace

TEST_CASE(autonomous_batch_start_validates_options_and_handler_exclusivity)
{
    const InProcessRegistry registry;
    {
        ParticipantRuntimeOptions o;
        o.participant_name = "BadEmpty";
        o.registry_uri = registry.uri;
        o.lifecycle_mode = LifecycleMode::Autonomous;
        o.virtual_time = VirtualTimeOptions{5ms};
        o.wait_for_controller_ready = "";
        CHECK(throws<std::invalid_argument>([&] { ParticipantRuntime r(o); }));
    }
    {
        ParticipantRuntimeOptions o = coordinated_options("BadCoord", registry.uri, VirtualTimeOptions{5ms});
        o.wait_for_controller_ready = "SimulationController";
        CHECK(throws<std::invalid_argument>([&] { ParticipantRuntime r(o); }));
    }
    {
        ParticipantRuntimeOptions o;
        o.participant_name = "BadNoVt";
        o.registry_uri = registry.uri;
        o.lifecycle_mode = LifecycleMode::Autonomous;
        o.wait_for_controller_ready = "SimulationController";
        CHECK(throws<std::invalid_argument>([&] { ParticipantRuntime r(o); }));
    }
    {
        // Preserves caller sync and async CommunicationReady handlers without overwriting the
        // initial-batch controller hold (chained in both arrival orders).
        for (const bool caller_completes_first : {true, false})
        {
            SimulationControllerOptions c;
            c.registry_uri = registry.uri;
            c.required_participants = {"Chained"};
            c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
            c.autonomous_participants = true;
            SimulationController controller(c);

            ParticipantRuntime r(autonomous_batch_options("Chained", registry.uri, 5ms));
            std::atomic<int> added_calls{0};
            std::atomic<int> async_calls{0};
            std::atomic<int> steps{0};
            r.add_communication_ready_handler([&] { ++added_calls; });
            r.set_communication_ready_handler_async([&] { ++async_calls; });
            r.set_step_handler([&](SimTime, SimDuration) { ++steps; });

            std::thread tr([&] { r.start(scaled_timeout(60s)); });
            CHECK(eventually([&] { return async_calls.load() == 1; }, 30s));
            CHECK_EQ(added_calls.load(), 1);
            CHECK_EQ(steps.load(), 0);

            if (caller_completes_first)
            {
                // Caller completes first: still held until Controller reaches ReadyToRun/Running.
                CHECK(r.complete_communication_ready());
                CHECK(!r.complete_communication_ready());
                CHECK(r.state() == orch::ParticipantState::CommunicationInitialized);
                CHECK_EQ(steps.load(), 0);
                controller.start(scaled_timeout(60s));
            }
            else
            {
                // Controller reaches ReadyToRun/Running first: still held until caller completes.
                std::thread tc([&] { controller.start(scaled_timeout(60s)); });
                CHECK(eventually([&] { return controller.runtime().state() == orch::ParticipantState::Running; }, 30s));
                CHECK(r.state() == orch::ParticipantState::CommunicationInitialized);
                CHECK_EQ(steps.load(), 0);
                CHECK(r.complete_communication_ready());
                CHECK(!r.complete_communication_ready());
                tc.join();
            }

            tr.join();
            CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
            CHECK(eventually([&] { return steps.load() >= 1; }, 30s));
            CHECK_EQ(steps.load(), 1);
            r.stop("done");
            controller.stop("done");
        }
    }
    {
        // Preserves caller synchronous set_communication_ready_handler() alongside wait_for_controller_ready.
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"SyncChained"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime r(autonomous_batch_options("SyncChained", registry.uri, 5ms));
        std::atomic<int> sync_calls{0};
        std::atomic<int> steps{0};
        r.set_communication_ready_handler([&] { ++sync_calls; });
        r.set_step_handler([&](SimTime, SimDuration) { ++steps; });

        std::thread tr([&] { r.start(scaled_timeout(60s)); });
        CHECK(eventually([&] { return sync_calls.load() == 1; }, 30s));
        CHECK(r.state() == orch::ParticipantState::CommunicationInitialized);
        CHECK_EQ(steps.load(), 0);

        controller.start(scaled_timeout(60s));
        tr.join();
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
        CHECK(eventually([&] { return steps.load() >= 1; }, 30s));
        CHECK_EQ(steps.load(), 1);
        r.stop("done");
        controller.stop("done");
    }
}

TEST_CASE(autonomous_batch_start_aligns_first_step_at_zero_in_normal_and_reversed_order)
{
    // Pure SIL autonomous batch start with workflow separation:
    // - A steps every 5 ms, B steps every 10 ms, Controller steps every 5 ms.
    // - Both readiness orders (A ready first then B; B ready first then A) and with start window.
    // - Neither peer runs before Controller completes CommunicationReady; both start at 0 ms;
    //   0..100 ms inclusive produces exactly 21 steps for A and 11 steps for B.
    // - Stopping B alone does NOT stop Controller or A (workflow separation), while
    //   controller.failed_participant() reports B.
    for (const bool reverse_order : {false, true})
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);

        std::atomic<bool> window_open{false};
        std::atomic<bool> release_window{false};
        controller.set_start_window([&](const StartWindow& window) {
            window_open.store(true);
            (void)eventually([&] { return release_window.load() || window.cancelled(); }, 30s);
        });

        auto make_peer = [&](const std::string& name, SimDuration step) {
            return std::make_unique<ParticipantRuntime>(autonomous_batch_options(name, registry.uri, step));
        };
        auto a = make_peer("A", 5ms);
        auto b = make_peer("B", 10ms);

        std::mutex steps_mutex;
        std::vector<std::int64_t> times_a;
        std::vector<std::int64_t> times_b;
        std::atomic<bool> added_a{false};
        std::atomic<bool> added_b{false};
        a->add_communication_ready_handler([&] { added_a.store(true); });
        b->add_communication_ready_handler([&] { added_b.store(true); });
        a->set_step_handler([&](SimTime now, SimDuration) {
            const std::lock_guard lock(steps_mutex);
            times_a.push_back(std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
        });
        b->set_step_handler([&](SimTime now, SimDuration) {
            const std::lock_guard lock(steps_mutex);
            times_b.push_back(std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
        });

        ParticipantRuntime* first = reverse_order ? b.get() : a.get();
        ParticipantRuntime* second = reverse_order ? a.get() : b.get();

        std::string errFirst;
        std::string errSecond;
        std::thread tFirst([&] {
            try
            {
                first->start(scaled_timeout(60s));
            }
            catch (const std::exception& e)
            {
                errFirst = e.what();
            }
        });
        // Deterministic readiness ordering: wait until `first` is holding at CommunicationInitialized
        // before starting `second` (no wall-clock sleep dependence).
        CHECK(eventually([&] { return first->state() == orch::ParticipantState::CommunicationInitialized; }, 30s));
        CHECK_EQ(a->steps_completed(), 0u);
        CHECK_EQ(b->steps_completed(), 0u);

        std::thread tSecond([&] {
            try
            {
                second->start(scaled_timeout(60s));
            }
            catch (const std::exception& e)
            {
                errSecond = e.what();
            }
        });
        CHECK(eventually([&] { return second->state() == orch::ParticipantState::CommunicationInitialized; }, 30s));

        std::string errController;
        std::thread tController([&] {
            try
            {
                controller.start(scaled_timeout(60s));
            }
            catch (const std::exception& e)
            {
                errController = e.what();
            }
        });
        // While Controller holds its start window (like --start-paused pre-start hold),
        // neither autonomous peer advances past CommunicationInitialized or runs step 0.
        CHECK(eventually([&] { return window_open.load(); }, 30s));
        CHECK(a->state() == orch::ParticipantState::CommunicationInitialized);
        CHECK(b->state() == orch::ParticipantState::CommunicationInitialized);
        CHECK_EQ(a->steps_completed(), 0u);
        CHECK_EQ(b->steps_completed(), 0u);

        release_window.store(true);
        tController.join();
        tFirst.join();
        tSecond.join();
        CHECK(errController.empty());
        CHECK(errFirst.empty());
        CHECK(errSecond.empty());
        CHECK(added_a.load());
        CHECK(added_b.load());

        // Paused at 0 ms: step 0 runs for both A and B concurrently with the controller's paused 0 ms step.
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
        CHECK(eventually([&] {
            const std::lock_guard lock(steps_mutex);
            return !times_a.empty() && !times_b.empty();
        }, 30s));
        {
            const std::lock_guard lock(steps_mutex);
            CHECK_EQ(times_a.front(), 0);
            CHECK_EQ(times_b.front(), 0);
        }

        // Advance to 100 ms inclusive and pause there: 0..100 ms gives 21 steps (5 ms) and 11 steps (10 ms).
        controller.run_until(SimTime{} + 100ms);
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{} + 100ms));
        CHECK(eventually([&] {
            const std::lock_guard lock(steps_mutex);
            return times_a.size() >= 21u && times_b.size() >= 11u;
        }, 30s));
        {
            const std::lock_guard lock(steps_mutex);
            CHECK_EQ(times_a.size(), 21u);
            CHECK_EQ(times_b.size(), 11u);
            CHECK_EQ(times_a.front(), 0);
            CHECK_EQ(times_a.back(), 100);
            CHECK_EQ(times_b.front(), 0);
            CHECK_EQ(times_b.back(), 100);
        }

        // Workflow separation proof: stopping B alone does NOT stop Controller or A, and
        // controller.failed_participant() immediately observes B leaving.
        b->stop("test: remove B alone");
        CHECK(eventually([&] { return controller.failed_participant() == std::optional<std::string>("B"); }, 30s));
        CHECK(controller.runtime().state() == orch::ParticipantState::Running);
        CHECK(a->state() == orch::ParticipantState::Running);

        // Explicit shutdown of remaining participants (independent of 2A vs 2B).
        a->stop("test done");
        controller.stop("test done");
    }
}

TEST_CASE(autonomous_batch_start_releases_cleanly_on_timeout_and_give_up_and_allows_reuse)
{
    const InProcessRegistry registry;
    // 1. Timeout while holding in CommunicationInitialized (no controller present):
    //    throws StartTimeoutError, runs 0 steps, shuts down cleanly, and allows same-name reuse.
    {
        ParticipantRuntime a(autonomous_batch_options("EcuCancel", registry.uri, 5ms));
        std::atomic<int> steps{0};
        a.set_step_handler([&](SimTime, SimDuration) { ++steps; });
        CHECK(throws<StartTimeoutError>([&] { a.start(80ms); }));
        a.stop("timed out");
        CHECK_EQ(steps.load(), 0);
    }
    // 2. give_up() while holding in CommunicationInitialized:
    //    throws std::runtime_error, runs 0 steps, shuts down cleanly.
    {
        ParticipantRuntime a(autonomous_batch_options("EcuCancel", registry.uri, 5ms));
        std::atomic<int> steps{0};
        std::atomic<bool> cancel{false};
        a.set_step_handler([&](SimTime, SimDuration) { ++steps; });
        std::thread canceller([&] {
            CHECK(eventually([&] { return a.state() == orch::ParticipantState::CommunicationInitialized; }, 30s));
            cancel.store(true);
            a.wake_waiters();
        });
        CHECK(throws<std::runtime_error>([&] {
            a.start(scaled_timeout(30s), [&] { return cancel.load() ? std::string("cancelled by test") : std::string{}; });
        }));
        canceller.join();
        a.stop("cancelled");
        CHECK_EQ(steps.load(), 0);
    }
    // 3. Subsequent run with the same participant name succeeds at 0 ms.
    {
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"EcuCancel"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);
        ParticipantRuntime a(autonomous_batch_options("EcuCancel", registry.uri, 5ms));
        std::atomic<std::int64_t> first_ms{-1};
        a.set_step_handler([&](SimTime now, SimDuration) {
            std::int64_t expected = -1;
            first_ms.compare_exchange_strong(
                expected, std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
        });
        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
        CHECK(eventually([&] { return first_ms.load() != -1; }, 30s));
        CHECK_EQ(first_ms.load(), 0);
        a.stop("done");
        controller.stop("done");
    }
}

TEST_CASE(autonomous_batch_start_does_not_release_survivor_when_peer_leaves_during_start_window)
{
    // While Controller holds in set_start_window (as under --start-paused), required peer B leaves.
    // Controller::start() must fail and must NOT release surviving peer A to step 0.
    const InProcessRegistry registry;
    SimulationControllerOptions c;
    c.registry_uri = registry.uri;
    c.required_participants = {"A", "B"};
    c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
    c.autonomous_participants = true;
    SimulationController controller(c);

    std::atomic<bool> window_open{false};
    std::atomic<bool> release_window{false};
    controller.set_start_window([&](const StartWindow& window) {
        window_open.store(true);
        (void)eventually([&] { return release_window.load() || window.cancelled(); }, 30s);
    });

    ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
    std::atomic<int> steps_a{0};
    a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });

    auto b = std::make_unique<ParticipantRuntime>(autonomous_batch_options("B", registry.uri, 10ms));
    b->set_step_handler([](SimTime, SimDuration) {});

    std::atomic<bool> cancel_a{false};
    std::atomic<bool> cancel_b{false};
    std::thread ta([&] {
        try
        {
            a.start(scaled_timeout(30s), [&] { return cancel_a.load() ? std::string("stop A") : std::string{}; });
        }
        catch (const std::exception&)
        {
        }
    });
    std::thread tb([&] {
        try
        {
            b->start(scaled_timeout(30s), [&] { return cancel_b.load() ? std::string("stop B") : std::string{}; });
        }
        catch (const std::exception&)
        {
        }
    });

    std::string controller_error;
    std::thread tc([&] {
        try
        {
            controller.start(scaled_timeout(30s));
        }
        catch (const std::exception& e)
        {
            controller_error = e.what();
        }
    });

    CHECK(eventually([&] { return window_open.load(); }, 30s));
    // B leaves while Controller is in the start window.
    cancel_b.store(true);
    b->wake_waiters();
    tb.join();
    b->stop("B left before start");
    b.reset();

    // Release the start window (as RunStartWindow does upon gone_before_start).
    release_window.store(true);
    tc.join();
    CHECK(!controller_error.empty());
    CHECK(controller.runtime().state() != orch::ParticipantState::Running);
    CHECK_EQ(steps_a.load(), 0);

    cancel_a.store(true);
    a.wake_waiters();
    ta.join();
    a.stop("cleanup");
    controller.stop("cleanup");
    CHECK_EQ(steps_a.load(), 0);
}

TEST_CASE(autonomous_batch_start_async_communication_ready_give_up_before_open_shuts_down_cleanly)
{
    // Regression for pre-registered async CommunicationReady + wait_for_controller_ready when
    // start() gives up before CommunicationReady opens: stop() must complete CommunicationReady
    // immediately (without invoking the caller async handler on a cancelled start or stalling
    // 500 ms stuck in CommunicationInitialized) and reach Shutdown with 0 steps executed.
    const InProcessRegistry registry;
    for (int round = 0; round < 5; ++round)
    {
        ParticipantRuntime r(autonomous_batch_options("AsyncCancel_" + std::to_string(round), registry.uri, 10ms));
        std::atomic<int> steps{0};
        r.set_communication_ready_handler_async([&] { static_cast<void>(r.complete_communication_ready()); });
        r.set_step_handler([&](SimTime, SimDuration) { ++steps; });

        CHECK(throws<std::runtime_error>([&] {
            r.start(scaled_timeout(5s), [] { return std::string("immediate give up"); });
        }));
        r.stop("after give up");

        CHECK_EQ(steps.load(), 0);
        CHECK(r.state() == orch::ParticipantState::Shutdown);
        CHECK(r.wait_until_finished(scaled_timeout(5s)) == std::optional(orch::ParticipantState::Shutdown));
    }

    // Deterministic pre-open abort check: pause inside add_communication_ready_handler (before
    // CommunicationReady opens and before the caller async handler can run), trigger give_up()
    // so cancel_controller_hold() sets steps_disabled_, then release the barrier and stop().
    // SetCommunicationReadyHandlerAsync must re-check steps_disabled_, complete early, skip
    // the caller async handler (opened == false), and reach Shutdown with 0 steps even under TSan.
    {
        std::mutex barrier_mutex;
        std::condition_variable barrier_cv;
        bool entered_added = false;
        bool allow_proceed = false;
        std::atomic<bool> opened{false};
        std::atomic<int> steps{0};

        ParticipantRuntime r(autonomous_batch_options("AsyncCancelDeterministic", registry.uri, 10ms));
        struct ReleaseBarrier
        {
            std::mutex& mutex;
            std::condition_variable& cv;
            bool& allow;
            ~ReleaseBarrier()
            {
                {
                    const std::lock_guard lock(mutex);
                    allow = true;
                }
                cv.notify_all();
            }
        } release_barrier{barrier_mutex, barrier_cv, allow_proceed};

        r.add_communication_ready_handler([&] {
            std::unique_lock lock(barrier_mutex);
            entered_added = true;
            barrier_cv.notify_all();
            barrier_cv.wait_for(lock, scaled_timeout(30s), [&] { return allow_proceed; });
        });
        r.set_communication_ready_handler_async([&] {
            opened.store(true);
            static_cast<void>(r.complete_communication_ready());
        });
        r.set_step_handler([&](SimTime, SimDuration) { ++steps; });

        CHECK(throws<std::runtime_error>([&] {
            r.start(scaled_timeout(30s), [&] {
                const std::lock_guard lock(barrier_mutex);
                return entered_added ? std::string("give up before async open") : std::string{};
            });
        }));
        {
            const std::lock_guard lock(barrier_mutex);
            allow_proceed = true;
        }
        barrier_cv.notify_all();
        r.stop("after give up");

        bool saw_added = false;
        {
            const std::lock_guard lock(barrier_mutex);
            saw_added = entered_added;
        }
        CHECK(saw_added);
        CHECK(!opened.load());
        CHECK_EQ(steps.load(), 0);
        CHECK(r.state() == orch::ParticipantState::Shutdown);
        CHECK(r.wait_until_finished(scaled_timeout(5s)) == std::optional(orch::ParticipantState::Shutdown));
    }
}

TEST_CASE(autonomous_batch_start_failed_participant_detects_running_and_paused_departure_but_ignores_global_stop)
{
    // Control regressions for SimulationController::failed_participant() in autonomous batch-start mode:
    // 1. Paused simulation stays in ParticipantState::Running with !stop_requested(): required peer B
    //    leaving during Pause must still be reported as "B", then ignored once global stop begins.
    // 2. Actively Running (unpaused) simulation: required peer B leaving must be reported as "B".
    // 3. Normal stop_at global stop with healthy A and B reaching Shutdown must return std::nullopt.
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
        ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
        a.set_step_handler([](SimTime, SimDuration) {});
        b.set_step_handler([](SimTime, SimDuration) {});

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        std::thread tb([&] { b.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        tb.join();

        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
        CHECK(controller.runtime().state() == orch::ParticipantState::Running);
        CHECK(!controller.runtime().stop_requested());
        CHECK(!controller.failed_participant().has_value());

        b.stop("paused departure");
        CHECK(eventually([&] {
            return controller.runtime().peer_status("B").state == orch::ParticipantState::Shutdown;
        }, 30s));
        CHECK(controller.runtime().state() == orch::ParticipantState::Running);
        CHECK(!controller.runtime().stop_requested());
        CHECK(controller.failed_participant() == std::optional<std::string>("B"));

        controller.stop("global stop after paused departure");
        a.stop("cleanup");
        CHECK(!controller.failed_participant().has_value());
    }
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = false};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
        ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
        std::atomic<int> steps_a{0};
        std::atomic<int> steps_b{0};
        a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });
        b.set_step_handler([&](SimTime, SimDuration) { ++steps_b; });

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        std::thread tb([&] { b.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        tb.join();

        CHECK(eventually([&] { return steps_a.load() > 0 && steps_b.load() > 0; }, 30s));
        b.stop("running departure");
        CHECK(eventually([&] {
            return controller.runtime().peer_status("B").state == orch::ParticipantState::Shutdown;
        }, 30s));
        CHECK(controller.runtime().state() == orch::ParticipantState::Running);
        CHECK(!controller.runtime().stop_requested());
        CHECK(controller.failed_participant() == std::optional<std::string>("B"));

        a.stop("cleanup");
        controller.stop("cleanup");
        CHECK(!controller.failed_participant().has_value());
    }
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.stop_at = 100ms;
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = false};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
        ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
        a.set_step_handler([](SimTime, SimDuration) {});
        b.set_step_handler([](SimTime, SimDuration) {});

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        std::thread tb([&] { b.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        tb.join();

        CHECK(controller.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        a.stop("following stop_at");
        b.stop("following stop_at");
        CHECK(eventually([&] {
            return controller.runtime().peer_status("A").state == orch::ParticipantState::Shutdown &&
                   controller.runtime().peer_status("B").state == orch::ParticipantState::Shutdown;
        }, 30s));
        CHECK(!controller.failed_participant().has_value());
    }
}

TEST_CASE(autonomous_batch_start_stop_sync_includes_final_step_and_respects_grid_and_manual_stop)
{
    // 1. T == d (stop_at = 1 ms, time_control.step = 1 ms): Controller arms 1 ns stop-sync at step 0,
    //    defers scheduled stop until B finishes step 1 ms, keeps published time at 1 ms and
    //    steps_completed() == 2 (0 ms and 1 ms only, never counting F = 1 ms + 1 ns).
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.stop_at = 1ms;
        c.time_control = TimeControlOptions{.step = 1ms, .start_paused = false};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 1ms));
        ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 1ms));
        std::mutex steps_mutex;
        std::vector<std::int64_t> times_a;
        std::vector<std::int64_t> times_b;
        std::atomic<bool> b_held{false};

        a.set_step_handler([&](SimTime now, SimDuration) {
            if (!controller.runtime().stop_requested())
            {
                const std::lock_guard lock(steps_mutex);
                times_a.push_back(std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
            }
        });
        b.set_step_handler([&](SimTime now, SimDuration) {
            if (!controller.runtime().stop_requested())
            {
                const std::lock_guard lock(steps_mutex);
                times_b.push_back(std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
            }
        });
        b.set_step_hold([&](SimTime now, SimDuration) {
            if (now == SimTime{} + 1ms)
            {
                b_held.store(true, std::memory_order_release);
                return true;
            }
            return false;
        });

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        std::thread tb([&] { b.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        tb.join();

        CHECK(eventually([&] {
            return b_held.load(std::memory_order_acquire) && controller.runtime().now() == SimTime{} + 1ms;
        }, 30s));
        CHECK(!controller.wall_time_to_stop_at().has_value());
        CHECK(controller.runtime().state() == orch::ParticipantState::Running);
        CHECK(!controller.runtime().stop_requested());
        b.release_step();

        CHECK(controller.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        a.stop("done");
        b.stop("done");
        CHECK(controller.wall_time_to_stop_at().has_value());
        CHECK(controller.runtime().now() == SimTime{} + 1ms);
        CHECK_EQ(controller.runtime().steps_completed(), 2u);
        {
            const std::lock_guard lock(steps_mutex);
            check_times_eq("stop_at=1ms times_a", times_a, {0, 1});
            check_times_eq("stop_at=1ms times_b", times_b, {0, 1});
        }
    }

    // 2. Without time_control (d = stop_at = 50 ms): still runs T + 1 ns stop-sync so A (10 ms)
    //    runs 0..50 (6 steps) and B (25 ms) runs 0..50 (3 steps), with controller steps_completed() == 2.
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.stop_at = 50ms;
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 10ms));
        ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 25ms));
        std::mutex steps_mutex;
        std::vector<std::int64_t> times_a;
        std::vector<std::int64_t> times_b;
        a.set_step_handler([&](SimTime now, SimDuration) {
            if (!controller.runtime().stop_requested())
            {
                const std::lock_guard lock(steps_mutex);
                times_a.push_back(std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
            }
        });
        b.set_step_handler([&](SimTime now, SimDuration) {
            if (!controller.runtime().stop_requested())
            {
                const std::lock_guard lock(steps_mutex);
                times_b.push_back(std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
            }
        });

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        std::thread tb([&] { b.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        tb.join();

        CHECK(controller.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        a.stop("done");
        b.stop("done");
        CHECK(controller.wall_time_to_stop_at().has_value());
        CHECK(controller.runtime().now() == SimTime{} + 50ms);
        CHECK_EQ(controller.runtime().steps_completed(), 2u);
        {
            const std::lock_guard lock(steps_mutex);
            check_times_eq("stop_at=50ms times_a", times_a, {0, 10, 20, 30, 40, 50});
            check_times_eq("stop_at=50ms times_b", times_b, {0, 25, 50});
        }
    }

    // 3. Manual stop winning while B is inside final step T = 50 ms: wall_time_to_stop_at() stays
    //    empty even after B finishes step T and SIL Kit shuts down cleanly.
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.stop_at = 50ms;
        c.time_control = TimeControlOptions{.step = 10ms, .start_paused = false};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 10ms));
        ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
        std::atomic<bool> b_held{false};

        a.set_step_handler([](SimTime, SimDuration) {});
        b.set_step_handler([](SimTime, SimDuration) {});
        b.set_step_hold([&](SimTime now, SimDuration) {
            if (now == SimTime{} + 50ms)
            {
                b_held.store(true, std::memory_order_release);
                return true;
            }
            return false;
        });

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        std::thread tb([&] { b.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        tb.join();

        CHECK(eventually([&] {
            return b_held.load(std::memory_order_acquire) && controller.runtime().now() == SimTime{} + 50ms;
        }, 30s));
        controller.runtime().request_stop("manual stop during final step");
        b.release_step();

        CHECK(controller.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        a.stop("done");
        b.stop("done");
        CHECK(!controller.wall_time_to_stop_at().has_value());
        CHECK(controller.runtime().now() == SimTime{} + 50ms);
    }

    // 4. Off-grid stop_at (25 ms with 10 ms time_control step): falls back to stopping at first
    //    controller step >= 25 ms (30 ms) without engaging T + 1 ns stop-sync.
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A"};
        c.stop_at = 25ms;
        c.time_control = TimeControlOptions{.step = 10ms, .start_paused = false};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 10ms));
        a.set_step_handler([](SimTime, SimDuration) {});

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();

        CHECK(controller.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        a.stop("done");
        CHECK(controller.wall_time_to_stop_at().has_value());
        CHECK(controller.runtime().now() == SimTime{} + 30ms);
        CHECK_EQ(controller.runtime().steps_completed(), 4u);
    }
}

TEST_CASE(autonomous_batch_start_abort_during_stop_sync_never_sets_wall_time_to_stop_at)
{
    const InProcessRegistry registry;
    // 1. Deterministic abort while B holds step T = 20 ms via StepHold (keeping B's SIL Kit I/O
    //    thread free so AbortSimulation delivers cleanly): immediately releasing B after abort()
    //    must NEVER let F = T + 1 ns populate wall_time_to_stop_at(), and stop() must not hang.
    for (int round = 0; round < 5; ++round)
    {
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.stop_at = 20ms;
        c.time_control = TimeControlOptions{.step = 10ms, .start_paused = false};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 10ms));
        ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
        std::atomic<bool> b_held{false};
        a.set_step_handler([](SimTime, SimDuration) {});
        b.set_step_handler([](SimTime, SimDuration) {});
        b.set_step_hold([&](SimTime now, SimDuration) {
            if (now == SimTime{} + 20ms)
            {
                b_held.store(true, std::memory_order_release);
                return true;
            }
            return false;
        });

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        std::thread tb([&] { b.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        tb.join();

        CHECK(eventually([&] {
            return b_held.load(std::memory_order_acquire) && controller.runtime().now() == SimTime{} + 20ms;
        }, 30s));
        CHECK(!controller.wall_time_to_stop_at().has_value());
        CHECK(!controller.runtime().stop_requested());

        controller.abort();
        CHECK(controller.runtime().stop_requested());
        CHECK(!controller.wall_time_to_stop_at().has_value());
        b.release_step();

        CHECK(controller.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        a.stop("done");
        b.stop("done");
        controller.stop("cleanup after abort");
        CHECK(!controller.wall_time_to_stop_at().has_value());
    }

    // 2. Concurrent race: release B from StepHold at T = 20 ms and call controller.abort() across
    //    varied micro-delays. Whenever wall_time_to_stop_at() is still empty on abort() return,
    //    F = T + 1 ns must NEVER populate it later before Shutdown.
    const std::chrono::microseconds delays[] = {0us, 0us, 20us, 50us, 100us, 100us, 150us, 200us};
    for (const auto delay : delays)
    {
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.stop_at = 20ms;
        c.time_control = TimeControlOptions{.step = 10ms, .start_paused = false};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 10ms));
        ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
        std::atomic<bool> b_held{false};
        a.set_step_handler([](SimTime, SimDuration) {});
        b.set_step_handler([](SimTime, SimDuration) {});
        b.set_step_hold([&](SimTime now, SimDuration) {
            if (now == SimTime{} + 20ms)
            {
                b_held.store(true, std::memory_order_release);
                return true;
            }
            return false;
        });

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        std::thread tb([&] { b.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        tb.join();

        CHECK(eventually([&] {
            return b_held.load(std::memory_order_acquire) && controller.runtime().now() == SimTime{} + 20ms;
        }, 30s));
        CHECK(!controller.wall_time_to_stop_at().has_value());

        b.release_step();
        if (delay > 0us)
        {
            std::this_thread::sleep_for(delay);
        }
        controller.abort();
        const bool wall_empty_after_abort = !controller.wall_time_to_stop_at().has_value();

        CHECK(controller.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        a.stop("done");
        b.stop("done");
        controller.stop("cleanup after abort");
        if (wall_empty_after_abort)
        {
            CHECK(!controller.wall_time_to_stop_at().has_value());
        }
    }
}

TEST_CASE(autonomous_batch_start_run_gate_and_wait_for_peer_time_state_avoid_lock_inversion)
{
    // Regression: SimulationController::run_gate() must not hold gate_->mutex while calling
    // failed_participant() (which acquires ParticipantRuntime::peers_mutex_), because a caller
    // querying controller.time_state() inside runtime().wait_for_peer()'s predicate acquires
    // peers_mutex_ -> gate_->mutex.
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A"};
        c.stop_at = 20ms;
        c.time_control = TimeControlOptions{.step = 2ms, .start_paused = false, .speed = 1.0};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 2ms));
        std::atomic<int> steps_a{0};
        a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();

        std::atomic<bool> stop_reader{false};
        std::atomic<int> predicate_calls{0};
        std::thread reader([&] {
            while (!stop_reader.load(std::memory_order_acquire) || predicate_calls.load(std::memory_order_acquire) == 0)
            {
                const bool matched = controller.runtime().wait_for_peer(
                    "A",
                    [&](const PeerStatus&) {
                        static_cast<void>(controller.time_state());
                        predicate_calls.fetch_add(1, std::memory_order_release);
                        return true;
                    },
                    scaled_timeout(5s));
                if (!matched)
                {
                    break;
                }
                std::this_thread::yield();
            }
        });

        const auto end = controller.wait_until_finished(scaled_timeout(30s));
        stop_reader.store(true, std::memory_order_release);
        reader.join();
        a.stop("done");

        CHECK(end == std::optional(orch::ParticipantState::Shutdown));
        CHECK(predicate_calls.load(std::memory_order_acquire) > 0);
        CHECK(controller.time_state().paced_steps > 0u);
        CHECK(steps_a.load() >= 11);
        CHECK(controller.wall_time_to_stop_at().has_value());
    }

    // Exercise the autonomous failed-participant freeze path in run_gate() concurrently with
    // wait_for_peer() calling time_state(), followed by set_speed() wakeup and abort() shutdown.
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = false, .speed = 1.0};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
        ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 5ms));
        std::atomic<int> steps_a{0};
        std::atomic<int> steps_b{0};
        a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });
        b.set_step_handler([&](SimTime, SimDuration) { ++steps_b; });

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        std::thread tb([&] { b.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        tb.join();

        CHECK(eventually([&] { return steps_a.load() >= 1 && steps_b.load() >= 1; }, 30s));

        b.stop("departed during paced run");
        std::atomic<int> wait_predicate_calls{0};
        CHECK(controller.runtime().wait_for_peer(
            "B",
            [&](const PeerStatus& status) {
                static_cast<void>(controller.time_state());
                wait_predicate_calls.fetch_add(1, std::memory_order_release);
                return has_finished(status);
            },
            scaled_timeout(30s)));
        CHECK(wait_predicate_calls.load(std::memory_order_acquire) > 0);
        CHECK(controller.failed_participant() == std::optional<std::string>("B"));

        // Wake run_gate() with an immediate release_at() while B is departed, then abort cleanly.
        controller.set_speed(std::nullopt);
        CHECK(controller.runtime().wait_for_peer(
            "A",
            [&](const PeerStatus&) {
                static_cast<void>(controller.time_state());
                return true;
            },
            scaled_timeout(5s)));

        controller.abort();
        CHECK(controller.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        a.stop("cleanup");
        controller.stop("cleanup");
    }
}

TEST_CASE(autonomous_batch_start_sync_boundaries_for_single_step_stop_at)
{
    // 1. T == d boundary cases: T = 2 ns (smallest T > H = 1 ns engaging the internal H = 1 ns
    //    start-sync bridge) and T = 1 ns (boundary staying on the existing (1 ns, 1 ns) path).
    //    In both cases A & B execute 0 and T, and Controller reports logical steps_completed() == 2
    //    (counting neither H nor F).
    for (const std::chrono::nanoseconds stop_at : {2ns, 1ns})
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.stop_at = stop_at;
        c.time_control = TimeControlOptions{.step = stop_at, .start_paused = false};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, stop_at));
        ParticipantRuntime b(autonomous_batch_options("B", registry.uri, stop_at));
        std::mutex steps_mutex;
        std::vector<std::int64_t> times_a;
        std::vector<std::int64_t> times_b;
        a.set_step_handler([&](SimTime now, SimDuration) {
            if (!controller.runtime().stop_requested())
            {
                const std::lock_guard lock(steps_mutex);
                times_a.push_back(to_ns(now));
            }
        });
        b.set_step_handler([&](SimTime now, SimDuration) {
            if (!controller.runtime().stop_requested())
            {
                const std::lock_guard lock(steps_mutex);
                times_b.push_back(to_ns(now));
            }
        });

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        std::thread tb([&] { b.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        tb.join();

        CHECK(controller.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        a.stop("done");
        b.stop("done");
        CHECK(controller.wall_time_to_stop_at().has_value());
        CHECK(controller.runtime().step_error().empty());
        CHECK(controller.runtime().now() == SimTime{stop_at});
        CHECK_EQ(controller.runtime().steps_completed(), 2u);
        {
            const std::lock_guard lock(steps_mutex);
            const std::string label_a = "stop_at=" + std::to_string(stop_at.count()) + "ns times_a";
            const std::string label_b = "stop_at=" + std::to_string(stop_at.count()) + "ns times_b";
            if (stop_at == 1ns)
            {
                // With step == 1 ns, F = T + 1 ns = 2 ns coincides with the peer's next grid step,
                // so a peer may also enter step 2 ns concurrently with Controller's F step before
                // stop_requested() becomes visible; it must still start at 0, run T = 1 ns, and
                // never advance past F = 2 ns.
                const auto check_1ns = [](const std::string& label, const std::vector<std::int64_t>& actual) {
                    if (actual != std::vector<std::int64_t>({0, 1}) && actual != std::vector<std::int64_t>({0, 1, 2}))
                    {
                        throw vehicle_sil::unit::Failure(label + ": actual " + format_times(actual) +
                                                         " not in {[0, 1], [0, 1, 2]}");
                    }
                };
                check_1ns(label_a, times_a);
                check_1ns(label_b, times_b);
            }
            else
            {
                check_times_eq(label_a.c_str(), times_a, {0, stop_at.count()});
                check_times_eq(label_b.c_str(), times_b, {0, stop_at.count()});
            }
        }
    }

    // 2. T == d = 1 ms with start_paused = true -> step(1 ms): pausing at 0 holds before H = 1 ns,
    //    stepping to 1 ms never pauses at 1 ns or counts H/F, and both ECUs run 0 and 1 ms.
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.stop_at = 1ms;
        c.time_control = TimeControlOptions{.step = 1ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 1ms));
        ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 1ms));
        std::mutex steps_mutex;
        std::vector<std::int64_t> times_a;
        std::vector<std::int64_t> times_b;
        a.set_step_handler([&](SimTime now, SimDuration) {
            if (!controller.runtime().stop_requested())
            {
                const std::lock_guard lock(steps_mutex);
                times_a.push_back(std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
            }
        });
        b.set_step_handler([&](SimTime now, SimDuration) {
            if (!controller.runtime().stop_requested())
            {
                const std::lock_guard lock(steps_mutex);
                times_b.push_back(std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
            }
        });

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        std::thread tb([&] { b.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        tb.join();

        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
        CHECK_EQ(controller.runtime().steps_completed(), 1u);
        CHECK(controller.runtime().now() == SimTime{});
        controller.step(1ms);

        CHECK(controller.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        a.stop("done");
        b.stop("done");
        CHECK(controller.wall_time_to_stop_at().has_value());
        CHECK(controller.runtime().step_error().empty());
        CHECK(controller.runtime().now() == SimTime{} + 1ms);
        CHECK_EQ(controller.runtime().steps_completed(), 2u);
        {
            const std::lock_guard lock(steps_mutex);
            check_times_eq("paused stop_at=1ms times_a", times_a, {0, 1});
            check_times_eq("paused stop_at=1ms times_b", times_b, {0, 1});
        }
    }
}

TEST_CASE(autonomous_batch_start_rejects_nonzero_first_step_while_plain_autonomous_joins)
{
    // Hold the simulation at 20 ms via existing StepHold (time gate pause_at).
    // 1. Negative control: a late-joining peer WITH wait_for_controller_ready must fail with
    //    step_error (expected 0, actual 20000000 ns), Running -> Error, and 0 app invocations.
    // 2. Positive control: a late-joining peer WITHOUT wait_for_controller_ready joins cleanly
    //    at 20 ms and continues running subsequent steps.
    const InProcessRegistry registry;
    SimulationControllerOptions c;
    c.registry_uri = registry.uri;
    c.required_participants = {"A"};
    c.time_control = TimeControlOptions{.step = 10ms, .start_paused = false};
    c.autonomous_participants = true;
    SimulationController controller(c);
    controller.pause_at(SimTime{} + 20ms);

    ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 10ms));
    a.set_step_handler([](SimTime, SimDuration) {});

    std::thread ta([&] { a.start(scaled_timeout(60s)); });
    controller.start(scaled_timeout(60s));
    ta.join();

    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{} + 20ms));

    {
        ParticipantRuntime late_batch(autonomous_batch_options("LateBatch", registry.uri, 10ms));
        std::atomic<int> app_calls{0};
        late_batch.set_step_handler([&](SimTime, SimDuration) { ++app_calls; });

        late_batch.start(scaled_timeout(60s));
        CHECK(late_batch.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Error));
        const std::string err = late_batch.step_error();
        CHECK(!err.empty());
        CHECK(err.find("20000000") != std::string::npos);
        CHECK(err.find("expected t=0 ns") != std::string::npos);
        CHECK_EQ(app_calls.load(), 0);
        CHECK_EQ(late_batch.steps_completed(), 0u);
        CHECK(late_batch.now() == SimTime{} + 20ms);
        late_batch.stop("cleanup late batch");
    }

    {
        ParticipantRuntimeOptions join_opts;
        join_opts.participant_name = "LateJoin";
        join_opts.registry_uri = registry.uri;
        join_opts.lifecycle_mode = LifecycleMode::Autonomous;
        join_opts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        ParticipantRuntime late_join(join_opts);
        std::mutex times_mutex;
        std::vector<std::int64_t> join_times;
        late_join.set_step_handler([&](SimTime now, SimDuration) {
            const std::lock_guard lock(times_mutex);
            join_times.push_back(std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
        });

        CHECK(!controller.runtime().peer_first_running("LateJoin"));
        late_join.start(scaled_timeout(60s));
        CHECK(controller.runtime().wait_for_peer("LateJoin", is_running, scaled_timeout(30s)));
        CHECK(eventually([&] {
            const std::lock_guard lock(times_mutex);
            return !join_times.empty();
        }, 30s));
        CHECK(late_join.step_error().empty());
        CHECK(late_join.state() == orch::ParticipantState::Running);

        controller.run_until(SimTime{} + 30ms);
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{} + 30ms));
        CHECK(eventually([&] {
            const std::lock_guard lock(times_mutex);
            return join_times.size() >= 2u;
        }, 30s));
        {
            const std::lock_guard lock(times_mutex);
            check_times_eq("late_join times", join_times, {20, 30});
        }
        controller.runtime().refresh_peer_statuses();
        CHECK(controller.runtime().peer_first_running("LateJoin") == SimTime{} + 20ms);
        CHECK(late_join.step_error().empty());
        late_join.stop("cleanup late join");
    }

    a.stop("cleanup");
    controller.stop("cleanup");
}

TEST_CASE(autonomous_batch_start_individual_stop_obligation_and_races)
{
    const InProcessRegistry registry;
    // 1. Monitoring obligation starts at constructor with zero gap; lifting ONLY B lets B shut
    //    down cleanly while A and C stay monitored and advance to stop_at; stopping A (first ECU)
    //    leaves C running with zero special role for A; is_peer_connected transitions true -> false.
    {
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B", "C"};
        c.stop_at = 40ms;
        c.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);

        CHECK(controller.is_peer_required_running("A"));
        CHECK(controller.is_peer_required_running("B"));
        CHECK(controller.is_peer_required_running("C"));

        std::optional<ParticipantRuntime> a, b, pc;
        a.emplace(autonomous_batch_options("A", registry.uri, 10ms));
        b.emplace(autonomous_batch_options("B", registry.uri, 10ms));
        pc.emplace(autonomous_batch_options("C", registry.uri, 10ms));
        std::atomic<int> a_steps{0}, b_steps{0}, c_steps{0};
        a->set_step_handler([&](SimTime, SimDuration) { a_steps.fetch_add(1, std::memory_order_relaxed); });
        b->set_step_handler([&](SimTime, SimDuration) { b_steps.fetch_add(1, std::memory_order_relaxed); });
        pc->set_step_handler([&](SimTime, SimDuration) { c_steps.fetch_add(1, std::memory_order_relaxed); });

        std::thread ta([&] { a->start(scaled_timeout(60s)); });
        std::thread tb([&] { b->start(scaled_timeout(60s)); });
        std::thread tc([&] { pc->start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        tb.join();
        tc.join();

        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
        CHECK(controller.runtime().is_peer_connected("B"));

        // Preceding global stop predicate (e.g. StopRequests claimed with first != 0, count == 0
        // or TimeCommands::apply("stop")) MUST reject at the peers_mutex_ commitment point and
        // preserve B's must_stay_running obligation.
        const PeerStopAcceptResult rejectedByGlobal =
            controller.accept_individual_stop("B", [] { return true; });
        CHECK(rejectedByGlobal.status == PeerStopAcceptStatus::ControllerNotRunning);
        CHECK(controller.is_peer_required_running("B"));

        // Accept individual stop for B: lifts ONLY B's obligation.
        const PeerStopAcceptResult accB = controller.accept_individual_stop("B", [] { return false; });
        CHECK(accB.status == PeerStopAcceptStatus::Accepted);
        CHECK(controller.is_peer_required_running("A"));
        CHECK(!controller.is_peer_required_running("B"));
        CHECK(controller.is_peer_required_running("C"));

        // B claims cooperative stop via try_claim_stop (first-arrival wins once, second fails),
        // stops, and destroys its ParticipantRuntime (disconnecting from SIL Kit just like an exiting ECU).
        CHECK(b->try_claim_stop("cooperative individual stop"));
        CHECK(!b->try_claim_stop("duplicate stop"));
        b->stop("cooperative individual stop");
        b.reset();
        CHECK(controller.runtime().wait_for_peer(
            "B", [](const PeerStatus& s) { return s.state == orch::ParticipantState::Shutdown; },
            scaled_timeout(30s)));
        CHECK(!controller.failed_participant().has_value());

        // B no longer has a running obligation. A second stop after departure
        // must not promote an inactive target to a required failure.
        CHECK(controller.accept_individual_stop("B").status == PeerStopAcceptStatus::TargetNotRunning);

        // Positive Monitor disconnect confirmation: a query exception MUST leave disconnect
        // unconfirmed (false), and once recovered it returns true for disconnected B.
        {
            const vehicle_sil::detail::MonitorConnectedProbe throwing_probe =
                [](const std::string& who, bool real_connected) -> bool {
                if (who == "B")
                {
                    throw std::runtime_error("injected monitor query failure");
                }
                return real_connected;
            };
            vehicle_sil::detail::set_monitor_connected_probe(&throwing_probe);
            CHECK(!controller.runtime().is_peer_disconnected_confirmed("B"));
            vehicle_sil::detail::set_monitor_connected_probe(nullptr);
            const auto disc_deadline = std::chrono::steady_clock::now() + scaled_timeout(10s);
            while (!controller.runtime().is_peer_disconnected_confirmed("B") &&
                   std::chrono::steady_clock::now() < disc_deadline)
            {
                std::this_thread::sleep_for(5ms);
            }
            CHECK(controller.runtime().is_peer_disconnected_confirmed("B"));
            CHECK(!controller.runtime().is_peer_disconnected_confirmed("A"));
        }

        // Individual completion commit check orders against global stop pending (last under lock).
        CHECK(controller.check_individual_stop_commit([] { return true; }).status ==
              PeerStopAcceptStatus::ControllerNotRunning);
        CHECK(controller.check_individual_stop_commit([] { return false; }).status == PeerStopAcceptStatus::Accepted);

        // Advance to 20ms: A and C continue seamlessly without B.
        controller.run_until(SimTime{} + 20ms);
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{} + 20ms));
        CHECK(!controller.failed_participant().has_value());

        // Stop A (first ECU — zero special role!): C continues cleanly to stop_at = 40ms.
        const PeerStopAcceptResult accA = controller.accept_individual_stop("A");
        CHECK(accA.status == PeerStopAcceptStatus::Accepted);
        CHECK(!controller.is_peer_required_running("A"));
        CHECK(controller.is_peer_required_running("C"));
        CHECK(a->try_claim_stop("cooperative individual stop"));
        a->stop("cooperative individual stop");
        a.reset();
        CHECK(controller.runtime().wait_for_peer(
            "A", [](const PeerStatus& s) { return s.state == orch::ParticipantState::Shutdown; },
            scaled_timeout(30s)));
        CHECK(!controller.failed_participant().has_value());

        controller.resume();
        CHECK(controller.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        CHECK(controller.wall_time_to_stop_at().has_value());
        pc->stop("done");
        pc.reset();
        CHECK(c_steps.load() >= 4);
    }

    // 2. Preceding required departure (A fails before accept_individual_stop("B"), and B leaves
    //    before accept_individual_stop("B")): both reject without lifting obligations, preserving
    //    the known failure in failed_participant().
    {
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 10ms));
        ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
        a.set_step_handler([](SimTime, SimDuration) {});
        b.set_step_handler([](SimTime, SimDuration) {});

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        std::thread tb([&] { b.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        tb.join();
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));

        // A fails via report_failure -> try_claim_stop on A must lose to preceding failure.
        a.report_failure("injected fault");
        CHECK(!a.try_claim_stop("late cooperative stop"));
        CHECK(controller.runtime().wait_for_peer(
            "A", [](const PeerStatus& s) { return s.state == orch::ParticipantState::Error; },
            scaled_timeout(30s)));

        const PeerStopAcceptResult accB = controller.accept_individual_stop("B");
        CHECK(accB.status == PeerStopAcceptStatus::OtherRequiredFailed);
        CHECK(accB.failed_peer == "A");
        CHECK(controller.is_peer_required_running("B"));
        CHECK(controller.failed_participant() == std::optional<std::string>("A"));

        const PeerStopAcceptResult accA = controller.accept_individual_stop("A");
        CHECK(accA.status == PeerStopAcceptStatus::TargetAlreadyLeft);
        CHECK(accA.failed_peer == "A");
        CHECK(controller.is_peer_required_running("A"));

        // Individual completion commit check also catches another required peer failure (A).
        const PeerStopAcceptResult commitRes = controller.check_individual_stop_commit([] { return false; });
        CHECK(commitRes.status == PeerStopAcceptStatus::OtherRequiredFailed);
        CHECK(commitRes.failed_peer == "A");

        // The same refused stop can mean a local failure (A) or a healthy
        // ECU already shut down by the controller (B).
        controller.abort();
        CHECK(b.wait_until_finished(scaled_timeout(30s)) == orch::ParticipantState::Shutdown);
        CHECK(!b.try_claim_stop("late cooperative stop"));
        CHECK(!b.stop_requested());
        CHECK(!b.has_failed());
        CHECK(a.has_failed());
        a.stop("cleanup");
        b.stop("cleanup");
        controller.stop("cleanup");
    }
}

TEST_CASE(autonomous_individual_stop_guarded_preserves_lifecycle_and_obligation_checks)
{
    const InProcessRegistry registry;

    // 1. Non-autonomous controller rejects before invoking with_gate.
    {
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A"};
        c.autonomous_participants = false;
        SimulationController controller(c);
        bool gate_called = false;
        const auto res = controller.accept_individual_stop_guarded(
            "A", [&](const std::function<void()>& commit) {
                gate_called = true;
                commit();
            });
        CHECK(res.has_value());
        CHECK(res->status == PeerStopAcceptStatus::ControllerNotRunning);
        CHECK(!gate_called);
    }

    // 2. Autonomous controller: verifies lifecycle state outside with_gate, preserves obligation
    //    when with_gate declines or global_stop_pending is true, commits once when invoked, and
    //    rejects before invoking with_gate once stopped.
    {
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 10ms));
        ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
        a.set_step_handler([](SimTime, SimDuration) {});
        b.set_step_handler([](SimTime, SimDuration) {});

        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        std::thread tb([&] { b.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        tb.join();
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));

        // Empty gate or gate that skips commit() returns nullopt without lifting obligations.
        CHECK(!controller.accept_individual_stop_guarded("B", {}).has_value());
        CHECK(!controller.accept_individual_stop_guarded("B", [](const std::function<void()>&) {}).has_value());
        CHECK(controller.is_peer_required_running("A"));
        CHECK(controller.is_peer_required_running("B"));

        // Gate invoking commit() with global_stop_pending == true rejects without lifting obligation.
        const auto rejected = controller.accept_individual_stop_guarded(
            "B", [](const std::function<void()>& commit) { commit(); }, [] { return true; });
        CHECK(rejected.has_value());
        CHECK(rejected->status == PeerStopAcceptStatus::ControllerNotRunning);
        CHECK(controller.is_peer_required_running("B"));

        // Gate invoking commit() (even twice) accepts once, queries global_stop_pending once,
        // and lifts only B's obligation.
        int stop_checks = 0;
        const auto accepted = controller.accept_individual_stop_guarded(
            "B",
            [](const std::function<void()>& commit) {
                commit();
                commit();
            },
            [&] {
                ++stop_checks;
                return false;
            });
        CHECK(accepted.has_value());
        CHECK(accepted->status == PeerStopAcceptStatus::Accepted);
        CHECK_EQ(stop_checks, 1);
        CHECK(controller.is_peer_required_running("A"));
        CHECK(!controller.is_peer_required_running("B"));

        // Once controller stops, lifecycle pre-check returns ControllerNotRunning before with_gate.
        controller.stop("done");
        a.stop("cleanup");
        b.stop("cleanup");
        CHECK(a.wait_until_finished(scaled_timeout(30s)) == orch::ParticipantState::Shutdown);
        CHECK(b.wait_until_finished(scaled_timeout(30s)) == orch::ParticipantState::Shutdown);
        bool gate_called_after_stop = false;
        const auto after_stop = controller.accept_individual_stop_guarded(
            "A", [&](const std::function<void()>& commit) {
                gate_called_after_stop = true;
                commit();
            });
        CHECK(after_stop.has_value());
        CHECK(after_stop->status == PeerStopAcceptStatus::ControllerNotRunning);
        CHECK(!gate_called_after_stop);
    }
}

TEST_CASE(autonomous_startup_peer_obligation_commit_and_guard_release)
{
    // 0. Deterministic TimeGate model check: releasing a startup step-0 guard after an arbitrary
    //    startup verification wall delay rebases unpaused step-0 pacing without counting startup
    //    verification wait time as step or gate lateness.
    {
        using detail::TimeGate;
        const auto w = [](int ms) { return TimeGate::Wall::time_point(std::chrono::milliseconds(ms)); };

        TimeGate gate(1.0, 10ms, /*start_paused=*/false);
        gate.guard_from(SimTime{}, w(0));
        CHECK(gate.begin_step(SimTime{}, 10ms, w(10)));
        CHECK(gate.guarded());
        CHECK(gate.step_guarded());

        // Startup checks ran for 490 ms past step 0's initial 10 ms deadline; guard holds lateness at 0.
        CHECK_EQ(gate.state(w(500)).current_lateness.count(), 0);
        gate.release_startup_guard(w(500));
        CHECK(!gate.guarded());
        CHECK(!gate.step_guarded());
        CHECK(gate.release_at() == std::optional<TimeGate::Wall::time_point>(w(510)));

        const TimeState at_release = gate.state(w(500));
        CHECK_EQ(at_release.current_lateness.count(), 0);
        CHECK_EQ(at_release.running_for.count(), 0);
        CHECK_EQ(at_release.late_steps, std::uint64_t{0});

        gate.released(w(510));
        CHECK(gate.begin_step(SimTime{} + 10ms, 10ms, w(510)));
        const TimeState step1 = gate.state(w(510));
        CHECK_EQ(step1.max_gate_lateness.count(), 0);
        CHECK_EQ(step1.max_lateness.count(), 0);
        CHECK_EQ(step1.late_steps, std::uint64_t{0});
    }

    const InProcessRegistry registry;

    // 1. Optional initial peer awaited at startup: guarded at step 0 during startup verification,
    //    rejects commit when global_stop_pending is true without altering obligation, lowers
    //    must_stay_running to false on commit, rebases unpaused step-0 pacing on
    //    release_startup_guard(), still accepts intentional individual stop while Running, and
    //    does not promote an unsolicited departure to a required failure.
    for (const bool intentional_stop : {true, false})
    {
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Diag"};
        c.stop_at = 30ms;
        // Use a slow initial speed (1 s per 10 ms step) while checking post-release lateness so
        // 4-vCPU / TSan scheduling pauses never race a 10 ms deadline, then switch to fastest.
        c.time_control = TimeControlOptions{.step = 10ms, .start_paused = false, .speed = 0.01};
        c.autonomous_participants = true;
        SimulationController controller(c);
        controller.guard_from(SimTime{});
        CHECK(controller.is_peer_required_running("Diag"));

        std::optional<ParticipantRuntime> diag;
        diag.emplace(autonomous_batch_options("Diag", registry.uri, 10ms));
        std::atomic<int> diag_steps{0};
        diag->set_step_handler([&](SimTime, SimDuration) { diag_steps.fetch_add(1, std::memory_order_relaxed); });

        std::thread td([&] { diag->start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        td.join();

        CHECK(eventually([&] { return diag_steps.load() >= 1 && controller.time_state().step_guarded; }, 30s));
        CHECK(controller.runtime().now() == SimTime{});

        // Global stop pending rejects commit and preserves initial obligation.
        CHECK(controller.commit_startup_peer_obligation("Diag", false, [] { return true; }).status ==
              PeerStopAcceptStatus::ControllerNotRunning);
        CHECK(controller.is_peer_required_running("Diag"));

        // Commit optional post-startup obligation (must_stay_running = false).
        const PeerStopAcceptResult committed =
            controller.commit_startup_peer_obligation("Diag", false, [] { return false; });
        CHECK(committed.status == PeerStopAcceptStatus::Accepted);
        CHECK(!controller.is_peer_required_running("Diag"));

        if (intentional_stop)
        {
            // Intentional individual stop remains valid on an optional peer while Running.
            CHECK(controller.accept_individual_stop("Diag").status == PeerStopAcceptStatus::Accepted);
            CHECK(diag->try_claim_stop("cooperative individual stop"));
        }

        diag->stop("depart");
        diag.reset();
        CHECK(controller.runtime().wait_for_peer(
            "Diag", [](const PeerStatus& s) { return s.state == orch::ParticipantState::Shutdown; },
            scaled_timeout(30s)));
        CHECK(!controller.failed_participant().has_value());
        CHECK(controller.accept_individual_stop("Diag").status == PeerStopAcceptStatus::TargetNotRunning);

        // Release startup guard: unpaused pacing rebases to now without counting startup wait time.
        controller.release_startup_guard();
        CHECK_EQ(controller.time_state().current_lateness.count(), 0);
        controller.set_speed(std::nullopt);
        CHECK(controller.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        CHECK(controller.wall_time_to_stop_at().has_value());
        controller.stop("done");
    }

    // 2. If the startup-awaited peer already left before commit_startup_peer_obligation(), the
    //    commit must reject with TargetAlreadyLeft and preserve failed_participant().
    {
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Diag"};
        c.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);

        ParticipantRuntime diag(autonomous_batch_options("Diag", registry.uri, 10ms));
        diag.set_step_handler([](SimTime, SimDuration) {});
        std::thread td([&] { diag.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        td.join();
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));

        diag.report_failure("pre-commit departure");
        CHECK(controller.runtime().wait_for_peer(
            "Diag", [](const PeerStatus& s) { return s.state == orch::ParticipantState::Error; },
            scaled_timeout(30s)));

        const PeerStopAcceptResult rejected = controller.commit_startup_peer_obligation("Diag", false);
        CHECK(rejected.status == PeerStopAcceptStatus::TargetAlreadyLeft);
        CHECK(rejected.failed_peer == "Diag");
        CHECK(controller.is_peer_required_running("Diag"));
        CHECK(controller.failed_participant() == std::optional<std::string>("Diag"));

        controller.abort();
        diag.stop("cleanup");
        controller.stop("cleanup");
    }
}

TEST_CASE(time_gate_startup_guard_early_unpause_and_still_paused_accounting)
{
    using detail::TimeGate;
    const auto w = [](int ms) { return TimeGate::Wall::time_point(std::chrono::milliseconds(ms)); };

    for (const std::optional<double> speed : {std::optional<double>{1.0}, std::optional<double>{}})
    {
        // 1. Early unpause (resume, step, run_until) while step 0 is still held by startup guard:
        //    pause time accumulated before unpause is preserved, unpaused wait behind the startup
        //    guard is discounted without driving running_for negative or charging lateness, and
        //    total wall time (running_for + paused_for) remains >= paused_for.
        for (const int kind : {1, 2, 3})
        {
            TimeGate gate(speed, 2ms, /*start_paused=*/true);
            gate.guard_from(SimTime{}, w(0));
            CHECK(gate.begin_step(SimTime{}, 10ms, w(0)));
            CHECK(gate.paused());
            CHECK(gate.guarded());

            if (kind == 1)
            {
                gate.resume(w(80));
            }
            else if (kind == 2)
            {
                gate.step(10ms, w(80));
            }
            else
            {
                gate.run_until(SimTime{} + 10ms, w(80));
            }
            CHECK(!gate.paused());
            CHECK(gate.guarded());
            CHECK(!gate.release_at().has_value());

            gate.release_startup_guard(w(100));
            CHECK(!gate.guarded());
            CHECK(!gate.step_guarded());
            const TimeState at_release = gate.state(w(100));
            CHECK_EQ(at_release.paused_for, 80ms);
            CHECK_EQ(at_release.running_for, 0ns);
            CHECK_EQ(at_release.current_lateness.count(), 0);

            gate.released(w(110));
            const TimeState mid_release = gate.state(w(110));
            CHECK(mid_release.running_for >= 0ns);
            CHECK((mid_release.running_for + mid_release.paused_for) >= mid_release.paused_for);

            static_cast<void>(gate.begin_step(SimTime{} + 10ms, 10ms, w(110)));
            const TimeState after_step = gate.state(w(110));
            CHECK_EQ(after_step.paused, kind != 1);
            CHECK_EQ(after_step.paused_for, 80ms);
            CHECK_EQ(after_step.running_for, 10ms);
            CHECK_EQ(after_step.running_for + after_step.paused_for, 90ms);
            CHECK_EQ(after_step.max_lateness.count(), 0);
            CHECK_EQ(after_step.max_gate_lateness.count(), 0);
        }

        // 2. Control order: still start_paused when release_startup_guard runs, resumed afterwards.
        {
            TimeGate gate(speed, 2ms, /*start_paused=*/true);
            gate.guard_from(SimTime{}, w(0));
            CHECK(gate.begin_step(SimTime{}, 10ms, w(0)));
            gate.release_startup_guard(w(100));
            CHECK(gate.paused());
            CHECK(!gate.guarded());
            const TimeState at_release = gate.state(w(100));
            CHECK_EQ(at_release.paused_for, 100ms);
            CHECK_EQ(at_release.running_for, 0ns);

            gate.resume(w(120));
            gate.released(w(130));
            static_cast<void>(gate.begin_step(SimTime{} + 10ms, 10ms, w(130)));
            const TimeState after_step = gate.state(w(130));
            CHECK(!after_step.paused);
            CHECK_EQ(after_step.paused_for, 120ms);
            CHECK_EQ(after_step.running_for, 10ms);
            CHECK_EQ(after_step.running_for + after_step.paused_for, 130ms);
            CHECK_EQ(after_step.max_lateness.count(), 0);
            CHECK_EQ(after_step.max_gate_lateness.count(), 0);
        }

        // 3. Early resume followed by re-pause before release_startup_guard: the 20 ms unpaused
        //    startup-guard wait is still discounted when the gate is paused again at release.
        {
            TimeGate gate(speed, 2ms, /*start_paused=*/true);
            gate.guard_from(SimTime{}, w(0));
            CHECK(gate.begin_step(SimTime{}, 10ms, w(0)));
            gate.resume(w(30));
            gate.pause(w(50));
            CHECK(gate.paused());
            gate.release_startup_guard(w(100));
            CHECK(gate.paused());
            gate.resume(w(120));
            gate.released(w(130));
            static_cast<void>(gate.begin_step(SimTime{} + 10ms, 10ms, w(130)));
            const TimeState after_step = gate.state(w(130));
            CHECK_EQ(after_step.paused_for, 100ms);
            CHECK_EQ(after_step.running_for, 10ms);
            CHECK_EQ(after_step.running_for + after_step.paused_for, 110ms);
            CHECK_EQ(after_step.max_lateness.count(), 0);
        }

        // 4. Non-monotonic wall timestamps (wall < *first_ and wall < paused_since_) do not violate
        //    std::clamp preconditions or subtract negative pause deltas, and subsequent steps remain clean.
        {
            // 4a. Unpaused at release with wall < *first_.
            TimeGate gate(speed, 2ms, /*start_paused=*/true);
            gate.guard_from(SimTime{}, w(100));
            CHECK(gate.begin_step(SimTime{}, 10ms, w(100)));
            gate.resume(w(120));
            gate.release_startup_guard(w(50));
            CHECK(!gate.guarded());
            const TimeState at_release = gate.state(w(50));
            CHECK_EQ(at_release.paused_for, 20ms);
            CHECK_EQ(at_release.running_for, 0ns);

            gate.released(w(60));
            static_cast<void>(gate.begin_step(SimTime{} + 10ms, 10ms, w(130)));
            const TimeState after_step = gate.state(w(130));
            CHECK_EQ(after_step.paused_for, 20ms);
            CHECK_EQ(after_step.running_for, 10ms);
        }
        {
            // 4b. Still paused at release with wall < *first_ and wall < paused_since_.
            TimeGate gate(speed, 2ms, /*start_paused=*/true);
            gate.guard_from(SimTime{}, w(100));
            CHECK(gate.begin_step(SimTime{}, 10ms, w(100)));
            gate.release_startup_guard(w(50));
            CHECK(gate.paused());
            CHECK(!gate.guarded());
            const TimeState at_first = gate.state(w(100));
            CHECK_EQ(at_first.paused_for, 0ns);
            CHECK_EQ(at_first.running_for, 0ns);

            gate.resume(w(120));
            gate.released(w(130));
            static_cast<void>(gate.begin_step(SimTime{} + 10ms, 10ms, w(130)));
            const TimeState after_step = gate.state(w(130));
            CHECK_EQ(after_step.paused_for, 20ms);
            CHECK_EQ(after_step.running_for, 10ms);
            CHECK_EQ(after_step.max_lateness.count(), 0);
        }
        {
            // 4c. Re-paused with *first_ < wall < paused_since_: no negative pause delta and clean resume.
            TimeGate gate(speed, 2ms, /*start_paused=*/true);
            gate.guard_from(SimTime{}, w(0));
            CHECK(gate.begin_step(SimTime{}, 10ms, w(0)));
            gate.resume(w(30));
            gate.pause(w(100));
            gate.release_startup_guard(w(80));
            CHECK(gate.paused());
            CHECK(!gate.guarded());
            const TimeState at_release = gate.state(w(80));
            CHECK_EQ(at_release.paused_for, 30ms);
            CHECK_EQ(at_release.running_for, 0ns);

            gate.resume(w(90));
            gate.released(w(100));
            static_cast<void>(gate.begin_step(SimTime{} + 10ms, 10ms, w(100)));
            const TimeState after_step = gate.state(w(100));
            CHECK_EQ(after_step.paused_for, 40ms);
            CHECK_EQ(after_step.running_for, 10ms);
            CHECK_EQ(after_step.max_lateness.count(), 0);
        }
    }
}

TEST_CASE(autonomous_batch_start_window_abort_skips_first_step_without_poll_race)
{
    // Aborting the start window in autonomous_participants mode must skip
    // complete_communication_ready() deterministically even if the window thread returns before
    // the main thread's give_up() runs, leaving every autonomous peer at 0 steps in both A->B and
    // B->A readiness orders, and allowing the same participant names to start cleanly next.
    for (const bool reverse_order : {false, true})
    {
        const InProcessRegistry registry;
        for (const bool wait_for_cancel : {false, true})
        {
            SimulationControllerOptions c;
            c.registry_uri = registry.uri;
            c.required_participants = {"A", "B"};
            c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
            c.autonomous_participants = true;
            std::atomic<bool> saw_ready{false};
            SimulationController controller(c);
            controller.runtime().set_peer_status_observer([&](const std::string& name, const PeerStatus& status) {
                if (name == "SimulationController" && status.state == orch::ParticipantState::ReadyToRun)
                {
                    saw_ready.store(true);
                }
            });

            std::atomic<bool> stop_flag{false};
            std::atomic<bool> window_aborted{false};
            controller.set_start_window([&](const StartWindow& window) {
                // Either return immediately or keep the window open until give_up wins.
                // In the latter case no release can have been committed before cancellation.
                stop_flag.store(true, std::memory_order_release);
                if (wait_for_cancel)
                {
                    controller.runtime().wake_waiters();
                    CHECK(eventually([&] { return window.cancelled(); }, 30s));
                }
                window_aborted.store(true, std::memory_order_release);
            });

            ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
            ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
            std::atomic<int> steps_a{0};
            std::atomic<int> steps_b{0};
            a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });
            b.set_step_handler([&](SimTime, SimDuration) { ++steps_b; });

            ParticipantRuntime* first = reverse_order ? &b : &a;
            ParticipantRuntime* second = reverse_order ? &a : &b;
            std::atomic<bool> cancel_peers{false};
            struct CancelJoinPeer
            {
                std::atomic<bool>& cancel;
                ParticipantRuntime* peer = nullptr;
                std::thread* thread = nullptr;
                ~CancelJoinPeer()
                {
                    cancel.store(true, std::memory_order_release);
                    if (peer)
                    {
                        peer->wake_waiters();
                    }
                    if (thread && thread->joinable())
                    {
                        thread->join();
                    }
                }
            };
            std::thread tFirst([&] {
                try
                {
                    first->start(scaled_timeout(30s), [&] {
                        return cancel_peers.load(std::memory_order_acquire) ? std::string("cancelled") : std::string{};
                    });
                }
                catch (const std::exception&)
                {
                }
            });
            CancelJoinPeer join_first{cancel_peers, first, &tFirst};
            CHECK(eventually([&] { return first->state() == orch::ParticipantState::CommunicationInitialized; }, 30s));
            std::thread tSecond([&] {
                try
                {
                    second->start(scaled_timeout(30s), [&] {
                        return cancel_peers.load(std::memory_order_acquire) ? std::string("cancelled") : std::string{};
                    });
                }
                catch (const std::exception&)
                {
                }
            });
            CancelJoinPeer join_second{cancel_peers, second, &tSecond};
            CHECK(eventually([&] { return second->state() == orch::ParticipantState::CommunicationInitialized; }, 30s));

            std::string error;
            try
            {
                controller.start(scaled_timeout(30s), [&] {
                    return stop_flag.load(std::memory_order_acquire) ? std::string("stopped while holding")
                                                                     : std::string{};
                });
            }
            catch (const std::runtime_error& e)
            {
                error = e.what();
            }
            CHECK(error.find("the start was given up, state: ") != std::string::npos);
            CHECK(error.ends_with(": stopped while holding"));
            CHECK(window_aborted.load(std::memory_order_acquire));
            CHECK(controller.runtime().state() != orch::ParticipantState::Running);
            CHECK_EQ(steps_a.load(), 0);
            CHECK_EQ(steps_b.load(), 0);

            cancel_peers.store(true, std::memory_order_release);
            a.wake_waiters();
            b.wake_waiters();
            tFirst.join();
            tSecond.join();
            a.stop("cleanup");
            b.stop("cleanup");
            controller.stop("cleanup");
            CHECK(!saw_ready.load());
            CHECK_EQ(steps_a.load(), 0);
            CHECK_EQ(steps_b.load(), 0);
        }

        // Next run with the same participant names starts cleanly at t=0.
        {
            SimulationControllerOptions c;
            c.registry_uri = registry.uri;
            c.required_participants = {"A", "B"};
            c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
            c.autonomous_participants = true;
            SimulationController controller(c);
            ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
            ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
            std::atomic<int> steps_a{0};
            std::atomic<int> steps_b{0};
            a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });
            b.set_step_handler([&](SimTime, SimDuration) { ++steps_b; });
            std::thread ta([&] { a.start(scaled_timeout(60s)); });
            std::thread tb([&] { b.start(scaled_timeout(60s)); });
            controller.start(scaled_timeout(60s));
            ta.join();
            tb.join();
            CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
            CHECK(eventually([&] { return steps_a.load() == 1 && steps_b.load() == 1; }, 30s));
            a.stop("done");
            b.stop("done");
            controller.stop("done");
        }
    }
}

namespace {

// The caller can still give up after committing the window, while waiting for Running.
// ReadyToRun releases the autonomous peers independently of whether start() returns.
void check_batch_start_race(SimulationController& controller, const std::string& uri, const std::atomic<bool>& stop_flag,
                            const std::string& reason, const std::function<void()>& race)
{
    auto released = std::make_shared<std::atomic<bool>>(false);
    controller.runtime().set_peer_status_observer([released](const std::string& name, const PeerStatus& status) {
        if (name == "SimulationController" && status.state == orch::ParticipantState::ReadyToRun)
        {
            released->store(true);
        }
    });

    std::vector<std::int64_t> steps_a;
    std::vector<std::int64_t> steps_b;
    ParticipantRuntime a(autonomous_batch_options("A", uri, 5ms));
    ParticipantRuntime b(autonomous_batch_options("B", uri, 10ms));
    std::atomic<int> stepped{0};
    a.set_step_handler([&](SimTime now, SimDuration) {
        steps_a.push_back(to_ns(now));
        ++stepped;
    });
    b.set_step_handler([&](SimTime now, SimDuration) {
        steps_b.push_back(to_ns(now));
        ++stepped;
    });

    std::atomic<bool> cancel_peers{false};
    const auto gave_up = [](const std::string& message, const std::string& name, const std::string& why) {
        return message.starts_with("SIL Kit lifecycle of '" + name + "': the start was given up, state: ") &&
               message.ends_with(": " + why);
    };
    const auto start_peer = [&](ParticipantRuntime& peer, const std::string& name) {
        try
        {
            peer.start(scaled_timeout(30s), [&] { return cancel_peers.load() ? std::string("stop") : std::string{}; });
        }
        catch (const std::runtime_error& e)
        {
            if (!cancel_peers.load() || !gave_up(e.what(), name, "stop"))
            {
                throw;
            }
        }
    };
    auto ta = std::async(std::launch::async, start_peer, std::ref(a), "A");
    auto tb = std::async(std::launch::async, start_peer, std::ref(b), "B");
    auto trigger = std::async(std::launch::async, race);
    bool started = false;
    try
    {
        controller.start(scaled_timeout(30s), [&] { return stop_flag.load() ? reason : std::string{}; });
        started = true;
    }
    catch (const std::runtime_error& e)
    {
        const std::string message = e.what();
        if (!stop_flag.load() || (message != "SimulationController: the start was given up: " + reason &&
                                  !gave_up(message, "SimulationController", reason)))
        {
            throw;
        }
    }
    trigger.get();

    // The queued transition can arrive during cleanup. Cancel only peers still waiting
    // for release, then inspect the complete step histories once callbacks have stopped.
    const bool advance = started || released->load();
    if (advance)
    {
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
        CHECK(eventually([&] { return stepped.load() == 2; }, 30s));
    }
    else
    {
        cancel_peers.store(true);
        a.wake_waiters();
        b.wake_waiters();
    }
    ta.get();
    tb.get();
    a.stop("done");
    b.stop("done");
    const auto state = controller.runtime().state();
    controller.stop("done");
    if (released->load())
    {
        CHECK(!controller.runtime().complete_communication_ready());
    }
    else
    {
        CHECK(!advance);
        CHECK(state != orch::ParticipantState::Running);
        CHECK(steps_a.empty() && steps_b.empty());
    }
    for (const auto* steps : {&steps_a, &steps_b})
    {
        CHECK(steps->size() <= 1);
        CHECK(steps->empty() || steps->front() == 0);
        CHECK(!advance || steps->size() == 1);
    }
}

} // namespace

TEST_CASE(autonomous_batch_start_stop_vs_release_race_never_double_completes)
{
    // Race a concurrent release signal against a concurrent stop/abort across multiple rounds:
    // only a released controller can let either peer step at t=0.
    for (int round = 0; round < 8; ++round)
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);

        std::mutex mu;
        std::condition_variable cv;
        bool window_open = false;
        bool release_asked = false;
        bool stop_asked = false;
        std::atomic<bool> stop_flag{false};

        controller.set_start_window([&](const StartWindow& window) {
            {
                const std::lock_guard lock(mu);
                window_open = true;
            }
            cv.notify_all();
            std::unique_lock lock(mu);
            cv.wait_for(lock, scaled_timeout(30s), [&] { return release_asked || stop_asked || window.cancelled(); });
        });

        check_batch_start_race(controller, registry.uri, stop_flag, "stopped", [&] {
            {
                std::unique_lock lock(mu);
                cv.wait_for(lock, scaled_timeout(30s), [&] { return window_open; });
            }
            std::thread t_rel([&] {
                {
                    const std::lock_guard lock(mu);
                    release_asked = true;
                }
                cv.notify_all();
            });
            std::thread t_stop([&] {
                if ((round % 2) == 1)
                {
                    std::this_thread::yield();
                }
                stop_flag.store(true, std::memory_order_release);
                {
                    const std::lock_guard lock(mu);
                    stop_asked = true;
                }
                cv.notify_all();
                controller.runtime().wake_waiters();
            });
            t_rel.join();
            t_stop.join();
        });
    }
}

TEST_CASE(autonomous_batch_start_linearizes_abort_vs_release_under_coordinated_race)
{
    // Directly coordinate caller-thread give_up() against window-thread exit across microsecond
    // offsets, including stops while the released controller is still starting.
    const std::array<int, 4> delays_us{0, 20, 50, 100};
    for (int round = 0; round < 16; ++round)
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A", "B"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);

        std::atomic<bool> window_entered{false};
        std::atomic<bool> arm_race{false};
        std::atomic<bool> stop_flag{false};
        const int delay_us = delays_us[static_cast<std::size_t>(round) % delays_us.size()];

        controller.set_start_window([&](const StartWindow& window) {
            window_entered.store(true, std::memory_order_release);
            CHECK(eventually([&] { return arm_race.load(std::memory_order_acquire) || window.cancelled(); }, 30s));
            if (delay_us > 0)
            {
                std::this_thread::sleep_for(std::chrono::microseconds(delay_us));
            }
        });

        check_batch_start_race(controller, registry.uri, stop_flag, "operator stop", [&] {
            CHECK(eventually([&] { return window_entered.load(std::memory_order_acquire); }, 30s));
            arm_race.store(true, std::memory_order_release);
            if ((round / 4) % 2 == 1 && delay_us > 0)
            {
                std::this_thread::sleep_for(std::chrono::microseconds(delay_us));
            }
            stop_flag.store(true, std::memory_order_release);
            controller.runtime().wake_waiters();
        });
    }
}

TEST_CASE(autonomous_batch_start_post_release_give_up_fails_hung_peer)
{
    // After the start window releases with timeout == kNoStartLimit (as Runner uses), a required
    // autonomous peer stuck in CommunicationInitialized must still fail via give_up() instead of
    // returning normally from SimulationController::start().
    const InProcessRegistry registry;
    SimulationControllerOptions c;
    c.registry_uri = registry.uri;
    c.required_participants = {"A", "B"};
    c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
    c.autonomous_participants = true;
    SimulationController controller(c);

    std::atomic<bool> released{false};
    std::atomic<bool> timeout_fired{false};
    controller.set_start_window([&](const StartWindow&) {
        released.store(true, std::memory_order_release);
    });

    ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
    ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
    a.set_step_handler([](SimTime, SimDuration) {});
    b.set_step_handler([](SimTime, SimDuration) {});
    // Keep B in CommunicationInitialized even after the controller releases ReadyToRun.
    b.set_communication_ready_handler_async([] {});

    struct JoinOnExit
    {
        std::thread* t = nullptr;
        ~JoinOnExit()
        {
            if (t && t->joinable())
            {
                t->join();
            }
        }
    };

    std::atomic<bool> cancel_peers{false};
    std::thread ta([&] {
        try
        {
            a.start(scaled_timeout(30s), [&] {
                return cancel_peers.load(std::memory_order_acquire) ? std::string("stop") : std::string{};
            });
        }
        catch (const std::exception&)
        {
        }
    });
    JoinOnExit join_a{&ta};
    std::thread tb([&] {
        try
        {
            b.start(scaled_timeout(30s), [&] {
                return cancel_peers.load(std::memory_order_acquire) ? std::string("stop") : std::string{};
            });
        }
        catch (const std::exception&)
        {
        }
    });
    JoinOnExit join_b{&tb};

    std::thread timer([&] {
        CHECK(eventually([&] { return released.load(std::memory_order_acquire); }, 30s));
        std::this_thread::sleep_for(250ms);
        timeout_fired.store(true, std::memory_order_release);
        controller.runtime().wake_waiters();
    });
    JoinOnExit join_timer{&timer};

    bool threw = false;
    std::string err;
    try
    {
        controller.start(kNoStartLimit, [&] {
            return timeout_fired.load(std::memory_order_acquire) ? std::string("post-hold start_timeout_ms")
                                                                 : std::string{};
        });
    }
    catch (const std::exception& e)
    {
        threw = true;
        err = e.what();
    }
    timer.join();
    CHECK(threw);
    CHECK(err.find("post-hold start_timeout_ms") != std::string::npos);
    CHECK(b.state() == orch::ParticipantState::CommunicationInitialized);

    cancel_peers.store(true, std::memory_order_release);
    a.wake_waiters();
    b.wake_waiters();
    ta.join();
    tb.join();
    a.stop("done");
    b.stop("done");
    controller.stop("done");
}

TEST_CASE(autonomous_batch_start_serializes_stateful_give_up_under_tsan)
{
    // A caller-supplied give_up callable with unsynchronized mutable state must never be invoked
    // concurrently by SimulationController::start() and run_window() (verified under TSan).
    for (int round = 0; round < 6; ++round)
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);

        std::atomic<bool> window_open{false};
        std::atomic<bool> release_window{false};
        controller.set_start_window([&](const StartWindow& window) {
            window_open.store(true, std::memory_order_release);
            CHECK(eventually([&] { return release_window.load(std::memory_order_acquire) || window.cancelled(); }, 30s));
        });

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
        a.set_step_handler([](SimTime, SimDuration) {});
        struct JoinOnExit
        {
            std::thread* t = nullptr;
            ~JoinOnExit()
            {
                if (t && t->joinable())
                {
                    t->join();
                }
            }
        };
        std::thread ta([&] { a.start(scaled_timeout(30s)); });
        JoinOnExit join_a{&ta};
        std::thread releaser([&] {
            CHECK(eventually([&] { return window_open.load(std::memory_order_acquire); }, 30s));
            std::this_thread::sleep_for(15ms);
            release_window.store(true, std::memory_order_release);
        });
        JoinOnExit join_releaser{&releaser};

        // Plain unsynchronized state mutated on every give_up invocation, strictly on caller thread.
        const auto caller_thread_id = std::this_thread::get_id();
        std::atomic<std::size_t> off_caller_calls{0};
        std::size_t calls = 0;
        std::string last_note;
        controller.start(scaled_timeout(30s), [&]() -> std::string {
            if (std::this_thread::get_id() != caller_thread_id)
            {
                off_caller_calls.fetch_add(1, std::memory_order_relaxed);
            }
            ++calls;
            last_note = "call-" + std::to_string(calls);
            return {};
        });
        releaser.join();
        ta.join();
        CHECK(calls > 0);
        CHECK_EQ(off_caller_calls.load(), 0u);
        CHECK(!last_note.empty());
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
        a.stop("done");
        controller.stop("done");
    }
}

TEST_CASE(autonomous_batch_start_one_shot_give_up_runs_only_on_caller_thread)
{
    // A one-shot give_up predicate (returning a reason once via exchange(false)) must run
    // exclusively on the calling thread of SimulationController::start() in both startup orders
    // (A->B and B->A), with both a finite timeout and kNoStartLimit, preserving the exact reason
    // (never falling through to StartTimeoutError or hanging) and leaving both peers at 0 steps,
    // followed by a clean subsequent startup with the same participant names.
    for (const bool no_limit : {false, true})
    {
        for (const bool reverse_order : {false, true})
        {
            const InProcessRegistry registry;
            {
                SimulationControllerOptions c;
                c.registry_uri = registry.uri;
                c.required_participants = {"A", "B"};
                c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
                c.autonomous_participants = true;
                SimulationController controller(c);

                std::atomic<bool> stop_flag{false};
                controller.set_start_window([&](const StartWindow&) {
                    stop_flag.store(true, std::memory_order_release);
                });

                ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
                ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
                std::atomic<int> steps_a{0};
                std::atomic<int> steps_b{0};
                a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });
                b.set_step_handler([&](SimTime, SimDuration) { ++steps_b; });

                ParticipantRuntime* first = reverse_order ? &b : &a;
                ParticipantRuntime* second = reverse_order ? &a : &b;
                std::atomic<bool> cancel_peers{false};
                struct CancelJoinPeer
                {
                    std::atomic<bool>& cancel;
                    ParticipantRuntime* peer = nullptr;
                    std::thread* thread = nullptr;
                    ~CancelJoinPeer()
                    {
                        cancel.store(true, std::memory_order_release);
                        if (peer)
                        {
                            peer->wake_waiters();
                        }
                        if (thread && thread->joinable())
                        {
                            thread->join();
                        }
                    }
                };
                std::thread tFirst([&] {
                    try
                    {
                        first->start(scaled_timeout(30s), [&] {
                            return cancel_peers.load(std::memory_order_acquire) ? std::string("cancelled")
                                                                                : std::string{};
                        });
                    }
                    catch (const std::exception&)
                    {
                    }
                });
                CancelJoinPeer join_first{cancel_peers, first, &tFirst};
                CHECK(eventually([&] { return first->state() == orch::ParticipantState::CommunicationInitialized; }, 30s));
                std::thread tSecond([&] {
                    try
                    {
                        second->start(scaled_timeout(30s), [&] {
                            return cancel_peers.load(std::memory_order_acquire) ? std::string("cancelled")
                                                                                : std::string{};
                        });
                    }
                    catch (const std::exception&)
                    {
                    }
                });
                CancelJoinPeer join_second{cancel_peers, second, &tSecond};
                CHECK(eventually([&] { return second->state() == orch::ParticipantState::CommunicationInitialized; }, 30s));

                std::atomic<std::size_t> caller_calls{0};
                std::atomic<std::size_t> off_caller_calls{0};
                std::atomic<bool> threw_timeout{false};
                std::atomic<bool> threw_runtime{false};
                std::string caught_message;

                const auto run_start = [&] {
                    const auto caller_thread_id = std::this_thread::get_id();
                    try
                    {
                        controller.start(no_limit ? kNoStartLimit : scaled_timeout(15s), [&]() -> std::string {
                            if (std::this_thread::get_id() == caller_thread_id)
                            {
                                caller_calls.fetch_add(1, std::memory_order_relaxed);
                            }
                            else
                            {
                                off_caller_calls.fetch_add(1, std::memory_order_relaxed);
                            }
                            if (!stop_flag.exchange(false, std::memory_order_acq_rel))
                            {
                                return {};
                            }
                            return "one-shot-stop";
                        });
                    }
                    catch (const StartTimeoutError& ex)
                    {
                        threw_timeout.store(true, std::memory_order_release);
                        caught_message = ex.what();
                    }
                    catch (const std::runtime_error& ex)
                    {
                        threw_runtime.store(true, std::memory_order_release);
                        caught_message = ex.what();
                    }
                };

                if (no_limit)
                {
                    // Guard kNoStartLimit with an outer future timeout so a regression fails fast.
                    std::promise<void> done;
                    auto future = done.get_future();
                    std::thread starter([&] {
                        run_start();
                        done.set_value();
                    });
                    const bool finished = future.wait_for(scaled_timeout(15s)) == std::future_status::ready;
                    if (!finished)
                    {
                        controller.runtime().request_stop("watchdog");
                        controller.runtime().wake_waiters();
                    }
                    starter.join();
                    CHECK(finished);
                }
                else
                {
                    run_start();
                }

                CHECK(caller_calls.load() > 0u);
                CHECK_EQ(off_caller_calls.load(), 0u);
                CHECK(!threw_timeout.load());
                CHECK(threw_runtime.load());
                CHECK(caught_message.find("one-shot-stop") != std::string::npos);
                CHECK(controller.runtime().state() != orch::ParticipantState::Running);
                CHECK_EQ(steps_a.load(), 0);
                CHECK_EQ(steps_b.load(), 0);

                cancel_peers.store(true, std::memory_order_release);
                a.wake_waiters();
                b.wake_waiters();
                tFirst.join();
                tSecond.join();
                a.stop("cleanup");
                b.stop("cleanup");
                controller.stop("cleanup");
                CHECK_EQ(steps_a.load(), 0);
                CHECK_EQ(steps_b.load(), 0);
            }

            // Subsequent normal startup with the same participant names succeeds cleanly at 0 ms.
            {
                SimulationControllerOptions c;
                c.registry_uri = registry.uri;
                c.required_participants = {"A", "B"};
                c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
                c.autonomous_participants = true;
                SimulationController controller(c);
                ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
                ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
                std::atomic<int> steps_a{0};
                std::atomic<int> steps_b{0};
                a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });
                b.set_step_handler([&](SimTime, SimDuration) { ++steps_b; });
                std::thread ta([&] { a.start(scaled_timeout(60s)); });
                std::thread tb([&] { b.start(scaled_timeout(60s)); });
                controller.start(scaled_timeout(60s));
                ta.join();
                tb.join();
                CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
                CHECK(eventually([&] { return steps_a.load() == 1 && steps_b.load() == 1; }, 30s));
                a.stop("done");
                b.stop("done");
                controller.stop("done");
            }
        }
    }
}

TEST_CASE(autonomous_batch_start_give_up_exception_and_direct_stop_abort_cleanly)
{
    // 1. An exception thrown by give_up() propagates unchanged on the calling thread with 0 steps
    //    executed on autonomous peers, and a subsequent normal startup succeeds cleanly at 0 ms.
    {
        const InProcessRegistry registry;
        {
            SimulationControllerOptions c;
            c.registry_uri = registry.uri;
            c.required_participants = {"A", "B"};
            c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
            c.autonomous_participants = true;
            SimulationController controller(c);

            std::atomic<bool> throw_flag{false};
            controller.set_start_window([&](const StartWindow&) {
                throw_flag.store(true, std::memory_order_release);
            });

            ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
            ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
            std::atomic<int> steps_a{0};
            std::atomic<int> steps_b{0};
            a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });
            b.set_step_handler([&](SimTime, SimDuration) { ++steps_b; });

            std::atomic<bool> cancel_peers{false};
            struct CancelJoinPeer
            {
                std::atomic<bool>& cancel;
                ParticipantRuntime* peer = nullptr;
                std::thread* thread = nullptr;
                ~CancelJoinPeer()
                {
                    cancel.store(true, std::memory_order_release);
                    if (peer)
                    {
                        peer->wake_waiters();
                    }
                    if (thread && thread->joinable())
                    {
                        thread->join();
                    }
                }
            };
            std::thread ta([&] {
                try
                {
                    a.start(scaled_timeout(30s), [&] {
                        return cancel_peers.load(std::memory_order_acquire) ? std::string("cancelled") : std::string{};
                    });
                }
                catch (const std::exception&)
                {
                }
            });
            CancelJoinPeer join_a{cancel_peers, &a, &ta};
            std::thread tb([&] {
                try
                {
                    b.start(scaled_timeout(30s), [&] {
                        return cancel_peers.load(std::memory_order_acquire) ? std::string("cancelled") : std::string{};
                    });
                }
                catch (const std::exception&)
                {
                }
            });
            CancelJoinPeer join_b{cancel_peers, &b, &tb};
            CHECK(eventually([&] {
                return a.state() == orch::ParticipantState::CommunicationInitialized &&
                       b.state() == orch::ParticipantState::CommunicationInitialized;
            }, 30s));

            const auto caller_thread_id = std::this_thread::get_id();
            std::atomic<std::size_t> off_caller_calls{0};
            std::string caught_message;
            try
            {
                controller.start(scaled_timeout(30s), [&]() -> std::string {
                    if (std::this_thread::get_id() != caller_thread_id)
                    {
                        off_caller_calls.fetch_add(1, std::memory_order_relaxed);
                    }
                    if (throw_flag.load(std::memory_order_acquire))
                    {
                        throw std::runtime_error("boom");
                    }
                    return {};
                });
            }
            catch (const std::runtime_error& ex)
            {
                caught_message = ex.what();
            }

            CHECK_EQ(off_caller_calls.load(), 0u);
            CHECK(caught_message == "boom");
            CHECK(controller.runtime().state() != orch::ParticipantState::Running);
            CHECK_EQ(steps_a.load(), 0);
            CHECK_EQ(steps_b.load(), 0);

            cancel_peers.store(true, std::memory_order_release);
            a.wake_waiters();
            b.wake_waiters();
            ta.join();
            tb.join();
            a.stop("cleanup");
            b.stop("cleanup");
            controller.stop("cleanup");
            CHECK_EQ(steps_a.load(), 0);
            CHECK_EQ(steps_b.load(), 0);
        }

        {
            SimulationControllerOptions c;
            c.registry_uri = registry.uri;
            c.required_participants = {"A", "B"};
            c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
            c.autonomous_participants = true;
            SimulationController controller(c);
            ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
            ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
            std::atomic<int> steps_a{0};
            std::atomic<int> steps_b{0};
            a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });
            b.set_step_handler([&](SimTime, SimDuration) { ++steps_b; });
            std::thread ta([&] { a.start(scaled_timeout(60s)); });
            std::thread tb([&] { b.start(scaled_timeout(60s)); });
            controller.start(scaled_timeout(60s));
            ta.join();
            tb.join();
            CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
            CHECK(eventually([&] { return steps_a.load() == 1 && steps_b.load() == 1; }, 30s));
            a.stop("done");
            b.stop("done");
            controller.stop("done");
        }
    }

    // 2. Direct runtime().request_stop() during the start window with empty give_up aborts
    //    immediately without completing CommunicationReady (0 steps on autonomous peers).
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);

        controller.set_start_window([&](const StartWindow&) {
            controller.runtime().request_stop("direct stop in window");
        });

        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
        std::atomic<int> steps_a{0};
        a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });
        std::atomic<bool> cancel_peer{false};
        struct CancelJoinPeer
        {
            std::atomic<bool>& cancel;
            ParticipantRuntime* peer = nullptr;
            std::thread* thread = nullptr;
            ~CancelJoinPeer()
            {
                cancel.store(true, std::memory_order_release);
                if (peer)
                {
                    peer->wake_waiters();
                }
                if (thread && thread->joinable())
                {
                    thread->join();
                }
            }
        };
        std::thread ta([&] {
            try
            {
                a.start(scaled_timeout(30s), [&] {
                    return cancel_peer.load(std::memory_order_acquire) ? std::string("cancelled") : std::string{};
                });
            }
            catch (const std::exception&)
            {
            }
        });
        CancelJoinPeer join_a{cancel_peer, &a, &ta};
        CHECK(eventually([&] { return a.state() == orch::ParticipantState::CommunicationInitialized; }, 30s));

        bool threw_timeout = false;
        std::string caught_message;
        try
        {
            controller.start(scaled_timeout(15s));
        }
        catch (const StartTimeoutError& ex)
        {
            threw_timeout = true;
            caught_message = ex.what();
        }
        catch (const std::runtime_error& ex)
        {
            caught_message = ex.what();
        }
        CHECK(!threw_timeout);
        CHECK(caught_message.find("stop requested") != std::string::npos);
        CHECK(controller.runtime().state() != orch::ParticipantState::Running);
        CHECK_EQ(steps_a.load(), 0);

        cancel_peer.store(true, std::memory_order_release);
        a.wake_waiters();
        ta.join();
        a.stop("cleanup");
        controller.stop("cleanup");
        CHECK_EQ(steps_a.load(), 0);
    }
}

TEST_CASE(autonomous_batch_start_tight_timeout_never_cooccurs_with_step_zero)
{
    // When SimulationController::start(finite_timeout) runs with autonomous_participants and a
    // start window returning right near window.deadline(), StartTimeoutError and step 0 execution
    // on autonomous peers must be mutually exclusive (no truncation-skew or post-commit
    // StartTimeoutError co-occurrence).
    const std::array<int, 6> deltas_us{1000, 800, 600, 400, 200, 0};
    int timeout_count = 0;
    for (int round = 0; round < 2; ++round)
    {
        for (const int delta_us : deltas_us)
        {
            const InProcessRegistry registry;
            SimulationControllerOptions c;
            c.registry_uri = registry.uri;
            c.required_participants = {"A", "B"};
            c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
            c.autonomous_participants = true;
            SimulationController controller(c);

            controller.set_start_window([delta_us](const StartWindow& window) {
                const auto target = window.deadline() - std::chrono::microseconds(delta_us);
                while (!window.cancelled() && std::chrono::steady_clock::now() < target)
                {
                    const auto rem = target - std::chrono::steady_clock::now();
                    if (rem > 2ms)
                    {
                        std::this_thread::sleep_for(1ms);
                    }
                    else
                    {
                        std::this_thread::yield();
                    }
                }
            });

            ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
            ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
            std::atomic<int> steps_a{0};
            std::atomic<int> steps_b{0};
            a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });
            b.set_step_handler([&](SimTime, SimDuration) { ++steps_b; });

            std::atomic<bool> cancel_peers{false};
            struct CancelJoinPeer
            {
                std::atomic<bool>& cancel;
                ParticipantRuntime* peer = nullptr;
                std::thread* thread = nullptr;
                ~CancelJoinPeer()
                {
                    cancel.store(true, std::memory_order_release);
                    if (peer)
                    {
                        peer->wake_waiters();
                    }
                    if (thread && thread->joinable())
                    {
                        thread->join();
                    }
                }
            };
            std::thread ta([&] {
                try
                {
                    a.start(scaled_timeout(30s), [&] {
                        return cancel_peers.load(std::memory_order_acquire) ? std::string("cancelled") : std::string{};
                    });
                }
                catch (const std::exception&)
                {
                }
            });
            CancelJoinPeer join_a{cancel_peers, &a, &ta};
            std::thread tb([&] {
                try
                {
                    b.start(scaled_timeout(30s), [&] {
                        return cancel_peers.load(std::memory_order_acquire) ? std::string("cancelled") : std::string{};
                    });
                }
                catch (const std::exception&)
                {
                }
            });
            CancelJoinPeer join_b{cancel_peers, &b, &tb};
            CHECK(eventually([&] {
                return a.state() == orch::ParticipantState::CommunicationInitialized &&
                       b.state() == orch::ParticipantState::CommunicationInitialized;
            }, 30s));

            bool started = false;
            bool threw_start_timeout = false;
            try
            {
                controller.start(scaled_timeout(80ms));
                started = true;
            }
            catch (const StartTimeoutError&)
            {
                threw_start_timeout = true;
                ++timeout_count;
            }
            catch (const std::runtime_error&)
            {
                // Post-commit peer Running timeout (after complete_communication_ready() committed
                // before deadline) is distinct from StartTimeoutError.
            }

            if (threw_start_timeout)
            {
                // Brief settle to prove no queued complete_communication_ready() leaks step 0.
                std::this_thread::sleep_for(20ms);
                CHECK(controller.runtime().state() != orch::ParticipantState::Running);
                CHECK_EQ(steps_a.load(), 0);
                CHECK_EQ(steps_b.load(), 0);
            }
            else if (started)
            {
                CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
                CHECK(eventually([&] { return steps_a.load() >= 1 && steps_b.load() >= 1; }, 30s));
            }

            cancel_peers.store(true, std::memory_order_release);
            a.wake_waiters();
            b.wake_waiters();
            ta.join();
            tb.join();
            a.stop("cleanup");
            b.stop("cleanup");
            controller.stop("cleanup");
            if (threw_start_timeout)
            {
                CHECK_EQ(steps_a.load(), 0);
                CHECK_EQ(steps_b.load(), 0);
            }
        }
    }
    CHECK(timeout_count > 0);
}

namespace {

struct ReadyToRunDelayGate
{
    std::mutex mutex;
    std::condition_variable cv;
    bool released = false;
    std::atomic<bool> seen_ready{false};
    std::atomic<bool> entered{false};
    std::atomic<bool> holding{false};

    void install(SimulationController& controller, std::chrono::milliseconds max_hold)
    {
        controller.runtime().set_peer_status_observer([this, max_hold](const std::string& name, const PeerStatus& st) {
            if (name == "SimulationController" && st.state == orch::ParticipantState::ReadyToRun &&
                !seen_ready.exchange(true, std::memory_order_acq_rel))
            {
                std::unique_lock lock(mutex);
                if (!released)
                {
                    holding.store(true, std::memory_order_release);
                    entered.store(true, std::memory_order_release);
                    cv.wait_for(lock, max_hold, [this] { return released; });
                    holding.store(false, std::memory_order_release);
                }
                else
                {
                    entered.store(true, std::memory_order_release);
                }
            }
        });
    }

    void release() noexcept
    {
        {
            const std::lock_guard lock(mutex);
            released = true;
        }
        cv.notify_all();
    }
};

struct UnblockReadyOnExit
{
    ReadyToRunDelayGate& gate;
    ~UnblockReadyOnExit() { gate.release(); }
};

struct CancelJoinPeerOnExit
{
    std::atomic<bool>& cancel;
    ParticipantRuntime* peer = nullptr;
    std::thread* thread = nullptr;
    ~CancelJoinPeerOnExit()
    {
        cancel.store(true, std::memory_order_release);
        if (peer)
        {
            peer->wake_waiters();
        }
        if (thread && thread->joinable())
        {
            thread->join();
        }
    }
};

} // namespace

TEST_CASE(autonomous_batch_start_post_release_controller_ready_delay_honors_give_up)
{
    // Once the start window releases complete_communication_ready(), SimulationController::start()
    // must continue evaluating give_up() exclusively on the calling thread while the controller
    // itself transitions through ReadyToRun -> Running, failing promptly with the exact give_up
    // reason instead of ignoring give_up() until Running, without double completion, and allowing
    // a clean subsequent startup with the same participant names.
    const InProcessRegistry registry;
    {
        ReadyToRunDelayGate ready_gate;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);
        UnblockReadyOnExit unblock_ready{ready_gate};
        controller.set_start_window([](const StartWindow&) {});
        ready_gate.install(controller, scaled_timeout(5s));

        std::atomic<int> steps_a{0};
        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
        a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });

        std::atomic<bool> cancel_peer{false};
        std::thread ta([&] {
            try
            {
                a.start(scaled_timeout(30s), [&] {
                    return cancel_peer.load(std::memory_order_acquire) ? std::string("cancelled") : std::string{};
                });
            }
            catch (const std::exception&)
            {
            }
        });
        CancelJoinPeerOnExit join_a{cancel_peer, &a, &ta};
        CHECK(eventually([&] {
            return a.state() == orch::ParticipantState::CommunicationInitialized &&
                   controller.runtime().peer_status("A").state == orch::ParticipantState::CommunicationInitialized;
        }, 30s));

        const auto caller_thread_id = std::this_thread::get_id();
        const auto give_up_after = scaled_timeout(20ms);
        const auto start_limit = scaled_timeout(1s);
        std::optional<std::chrono::steady_clock::time_point> holding_seen_at;
        std::atomic<std::size_t> off_caller_calls{0};
        std::size_t post_ready_calls = 0;
        bool threw_start_timeout = false;
        bool threw_runtime = false;
        bool failed_while_holding_ready = false;
        bool duplicate_complete_rejected = false;
        std::string caught_message;

        try
        {
            controller.start(start_limit, [&]() -> std::string {
                if (std::this_thread::get_id() != caller_thread_id)
                {
                    off_caller_calls.fetch_add(1, std::memory_order_relaxed);
                }
                if (ready_gate.holding.load(std::memory_order_acquire))
                {
                    ++post_ready_calls;
                    const auto now = std::chrono::steady_clock::now();
                    if (!holding_seen_at)
                    {
                        holding_seen_at = now;
                    }
                    if (now - *holding_seen_at >= give_up_after)
                    {
                        return "late-stop";
                    }
                }
                return {};
            });
        }
        catch (const StartTimeoutError& ex)
        {
            threw_start_timeout = true;
            caught_message = ex.what();
        }
        catch (const std::runtime_error& ex)
        {
            threw_runtime = true;
            caught_message = ex.what();
            failed_while_holding_ready = ready_gate.holding.load(std::memory_order_acquire);
            duplicate_complete_rejected = !controller.runtime().complete_communication_ready();
        }

        ready_gate.release();

        CHECK_EQ(off_caller_calls.load(), 0u);
        CHECK(ready_gate.entered.load(std::memory_order_acquire));
        CHECK(!threw_start_timeout);
        CHECK(threw_runtime);
        CHECK(post_ready_calls >= 1u);
        CHECK(failed_while_holding_ready);
        CHECK(duplicate_complete_rejected);
        CHECK(caught_message.find("late-stop") != std::string::npos);

        cancel_peer.store(true, std::memory_order_release);
        a.wake_waiters();
        ta.join();
        a.stop("cleanup");
        controller.stop("cleanup");
    }

    // Subsequent normal startup with the same participant names succeeds cleanly at 0 ms.
    {
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);
        controller.set_start_window([](const StartWindow&) {});

        std::atomic<int> steps_a{0};
        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
        a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });
        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        ta.join();
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
        CHECK(eventually([&] { return steps_a.load() == 1; }, 30s));
        a.stop("done");
        controller.stop("done");
    }
}

TEST_CASE(autonomous_batch_start_post_release_controller_ready_delay_enforces_deadline)
{
    // 1. When the start window has already committed complete_communication_ready() and the
    //    controller's own ReadyToRun -> Running transition exceeds start()'s finite deadline with
    //    no give_up predicate, start() must fail promptly with a post-release std::runtime_error
    //    (specifically NOT StartTimeoutError, which is reserved for pre-release 0-step aborts).
    const InProcessRegistry registry;
    const std::array<std::chrono::milliseconds, 4> limits{150ms, 300ms, 600ms, 1000ms};
    bool confirmed_post_release = false;
    for (std::size_t attempt = 0; attempt < limits.size() && !confirmed_post_release; ++attempt)
    {
        ReadyToRunDelayGate ready_gate;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);
        UnblockReadyOnExit unblock_ready{ready_gate};
        controller.set_start_window([](const StartWindow&) {});
        ready_gate.install(controller, scaled_timeout(5s));

        std::atomic<int> steps_a{0};
        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
        a.set_step_handler([&](SimTime, SimDuration) { ++steps_a; });

        std::atomic<bool> cancel_peer{false};
        std::thread ta([&] {
            try
            {
                a.start(scaled_timeout(30s), [&] {
                    return cancel_peer.load(std::memory_order_acquire) ? std::string("cancelled") : std::string{};
                });
            }
            catch (const std::exception&)
            {
            }
        });
        CancelJoinPeerOnExit join_a{cancel_peer, &a, &ta};
        CHECK(eventually([&] {
            return a.state() == orch::ParticipantState::CommunicationInitialized &&
                   controller.runtime().peer_status("A").state == orch::ParticipantState::CommunicationInitialized;
        }, 30s));

        bool threw_start_timeout = false;
        bool threw_runtime = false;
        bool failed_while_holding_ready = false;
        bool duplicate_complete_rejected = false;
        std::string caught_message;
        try
        {
            controller.start(scaled_timeout(limits[attempt]));
        }
        catch (const StartTimeoutError& ex)
        {
            threw_start_timeout = true;
            caught_message = ex.what();
        }
        catch (const std::runtime_error& ex)
        {
            threw_runtime = true;
            caught_message = ex.what();
            failed_while_holding_ready = ready_gate.holding.load(std::memory_order_acquire);
            duplicate_complete_rejected = !controller.runtime().complete_communication_ready();
        }

        ready_gate.release();

        if (threw_start_timeout)
        {
            CHECK(!ready_gate.entered.load(std::memory_order_acquire));
            CHECK_EQ(steps_a.load(), 0);
            cancel_peer.store(true, std::memory_order_release);
            a.wake_waiters();
            ta.join();
            a.stop("cleanup");
            controller.stop("cleanup");
            CHECK_EQ(steps_a.load(), 0);
            continue;
        }
        if (threw_runtime && !failed_while_holding_ready)
        {
            CHECK(duplicate_complete_rejected);
            CHECK(caught_message.find("the start was released, but 'SimulationController' did not reach Running within") !=
                  std::string::npos);
            cancel_peer.store(true, std::memory_order_release);
            a.wake_waiters();
            ta.join();
            a.stop("cleanup");
            controller.stop("cleanup");
            continue;
        }

        confirmed_post_release = true;
        CHECK(ready_gate.entered.load(std::memory_order_acquire));
        CHECK(!threw_start_timeout);
        CHECK(threw_runtime);
        CHECK(failed_while_holding_ready);
        CHECK(duplicate_complete_rejected);
        CHECK(caught_message.find("the start was released, but 'SimulationController' did not reach Running within") !=
              std::string::npos);

        cancel_peer.store(true, std::memory_order_release);
        a.wake_waiters();
        ta.join();
        a.stop("cleanup");
        controller.stop("cleanup");
    }
    CHECK(confirmed_post_release);

    // 2. Normal contrast: when the controller's ReadyToRun -> Running transition completes within
    //    the start deadline, start() succeeds cleanly and pauses at 0 ms with steps == 1.
    {
        std::atomic<bool> ready_entered{false};
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);
        controller.set_start_window([](const StartWindow&) {});
        controller.runtime().set_peer_status_observer([&](const std::string& name, const PeerStatus& st) {
            if (name == "SimulationController" && st.state == orch::ParticipantState::ReadyToRun &&
                !ready_entered.exchange(true, std::memory_order_acq_rel))
            {
                std::this_thread::sleep_for(10ms);
            }
        });

        std::atomic<int> steps_a{0};
        std::atomic<std::int64_t> first_step_ns{-1};
        ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
        a.set_step_handler([&](SimTime now, SimDuration) {
            std::int64_t expected = -1;
            first_step_ns.compare_exchange_strong(expected, to_ns(now));
            ++steps_a;
        });
        std::thread ta([&] { a.start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(30s));
        ta.join();
        CHECK(ready_entered.load(std::memory_order_acquire));
        CHECK(!controller.runtime().complete_communication_ready());
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
        CHECK(eventually([&] { return steps_a.load() == 1; }, 30s));
        CHECK_EQ(first_step_ns.load(), 0);
        a.stop("done");
        controller.stop("done");
    }
}

TEST_CASE(autonomous_batch_start_post_release_controller_ready_delay_no_limit_give_up_wakes_promptly)
{
    // When start() is called with kNoStartLimit (as Runner uses) and the controller itself stalls
    // in ReadyToRun after committing complete_communication_ready(), give_up() must still run on
    // the calling thread and end start() promptly with the exact give_up reason instead of hanging.
    const InProcessRegistry registry;
    ReadyToRunDelayGate ready_gate;
    SimulationControllerOptions c;
    c.registry_uri = registry.uri;
    c.required_participants = {"A"};
    c.time_control = TimeControlOptions{.step = 5ms, .start_paused = true};
    c.autonomous_participants = true;
    SimulationController controller(c);
    UnblockReadyOnExit unblock_ready{ready_gate};
    controller.set_start_window([](const StartWindow&) {});
    ready_gate.install(controller, scaled_timeout(15s));

    ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 5ms));
    a.set_step_handler([](SimTime, SimDuration) {});

    std::atomic<bool> cancel_peer{false};
    std::thread ta([&] {
        try
        {
            a.start(scaled_timeout(30s), [&] {
                return cancel_peer.load(std::memory_order_acquire) ? std::string("cancelled") : std::string{};
            });
        }
        catch (const std::exception&)
        {
        }
    });
    CancelJoinPeerOnExit join_a{cancel_peer, &a, &ta};
    CHECK(eventually([&] {
        return a.state() == orch::ParticipantState::CommunicationInitialized &&
               controller.runtime().peer_status("A").state == orch::ParticipantState::CommunicationInitialized;
    }, 30s));

    std::atomic<bool> fire_give_up{false};
    std::atomic<std::size_t> off_caller_calls{0};
    std::atomic<bool> threw_start_timeout{false};
    std::atomic<bool> threw_runtime{false};
    std::atomic<bool> failed_while_holding_ready{false};
    std::atomic<bool> duplicate_complete_rejected{false};
    std::string caught_message;

    std::promise<void> done;
    auto future = done.get_future();
    std::thread starter([&] {
        const auto caller_thread_id = std::this_thread::get_id();
        try
        {
            controller.start(kNoStartLimit, [&]() -> std::string {
                if (std::this_thread::get_id() != caller_thread_id)
                {
                    off_caller_calls.fetch_add(1, std::memory_order_relaxed);
                }
                return fire_give_up.load(std::memory_order_acquire)
                           ? std::string("post-hold controller ReadyToRun timeout")
                           : std::string{};
            });
        }
        catch (const StartTimeoutError& ex)
        {
            threw_start_timeout.store(true, std::memory_order_release);
            caught_message = ex.what();
        }
        catch (const std::runtime_error& ex)
        {
            threw_runtime.store(true, std::memory_order_release);
            caught_message = ex.what();
            failed_while_holding_ready.store(ready_gate.holding.load(std::memory_order_acquire),
                                             std::memory_order_release);
            duplicate_complete_rejected.store(!controller.runtime().complete_communication_ready(),
                                              std::memory_order_release);
        }
        done.set_value();
    });
    struct UnblockAndJoinStarter
    {
        ReadyToRunDelayGate& gate;
        SimulationController& ctrl;
        std::atomic<bool>& fire;
        std::thread* t = nullptr;
        ~UnblockAndJoinStarter()
        {
            if (t && t->joinable())
            {
                fire.store(true, std::memory_order_release);
                gate.release();
                ctrl.runtime().wake_waiters();
                t->join();
            }
        }
    } join_starter{ready_gate, controller, fire_give_up, &starter};

    CHECK(eventually([&] { return ready_gate.holding.load(std::memory_order_acquire); }, 30s));
    fire_give_up.store(true, std::memory_order_release);
    controller.runtime().wake_waiters();

    const bool finished = future.wait_for(scaled_timeout(15s)) == std::future_status::ready;
    if (!finished)
    {
        ready_gate.release();
        controller.runtime().request_stop("watchdog");
        controller.runtime().wake_waiters();
    }
    starter.join();
    ready_gate.release();

    CHECK(finished);
    CHECK_EQ(off_caller_calls.load(), 0u);
    CHECK(!threw_start_timeout.load());
    CHECK(threw_runtime.load());
    CHECK(failed_while_holding_ready.load());
    CHECK(duplicate_complete_rejected.load());
    CHECK(caught_message.find("post-hold controller ReadyToRun timeout") != std::string::npos);

    cancel_peer.store(true, std::memory_order_release);
    a.wake_waiters();
    ta.join();
    a.stop("cleanup");
    controller.stop("cleanup");
}

TEST_CASE(clear_disconnected_peer_status_respects_preconditions_and_preserves_other_peers)
{
    // Verify clear_disconnected_peer_status():
    // 1. Refuses empty name, self name, active/running peer, still-required peer, and
    //    monitor-reported still-connected peer without mutating status or peer_generation().
    // 2. Returns true for an absent standby peer without bumping peer_generation().
    // 3. Clears stale terminal status and enter_time, removes the name from peer_names(), bumps
    //    peer_generation(), wakes wait_for_peer_change(), is idempotent on repeat clear without
    //    another generation bump, and is not resurrected by refresh_peer_statuses().
    // 4. Preserves both another peer's preceding fault (failed_participant()) and another active
    //    peer's must_stay_running obligation.
    // 5. Works independently across a separate ParticipantRuntime observing the same registry and
    //    accepts subsequent live/replayed statuses when a same-name generation reconnects.
    const InProcessRegistry registry;
    SimulationControllerOptions c;
    c.registry_uri = registry.uri;
    c.required_participants = {"A", "B", "C"};
    c.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    c.autonomous_participants = true;
    SimulationController controller(c);

    ParticipantRuntimeOptions obs_opts;
    obs_opts.participant_name = "Observer";
    obs_opts.registry_uri = registry.uri;
    obs_opts.lifecycle_mode = LifecycleMode::Autonomous;
    ParticipantRuntime observer(obs_opts);
    observer.start(scaled_timeout(60s));

    auto a = std::make_unique<ParticipantRuntime>(autonomous_batch_options("A", registry.uri, 10ms));
    auto b = std::make_unique<ParticipantRuntime>(autonomous_batch_options("B", registry.uri, 10ms));
    auto c_peer = std::make_unique<ParticipantRuntime>(autonomous_batch_options("C", registry.uri, 10ms));
    a->set_step_handler([](SimTime, SimDuration) {});
    b->set_step_handler([](SimTime, SimDuration) {});
    c_peer->set_step_handler([](SimTime, SimDuration) {});

    std::thread ta([&] { a->start(scaled_timeout(60s)); });
    std::thread tb([&] { b->start(scaled_timeout(60s)); });
    std::thread tc([&] { c_peer->start(scaled_timeout(60s)); });
    controller.start(scaled_timeout(60s));
    ta.join();
    tb.join();
    tc.join();
    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));
    CHECK(eventually([&] {
        observer.refresh_peer_statuses();
        return is_running(observer.peer_status("A"));
    }, 30s));

    // Empty name and self name are refused without mutating peer_generation().
    const std::uint64_t gen_initial = controller.runtime().peer_generation();
    CHECK(!controller.runtime().clear_disconnected_peer_status(""));
    CHECK(!controller.runtime().clear_disconnected_peer_status("SimulationController"));
    CHECK_EQ(controller.runtime().peer_generation(), gen_initial);

    // Absent standby peer returns true without bumping peer_generation().
    CHECK(controller.runtime().clear_disconnected_peer_status("Standby"));
    CHECK_EQ(controller.runtime().peer_generation(), gen_initial);

    // Active running peer A is refused and keeps Running status + required obligation.
    const std::uint64_t gen_active = controller.runtime().peer_generation();
    CHECK(!controller.runtime().clear_disconnected_peer_status("A"));
    CHECK(is_running(controller.runtime().peer_status("A")));
    CHECK(controller.is_peer_required_running("A"));
    CHECK_EQ(controller.runtime().peer_generation(), gen_active);

    // Stop A individually (clearing its required obligation), shut it down, and destroy it.
    CHECK(controller.accept_individual_stop("A").status == PeerStopAcceptStatus::Accepted);
    CHECK(!controller.is_peer_required_running("A"));
    a->stop("individual stop");
    a.reset();
    CHECK(eventually([&] {
        controller.runtime().refresh_peer_statuses();
        observer.refresh_peer_statuses();
        return controller.runtime().is_peer_disconnected_confirmed("A") &&
               observer.is_peer_disconnected_confirmed("A");
    }, 30s));
    CHECK(has_finished(controller.runtime().peer_status("A")));
    CHECK(has_finished(observer.peer_status("A")));

    CHECK(controller.runtime().peer_first_running("A") == SimTime{});

    // While monitor reports A still connected, clear_disconnected_peer_status("A") refuses.
    {
        const detail::MonitorConnectedProbe connected_probe = [](const std::string& name, bool connected) {
            return name == "A" ? true : connected;
        };
        struct ProbeReset
        {
            ~ProbeReset() { detail::set_monitor_connected_probe(nullptr); }
        } reset;
        detail::set_monitor_connected_probe(&connected_probe);
        const std::uint64_t gen_probe = controller.runtime().peer_generation();
        CHECK(!controller.runtime().clear_disconnected_peer_status("A"));
        CHECK(has_finished(controller.runtime().peer_status("A")));
        CHECK_EQ(controller.runtime().peer_generation(), gen_probe);
    }

    // B fails (leaves while still required) while C stays Running & required.
    b->stop("unexpected departure");
    b.reset();
    CHECK(eventually([&] {
        controller.runtime().refresh_peer_statuses();
        return controller.failed_participant() == std::optional<std::string>("B") &&
               controller.runtime().is_peer_disconnected_confirmed("B");
    }, 30s));

    // Refuses clearing B because B still has must_stay_running == true.
    const std::uint64_t gen_before_b = controller.runtime().peer_generation();
    CHECK(controller.is_peer_required_running("B"));
    CHECK(!controller.runtime().clear_disconnected_peer_status("B"));
    CHECK(has_finished(controller.runtime().peer_status("B")));
    CHECK(controller.failed_participant() == std::optional<std::string>("B"));
    CHECK_EQ(controller.runtime().peer_generation(), gen_before_b);

    // Clearing disconnected, non-required A wakes a waiter parked in wait_for_peer_change(), bumps
    // peer_generation(), clears ONLY A, and preserves B's fault and C's obligation.
    const std::uint64_t gen_before_clear = controller.runtime().peer_generation();
    std::atomic<bool> waiter_entered{false};
    std::atomic<bool> waiter_done{false};
    std::atomic<bool> waiter_woke{false};
    std::thread waiter([&] {
        waiter_entered.store(true, std::memory_order_release);
        waiter_woke.store(
            controller.runtime().wait_for_peer_change(
                gen_before_clear, std::chrono::steady_clock::now() + scaled_timeout(15s)),
            std::memory_order_release);
        waiter_done.store(true, std::memory_order_release);
    });
    struct JoinWaiterOnExit
    {
        ParticipantRuntime* runtime = nullptr;
        std::thread* t = nullptr;
        ~JoinWaiterOnExit()
        {
            if (runtime)
            {
                runtime->refresh_peer_statuses();
            }
            if (t && t->joinable())
            {
                t->join();
            }
        }
    } join_waiter{&controller.runtime(), &waiter};
    const bool waiter_started = eventually([&] { return waiter_entered.load(std::memory_order_acquire); }, 5s);
    std::this_thread::sleep_for(50ms);
    const bool waiter_parked_before_clear = !waiter_done.load(std::memory_order_acquire);
    const bool cleared = controller.runtime().clear_disconnected_peer_status("A");
    const bool woke_promptly = eventually([&] { return waiter_done.load(std::memory_order_acquire); }, 2s);
    if (!woke_promptly)
    {
        controller.runtime().refresh_peer_statuses();
    }
    waiter.join();
    CHECK(waiter_started);
    CHECK(waiter_parked_before_clear);
    CHECK(cleared);
    CHECK(woke_promptly);
    CHECK(waiter_woke.load(std::memory_order_acquire));

    const std::uint64_t gen_after_clear = controller.runtime().peer_generation();
    CHECK(gen_after_clear > gen_before_clear);
    CHECK(!controller.runtime().peer_status("A").state.has_value());
    CHECK(!controller.runtime().peer_first_running("A"));
    CHECK(controller.runtime().peer_first_running("B") == SimTime{});
    const auto names_after_clear = controller.runtime().peer_names();
    CHECK(std::find(names_after_clear.begin(), names_after_clear.end(), "A") == names_after_clear.end());
    CHECK(controller.is_peer_required_running("B"));
    CHECK(has_finished(controller.runtime().peer_status("B")));
    CHECK(controller.failed_participant() == std::optional<std::string>("B"));
    CHECK(controller.is_peer_required_running("C"));
    CHECK(is_running(controller.runtime().peer_status("C")));

    // Repeat clear on already-cleared A returns true without bumping peer_generation().
    CHECK(controller.runtime().clear_disconnected_peer_status("A"));
    CHECK_EQ(controller.runtime().peer_generation(), gen_after_clear);

    // Resync after clear must not resurrect stale disconnected status for A on controller.
    controller.runtime().refresh_peer_statuses();
    CHECK(!controller.runtime().peer_status("A").state.has_value());

    // Separate runtime (observer) still holds its own stale terminal status until cleared itself.
    CHECK(has_finished(observer.peer_status("A")));
    const std::uint64_t obs_gen_before = observer.peer_generation();
    CHECK(observer.clear_disconnected_peer_status("A"));
    CHECK(!observer.peer_status("A").state.has_value());
    CHECK(observer.peer_generation() > obs_gen_before);
    observer.refresh_peer_statuses();
    CHECK(!observer.peer_status("A").state.has_value());

    // Genuine post-reap, post-disconnect reconnect of same-name A is observed cleanly on both
    // controller and separate observer (live status and resync replay both accept new status,
    // and subsequent departure status is also recorded cleanly).
    ParticipantRuntimeOptions late_a_opts;
    late_a_opts.participant_name = "A";
    late_a_opts.registry_uri = registry.uri;
    late_a_opts.lifecycle_mode = LifecycleMode::Autonomous;
    late_a_opts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
    auto a2 = std::make_unique<ParticipantRuntime>(late_a_opts);
    a2->set_step_handler([](SimTime, SimDuration) {});
    a2->start(scaled_timeout(60s));
    CHECK(eventually([&] {
        controller.runtime().refresh_peer_statuses();
        observer.refresh_peer_statuses();
        return is_running(controller.runtime().peer_status("A")) && is_running(observer.peer_status("A"));
    }, 30s));
    CHECK(controller.failed_participant() == std::optional<std::string>("B"));
    CHECK(controller.is_peer_required_running("C"));

    CHECK(controller.runtime().peer_first_running("A"));
    CHECK(observer.peer_first_running("A"));
    a2->stop("done");
    a2.reset();
    CHECK(eventually([&] {
        controller.runtime().refresh_peer_statuses();
        observer.refresh_peer_statuses();
        return has_finished(controller.runtime().peer_status("A")) && has_finished(observer.peer_status("A"));
    }, 30s));

    c_peer->stop("done");
    c_peer.reset();
    observer.stop("done");
    controller.stop("done");
}

TEST_CASE(clear_disconnected_peer_status_refuses_active_non_running_peers_and_reconnect_toctou)
{
    const InProcessRegistry registry;
    SimulationControllerOptions c;
    c.registry_uri = registry.uri;
    c.required_participants = {"Base"};
    c.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    c.autonomous_participants = true;
    SimulationController controller(c);

    auto base = std::make_unique<ParticipantRuntime>(autonomous_batch_options("Base", registry.uri, 10ms));
    base->set_step_handler([](SimTime, SimDuration) {});
    std::thread tbase([&] { base->start(scaled_timeout(60s)); });
    controller.start(scaled_timeout(60s));
    tbase.join();
    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));

    struct ActivePeerHolder
    {
        std::unique_ptr<ParticipantRuntime> runtime;
        std::atomic<bool> cancel{false};
        std::thread starter;

        void cancel_and_destroy()
        {
            cancel.store(true, std::memory_order_release);
            if (runtime)
            {
                runtime->wake_waiters();
            }
            if (starter.joinable())
            {
                starter.join();
            }
            runtime.reset();
        }

        ~ActivePeerHolder() { cancel_and_destroy(); }
    };

    const auto start_held_in_comm_init = [&](const std::string& name, ActivePeerHolder& holder) {
        ParticipantRuntimeOptions opts;
        opts.participant_name = name;
        opts.registry_uri = registry.uri;
        opts.lifecycle_mode = LifecycleMode::Autonomous;
        opts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        holder.cancel.store(false, std::memory_order_release);
        holder.runtime = std::make_unique<ParticipantRuntime>(opts);
        holder.runtime->set_step_handler([](SimTime, SimDuration) {});
        holder.runtime->set_communication_ready_handler_async([] {});
        holder.starter = std::thread([&holder] {
            try
            {
                holder.runtime->start(scaled_timeout(30s), [&holder] {
                    return holder.cancel.load(std::memory_order_acquire) ? std::string("cancel") : std::string{};
                });
            }
            catch (...)
            {
            }
        });
        CHECK(eventually([&] {
            controller.runtime().refresh_peer_statuses();
            return controller.runtime().peer_status(name).state == orch::ParticipantState::CommunicationInitialized &&
                   controller.runtime().is_peer_connected(name);
        }, 30s));
    };

    const auto start_held_in_services_created = [&](const std::string& uri, ParticipantRuntime& watcher,
                                                    const std::string& name, ActivePeerHolder& holder) {
        holder.cancel.store(false, std::memory_order_release);
        holder.runtime =
            std::make_unique<ParticipantRuntime>(coordinated_options(name, uri, VirtualTimeOptions{10ms}));
        holder.runtime->set_step_handler([](SimTime, SimDuration) {});
        holder.starter = std::thread([&holder] {
            try
            {
                holder.runtime->start(scaled_timeout(30s), [&holder] {
                    return holder.cancel.load(std::memory_order_acquire) ? std::string("cancel") : std::string{};
                });
            }
            catch (...)
            {
            }
        });
        CHECK(eventually([&] {
            watcher.refresh_peer_statuses();
            return watcher.peer_status(name).state == orch::ParticipantState::ServicesCreated &&
                   watcher.is_peer_connected(name);
        }, 30s));
    };

    const auto run_reconnect_toctou_case = [&](ParticipantRuntime& watcher, const std::string& name,
                                               orch::ParticipantState expected_state,
                                               const std::function<void(ActivePeerHolder&)>& spawn_next) {
        std::atomic<bool> armed{true};
        std::atomic<bool> observed_real_connected{true};
        std::promise<void> entered_probe;
        auto entered_future = entered_probe.get_future();
        std::promise<void> release_probe;
        auto release_future = release_probe.get_future();
        std::atomic<bool> probe_released{false};
        const auto release_once = [&] {
            if (!probe_released.exchange(true, std::memory_order_acq_rel))
            {
                release_probe.set_value();
            }
        };

        const detail::MonitorConnectedProbe pause_probe = [&](const std::string& who, bool real_connected) {
            if (who == name && armed.exchange(false, std::memory_order_acq_rel))
            {
                observed_real_connected.store(real_connected, std::memory_order_release);
                entered_probe.set_value();
                static_cast<void>(release_future.wait_for(scaled_timeout(30s)));
            }
            return real_connected;
        };
        struct ProbeAndThreadGuard
        {
            std::function<void()> release;
            std::thread* t = nullptr;
            ~ProbeAndThreadGuard()
            {
                release();
                if (t && t->joinable())
                {
                    t->join();
                }
                detail::set_monitor_connected_probe(nullptr);
            }
        };

        detail::set_monitor_connected_probe(&pause_probe);
        std::atomic<bool> cleared{true};
        std::thread clear_thread([&] {
            cleared.store(watcher.clear_disconnected_peer_status(name), std::memory_order_release);
        });
        ProbeAndThreadGuard guard{release_once, &clear_thread};

        CHECK(entered_future.wait_for(scaled_timeout(15s)) == std::future_status::ready);
        CHECK(!observed_real_connected.load(std::memory_order_acquire));

        ActivePeerHolder next_gen;
        spawn_next(next_gen);
        const std::uint64_t gen_with_next = watcher.peer_generation();

        release_once();
        clear_thread.join();
        detail::set_monitor_connected_probe(nullptr);

        CHECK(!cleared.load(std::memory_order_acquire));
        CHECK(watcher.peer_status(name).state == expected_state);
        CHECK(watcher.is_peer_connected(name));
        CHECK_EQ(watcher.peer_generation(), gen_with_next);

        next_gen.cancel_and_destroy();
        CHECK(eventually([&] {
            watcher.refresh_peer_statuses();
            return watcher.peer_status(name).state == orch::ParticipantState::Error &&
                   watcher.is_peer_disconnected_confirmed(name);
        }, 30s));
    };

    // 1. Direct refusal while alive in CommunicationInitialized, then clear succeeds after destroy -> Error.
    {
        ActivePeerHolder hold_comm;
        start_held_in_comm_init("HoldComm", hold_comm);
        const std::uint64_t gen_alive = controller.runtime().peer_generation();
        CHECK(!controller.runtime().clear_disconnected_peer_status("HoldComm"));
        CHECK(controller.runtime().peer_status("HoldComm").state == orch::ParticipantState::CommunicationInitialized);
        CHECK_EQ(controller.runtime().peer_generation(), gen_alive);

        hold_comm.cancel_and_destroy();
        CHECK(eventually([&] {
            controller.runtime().refresh_peer_statuses();
            return controller.runtime().peer_status("HoldComm").state == orch::ParticipantState::Error &&
                   controller.runtime().is_peer_disconnected_confirmed("HoldComm");
        }, 30s));

        const std::uint64_t gen_before = controller.runtime().peer_generation();
        CHECK(!controller.runtime().peer_first_running("HoldComm"));
        CHECK(controller.runtime().clear_disconnected_peer_status("HoldComm"));
        CHECK(!controller.runtime().peer_status("HoldComm").state.has_value());
        CHECK(controller.runtime().peer_generation() > gen_before);
    }

    // 2. Reconnect TOCTOU into CommunicationInitialized during unlocked monitor query.
    {
        ParticipantRuntimeOptions racer_opts;
        racer_opts.participant_name = "Racer";
        racer_opts.registry_uri = registry.uri;
        racer_opts.lifecycle_mode = LifecycleMode::Autonomous;
        racer_opts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        auto racer1 = std::make_unique<ParticipantRuntime>(racer_opts);
        racer1->set_step_handler([](SimTime, SimDuration) {});
        racer1->start(scaled_timeout(60s));
        CHECK(eventually([&] {
            controller.runtime().refresh_peer_statuses();
            return is_running(controller.runtime().peer_status("Racer"));
        }, 30s));
        racer1->stop("done");
        racer1.reset();
        CHECK(eventually([&] {
            controller.runtime().refresh_peer_statuses();
            return controller.runtime().peer_status("Racer").state == orch::ParticipantState::Shutdown &&
                   controller.runtime().is_peer_disconnected_confirmed("Racer");
        }, 30s));

        run_reconnect_toctou_case(controller.runtime(), "Racer", orch::ParticipantState::CommunicationInitialized,
                                  [&](ActivePeerHolder& h) { start_held_in_comm_init("Racer", h); });

        const std::uint64_t gen_final = controller.runtime().peer_generation();
        CHECK(controller.runtime().clear_disconnected_peer_status("Racer"));
        CHECK(!controller.runtime().peer_status("Racer").state.has_value());
        CHECK(controller.runtime().peer_generation() > gen_final);
    }

    // 3. Direct refusal and reconnect TOCTOU in ServicesCreated (isolated registry without a
    //    coordinated workflow controller so coordinated peers remain in ServicesCreated).
    {
        const InProcessRegistry svc_registry;
        ParticipantRuntimeOptions obs_opts;
        obs_opts.participant_name = "SvcObserver";
        obs_opts.registry_uri = svc_registry.uri;
        obs_opts.lifecycle_mode = LifecycleMode::Autonomous;
        ParticipantRuntime obs(obs_opts);
        obs.start(scaled_timeout(60s));

        // Direct refusal while alive in ServicesCreated, then clear succeeds after destroy -> Error.
        {
            ActivePeerHolder hold_svc;
            start_held_in_services_created(svc_registry.uri, obs, "HoldSvc", hold_svc);
            const std::uint64_t gen_alive = obs.peer_generation();
            CHECK(!obs.clear_disconnected_peer_status("HoldSvc"));
            CHECK(obs.peer_status("HoldSvc").state == orch::ParticipantState::ServicesCreated);
            CHECK_EQ(obs.peer_generation(), gen_alive);

            hold_svc.cancel_and_destroy();
            CHECK(eventually([&] {
                obs.refresh_peer_statuses();
                return obs.peer_status("HoldSvc").state == orch::ParticipantState::Error &&
                       obs.is_peer_disconnected_confirmed("HoldSvc");
            }, 30s));

            const std::uint64_t gen_before = obs.peer_generation();
            CHECK(obs.clear_disconnected_peer_status("HoldSvc"));
            CHECK(!obs.peer_status("HoldSvc").state.has_value());
            CHECK(obs.peer_generation() > gen_before);
        }

        // Reconnect TOCTOU into ServicesCreated during unlocked monitor query.
        {
            ParticipantRuntimeOptions racer_opts;
            racer_opts.participant_name = "CoordRacer";
            racer_opts.registry_uri = svc_registry.uri;
            racer_opts.lifecycle_mode = LifecycleMode::Autonomous;
            auto racer1 = std::make_unique<ParticipantRuntime>(racer_opts);
            racer1->start(scaled_timeout(60s));
            CHECK(eventually([&] {
                obs.refresh_peer_statuses();
                return is_running(obs.peer_status("CoordRacer"));
            }, 30s));
            racer1->stop("done");
            racer1.reset();
            CHECK(eventually([&] {
                obs.refresh_peer_statuses();
                return obs.peer_status("CoordRacer").state == orch::ParticipantState::Shutdown &&
                       obs.is_peer_disconnected_confirmed("CoordRacer");
            }, 30s));

            run_reconnect_toctou_case(obs, "CoordRacer", orch::ParticipantState::ServicesCreated,
                                      [&](ActivePeerHolder& h) {
                                          start_held_in_services_created(svc_registry.uri, obs, "CoordRacer", h);
                                      });

            const std::uint64_t gen_final = obs.peer_generation();
            CHECK(obs.clear_disconnected_peer_status("CoordRacer"));
            CHECK(!obs.peer_status("CoordRacer").state.has_value());
            CHECK(obs.peer_generation() > gen_final);
        }

        obs.stop("done");
    }

    base->stop("done");
    base.reset();
    controller.stop("done");
}

TEST_CASE(commit_startup_peer_obligation_guarded_checks_lifecycle_outside_gate_and_enforces_invariants)
{
    // 1. Non-autonomous controller rejects with ControllerNotRunning without calling with_gate.
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"A"};
        c.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = false;
        SimulationController controller(c);

        int gate_calls = 0;
        const auto res = controller.commit_startup_peer_obligation_guarded(
            "A", true, [&](const std::function<void()>& commit) {
                ++gate_calls;
                commit();
            });
        CHECK(res.has_value());
        CHECK(res->status == PeerStopAcceptStatus::ControllerNotRunning);
        CHECK_EQ(gate_calls, 0);

        // Existing 4-arg API also rejects non-autonomous controllers identically.
        CHECK(controller.commit_startup_peer_obligation("A", true).status ==
              PeerStopAcceptStatus::ControllerNotRunning);
        CHECK(controller.commit_startup_peer_obligation("A", true, {}, /*check_lifecycle_state=*/false).status ==
              PeerStopAcceptStatus::ControllerNotRunning);
    }

    // 2. Autonomous controller: pre-start lifecycle check runs OUTSIDE with_gate; Running covers
    //    empty with_gate, gate skipping, double commit() no-op (both accept and reject), existing
    //    4-arg API compatibility (check_lifecycle_state = true and false), global stop pending,
    //    disconnected target, happy-path commit, preceding required-peer fault, and post-stop
    //    lifecycle check OUTSIDE with_gate.
    {
        const InProcessRegistry registry;
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Base"};
        c.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        c.autonomous_participants = true;
        SimulationController controller(c);

        // Before start(): lifecycle is not Running -> ControllerNotRunning with 0 gate calls.
        int pre_gate_calls = 0;
        const auto pre = controller.commit_startup_peer_obligation_guarded(
            "Late", true, [&](const std::function<void()>& commit) {
                ++pre_gate_calls;
                commit();
            });
        CHECK(pre.has_value());
        CHECK(pre->status == PeerStopAcceptStatus::ControllerNotRunning);
        CHECK_EQ(pre_gate_calls, 0);
        // Existing 4-arg API with default check_lifecycle_state = true rejects pre-start as well.
        CHECK(controller.commit_startup_peer_obligation("Late", true).status ==
              PeerStopAcceptStatus::ControllerNotRunning);

        auto base = std::make_unique<ParticipantRuntime>(autonomous_batch_options("Base", registry.uri, 10ms));
        base->set_step_handler([](SimTime, SimDuration) {});
        std::thread tbase([&] { base->start(scaled_timeout(60s)); });
        controller.start(scaled_timeout(60s));
        tbase.join();
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));

        // Empty with_gate -> std::nullopt, 0 state mutation.
        const auto empty_gate = controller.commit_startup_peer_obligation_guarded("Late", true, {});
        CHECK(!empty_gate.has_value());
        CHECK(!controller.is_peer_required_running("Late"));

        // Gate skips commit() -> std::nullopt, 0 state mutation.
        int skipped_calls = 0;
        const auto skipped = controller.commit_startup_peer_obligation_guarded(
            "Late", true, [&](const std::function<void()>&) { ++skipped_calls; });
        CHECK(!skipped.has_value());
        CHECK_EQ(skipped_calls, 1);
        CHECK(!controller.is_peer_required_running("Late"));

        // Target not connected/Running -> TargetNotRunning.
        const auto missing = controller.commit_startup_peer_obligation_guarded(
            "Late", true, [](const std::function<void()>& commit) { commit(); });
        CHECK(missing.has_value());
        CHECK(missing->status == PeerStopAcceptStatus::TargetNotRunning);
        CHECK(!controller.is_peer_required_running("Late"));

        // Start Late peer (autonomous without batch hold) while controller is paused.
        ParticipantRuntimeOptions late_opts;
        late_opts.participant_name = "Late";
        late_opts.registry_uri = registry.uri;
        late_opts.lifecycle_mode = LifecycleMode::Autonomous;
        late_opts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        auto late = std::make_unique<ParticipantRuntime>(late_opts);
        late->set_step_handler([](SimTime, SimDuration) {});
        late->start(scaled_timeout(60s));
        CHECK(eventually([&] {
            controller.runtime().refresh_peer_statuses();
            return is_running(controller.runtime().peer_status("Late"));
        }, 30s));

        // Double commit() after reject: second commit() is a strict no-op (does not re-run
        // global_stop_pending or alter result/obligation even if global stop clears before 2nd call).
        bool stop_flag = true;
        int stop_checks = 0;
        const auto double_reject = controller.commit_startup_peer_obligation_guarded(
            "Late", true,
            [&](const std::function<void()>& commit) {
                commit();
                stop_flag = false;
                commit();
            },
            [&] {
                ++stop_checks;
                return stop_flag;
            });
        CHECK(double_reject.has_value());
        CHECK(double_reject->status == PeerStopAcceptStatus::ControllerNotRunning);
        CHECK_EQ(stop_checks, 1);
        CHECK(!controller.is_peer_required_running("Late"));

        // Double commit() after accept: second commit() is a strict no-op (does not re-run
        // global_stop_pending or alter first Accepted result even if global stop flips true).
        stop_flag = false;
        stop_checks = 0;
        const auto double_accept = controller.commit_startup_peer_obligation_guarded(
            "Late", true,
            [&](const std::function<void()>& commit) {
                commit();
                stop_flag = true;
                commit();
            },
            [&] {
                ++stop_checks;
                return stop_flag;
            });
        CHECK(double_accept.has_value());
        CHECK(double_accept->status == PeerStopAcceptStatus::Accepted);
        CHECK_EQ(stop_checks, 1);
        CHECK(controller.is_peer_required_running("Late"));

        // Existing 4-arg commit_startup_peer_obligation keeps working identically for both
        // check_lifecycle_state = false and default check_lifecycle_state = true.
        const auto legacy_false = controller.commit_startup_peer_obligation(
            "Late", false, [] { return false; }, /*check_lifecycle_state=*/false);
        CHECK(legacy_false.status == PeerStopAcceptStatus::Accepted);
        CHECK(!controller.is_peer_required_running("Late"));
        const auto legacy_true = controller.commit_startup_peer_obligation("Late", true, [] { return false; });
        CHECK(legacy_true.status == PeerStopAcceptStatus::Accepted);
        CHECK(controller.is_peer_required_running("Late"));

        // Preceding required-peer fault (Base leaves) rejects subsequent guarded commits with OtherRequiredFailed.
        base->stop("fault");
        base.reset();
        CHECK(eventually([&] {
            controller.runtime().refresh_peer_statuses();
            return controller.failed_participant() == std::optional<std::string>("Base");
        }, 30s));
        const auto faulted = controller.commit_startup_peer_obligation_guarded(
            "Late", false, [](const std::function<void()>& commit) { commit(); });
        CHECK(faulted.has_value());
        CHECK(faulted->status == PeerStopAcceptStatus::OtherRequiredFailed);
        CHECK(faulted->failed_peer == "Base");
        CHECK(controller.is_peer_required_running("Late"));

        // After controller stops: lifecycle check fails outside with_gate (0 gate calls), and
        // 4-arg API rejects with both check_lifecycle_state = true and false.
        late->stop("done");
        late.reset();
        controller.stop("done");
        int post_gate_calls = 0;
        const auto post = controller.commit_startup_peer_obligation_guarded(
            "Late", true, [&](const std::function<void()>& commit) {
                ++post_gate_calls;
                commit();
            });
        CHECK(post.has_value());
        CHECK(post->status == PeerStopAcceptStatus::ControllerNotRunning);
        CHECK_EQ(post_gate_calls, 0);
        CHECK(controller.commit_startup_peer_obligation("Late", true).status ==
              PeerStopAcceptStatus::ControllerNotRunning);
        CHECK(controller.commit_startup_peer_obligation("Late", true, {}, /*check_lifecycle_state=*/false).status ==
              PeerStopAcceptStatus::ControllerNotRunning);
    }
}

TEST_CASE(finished_required_peer_scan_prefers_configured_order_and_defers_global_stop)
{
    const InProcessRegistry registry;
    SimulationControllerOptions c;
    c.registry_uri = registry.uri;
    // Reverse of lexicographical map order ("A" < "B") so preferred_order determines the winner.
    c.required_participants = {"B", "A"};
    c.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    c.autonomous_participants = true;
    SimulationController controller(c);

    ParticipantRuntime a(autonomous_batch_options("A", registry.uri, 10ms));
    ParticipantRuntime b(autonomous_batch_options("B", registry.uri, 10ms));
    a.set_step_handler([](SimTime, SimDuration) {});
    b.set_step_handler([](SimTime, SimDuration) {});

    std::thread ta([&] { a.start(scaled_timeout(60s)); });
    std::thread tb([&] { b.start(scaled_timeout(60s)); });
    controller.start(scaled_timeout(60s));
    ta.join();
    tb.join();
    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));

    a.report_failure("simultaneous fault A");
    b.report_failure("simultaneous fault B");
    CHECK(controller.runtime().wait_for_peer(
        "A", [](const PeerStatus& s) { return s.state == orch::ParticipantState::Error; }, scaled_timeout(30s)));
    CHECK(controller.runtime().wait_for_peer(
        "B", [](const PeerStatus& s) { return s.state == orch::ParticipantState::Error; }, scaled_timeout(30s)));

    int stop_checks = 0;
    const auto global_stop_true = [&] {
        ++stop_checks;
        return true;
    };

    // 1. failed_participant() follows preferred_order ("B" ahead of "A").
    CHECK(controller.failed_participant() == std::optional<std::string>("B"));

    // 2. accept_individual_stop() prefers "B" before reading global_stop_pending.
    const auto stop_b = controller.accept_individual_stop("B", global_stop_true);
    CHECK(stop_b.status == PeerStopAcceptStatus::TargetAlreadyLeft);
    CHECK(stop_b.failed_peer == "B");
    CHECK_EQ(stop_checks, 0);

    const auto stop_a = controller.accept_individual_stop("A", global_stop_true);
    CHECK(stop_a.status == PeerStopAcceptStatus::OtherRequiredFailed);
    CHECK(stop_a.failed_peer == "B");
    CHECK_EQ(stop_checks, 0);

    // 3. check_individual_stop_commit() reports OtherRequiredFailed("B") before reading global_stop_pending.
    const auto commit_check = controller.check_individual_stop_commit(global_stop_true);
    CHECK(commit_check.status == PeerStopAcceptStatus::OtherRequiredFailed);
    CHECK(commit_check.failed_peer == "B");
    CHECK_EQ(stop_checks, 0);

    // 4. commit_startup_peer_obligation() prefers "B" before reading global_stop_pending.
    const auto startup_b = controller.commit_startup_peer_obligation("B", false, global_stop_true);
    CHECK(startup_b.status == PeerStopAcceptStatus::TargetAlreadyLeft);
    CHECK(startup_b.failed_peer == "B");
    CHECK_EQ(stop_checks, 0);

    const auto startup_a = controller.commit_startup_peer_obligation("A", false, global_stop_true);
    CHECK(startup_a.status == PeerStopAcceptStatus::OtherRequiredFailed);
    CHECK(startup_a.failed_peer == "B");
    CHECK_EQ(stop_checks, 0);

    CHECK(controller.is_peer_required_running("A"));
    CHECK(controller.is_peer_required_running("B"));

    controller.abort();
    a.stop("cleanup");
    b.stop("cleanup");
    controller.stop("cleanup");
}

TEST_CASE(finished_required_peer_scan_checks_out_of_order_peers_and_keeps_check_read_only)
{
    const InProcessRegistry registry;
    SimulationControllerOptions c;
    c.registry_uri = registry.uri;
    c.required_participants = {"Base"};
    c.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    c.autonomous_participants = true;
    SimulationController controller(c);

    auto base = std::make_unique<ParticipantRuntime>(autonomous_batch_options("Base", registry.uri, 10ms));
    base->set_step_handler([](SimTime, SimDuration) {});
    std::thread tbase([&] { base->start(scaled_timeout(60s)); });
    controller.start(scaled_timeout(60s));
    tbase.join();
    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{}));

    auto make_dynamic_peer = [&](std::string name) {
        ParticipantRuntimeOptions opts;
        opts.participant_name = std::move(name);
        opts.registry_uri = registry.uri;
        opts.lifecycle_mode = LifecycleMode::Autonomous;
        opts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        auto peer = std::make_unique<ParticipantRuntime>(opts);
        peer->set_step_handler([](SimTime, SimDuration) {});
        peer->start(scaled_timeout(60s));
        return peer;
    };

    auto late = make_dynamic_peer("Late");
    auto opt = make_dynamic_peer("Opt");
    CHECK(eventually([&] {
        controller.runtime().refresh_peer_statuses();
        return is_running(controller.runtime().peer_status("Late")) &&
               is_running(controller.runtime().peer_status("Opt"));
    }, 30s));

    CHECK(controller.commit_startup_peer_obligation("Late", true, [] { return false; }).status ==
          PeerStopAcceptStatus::Accepted);
    CHECK(controller.commit_startup_peer_obligation("Opt", false, [] { return false; }).status ==
          PeerStopAcceptStatus::Accepted);
    CHECK(controller.is_peer_required_running("Base"));
    CHECK(controller.is_peer_required_running("Late"));
    CHECK(!controller.is_peer_required_running("Opt"));

    // 1. check_individual_stop_commit() is strictly read-only and preserves every required peer's obligation.
    int check_calls = 0;
    const auto ok_check = controller.check_individual_stop_commit([&] {
        ++check_calls;
        return false;
    });
    CHECK(ok_check.status == PeerStopAcceptStatus::Accepted);
    CHECK_EQ(check_calls, 1);
    CHECK(controller.is_peer_required_running("Base"));
    CHECK(controller.is_peer_required_running("Late"));
    CHECK(!controller.is_peer_required_running("Opt"));

    // 2. Optional peer departure is not a failure; unregistered and departed optional targets
    //    reject with TargetNotRunning before global_stop_pending is queried.
    opt->stop("optional departure");
    opt.reset();
    CHECK(controller.runtime().wait_for_peer(
        "Opt", [](const PeerStatus& s) { return has_finished(s); }, scaled_timeout(30s)));
    CHECK(!controller.failed_participant().has_value());

    int stop_checks = 0;
    const auto global_stop_true = [&] {
        ++stop_checks;
        return true;
    };
    CHECK(controller.accept_individual_stop("Ghost", global_stop_true).status ==
          PeerStopAcceptStatus::TargetNotRunning);
    CHECK_EQ(stop_checks, 0);
    CHECK(controller.accept_individual_stop("Opt", global_stop_true).status ==
          PeerStopAcceptStatus::TargetNotRunning);
    CHECK_EQ(stop_checks, 0);
    CHECK(controller.commit_startup_peer_obligation("Ghost", true, global_stop_true).status ==
          PeerStopAcceptStatus::TargetNotRunning);
    CHECK_EQ(stop_checks, 0);
    CHECK(controller.commit_startup_peer_obligation("Opt", true, global_stop_true).status ==
          PeerStopAcceptStatus::TargetNotRunning);
    CHECK_EQ(stop_checks, 0);

    // 3. Departure of a required peer outside preferred_order ("Late") is caught across all paths
    //    before global_stop_pending is queried, and leaves all obligations intact.
    late->stop("out-of-order required departure");
    late.reset();
    CHECK(eventually([&] {
        controller.runtime().refresh_peer_statuses();
        return has_finished(controller.runtime().peer_status("Late"));
    }, 30s));

    CHECK(controller.failed_participant() == std::optional<std::string>("Late"));

    const auto stop_base = controller.accept_individual_stop("Base", global_stop_true);
    CHECK(stop_base.status == PeerStopAcceptStatus::OtherRequiredFailed);
    CHECK(stop_base.failed_peer == "Late");
    CHECK_EQ(stop_checks, 0);

    const auto stop_late = controller.accept_individual_stop("Late", global_stop_true);
    CHECK(stop_late.status == PeerStopAcceptStatus::TargetAlreadyLeft);
    CHECK(stop_late.failed_peer == "Late");
    CHECK_EQ(stop_checks, 0);

    const auto commit_check = controller.check_individual_stop_commit(global_stop_true);
    CHECK(commit_check.status == PeerStopAcceptStatus::OtherRequiredFailed);
    CHECK(commit_check.failed_peer == "Late");
    CHECK_EQ(stop_checks, 0);

    const auto startup_base = controller.commit_startup_peer_obligation("Base", false, global_stop_true);
    CHECK(startup_base.status == PeerStopAcceptStatus::OtherRequiredFailed);
    CHECK(startup_base.failed_peer == "Late");
    CHECK_EQ(stop_checks, 0);

    CHECK(controller.is_peer_required_running("Base"));
    CHECK(controller.is_peer_required_running("Late"));

    controller.abort();
    base->stop("cleanup");
    base.reset();
    controller.stop("cleanup");
}
