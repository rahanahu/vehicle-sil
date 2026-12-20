// SPDX-License-Identifier: MIT
//
// The time gate of SimulationController (pause, run_until, step, speed) and the StepHold of
// ParticipantRuntime it is built on, with real SIL Kit time synchronisation (in-process registry,
// participants with different step sizes).
#include "silkit_test_util.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/core/simulation_watch.hpp"

#include <atomic>
#include <chrono>
#include <future>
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
using Wall = std::chrono::steady_clock;
using vehicle_sil::unit::coordinated_options;
using vehicle_sil::unit::InProcessRegistry;
using vehicle_sil::unit::start_together;
using vehicle_sil::unit::throws;

SimTime at(SimDuration d)
{
    return SimTime{} + d;
}

/// A coordinated participant that records the start time of every step it runs.
struct Recorder
{
    std::string name;
    SimDuration step;
    std::unique_ptr<ParticipantRuntime> runtime;
    mutable std::mutex mutex;
    std::vector<SimDuration> steps;

    /// `sleep`: wall-clock time each step that starts at or after `sleep_from` takes.
    Recorder(std::string n, SimDuration s, const std::string& uri, std::chrono::milliseconds sleep = 0ms,
             SimDuration sleep_from = 0ms) :
      name(std::move(n)), step(s)
    {
        runtime = std::make_unique<ParticipantRuntime>(coordinated_options(name, uri, VirtualTimeOptions{step, std::nullopt}));
        runtime->set_step_handler([this, sleep, sleep_from](SimTime now, SimDuration) {
            if (sleep > 0ms && now.time_since_epoch() >= sleep_from)
            {
                std::this_thread::sleep_for(sleep);
            }
            const std::lock_guard lock(mutex);
            steps.push_back(now.time_since_epoch());
        });
    }

    [[nodiscard]] std::vector<SimDuration> copy() const
    {
        const std::lock_guard lock(mutex);
        return steps;
    }
    [[nodiscard]] SimDuration last() const
    {
        const std::lock_guard lock(mutex);
        return steps.empty() ? SimDuration(-1) : steps.back();
    }
};

/// Three recorders (1, 3 and 7 ms; each step of B at or after `b_sleep_from` takes `b_sleep` of
/// wall-clock time) and a controller with a 10 ms time gate.
struct GateSim
{
    InProcessRegistry registry;
    std::unique_ptr<SimulationController> controller;
    std::vector<std::unique_ptr<Recorder>> peers;

    explicit GateSim(TimeControlOptions time_control, std::optional<SimDuration> stop_at = std::nullopt,
                     std::chrono::milliseconds b_sleep = 0ms, SimDuration b_sleep_from = 0ms)
    {
        const std::vector<std::pair<std::string, SimDuration>> specs{{"A", 1ms}, {"B", 3ms}, {"C", 7ms}};
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        for (const auto& [name, step] : specs)
        {
            options.required_participants.push_back(name);
        }
        options.stop_at = stop_at;
        options.time_control = time_control;
        controller = std::make_unique<SimulationController>(options);
        for (const auto& [name, step] : specs)
        {
            peers.push_back(std::make_unique<Recorder>(name, step, registry.uri, name == "B" ? b_sleep : 0ms, b_sleep_from));
        }
    }

    void start()
    {
        std::vector<ParticipantRuntime*> runtimes;
        for (auto& peer : peers)
        {
            runtimes.push_back(peer->runtime.get());
        }
        start_together(*controller, runtimes, 30s);
    }

    /// Every peer's last step is the last one of its grid that starts at or before `p`, and it
    /// stays so while the simulation stands still.
    void check_stands_still_at(SimDuration p)
    {
        // The peers' steps at or before p may still be running when the controller reports it:
        // wait until each has run its last step at or before p.
        const auto reached = [&] {
            for (auto& peer : peers)
            {
                if (peer->last() != (p / peer->step) * peer->step)
                {
                    return false;
                }
            }
            return true;
        };
        static_cast<void>(vehicle_sil::unit::eventually(reached, 10s));
        std::vector<SimDuration> before;
        for (auto& peer : peers)
        {
            const auto expected = (p / peer->step) * peer->step;
            CHECK_EQ(peer->last().count(), expected.count());
            before.push_back(peer->last());
        }
        // And none goes on while it stands still.
        std::this_thread::sleep_for(50ms);
        for (std::size_t i = 0; i < peers.size(); ++i)
        {
            CHECK_EQ(peers[i]->last().count(), before[i].count());
        }
    }

    ~GateSim()
    {
        controller->stop("test done");
        for (auto& peer : peers)
        {
            peer->runtime->stop("test done");
        }
    }
};

/// Every peer ran 0, step, 2 * step, ... without gaps.
void check_grid(const Recorder& peer)
{
    const auto steps = peer.copy();
    for (std::size_t i = 0; i < steps.size(); ++i)
    {
        CHECK_EQ(steps[i].count(), (peer.step * static_cast<long long>(i)).count());
    }
}

} // namespace

TEST_CASE(virtual_time_gate_stands_still_at_a_controller_step)
{
    GateSim sim(TimeControlOptions{.step = 10ms});
    sim.controller->pause_at(at(45ms)); // the first controller step at or after 45 ms is 50 ms
    sim.start();

    auto p = sim.controller->wait_until_paused(scaled_timeout(10s));
    CHECK(p.has_value());
    CHECK_EQ(p->time_since_epoch().count(), SimDuration(50ms).count());
    CHECK(sim.controller->time_state().paused);
    sim.check_stands_still_at(50ms); // A 50, B 48, C 49

    sim.controller->run_until(at(100ms));
    p = sim.controller->wait_until_paused(scaled_timeout(10s));
    CHECK(p.has_value());
    CHECK_EQ(p->time_since_epoch().count(), SimDuration(100ms).count());
    sim.check_stands_still_at(100ms); // A 100, B 99, C 98

    sim.controller->step(30ms);
    p = sim.controller->wait_until_paused(scaled_timeout(10s));
    CHECK(p.has_value());
    CHECK_EQ(p->time_since_epoch().count(), SimDuration(130ms).count());
    sim.check_stands_still_at(130ms);

    // Running on and pausing without a target stops at some later controller step.
    sim.controller->resume();
    CHECK(!sim.controller->time_state().paused);
    std::this_thread::sleep_for(20ms);
    sim.controller->pause();
    p = sim.controller->wait_until_paused(scaled_timeout(10s));
    CHECK(p.has_value());
    CHECK(*p > at(130ms));
    CHECK_EQ((p->time_since_epoch() % 10ms).count(), 0);
    sim.check_stands_still_at(p->time_since_epoch());

    for (auto& peer : sim.peers)
    {
        check_grid(*peer);
    }
}

TEST_CASE(virtual_time_gate_guard_holds_every_step_until_its_owner_moves_it_on)
{
    // The guard from 0, set before the start: its owner sees every controller step in turn, and
    // while it looks, no participant has begun a step after it.
    GateSim sim(TimeControlOptions{.step = 10ms}, 200ms);
    sim.controller->guard_from(at(0ms));
    sim.start();
    std::vector<SimDuration> seen;
    for (int i = 0; i < 20; ++i)
    {
        const auto p = sim.controller->wait_guarded(10s);
        CHECK(p.has_value());
        if (!p)
        {
            break;
        }
        CHECK(!sim.controller->time_state().paused); // a guard, not a pause
        seen.push_back(p->time_since_epoch());
        if (i % 5 == 0)
        {
            std::this_thread::sleep_for(20ms); // steps after p would have time to run
        }
        for (auto& peer : sim.peers)
        {
            CHECK(peer->last() <= p->time_since_epoch());
            // What starts before the controller's step has been run: its latest step is at least
            // the last one before p.
            CHECK(peer->last() + peer->step >= p->time_since_epoch());
        }
        sim.controller->guard_from(*p + SimDuration(1));
    }
    CHECK_EQ(seen.size(), std::size_t{20});
    for (std::size_t i = 0; i < seen.size(); ++i)
    {
        CHECK_EQ(seen[i].count(), SimDuration(10ms * static_cast<int>(i)).count());
    }
    // The step at stop_at is not held: the simulation ends by itself, and the wait says so.
    CHECK(sim.controller->wait_until_finished(scaled_timeout(10s)).has_value());
    CHECK(!sim.controller->wait_guarded(1s).has_value());
    for (auto& peer : sim.peers)
    {
        check_grid(*peer);
    }
}

TEST_CASE(virtual_time_gate_start_paused_runs_only_the_steps_at_zero)
{
    GateSim sim(TimeControlOptions{.step = 10ms, .start_paused = true});
    sim.start();
    const auto p = sim.controller->wait_until_paused(scaled_timeout(10s));
    CHECK(p.has_value());
    CHECK(*p == SimTime{});
    std::this_thread::sleep_for(50ms);
    for (auto& peer : sim.peers)
    {
        const auto steps = peer->copy();
        CHECK_EQ(steps.size(), std::size_t{1});
        CHECK(steps.at(0) == SimDuration::zero());
    }
}

TEST_CASE(virtual_time_gate_pausing_does_not_change_the_steps)
{
    // Free run with the old controller (no gate) and a run that is paused, stepped and paced
    // many times: every peer runs the same steps.
    constexpr auto kEnd = 300ms;
    std::vector<std::vector<SimDuration>> free_run;
    {
        InProcessRegistry registry;
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.required_participants = {"A", "B", "C"};
        options.stop_at = kEnd;
        SimulationController controller(options);
        Recorder a("A", 1ms, registry.uri), b("B", 3ms, registry.uri), c("C", 7ms, registry.uri);
        start_together(controller, {a.runtime.get(), b.runtime.get(), c.runtime.get()}, 30s);
        CHECK(controller.wait_until_finished(scaled_timeout(30s)).has_value());
        for (auto* r : {&a, &b, &c})
        {
            r->runtime->wait_until_finished(scaled_timeout(10s));
            free_run.push_back(r->copy());
        }
    }

    GateSim sim(TimeControlOptions{.step = 10ms, .start_paused = true}, kEnd);
    sim.start();
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
    for (int i = 0; i < 8; ++i)
    {
        sim.controller->step(10ms * (i % 3 + 1));
        CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
    }
    sim.controller->set_speed(2.0);
    sim.controller->run_until(at(200ms));
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
    sim.controller->set_speed(std::nullopt);
    sim.controller->resume();
    CHECK(sim.controller->wait_until_finished(scaled_timeout(30s)).has_value());
    for (std::size_t i = 0; i < sim.peers.size(); ++i)
    {
        sim.peers[i]->runtime->wait_until_finished(scaled_timeout(10s));
        auto gated = sim.peers[i]->copy();
        auto free = free_run[i];
        // The step at kEnd itself may or may not run (it races with the stop); compare below it.
        const auto below = [&](std::vector<SimDuration>& v) {
            while (!v.empty() && v.back() >= kEnd)
            {
                v.pop_back();
            }
        };
        below(gated);
        below(free);
        CHECK(gated == free);
        CHECK_EQ(gated.size(), static_cast<std::size_t>((kEnd - SimDuration(1)) / sim.peers[i]->step + 1));
    }
}

TEST_CASE(virtual_time_gate_speed_paces_and_changes)
{
    GateSim sim(TimeControlOptions{.step = 10ms, .start_paused = true, .speed = 2.0});
    sim.start();
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());

    // 200 ms of simulation at speed 2: about 100 ms of wall-clock time.
    auto begin = Wall::now();
    sim.controller->run_until(at(200ms));
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
    const auto at2 = Wall::now() - begin;
    CHECK(at2 >= 90ms);
    CHECK(at2 < 1s);

    // Speed 0.5: 60 ms of simulation take about 120 ms, counted from the resume (the time
    // spent standing still before it does not count).
    sim.controller->set_speed(0.5);
    std::this_thread::sleep_for(150ms);
    begin = Wall::now();
    sim.controller->step(60ms);
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
    const auto half = Wall::now() - begin;
    CHECK(half >= 105ms);
    CHECK(half < 1500ms);
    CHECK(sim.controller->time_state().speed == std::optional<double>(0.5));
}

TEST_CASE(virtual_time_gate_pause_takes_effect_at_the_step_held_for_pacing)
{
    // At speed 0.01 the controller holds each 10 ms step for about 1 s of wall-clock time, so
    // pause() almost always finds a held step and stands still there at once.
    GateSim sim(TimeControlOptions{.step = 10ms, .speed = 0.01});
    sim.start();
    std::this_thread::sleep_for(50ms);
    const auto before = sim.controller->time_state();
    sim.controller->pause();
    const auto after = sim.controller->time_state();
    CHECK(after.paused);
    CHECK(after.now == before.now);
    sim.check_stands_still_at(after.now.time_since_epoch());
}

TEST_CASE(virtual_time_gate_stop_while_paused_shuts_down)
{
    GateSim sim(TimeControlOptions{.step = 10ms, .start_paused = true});
    sim.start();
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
    const auto begin = Wall::now();
    sim.controller->stop("stop while paused");
    CHECK(Wall::now() - begin < 3s);
    for (auto& peer : sim.peers)
    {
        const auto state = peer->runtime->wait_until_finished(scaled_timeout(5s));
        CHECK(state.has_value());
        CHECK(*state == orch::ParticipantState::Shutdown);
    }
    // After the end, waiting for a pause gives up instead of waiting for the timeout.
    const auto waited = Wall::now();
    CHECK(!sim.controller->wait_until_paused(5s).has_value());
    CHECK(Wall::now() - waited < 2s);
}

TEST_CASE(virtual_time_gate_stop_requested_before_start_ends_the_simulation)
{
    // A stop asked for while the controller still waits for the participants (before Running,
    // where SIL Kit ignores Stop()) is kept and ends the simulation once it runs, instead of being
    // lost and leaving the participants running free with the time gate switched off.
    GateSim sim(TimeControlOptions{.step = 10ms, .start_paused = true});
    sim.controller->runtime().request_stop("stop before start");
    std::vector<std::jthread> starters; // joined also when a check throws
    for (auto& peer : sim.peers)
    {
        // A peer may see the simulation stopping before its own start() saw it run.
        starters.emplace_back([&peer] {
            try
            {
                peer->runtime->start(30s);
            }
            catch (const std::runtime_error&)
            {
            }
        });
    }
    sim.controller->start(30s);
    for (auto& starter : starters)
    {
        starter.join();
    }
    for (auto& peer : sim.peers)
    {
        const auto state = peer->runtime->wait_until_finished(scaled_timeout(10s));
        CHECK(state.has_value());
        CHECK(peer->last() < SimDuration(1s));
    }
    CHECK(sim.controller->wait_until_finished(scaled_timeout(10s)).has_value());
}

TEST_CASE(virtual_time_gate_stop_requested_while_waiting_for_the_others_ends_the_simulation)
{
    // A participant whose lifecycle has started but waits for the others (not Running yet: SIL
    // Kit ignores Stop() there) is asked to stop: the stop is delivered once it runs.
    GateSim sim(TimeControlOptions{.step = 10ms, .start_paused = true});
    std::vector<std::jthread> starters; // joined also when a check throws
    for (auto& peer : sim.peers)
    {
        starters.emplace_back([&peer] {
            try
            {
                peer->runtime->start(30s);
            }
            catch (const std::runtime_error&)
            {
            }
        });
    }
    auto& first = *sim.peers.front()->runtime;
    const auto deadline = Wall::now() + scaled_timeout(10s);
    while (!first.started() && Wall::now() < deadline)
    {
        std::this_thread::sleep_for(5ms);
    }
    std::this_thread::sleep_for(50ms); // its lifecycle waits for the controller
    CHECK(first.state() != orch::ParticipantState::Running);
    first.request_stop("stop while waiting for the others");
    try
    {
        sim.controller->start(30s);
    }
    catch (const std::runtime_error&)
    {
        // The peer stops at its first step; the simulation may end before the controller's
        // first step, and then its start() reports that it did not see the simulation run.
    }
    for (auto& starter : starters)
    {
        starter.join();
    }
    for (auto& peer : sim.peers)
    {
        CHECK(peer->runtime->wait_until_finished(scaled_timeout(10s)).has_value());
        CHECK(peer->last() < SimDuration(1s));
    }
    CHECK(sim.controller->wait_until_finished(scaled_timeout(10s)).has_value());
}

TEST_CASE(virtual_time_gate_a_step_past_the_end_of_time_saturates)
{
    // step(d) with a d from outside (the Control API) that reaches past the largest time: the
    // target is the largest time, not an overflowed one in the past.
    GateSim sim(TimeControlOptions{.step = 10ms, .start_paused = true});
    sim.start();
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)) == std::optional<SimTime>(SimTime{}));
    sim.controller->step(10ms);
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
    CHECK(sim.controller->time_state().now == at(10ms));
    sim.controller->step(SimDuration::max());
    const auto target = sim.controller->time_state().pause_target;
    CHECK(target.has_value() && *target == SimTime::max());
    sim.controller->pause();
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
}

TEST_CASE(virtual_time_gate_api_misuse_is_rejected)
{
    InProcessRegistry registry;
    {
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.participant_name = "NoGate";
        options.required_participants = {"X"};
        SimulationController controller(options);
        CHECK(throws<std::logic_error>([&] { controller.pause(); }));
        CHECK(throws<std::logic_error>([&] { static_cast<void>(controller.time_state()); }));
    }
    {
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.participant_name = "BadStep";
        options.required_participants = {"X"};
        options.time_control = TimeControlOptions{.step = SimDuration::zero()};
        CHECK(throws<std::invalid_argument>([&] { SimulationController controller(options); }));
        options.time_control = TimeControlOptions{.step = 10ms, .speed = 0.0};
        CHECK(throws<std::invalid_argument>([&] { SimulationController controller(options); }));
    }
    {
        SimulationControllerOptions options;
        options.registry_uri = registry.uri;
        options.participant_name = "Gate";
        options.required_participants = {"X"};
        options.time_control = TimeControlOptions{};
        SimulationController controller(options);
        CHECK(throws<std::invalid_argument>([&] { controller.step(SimDuration::zero()); }));
        CHECK(throws<std::invalid_argument>([&] { controller.set_speed(-1.0); }));
    }
    {
        ParticipantRuntimeOptions options;
        options.participant_name = "Realtime";
        options.registry_uri = registry.uri;
        ParticipantRuntime runtime(options);
        CHECK(throws<std::logic_error>([&] { runtime.set_step_hold([](SimTime, SimDuration) { return false; }); }));
        runtime.release_step(); // nothing held: no effect
    }
}

TEST_CASE(virtual_time_gate_speed_change_releases_a_step_held_for_pacing)
{
    // Speed 0.01 / timeout_scale holds each 10 ms step for about 1 s * timeout_scale; dropping the
    // speed lets it go at once.
    GateSim sim(TimeControlOptions{.step = 10ms, .speed = 0.01 / vehicle_sil::test::timeout_scale()});
    sim.start();
    std::this_thread::sleep_for(50ms);
    const auto before = sim.controller->time_state().now;
    const auto t0 = Wall::now();
    sim.controller->set_speed(std::nullopt);
    CHECK(vehicle_sil::unit::eventually([&] { return sim.controller->time_state().now > before + 50ms; }, 2s));
    CHECK(Wall::now() - t0 < scaled_timeout(500ms));
}

TEST_CASE(virtual_time_gate_setting_the_same_speed_does_not_restart_the_wait)
{
    // Speed 0.15: each 10 ms step takes about 67 ms. Setting 0.15 every 25 ms must not keep a
    // step held forever; a change keeps the part of the wait that has passed.
    GateSim sim(TimeControlOptions{.step = 10ms, .speed = 0.15});
    sim.start();
    const auto begin = sim.controller->time_state().now;
    for (int i = 0; i < 10; ++i)
    {
        sim.controller->set_speed(0.15);
        std::this_thread::sleep_for(25ms);
    }
    const auto same = sim.controller->time_state().now;
    CHECK(same >= begin + 20ms); // about 37 ms in 250 ms
    for (int i = 0; i < 10; ++i)
    {
        sim.controller->set_speed(i % 2 == 0 ? 0.15 : 0.16);
        std::this_thread::sleep_for(25ms);
    }
    CHECK(sim.controller->time_state().now >= same + 20ms);
}

TEST_CASE(virtual_time_gate_targets_in_the_past_and_resume)
{
    GateSim sim(TimeControlOptions{.step = 10ms, .start_paused = true});
    sim.start();
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
    sim.controller->run_until(at(50ms));
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)) == std::optional<SimTime>(at(50ms)));
    // Already at or after the target: run_until stays.
    sim.controller->run_until(at(30ms));
    CHECK(sim.controller->time_state().paused);
    CHECK(sim.controller->time_state().now == at(50ms));
    // A target in the past while paused does not move it; once resumed it stops at the next step.
    sim.controller->pause_at(at(20ms));
    CHECK(sim.controller->time_state().pause_target == std::optional<SimTime>(at(20ms)));
    CHECK(sim.controller->time_state().paused);
    // resume() clears the target: it runs on past 60 ms.
    sim.controller->resume();
    CHECK(!sim.controller->time_state().pause_target.has_value());
    CHECK(vehicle_sil::unit::eventually([&] { return sim.controller->time_state().now > at(60ms); }, 5s));
    sim.controller->pause_at(at(20ms)); // passed: the next controller step
    const auto p = sim.controller->wait_until_paused(scaled_timeout(10s));
    CHECK(p.has_value());
    CHECK(*p > at(60ms));
    sim.check_stands_still_at(p->time_since_epoch());
}

TEST_CASE(virtual_time_gate_abort_while_paused_ends_the_simulation)
{
    GateSim sim(TimeControlOptions{.step = 10ms, .start_paused = true});
    sim.start();
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
    sim.controller->abort();
    for (auto& peer : sim.peers)
    {
        CHECK(peer->runtime->wait_until_finished(scaled_timeout(10s)).has_value());
    }
    CHECK(!sim.controller->wait_until_paused(1s).has_value());
    CHECK(!sim.controller->time_state().paused);
}

TEST_CASE(virtual_time_gate_stop_at_between_controller_steps)
{
    // stop_at 295 ms with 10 ms controller steps: the controller stops at its step at 300 ms, so
    // no peer runs a step that starts after 300 ms.
    GateSim sim(TimeControlOptions{.step = 10ms}, 295ms);
    sim.start();
    CHECK(sim.controller->wait_until_finished(scaled_timeout(30s)).has_value());
    for (auto& peer : sim.peers)
    {
        peer->runtime->wait_until_finished(scaled_timeout(10s));
        const auto last = peer->last();
        CHECK(last <= SimDuration(300ms));
        CHECK(last > SimDuration(300ms) - peer->step - peer->step);
        check_grid(*peer);
    }
}

// The pacing numbers are worked out with exact times in test_time_gate_model.cpp. The cases below
// show that the controller feeds the gate with what really happens; they use real time, so they
// have bounds on one side only (a slower machine is later still).

TEST_CASE(virtual_time_gate_counts_the_steps_that_fall_behind_the_wall_clock)
{
    // B takes 10 ms of wall-clock time for each 3 ms step, and three of them start between two
    // controller steps: at speed 1 the simulation runs at a third of the speed or less, and the
    // controller's steps begin 20 ms or more after their deadlines and slip. (Not each of them: a
    // participant that goes from one step straight into the next tells the others only after it,
    // so the controller sees some of its steps one step late, and the step after those on time.)
    GateSim sim(TimeControlOptions{.step = 10ms, .start_paused = true, .speed = 1.0, .late_tolerance = 5ms}, std::nullopt, 10ms);
    sim.start();
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
    sim.controller->run_until(at(100ms));
    CHECK(sim.controller->wait_until_paused(scaled_timeout(30s)).has_value());
    const TimeState s = sim.controller->time_state();
    // Steps 10 .. 100 ms are paced (the one at 0 takes the base on resume).
    CHECK_EQ(s.paced_steps, std::uint64_t{10});
    CHECK(s.late_steps >= 3);
    CHECK(s.late_steps <= s.paced_steps);
    CHECK(s.max_lateness >= 20ms);
    // No catching up: what the late steps were late by is the slip, and the simulation took the
    // time at the speed asked for and the slip (100 ms took 300 ms or more).
    CHECK(s.slipped >= 150ms);
    CHECK(s.slipped <= s.late_steps * s.max_lateness);
    CHECK(s.running_for >= 100ms + s.slipped);
    CHECK_EQ(s.current_lateness.count(), 0); // it stands still
    // As fast as possible: nothing is paced, nothing is late.
    sim.controller->set_speed(std::nullopt);
    sim.controller->step(20ms);
    CHECK(sim.controller->wait_until_paused(scaled_timeout(30s)).has_value());
    CHECK_EQ(sim.controller->time_state().paced_steps, std::uint64_t{10});
    CHECK_EQ(sim.controller->time_state().slipped.count(), s.slipped.count());
}

TEST_CASE(virtual_time_gate_does_not_count_the_time_it_stood_still_as_late)
{
    // Paused at 0 for 300 ms at speed 1, then 100 ms of simulation: had the pause counted, the
    // first step after it would be 300 ms late (> 150 ms tolerance). The same after a pause of
    // 300 ms at 100 ms and a change of speed while paused.
    // The time it stood still and the sleep are both steady_clock, but a check that it counted
    // the sleep allows for a tick (about 16 ms on Windows): CI on Windows saw it count less than
    // the sleep. Why is unconfirmed; perhaps sleep_for() returns a tick early there, measured by
    // steady_clock.
    constexpr auto kTick = 20ms;
    GateSim sim(TimeControlOptions{.step = 10ms, .start_paused = true, .speed = 1.0, .late_tolerance = 150ms});
    sim.start();
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
    std::this_thread::sleep_for(300ms);
    CHECK(sim.controller->time_state().paused_for >= 300ms - kTick);
    sim.controller->run_until(at(100ms));
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
    std::this_thread::sleep_for(300ms);
    // A pause, a speed change and a resume in between do not count either.
    sim.controller->set_speed(2.0);
    sim.controller->step(100ms);
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
    const TimeState s = sim.controller->time_state();
    CHECK_EQ(s.paced_steps, std::uint64_t{20});
    CHECK_EQ(s.late_steps, std::uint64_t{0});
    CHECK(s.paused_for >= 600ms - 2 * kTick);
    // 100 ms at speed 1 and 100 ms at speed 2, and none of the 600 ms it stood still.
    CHECK(s.running_for >= 150ms);
    CHECK(s.running_for < 600ms);
    // Standing still goes on counting while it lasts.
    std::this_thread::sleep_for(60ms);
    CHECK(sim.controller->time_state().paused_for >= s.paused_for + 60ms - kTick);
    CHECK(sim.controller->time_state().paused);
}

TEST_CASE(virtual_time_gate_a_speed_set_before_the_start_paces_from_the_first_step)
{
    // The speed is set 300 ms before the start (> 150 ms tolerance): the base is taken at the first
    // step, so that time is no lateness and is not caught up (100 ms of simulation still take 100 ms).
    GateSim sim(TimeControlOptions{.step = 10ms, .late_tolerance = 150ms});
    sim.controller->set_speed(1.0);
    sim.controller->pause_at(at(100ms));
    std::this_thread::sleep_for(300ms);
    sim.start();
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
    const TimeState s = sim.controller->time_state();
    CHECK_EQ(s.paced_steps, std::uint64_t{10});
    CHECK_EQ(s.late_steps, std::uint64_t{0});
    CHECK(s.running_for >= 100ms);
}

TEST_CASE(virtual_time_gate_measures_the_step_at_stop_at)
{
    // Only B's steps from 50 ms on are slow (120 ms each): the one controller step they delay is
    // the last, at stop_at, which the gate does not hold.
    GateSim sim(TimeControlOptions{.step = 10ms, .speed = 1.0, .late_tolerance = 40ms}, 60ms, 120ms, 50ms);
    sim.start();
    CHECK(sim.controller->wait_until_finished(scaled_timeout(30s)).has_value());
    const TimeState s = sim.controller->time_state();
    CHECK_EQ(s.now.time_since_epoch().count(), SimDuration(60ms).count());
    CHECK_EQ(s.paced_steps, std::uint64_t{6}); // 10 .. 60 ms
    CHECK(s.late_steps >= 1);
    CHECK(s.max_lateness >= 100ms);
    CHECK(s.slipped >= 100ms);
    CHECK(s.running_for >= 150ms);
    // The numbers have stopped: the shutdown is not in them.
    std::this_thread::sleep_for(50ms);
    const TimeState later = sim.controller->time_state();
    CHECK_EQ(later.running_for.count(), s.running_for.count());
    CHECK_EQ(later.paced_steps, s.paced_steps);
    CHECK_EQ(later.current_lateness.count(), 0);
}

TEST_CASE(virtual_time_gate_counts_a_stall_while_it_lasts_and_when_the_run_is_stopped_in_it)
{
    // From 40 ms on each step of B takes 200 ms: the controller's step at 50 ms does not begin
    // for ~600 ms.
    GateSim sim(TimeControlOptions{.step = 10ms, .speed = 1.0, .late_tolerance = 40ms}, std::nullopt, 200ms, 40ms);
    sim.start();
    CHECK(vehicle_sil::unit::eventually([&] { return sim.controller->time_state().now >= at(40ms); }, 30s));
    std::this_thread::sleep_for(150ms);
    TimeState s = sim.controller->time_state();
    if (s.now == at(40ms)) // else the machine stood still for half a second: nothing to see here
    {
        CHECK(s.current_lateness >= 100ms);
        CHECK(s.late_steps >= 1);
        CHECK(s.max_lateness >= s.current_lateness);
        CHECK(s.slipped >= s.current_lateness);
        CHECK(s.running_for >= 150ms);
    }
    // Stopped in the stall (or soon after): the numbers stay as they were at the stop, and the
    // stall is in them.
    sim.controller->stop("test: stop in the stall");
    s = sim.controller->time_state();
    CHECK(s.late_steps >= 1);
    CHECK(s.max_lateness >= 100ms);
    std::this_thread::sleep_for(50ms);
    const TimeState later = sim.controller->time_state();
    CHECK_EQ(later.paced_steps, s.paced_steps);
    CHECK_EQ(later.late_steps, s.late_steps);
    CHECK_EQ(later.max_lateness.count(), s.max_lateness.count());
    CHECK_EQ(later.slipped.count(), s.slipped.count());
    CHECK_EQ(later.running_for.count(), s.running_for.count());
}

TEST_CASE(virtual_time_gate_numbers_stop_when_another_participant_or_an_abort_ends_the_run)
{
    // A participant stops the simulation (the controller's stop() is not called), and an abort:
    // from then on no time is counted as lateness of a step that will never begin.
    for (const bool abort : {false, true})
    {
        GateSim sim(TimeControlOptions{.step = 10ms, .speed = 1.0, .late_tolerance = 100ms});
        sim.start();
        CHECK(vehicle_sil::unit::eventually([&] { return sim.controller->time_state().now >= at(10ms); }, 5s));
        if (abort)
        {
            sim.controller->abort();
        }
        else
        {
            sim.peers[0]->runtime->request_stop("test: a participant stops the simulation");
        }
        CHECK(sim.controller->wait_until_finished(scaled_timeout(30s)).has_value());
        const TimeState s = sim.controller->time_state();
        std::this_thread::sleep_for(60ms);
        const TimeState later = sim.controller->time_state();
        CHECK_EQ(later.paced_steps, s.paced_steps);
        CHECK_EQ(later.late_steps, s.late_steps);
        CHECK_EQ(later.max_lateness.count(), s.max_lateness.count());
        CHECK_EQ(later.running_for.count(), s.running_for.count());
        CHECK_EQ(later.current_lateness.count(), s.current_lateness.count());
        CHECK(s.max_gate_lateness < 10s);
    }
}

TEST_CASE(virtual_time_step_hold_of_a_participant_runtime)
{
    // A plain participant holding its own step at 50 ms: a 1 ms peer stands still at 50 ms until
    // another thread releases it; a hold that throws completes the step; after a stop the hold is
    // not called and release_step() is harmless.
    InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Holder", "A"};
    SimulationController controller(options);
    Recorder holder("Holder", 10ms, registry.uri);
    Recorder a("A", 1ms, registry.uri);
    std::atomic<int> holds_after_stop{0};
    std::atomic<bool> stopping{false};
    // The holder asks to stop from its step at 250 ms: the hold of that step is not called.
    holder.runtime->set_step_handler([&](SimTime now, SimDuration) {
        {
            const std::lock_guard lock(holder.mutex);
            holder.steps.push_back(now.time_since_epoch());
        }
        if (now == at(250ms))
        {
            stopping = true;
            holder.runtime->request_stop("stop from a step");
        }
    });
    holder.runtime->set_step_hold([&](SimTime now, SimDuration) {
        if (stopping)
        {
            ++holds_after_stop;
        }
        if (now == at(100ms))
        {
            throw std::runtime_error("hold failed");
        }
        return now == at(50ms) || now == at(200ms) || now == at(250ms);
    });
    start_together(controller, {holder.runtime.get(), a.runtime.get()}, 30s);
    // A gets to the hold at 50 ms (how soon depends on the machine) and stays there.
    CHECK(vehicle_sil::unit::eventually([&] { return a.last() >= SimDuration(50ms); }, 10s));
    std::this_thread::sleep_for(60ms);
    CHECK_EQ(a.last().count(), SimDuration(50ms).count());
    std::thread releaser([&] { holder.runtime->release_step(); });
    releaser.join();
    // Past the throwing hold at 100 ms up to the next hold at 200 ms.
    CHECK(vehicle_sil::unit::eventually([&] { return a.last() >= SimDuration(200ms); }, 10s));
    std::this_thread::sleep_for(60ms);
    CHECK_EQ(a.last().count(), SimDuration(200ms).count());
    CHECK(holder.runtime->step_error().empty());
    // Released at 200 ms, it runs on to 250 ms and stops itself there.
    holder.runtime->release_step();
    CHECK(holder.runtime->wait_until_finished(scaled_timeout(10s)).has_value());
    CHECK(stopping.load());
    CHECK_EQ(holds_after_stop.load(), 0);
    controller.stop("done");
    holder.runtime->stop("done");
    holder.runtime->release_step(); // after the stop: safe (nothing is held, or the participant has stopped)
    a.runtime->stop("done");
}

TEST_CASE(virtual_time_gate_end_gate_wakes_wait_until_paused_and_wait_guarded)
{
    {
        GateSim sim(TimeControlOptions{.step = 10ms, .speed = 1.0});
        sim.start();
        std::optional<SimTime> pausedAt = at(1ms);
        std::atomic<bool> started{false};
        std::thread waiter([&] {
            started.store(true, std::memory_order_release);
            pausedAt = sim.controller->wait_until_paused(scaled_timeout(10s));
        });
        while (!started.load(std::memory_order_acquire))
        {
            std::this_thread::sleep_for(1ms);
        }
        std::this_thread::sleep_for(20ms);
        const auto t0 = Wall::now();
        sim.controller->abort();
        waiter.join();
        const auto elapsed = Wall::now() - t0;
        CHECK(!pausedAt.has_value());
        CHECK(elapsed < scaled_timeout(500ms));
    }
    {
        GateSim sim(TimeControlOptions{.step = 10ms, .speed = 1.0});
        sim.controller->guard_from(at(60s));
        sim.start();
        std::optional<SimTime> guardedAt = at(1ms);
        std::atomic<bool> started{false};
        std::thread waiter([&] {
            started.store(true, std::memory_order_release);
            guardedAt = sim.controller->wait_guarded(scaled_timeout(10s));
        });
        while (!started.load(std::memory_order_acquire))
        {
            std::this_thread::sleep_for(1ms);
        }
        std::this_thread::sleep_for(20ms);
        const auto t0 = Wall::now();
        sim.controller->abort();
        waiter.join();
        const auto elapsed = Wall::now() - t0;
        CHECK(!guardedAt.has_value());
        CHECK(elapsed < scaled_timeout(500ms));
    }
}

TEST_CASE(virtual_time_watch_wakes_promptly_on_wake_waiters)
{
    GateSim sim(TimeControlOptions{.step = 10ms, .start_paused = true});
    sim.start();
    CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());

    std::atomic<bool> stop{false};
    std::promise<void> waiting;
    auto waitingFuture = waiting.get_future();
    std::atomic<bool> signaled{false};
    WatchOptions opts;
    opts.poll = scaled_timeout(10s);
    opts.interrupted = [&] {
        if (stop.load(std::memory_order_acquire))
        {
            return true;
        }
        if (!signaled.exchange(true, std::memory_order_acq_rel))
        {
            waiting.set_value();
        }
        return false;
    };
    WatchResult result;
    std::thread watcher([&] { result = watch_simulation(*sim.controller, opts); });
    CHECK(waitingFuture.wait_for(scaled_timeout(5s)) == std::future_status::ready);
    const auto t0 = Wall::now();
    stop.store(true, std::memory_order_release);
    sim.controller->runtime().wake_waiters();
    watcher.join();
    const auto elapsed = Wall::now() - t0;
    CHECK(result.end == WatchEnd::Interrupted);
    CHECK(result.state == std::optional<orch::ParticipantState>(orch::ParticipantState::Shutdown));
    // With poll = scaled_timeout(10s), a missing wake would wait the full poll.
    CHECK(elapsed < scaled_timeout(2s));
}

TEST_CASE(virtual_time_controller_pause_for_handover_respects_guard_stop_and_failure)
{
    // Succeeds during a guarded step on a running simulation, clears pause_target, and stays
    // paused at speed = nullopt after guard_from(nullopt) until resume().
    {
        GateSim sim(TimeControlOptions{.step = 10ms, .speed = std::nullopt});
        sim.controller->guard_from(at(0ms));
        sim.start();
        const auto guarded = sim.controller->wait_guarded(scaled_timeout(10s));
        CHECK(guarded.has_value());
        sim.controller->run_until(*guarded + 100ms);
        CHECK(sim.controller->pause_for_handover());
        sim.controller->guard_from(std::nullopt);
        const auto paused = sim.controller->wait_until_paused(scaled_timeout(10s));
        CHECK(paused == guarded);
        const TimeState state = sim.controller->time_state();
        CHECK(state.paused);
        CHECK(!state.pause_target.has_value());
        std::this_thread::sleep_for(50ms);
        CHECK_EQ(sim.controller->time_state().now.time_since_epoch().count(), guarded->time_since_epoch().count());
        sim.controller->resume();
        sim.controller->stop("done");
        CHECK(sim.controller->wait_until_finished(scaled_timeout(10s)).has_value());
        CHECK(!sim.controller->pause_for_handover()); // after stop -> false
    }
    // Fails after abort(), after stop_at (ended), and after peer stop request.
    {
        GateSim sim(TimeControlOptions{.step = 10ms, .speed = std::nullopt});
        sim.controller->guard_from(at(0ms));
        sim.start();
        CHECK(sim.controller->wait_guarded(scaled_timeout(10s)).has_value());
        sim.controller->abort();
        CHECK(!sim.controller->pause_for_handover());
        CHECK(sim.controller->wait_until_finished(scaled_timeout(10s)).has_value());
    }
    {
        GateSim sim(TimeControlOptions{.step = 10ms, .speed = std::nullopt}, 30ms);
        sim.controller->guard_from(at(0ms));
        sim.start();
        CHECK(sim.controller->wait_guarded(scaled_timeout(10s)).has_value());
        sim.controller->guard_from(std::nullopt);
        CHECK(sim.controller->wait_until_finished(scaled_timeout(10s)).has_value());
        CHECK(!sim.controller->pause_for_handover());
    }
    {
        GateSim sim(TimeControlOptions{.step = 10ms, .speed = std::nullopt});
        sim.controller->guard_from(at(0ms));
        sim.start();
        CHECK(sim.controller->wait_guarded(scaled_timeout(10s)).has_value());
        sim.peers[0]->runtime->request_stop("peer stop");
        CHECK(sim.controller->wait_until_finished(scaled_timeout(10s)).has_value());
        CHECK(!sim.controller->pause_for_handover());
    }
}

TEST_CASE(virtual_time_gate_step_requires_settled_pause_without_future_reservation_and_honors_guard_and_stop)
{
    // 1. Direct SimulationController: pre-start refusal, 100 ms paused + 1000 ms reservation refusal
    //    with zero mutation, clear via pause() -> +10 ms reaches 110 ms, running refusal, positive-time
    //    guarded pause refusal + post-release advance, and stopping refusal.
    {
        GateSim sim(TimeControlOptions{.step = 10ms, .start_paused = true});
        // Before start(): not paused yet -> step() refuses without mutating pause_target(0).
        CHECK(throws<std::logic_error>([&] { sim.controller->step(10ms); }));
        CHECK(sim.controller->time_state().pause_target == std::optional<SimTime>(SimTime{}));

        sim.start();
        CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)) == std::optional<SimTime>(SimTime{}));
        sim.controller->run_until(at(100ms));
        CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)) == std::optional<SimTime>(at(100ms)));
        sim.check_stands_still_at(100ms);

        // Book 1000 ms reservation while paused at 100 ms -> step(+10 ms) refused with zero side effects.
        sim.controller->pause_at(at(1000ms));
        CHECK(throws<std::logic_error>([&] { sim.controller->step(10ms); }));
        const TimeState after_refusal = sim.controller->time_state();
        CHECK(after_refusal.paused);
        CHECK(after_refusal.now == at(100ms));
        CHECK(after_refusal.pause_target == std::optional<SimTime>(at(1000ms)));
        sim.check_stands_still_at(100ms);

        // Clearing reservation via pause() lets +10 ms advance cleanly once to 110 ms.
        sim.controller->pause();
        CHECK(!sim.controller->time_state().pause_target.has_value());
        sim.controller->step(10ms);
        CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)) == std::optional<SimTime>(at(110ms)));
        sim.check_stands_still_at(110ms);

        // Positive-time scenario-guarded pause (120 ms): step() refused while guarded, wait_until_paused()
        // and time_view_of().paused wait for guard release, and step(+10 ms) succeeds immediately after.
        sim.controller->guard_from(at(120ms));
        sim.controller->run_until(at(120ms));
        CHECK(sim.controller->wait_guarded(scaled_timeout(10s)) == std::optional<SimTime>(at(120ms)));
        const TimeState guarded_state = sim.controller->time_state();
        CHECK(guarded_state.now == at(120ms));
        CHECK(guarded_state.paused);
        CHECK(guarded_state.step_guarded);
        CHECK(!guarded_state.settled_paused());
        CHECK(!time_view_of(*sim.controller).paused);
        CHECK(!sim.controller->wait_until_paused(30ms).has_value());
        CHECK(throws<std::logic_error>([&] { sim.controller->step(10ms); }));
        CHECK(sim.controller->time_state().paused);
        CHECK(!sim.controller->time_state().pause_target.has_value());

        sim.controller->guard_from(std::nullopt);
        CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)) == std::optional<SimTime>(at(120ms)));
        CHECK(time_view_of(*sim.controller).paused);
        sim.controller->step(10ms);
        CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)) == std::optional<SimTime>(at(130ms)));
        sim.check_stands_still_at(130ms);

        // Running (after resume): step() refused without creating a pause_target.
        sim.controller->set_speed(1.0);
        sim.controller->resume();
        CHECK(throws<std::logic_error>([&] { sim.controller->step(10ms); }));
        CHECK(!sim.controller->time_state().pause_target.has_value());

        // Pause again, then request stop -> step() refused while stopping / finished.
        sim.controller->pause();
        CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)).has_value());
        sim.controller->runtime().request_stop("stop test");
        CHECK(throws<std::logic_error>([&] { sim.controller->step(10ms); }));
        CHECK(sim.controller->wait_until_finished(scaled_timeout(10s)).has_value());
        CHECK(throws<std::logic_error>([&] { sim.controller->step(10ms); }));
    }

    // 2. 0 ms guarded special case remains settled-paused and accepts step().
    {
        GateSim sim(TimeControlOptions{.step = 10ms, .start_paused = true});
        sim.controller->guard_from(at(0ms));
        sim.start();
        CHECK(sim.controller->wait_guarded(scaled_timeout(10s)) == std::optional<SimTime>(at(0ms)));
        CHECK(sim.controller->time_state().step_guarded);
        CHECK(sim.controller->time_state().settled_paused());
        CHECK(time_view_of(*sim.controller).paused);
        CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)) == std::optional<SimTime>(at(0ms)));
        sim.controller->step(10ms);
        CHECK(sim.controller->time_state().pause_target == std::optional<SimTime>(at(10ms)));
        sim.controller->guard_from(std::nullopt);
        CHECK(sim.controller->wait_until_paused(scaled_timeout(10s)) == std::optional<SimTime>(at(10ms)));
    }
}
