// SPDX-License-Identifier: MIT
//
// vehicle_sil::control::Agent without a transport and without SIL Kit: the test drives the
// steps (on_step_begin/on_step_end) and plays the transport (submit/drain).
#include "test_harness.hpp"

#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/control/range.hpp"
#include "vehicle_sil/control/spsc_ring.hpp"
#include "vehicle_sil/simulation/simulation.hpp"

#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <limits>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <tuple>
#include <utility>
#include <vector>

namespace {

using namespace std::chrono_literals;
using vehicle_sil::test::scaled_timeout;
using namespace vehicle_sil;
using namespace vehicle_sil::control;
using vehicle_sil::unit::throws;

SimTime at(SimDuration d)
{
    return SimTime{} + d;
}

enum class Gear : std::uint8_t
{
    P = 0,
    R = 1,
    N = 2,
    D = 3,
};

/// A small body model: what an application would own.
struct Model
{
    bool parking_brake = false;
    double coolant = 20.0;
    std::int16_t trim = 0;
    Gear gear = Gear::P;
    double mass = 1000.0;
    double speed = 0.0;
};

/// The model registered with an agent, and helpers to run steps and collect results.
struct Fixture
{
    Model model;
    Agent agent;
    std::vector<CommandResult> results;
    /// What the application saw at the start of each step (after on_step_begin).
    std::vector<std::pair<SimDuration, double>> seen_coolant;
    std::uint64_t seq = 0;

    explicit Fixture(AgentOptions options = {}) : agent(options)
    {
        agent.input("cabin.parking_brake", &model.parking_brake, {.description = "Parking brake switch"});
        agent.input("engine.coolant", &model.coolant, {.unit = "degC", .min = -40.0, .max = 210.0, .step = 0.5});
        agent.input("engine.trim", &model.trim);
        agent.input_enum("trans.gear", &model.gear, {{"P", 0}, {"R", 1}, {"N", 2}, {"D", 3}});
        agent.input("vehicle.mass", &model.mass, {.unit = "kg", .min = 500.0, .parameter = true});
        agent.output("vehicle.speed", [this] { return model.speed; }, {.unit = "km/h"});
    }

    SubmitResult write(std::string name, Value value, std::optional<SimTime> when = std::nullopt,
                       LatePolicy late = LatePolicy::Reject)
    {
        return agent.submit(Command{++seq, {{std::move(name), value}}, when, late});
    }

    /// One step; with `drain`, this thread also plays the transport and collects the results.
    void step(SimTime now, bool drain = true)
    {
        agent.on_step_begin(now);
        seen_coolant.emplace_back(now.time_since_epoch(), model.coolant); // the application
        model.speed += 1.0;
        agent.on_step_end(now);
        if (drain)
        {
            agent.drain_results(results);
        }
    }

    void run(SimDuration from, SimDuration to, SimDuration step_size)
    {
        for (auto t = from; t < to; t += step_size)
        {
            step(at(t));
        }
    }

    [[nodiscard]] const CommandResult& result(std::uint64_t s) const
    {
        for (const auto& r : results)
        {
            if (r.seq == s)
            {
                return r;
            }
        }
        throw vehicle_sil::unit::Failure("no result for seq " + std::to_string(s));
    }
};

} // namespace

TEST_CASE(control_spsc_ring_is_bounded_and_fifo)
{
    SpscRing<int> ring(3);
    CHECK_EQ(ring.capacity(), std::size_t{3});
    for (int i = 1; i <= 3; ++i)
    {
        CHECK(ring.try_push(i));
    }
    int extra = 4;
    CHECK(!ring.try_push(extra));
    CHECK_EQ(extra, 4); // untouched on failure
    CHECK_EQ(*ring.try_pop(), 1);
    CHECK(ring.try_push(extra));
    CHECK_EQ(*ring.try_pop(), 2);
    CHECK_EQ(*ring.try_pop(), 3);
    CHECK_EQ(*ring.try_pop(), 4);
    CHECK(!ring.try_pop().has_value());
    CHECK(throws<std::invalid_argument>([] { SpscRing<int> zero(0); }));
}

TEST_CASE(control_agent_schema_describes_the_variables)
{
    Fixture f;
    const auto& schema = f.agent.schema();
    CHECK_EQ(schema.size(), std::size_t{6});
    CHECK(schema[0].name == std::string("cabin.parking_brake"));
    CHECK(schema[0].type == ValueType::Bool);
    CHECK(schema[0].causality == Causality::Input);
    CHECK(schema[0].description == std::string("Parking brake switch"));
    CHECK(schema[1].type == ValueType::Real);
    CHECK(schema[1].unit == std::string("degC"));
    CHECK(schema[1].min == std::optional<double>(-40.0));
    CHECK(schema[1].max == std::optional<double>(210.0));
    CHECK(schema[1].step == std::optional<double>(0.5));
    CHECK(schema[2].type == ValueType::Integer);
    CHECK(schema[3].type == ValueType::Enum);
    CHECK_EQ(schema[3].items.size(), std::size_t{4});
    CHECK(schema[3].items[3].name == std::string("D"));
    CHECK(schema[4].causality == Causality::Parameter);
    CHECK(schema[5].causality == Causality::Output);
    CHECK(schema[5].unit == std::string("km/h"));
}

TEST_CASE(control_agent_registration_errors)
{
    Model m;
    Agent agent;
    agent.input("a", &m.coolant);
    CHECK(throws<std::invalid_argument>([&] { agent.input("a", &m.mass); }));
    CHECK(throws<std::invalid_argument>([&] { agent.input("", &m.mass); }));
    CHECK(throws<std::invalid_argument>([&] { agent.input("b", &m.mass, {.min = 2.0, .max = 1.0}); }));
    CHECK(throws<std::invalid_argument>([&] { agent.input_enum("c", &m.gear, {}); }));
    CHECK(throws<std::invalid_argument>([&] { agent.input_enum("c", &m.gear, {{"P", 0}, {"X", 300}}); })); // not a uint8_t
    CHECK(throws<std::invalid_argument>([&] { agent.input_enum("c", &m.gear, {{"P", 0}, {"P", 1}}); }));
    CHECK(throws<std::invalid_argument>([&] { agent.input_enum("c", &m.gear, {{"P", 0}, {"Q", 0}}); }));
    CHECK(throws<std::invalid_argument>([&] { agent.input("d", &m.mass, {.min = std::nan("")}); }));
    CHECK(throws<std::invalid_argument>([&] { agent.input("e", &m.trim, {.min = 1e19}); }));  // above int16
    CHECK(throws<std::invalid_argument>([&] { agent.input("e", &m.trim, {.max = -1e19}); })); // below int16
    std::uint64_t frames = 0;
    agent.output("frames", &frames); // a 64-bit unsigned output is fine (saturated when read)
    agent.on_step_begin(SimTime{});
    CHECK(throws<std::logic_error>([&] { agent.input("late", &m.mass); }));
    CHECK(throws<std::logic_error>([&] { agent.on_step_begin(SimTime{}); })); // time must increase
    CHECK(throws<std::invalid_argument>([] { Agent bad(AgentOptions{.max_pending = 0}); }));
    CHECK(throws<std::invalid_argument>([] { Agent bad(AgentOptions{.max_events = 0}); }));
}

TEST_CASE(control_agent_rejects_invalid_writes_at_submit)
{
    Fixture f;
    const auto invalid = [&](SubmitResult r) { return r.status == SubmitStatus::Invalid && !r.reason.empty(); };
    CHECK(invalid(f.write("nope", 1.0)));
    CHECK(invalid(f.write("vehicle.speed", 1.0)));                  // output
    CHECK(invalid(f.write("cabin.parking_brake", std::int64_t{1}))); // bool needs bool
    CHECK(invalid(f.write("engine.coolant", true)));
    CHECK(invalid(f.write("engine.coolant", 300.0))); // > max
    CHECK(invalid(f.write("engine.coolant", -41.0))); // < min
    CHECK(invalid(f.write("engine.coolant", std::nan(""))));
    CHECK(invalid(f.write("engine.trim", 1.5)));                   // not an integer
    CHECK(invalid(f.write("engine.trim", std::int64_t{40000})));   // does not fit int16
    CHECK(invalid(f.write("trans.gear", std::int64_t{7})));        // not an item
    CHECK(invalid(f.agent.submit(Command{99, {}, std::nullopt})));  // no writes
    // One bad write rejects the whole command: nothing of it is applied.
    CHECK(invalid(f.agent.submit(Command{100, {{"engine.coolant", 90.0}, {"engine.trim", 1.5}}, std::nullopt})));
    // Conversions that are allowed: an integer to a real, an integral real to an integer.
    CHECK(f.write("engine.coolant", std::int64_t{90}).status == SubmitStatus::Queued);
    CHECK(f.write("engine.trim", -3.0).status == SubmitStatus::Queued);
    f.step(SimTime{});
    CHECK_EQ(f.model.coolant, 90.0);
    CHECK_EQ(f.model.trim, std::int16_t{-3});
    CHECK_EQ(f.agent.stats().invalid, std::uint64_t{12});
    CHECK_EQ(f.agent.stats().applied, std::uint64_t{2});
}

TEST_CASE(control_agent_applies_at_the_first_step_at_or_after_its_time)
{
    Fixture f;
    CHECK(f.write("engine.coolant", 95.0, at(25ms)).status == SubmitStatus::Queued);
    CHECK(f.write("engine.coolant", 100.0, at(40ms)).status == SubmitStatus::Queued); // exactly a step
    f.run(0ms, 60ms, 10ms);
    CHECK(f.result(1).status == CommandStatus::Applied);
    CHECK(f.result(1).applied_at == std::optional<SimTime>(at(30ms)));
    CHECK(!f.result(1).late);
    CHECK(f.result(2).applied_at == std::optional<SimTime>(at(40ms)));
    // The application saw the new value in the applying step itself.
    CHECK_EQ(f.seen_coolant[2].second, 20.0); // step 20
    CHECK_EQ(f.seen_coolant[3].second, 95.0); // step 30
    CHECK_EQ(f.seen_coolant[4].second, 100.0); // step 40
}

TEST_CASE(control_agent_orders_by_time_then_seq)
{
    Fixture f;
    // Submitted out of order: seq 1 at 30, seq 2 at 20, seq 3 and 4 at 25 (applied in seq order).
    f.agent.submit(Command{1, {{"engine.trim", std::int64_t{30}}}, at(30ms)});
    f.agent.submit(Command{2, {{"engine.trim", std::int64_t{20}}}, at(20ms)});
    f.agent.submit(Command{4, {{"engine.trim", std::int64_t{254}}}, at(25ms)});
    f.agent.submit(Command{3, {{"engine.trim", std::int64_t{253}}}, at(25ms)});
    std::vector<std::int16_t> trims;
    for (auto t = 0ms; t < 50ms; t += 10ms)
    {
        f.step(at(t));
        trims.push_back(f.model.trim);
    }
    // Step 30 applies seq 3 and 4 (time 25) before seq 1 (time 30): 30 wins.
    CHECK((trims == std::vector<std::int16_t>{0, 0, 20, 30, 30}));
    std::vector<std::uint64_t> order;
    for (const auto& r : f.results)
    {
        order.push_back(r.seq);
    }
    CHECK((order == std::vector<std::uint64_t>{2, 3, 4, 1}));
}

TEST_CASE(control_agent_reports_late_commands)
{
    Fixture f;
    f.run(0ms, 40ms, 10ms); // last step 30
    f.write("engine.coolant", 50.0, at(30ms));                     // seq 1: step 30 already ran
    f.write("engine.coolant", 60.0, at(35ms));                     // seq 2: on time for step 40
    f.write("engine.coolant", 70.0, at(10ms), LatePolicy::ApplyNext); // seq 3: late but applied
    f.step(at(40ms));
    CHECK(f.result(1).status == CommandStatus::Late);
    CHECK(!f.result(1).applied_at.has_value());
    CHECK(f.result(2).status == CommandStatus::Applied);
    CHECK(!f.result(2).late);
    CHECK(f.result(3).status == CommandStatus::Applied);
    CHECK(f.result(3).late);
    CHECK(f.result(3).applied_at == std::optional<SimTime>(at(40ms)));
    // Order inside step 40: seq 3 (time 10) before seq 2 (time 35).
    CHECK_EQ(f.model.coolant, 60.0);
    CHECK_EQ(f.agent.stats().late, std::uint64_t{1});
}

TEST_CASE(control_agent_without_a_time_applies_in_the_next_step)
{
    Fixture f;
    f.run(0ms, 20ms, 10ms);
    f.write("cabin.parking_brake", true);
    CHECK(!f.model.parking_brake);
    f.step(at(20ms));
    CHECK(f.model.parking_brake);
    CHECK(f.result(1).applied_at == std::optional<SimTime>(at(20ms)));
}

TEST_CASE(control_agent_parameters_only_before_the_first_step)
{
    Fixture f;
    CHECK(f.write("vehicle.mass", 1500.0, SimTime{}).status == SubmitStatus::Queued); // before start
    f.step(SimTime{});
    CHECK_EQ(f.model.mass, 1500.0);
    CHECK(f.result(1).status == CommandStatus::Applied);
    CHECK(f.write("vehicle.mass", 1600.0).status == SubmitStatus::Invalid);

    // Queued before the first step but due later: rejected when its time comes.
    Fixture g;
    CHECK(g.write("vehicle.mass", 1500.0, at(20ms)).status == SubmitStatus::Queued);
    g.run(0ms, 30ms, 10ms);
    CHECK(g.result(1).status == CommandStatus::Rejected);
    CHECK_EQ(g.model.mass, 1000.0);
}

TEST_CASE(control_agent_a_setter_that_throws_ends_the_command_and_names_its_variable)
{
    // Three inputs with setters; the one of "b" throws for a negative value.
    Agent agent;
    std::vector<std::string> calls;
    double a = 0.0;
    double b = 0.0;
    double c = 0.0;
    agent.input("m.a", [&] { return a; }, [&](double v) { calls.push_back("a"); a = v; });
    agent.input("m.b", [&] { return b; }, [&](double v) {
        calls.push_back("b");
        if (v < 0.0)
        {
            throw std::runtime_error("b cannot be negative");
        }
        b = v;
    });
    agent.input("m.c", [&] { return c; }, [&](double v) { calls.push_back("c"); c = v; });
    const auto step = [&](SimTime now) {
        std::vector<CommandResult> results;
        agent.on_step_begin(now);
        agent.on_step_end(now);
        agent.drain_results(results);
        return results;
    };

    // The writes before the one that threw stay applied; it and the ones after it are not. The
    // reason begins with the name of the variable whose setter threw.
    CHECK(agent.submit(Command{1, {{"m.a", 1.0}, {"m.b", -1.0}, {"m.c", 3.0}}, SimTime{}, LatePolicy::Reject}).status == SubmitStatus::Queued);
    auto results = step(SimTime{});
    CHECK_EQ(results.size(), std::size_t{1});
    CHECK(results[0].status == CommandStatus::Rejected);
    CHECK(results[0].reason == "m.b: a setter threw: b cannot be negative");
    CHECK(!results[0].applied_at);
    CHECK(calls == (std::vector<std::string>{"a", "b"}));
    CHECK_EQ(a, 1.0);
    CHECK_EQ(b, 0.0);
    CHECK_EQ(c, 0.0);

    // The first write: nothing was applied, and the name is that one's.
    calls.clear();
    CHECK(agent.submit(Command{2, {{"m.b", -2.0}, {"m.a", 5.0}}, at(10ms), LatePolicy::Reject}).status == SubmitStatus::Queued);
    results = step(at(10ms));
    CHECK(results[0].status == CommandStatus::Rejected);
    CHECK(results[0].reason == "m.b: a setter threw: b cannot be negative");
    CHECK(calls == (std::vector<std::string>{"b"}));
    CHECK_EQ(a, 1.0);

    // A command whose setters do not throw is applied as a whole, as before.
    CHECK(agent.submit(Command{3, {{"m.a", 7.0}, {"m.b", 8.0}, {"m.c", 9.0}}, at(20ms), LatePolicy::Reject}).status == SubmitStatus::Queued);
    results = step(at(20ms));
    CHECK(results[0].status == CommandStatus::Applied);
    CHECK(results[0].reason.empty());
    CHECK_EQ(a + b + c, 24.0);
    CHECK_EQ(agent.stats().rejected, std::uint64_t{2});
}

TEST_CASE(control_agent_bounds_the_commands_in_flight)
{
    Fixture f(AgentOptions{.max_pending = 3});
    for (int i = 0; i < 3; ++i)
    {
        CHECK(f.write("engine.trim", std::int64_t{i}, at(100ms)).status == SubmitStatus::Queued);
    }
    const auto busy = f.write("engine.trim", std::int64_t{9}, at(100ms));
    CHECK(busy.status == SubmitStatus::Busy);
    // Applied but not drained: still in flight.
    f.agent.on_step_begin(at(100ms));
    CHECK(f.write("engine.trim", std::int64_t{9}).status == SubmitStatus::Busy);
    std::vector<CommandResult> out;
    CHECK_EQ(f.agent.drain_results(out), std::size_t{3});
    CHECK(f.write("engine.trim", std::int64_t{9}).status == SubmitStatus::Queued);
    CHECK_EQ(f.agent.stats().busy, std::uint64_t{2});
}

TEST_CASE(control_agent_samples_values_at_the_sample_period)
{
    Fixture f(AgentOptions{.sample_period = 20ms});
    CHECK_EQ(f.agent.latest().sequence, std::uint64_t{0});
    f.run(0ms, 50ms, 10ms); // samples at 0, 20, 40
    const auto snap = f.agent.latest();
    CHECK_EQ(snap.sequence, std::uint64_t{3});
    CHECK(snap.time == at(40ms));
    CHECK_EQ(snap.values.size(), std::size_t{6});
    CHECK_EQ(std::get<double>(snap.values[5]), 5.0); // speed after 5 steps
    CHECK_EQ(std::get<bool>(snap.values[0]), false);
    CHECK_EQ(std::get<std::int64_t>(snap.values[3]), std::int64_t{0});
}

TEST_CASE(control_agent_events_are_bounded)
{
    Fixture f(AgentOptions{.max_events = 2});
    f.step(at(10ms));
    f.agent.log(EventLevel::Info, "one");
    f.agent.log(EventLevel::Warning, "two");
    f.agent.log(EventLevel::Error, "three"); // dropped
    std::vector<Event> events;
    CHECK_EQ(f.agent.drain_events(events), std::size_t{2});
    CHECK(events[1].text == std::string("two"));
    CHECK(events[1].time == at(10ms));
    CHECK_EQ(f.agent.stats().events_dropped, std::uint64_t{1});
}

TEST_CASE(control_agent_setter_log_stamps_current_step_time)
{
    Agent agent;
    bool connected = true;
    int param = 1;
    agent.input(
        "ecu.connected",
        [&]() { return connected; },
        [&](bool value) {
            connected = value;
            agent.log(EventLevel::Info, value ? "reconnected" : "disconnected");
        });
    agent.input("gain", &param, {.parameter = true});

    // Parameter write at first step (0 ms) is still permitted.
    CHECK(agent.submit(Command{1, {{"gain", std::int64_t{7}}}, std::nullopt}).status == SubmitStatus::Queued);
    agent.on_step_begin(at(0ms));
    agent.on_step_end(at(0ms));
    CHECK_EQ(param, 7);

    // Parameter write after first step is still rejected.
    CHECK(agent.submit(Command{2, {{"gain", std::int64_t{9}}}, std::nullopt}).status == SubmitStatus::Invalid);

    // Advance to 290 ms, then apply ecu.connected = false at 300 ms: setter log must stamp 300 ms (not 290 ms).
    agent.on_step_begin(at(290ms));
    agent.on_step_end(at(290ms));
    CHECK(agent.submit(Command{3, {{"ecu.connected", false}}, at(300ms)}).status == SubmitStatus::Queued);
    agent.on_step_begin(at(300ms));
    agent.on_step_end(at(300ms));

    std::vector<Event> events;
    CHECK_EQ(agent.drain_events(events), std::size_t{1});
    CHECK(events[0].time == at(300ms));
    CHECK(events[0].text == "disconnected");
}

TEST_CASE(control_agent_set_log_time_updates_event_timestamp_without_affecting_step_state)
{
    Agent agent;
    int value = 0;
    int param = 1;
    agent.input(
        "var.value",
        [&] { return value; },
        [&](int v) {
            value = v;
            agent.log(EventLevel::Info, "setter=" + std::to_string(v));
        });
    agent.input("var.param", &param, {.parameter = true});

    // Before the first step: log() still stamps SimTime{}.
    agent.log(EventLevel::Info, "pre_step");

    // Step 0 at non-zero time (10 ms): set_log_time() updates log() timestamp before on_step_begin(),
    // without blocking step-0 parameter writes or breaking monotonic time checks.
    CHECK(agent.submit(Command{1, {{"var.param", std::int64_t{7}}}, std::nullopt}).status == SubmitStatus::Queued);
    agent.set_log_time(at(10ms));
    agent.log(EventLevel::Info, "rx_step0");
    agent.on_step_begin(at(10ms));
    agent.on_step_end(at(10ms));
    CHECK_EQ(param, 7);

    // Parameter writes after the first step are still rejected.
    CHECK(agent.submit(Command{2, {{"var.param", std::int64_t{9}}}, std::nullopt}).status == SubmitStatus::Invalid);

    // Step 1 at 20 ms: set_log_time(20 ms) before on_step_begin(20 ms) stamps 20 ms for early logs,
    // while last_step_ stays at 10 ms so LatePolicy::Reject rejects at(10 ms) and accepts at(20 ms).
    CHECK(agent.submit(Command{3, {{"var.value", std::int64_t{11}}}, at(10ms), LatePolicy::Reject}).status == SubmitStatus::Queued);
    CHECK(agent.submit(Command{4, {{"var.value", std::int64_t{22}}}, at(20ms), LatePolicy::Reject}).status == SubmitStatus::Queued);
    agent.set_log_time(at(20ms));
    agent.log(EventLevel::Info, "rx_step1");
    agent.on_step_begin(at(20ms));
    agent.on_step_end(at(20ms));
    CHECK_EQ(value, 22);

    // Monotonic time check on on_step_begin() still holds.
    CHECK(throws<std::logic_error>([&] { agent.on_step_begin(at(20ms)); }));

    std::vector<CommandResult> results;
    CHECK_EQ(agent.drain_results(results), std::size_t{3});
    CHECK(results[0].seq == 1 && results[0].status == CommandStatus::Applied);
    CHECK(results[1].seq == 3 && results[1].status == CommandStatus::Late && results[1].late);
    CHECK(results[2].seq == 4 && results[2].status == CommandStatus::Applied && !results[2].late);

    std::vector<Event> events;
    CHECK_EQ(agent.drain_events(events), std::size_t{4});
    CHECK(events[0].time == SimTime{} && events[0].text == "pre_step");
    CHECK(events[1].time == at(10ms) && events[1].text == "rx_step0");
    CHECK(events[2].time == at(20ms) && events[2].text == "rx_step1");
    CHECK(events[3].time == at(20ms) && events[3].text == "setter=22");
}

TEST_CASE(control_agent_finish_cancels_what_is_waiting)
{
    Fixture f;
    f.write("engine.trim", std::int64_t{1}, at(500ms));
    f.run(0ms, 20ms, 10ms);
    f.write("engine.trim", std::int64_t{2}); // never stepped
    f.agent.finish();
    f.agent.drain_results(f.results);
    CHECK(f.result(1).status == CommandStatus::Cancelled);
    CHECK(f.result(2).status == CommandStatus::Cancelled);
    CHECK_EQ(f.model.trim, std::int16_t{0});
}

TEST_CASE(control_agent_same_schedule_gives_the_same_result_whatever_the_submit_timing)
{
    // Commands submitted from another thread at random wall-clock times, all due later than
    // the step at which they can arrive at the latest (the stepping waits until all are queued
    // before passing 100 ms): the applied times do not depend on the timing.
    std::vector<std::vector<std::pair<std::uint64_t, std::int64_t>>> runs;
    for (int run = 0; run < 3; ++run)
    {
        Fixture f(AgentOptions{.max_pending = 64});
        std::atomic<int> queued{0};
        std::thread transport([&] {
            for (std::uint64_t i = 1; i <= 40; ++i)
            {
                const auto when = at(100ms + std::chrono::milliseconds((i * 37) % 200));
                while (f.agent.submit(Command{i, {{"engine.trim", static_cast<std::int64_t>(i)}}, when}).status != SubmitStatus::Queued)
                {
                    std::this_thread::yield();
                }
                queued.fetch_add(1);
                std::this_thread::sleep_for(std::chrono::microseconds(50 * (run + 1)));
            }
        });
        std::vector<std::pair<std::uint64_t, std::int64_t>> applied;
        for (auto t = 0ms; t < 400ms; t += 10ms)
        {
            while (t >= 100ms && queued.load() < 40)
            {
                std::this_thread::yield();
            }
            f.step(at(t), false); // the results are the transport's: drained after the join
        }
        transport.join();
        f.agent.drain_results(f.results);
        for (const auto& r : f.results)
        {
            CHECK(r.status == CommandStatus::Applied);
            applied.emplace_back(r.seq, r.applied_at->time_since_epoch().count());
        }
        CHECK_EQ(applied.size(), std::size_t{40});
        runs.push_back(applied);
    }
    CHECK(runs[0] == runs[1]);
    CHECK(runs[1] == runs[2]);
}

TEST_CASE(control_agent_transport_and_steps_on_two_threads)
{
    // Many commands and reads from a transport thread while another thread steps: every command
    // gets exactly one result, and the step thread never waits (run under ThreadSanitizer).
    Fixture f(AgentOptions{.max_pending = 8, .sample_period = SimDuration::zero()});
    constexpr std::uint64_t kCommands = 5000;
    std::atomic<bool> done{false};
    std::vector<CommandResult> transport_results;
    std::thread transport([&] {
        std::uint64_t next = 1;
        while (transport_results.size() < kCommands)
        {
            if (next <= kCommands)
            {
                const auto r = f.agent.submit(Command{next, {{"engine.trim", static_cast<std::int64_t>(next % 100)}}, std::nullopt});
                if (r.status == SubmitStatus::Queued)
                {
                    ++next;
                }
            }
            f.agent.drain_results(transport_results);
            static_cast<void>(f.agent.latest());
        }
        done = true;
    });
    SimDuration t{};
    while (!done)
    {
        f.agent.on_step_begin(at(t));
        f.model.speed += 1.0;
        f.agent.on_step_end(at(t));
        t += 1ms;
    }
    transport.join();
    CHECK_EQ(transport_results.size(), static_cast<std::size_t>(kCommands));
    for (std::size_t i = 0; i < transport_results.size(); ++i)
    {
        CHECK_EQ(transport_results[i].seq, static_cast<std::uint64_t>(i + 1));
        CHECK(transport_results[i].status == CommandStatus::Applied);
    }
}

TEST_CASE(control_agent_transport_side_from_two_threads)
{
    // Two transport threads (say, two RPC handlers) submit, drain and read while a step thread
    // runs: every command gets one result, and the readers see whole samples.
    Fixture f(AgentOptions{.max_pending = 16, .sample_period = SimDuration::zero()});
    std::atomic<bool> done{false};
    std::atomic<int> torn{0};
    std::mutex results_mutex;
    std::vector<CommandResult> results;
    std::atomic<std::uint64_t> next{1};
    constexpr std::uint64_t kCommands = 2000;
    const auto transport = [&] {
        std::vector<CommandResult> mine;
        while (true)
        {
            const auto seq = next.fetch_add(1);
            if (seq > kCommands)
            {
                break;
            }
            while (f.agent.submit(Command{seq, {{"engine.trim", std::int64_t{1}}}, std::nullopt}).status != SubmitStatus::Queued)
            {
                f.agent.drain_results(mine);
            }
            f.agent.drain_results(mine);
            const auto snap = f.agent.latest();
            if (snap.sequence > 0 && std::get<double>(snap.values[5]) != static_cast<double>(snap.sequence))
            {
                ++torn;
            }
        }
        const std::lock_guard lock(results_mutex);
        results.insert(results.end(), mine.begin(), mine.end());
    };
    std::thread a(transport), b(transport);
    std::thread steps([&] {
        for (auto t = 0ms; !done.load(); t += 1ms)
        {
            f.step(at(t), false);
        }
    });
    a.join();
    b.join();
    // The last commands may still wait for a step.
    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(10s);
    while (results.size() < kCommands && std::chrono::steady_clock::now() < deadline)
    {
        f.agent.drain_results(results);
    }
    done = true;
    steps.join();
    CHECK_EQ(results.size(), static_cast<std::size_t>(kCommands));
    CHECK_EQ(torn.load(), 0);
}

TEST_CASE(control_agent_type_boundaries)
{
    std::int64_t big = 0;
    std::uint32_t u32 = 0;
    float f32 = 0.0f;
    std::int64_t limited = 0;
    std::uint64_t counter = std::numeric_limits<std::uint64_t>::max();
    Agent agent(AgentOptions{.sample_period = SimDuration::zero()});
    agent.output("counter", &counter); // read saturated at the largest int64
    agent.input("big", &big);
    agent.input("u32", &u32);
    agent.input("f32", &f32);
    agent.input("limited", &limited, {.max = 9007199254740992.0}); // 2^53
    std::uint64_t seq = 0;
    const auto put = [&](const char* name, Value v) { return agent.submit(Command{++seq, {{name, v}}, std::nullopt}).status; };
    CHECK(put("big", 9223372036854775808.0) == SubmitStatus::Invalid); // 2^63
    CHECK(put("big", -9223372036854775808.0) == SubmitStatus::Queued); // -2^63
    CHECK(put("big", std::numeric_limits<std::int64_t>::max()) == SubmitStatus::Queued);
    CHECK(put("u32", std::int64_t{-1}) == SubmitStatus::Invalid);
    CHECK(put("u32", std::int64_t{4294967296}) == SubmitStatus::Invalid);
    CHECK(put("u32", std::int64_t{4294967295}) == SubmitStatus::Queued);
    CHECK(put("f32", 1e300) == SubmitStatus::Invalid); // finite double, not a finite float
    CHECK(put("f32", std::numeric_limits<double>::infinity()) == SubmitStatus::Invalid);
    CHECK(put("f32", -std::numeric_limits<double>::infinity()) == SubmitStatus::Invalid);
    CHECK(put("f32", 1.5) == SubmitStatus::Queued);
    // Above 2^53 the limit is compared as an integer.
    CHECK(put("limited", std::int64_t{9007199254740993}) == SubmitStatus::Invalid);
    CHECK(put("limited", std::int64_t{9007199254740992}) == SubmitStatus::Queued);
    agent.on_step_begin(SimTime{});
    CHECK_EQ(big, std::numeric_limits<std::int64_t>::max());
    CHECK_EQ(u32, std::uint32_t{4294967295});
    CHECK_EQ(f32, 1.5f);
    CHECK_EQ(limited, std::int64_t{9007199254740992});
    agent.on_step_end(SimTime{});
    CHECK_EQ(std::get<std::int64_t>(agent.latest().values[0]), std::numeric_limits<std::int64_t>::max());
}

TEST_CASE(control_agent_untimed_and_timed_commands_in_one_step)
{
    Fixture f;
    f.run(0ms, 30ms, 10ms); // last step 20
    // Both due in step 30: seq 1 has no time (sorts as 30), seq 2 is for 25: seq 2 first.
    f.agent.submit(Command{1, {{"engine.trim", std::int64_t{1}}}, std::nullopt});
    f.agent.submit(Command{2, {{"engine.trim", std::int64_t{2}}}, at(25ms)});
    f.step(at(30ms));
    CHECK_EQ(f.model.trim, std::int16_t{1});
    CHECK_EQ(f.results[0].seq, std::uint64_t{2});
    CHECK_EQ(f.results[1].seq, std::uint64_t{1});
}

TEST_CASE(control_agent_a_throwing_setter_rejects_its_command_only)
{
    Model m;
    int y = 0;
    Agent agent;
    agent.input("x", &m.coolant);
    agent.input("y", [&] { return y; }, [&](int v) {
        if (v < 0)
        {
            throw std::runtime_error("negative");
        }
        y = v;
    });
    CHECK(agent.submit(Command{1, {{"x", 5.0}, {"y", std::int64_t{-1}}}, std::nullopt}).status == SubmitStatus::Queued);
    CHECK(agent.submit(Command{2, {{"y", std::int64_t{3}}}, std::nullopt}).status == SubmitStatus::Queued);
    agent.on_step_begin(SimTime{}); // does not throw
    std::vector<CommandResult> results;
    agent.drain_results(results);
    CHECK_EQ(results.size(), std::size_t{2});
    CHECK(results[0].status == CommandStatus::Rejected);
    CHECK(results[0].reason.find("negative") != std::string::npos);
    CHECK_EQ(m.coolant, 5.0); // the write before the throwing one stays applied (documented)
    CHECK(results[1].status == CommandStatus::Applied);
    CHECK_EQ(y, 3);
}

TEST_CASE(control_agent_submit_after_finish_is_refused)
{
    Fixture f;
    f.step(SimTime{});
    f.agent.finish();
    const auto r = f.write("engine.trim", std::int64_t{1});
    CHECK(r.status == SubmitStatus::Invalid);

    // finish() racing with submit() from another thread: every queued command gets a result.
    for (int round = 0; round < 50; ++round)
    {
        Fixture g(AgentOptions{.max_pending = 1024});
        std::atomic<bool> go{false};
        std::uint64_t queued = 0;
        std::thread transport([&] {
            while (!go.load())
            {
            }
            for (std::uint64_t i = 1; i <= 300; ++i)
            {
                if (g.agent.submit(Command{i, {{"engine.trim", std::int64_t{1}}}, at(1s)}).status == SubmitStatus::Queued)
                {
                    ++queued;
                }
            }
        });
        go = true;
        std::this_thread::sleep_for(std::chrono::microseconds(round * 3));
        g.agent.finish();
        transport.join();
        std::vector<CommandResult> results;
        g.agent.drain_results(results);
        CHECK_EQ(results.size(), static_cast<std::size_t>(queued));
    }
}

TEST_CASE(control_agent_bounds_with_mixed_results)
{
    // Late, Applied and Cancelled results fill the slots like any other: none is lost.
    Fixture f(AgentOptions{.max_pending = 3});
    f.run(0ms, 20ms, 10ms);
    f.write("engine.trim", std::int64_t{1}, at(5ms));   // Late
    f.write("engine.trim", std::int64_t{2});             // Applied
    f.write("engine.trim", std::int64_t{3}, at(900ms)); // Cancelled
    CHECK(f.write("engine.trim", std::int64_t{4}).status == SubmitStatus::Busy);
    f.agent.on_step_begin(at(20ms));
    f.agent.finish();
    CHECK(f.write("engine.trim", std::int64_t{5}).status == SubmitStatus::Invalid);
    std::vector<CommandResult> out;
    CHECK_EQ(f.agent.drain_results(out), std::size_t{3});
    CHECK(out[0].status == CommandStatus::Late);
    CHECK(out[1].status == CommandStatus::Applied);
    CHECK(out[2].status == CommandStatus::Cancelled);
}

TEST_CASE(control_agent_sample_grid_and_a_busy_reader)
{
    // 3 ms steps, 10 ms period: samples in the first steps at or after 0, 10, 20, 30.
    Fixture f(AgentOptions{.sample_period = 10ms});
    std::vector<std::int64_t> sampled;
    std::uint64_t last_sequence = 0;
    for (auto t = 0ms; t < 35ms; t += 3ms)
    {
        f.step(at(t));
        const auto snap = f.agent.latest();
        if (snap.sequence != last_sequence)
        {
            last_sequence = snap.sequence;
            sampled.push_back(std::chrono::duration_cast<std::chrono::milliseconds>(snap.time.time_since_epoch()).count());
        }
    }
    CHECK((sampled == std::vector<std::int64_t>{0, 12, 21, 30}));

    // A reader that never stops reading still sees every new sample (no lock to starve on).
    Fixture g(AgentOptions{.sample_period = SimDuration::zero()});
    std::atomic<bool> stop{false};
    std::atomic<std::uint64_t> seen{0};
    std::atomic<int> torn{0}; // checked after the join: a CHECK on this thread would terminate
    std::thread reader([&] {
        while (!stop.load())
        {
            const auto snap = g.agent.latest();
            // speed is written in the step before the sample: speed == sequence
            if (snap.sequence > 0
                && (snap.values.size() != 6 || std::get<double>(snap.values[5]) != static_cast<double>(snap.sequence)))
            {
                ++torn;
            }
            seen = snap.sequence;
        }
    });
    for (auto t = 0ms; t < 2000ms; t += 1ms)
    {
        g.step(at(t), false);
    }
    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(5s);
    while (seen.load() != 2000 && std::chrono::steady_clock::now() < deadline)
    {
        std::this_thread::yield();
    }
    stop = true;
    reader.join();
    CHECK_EQ(seen.load(), std::uint64_t{2000});
    CHECK_EQ(torn.load(), 0);
}

TEST_CASE(control_agent_runs_the_completion_function_once)
{
    // complete_schema() twice, then a submit and a step: the driver's function runs once, before
    // the registration closes (it may declare), and nothing more may be declared afterwards.
    Agent agent;
    int x = 0;
    int extra = 0;
    int runs = 0;
    agent.input("x", &x);
    agent.bind_driver({}, [&] {
        ++runs;
        agent.output("driver.extra", &extra);
    });
    agent.complete_schema();
    agent.complete_schema();
    CHECK(agent.submit(Command{1, {{"x", std::int64_t{2}}}, std::nullopt}).status == SubmitStatus::Queued);
    agent.on_step_begin(SimTime{});
    agent.on_step_end(SimTime{});
    CHECK_EQ(runs, 1);
    CHECK_EQ(agent.schema().size(), std::size_t{2});
    CHECK(agent.schema()[1].name == "driver.extra");
    CHECK_EQ(x, 2);
    CHECK(vehicle_sil::unit::throws_with<std::logic_error>([&] { agent.input("late", &x); }, "'late'"));
    CHECK(vehicle_sil::unit::throws_with<std::logic_error>([&] { agent.input("late", &x); }, "after the schema was complete"));
}

TEST_CASE(control_agent_first_submit_propagates_the_completion_error)
{
    // Nothing completed the schema: the first submit() does, on its thread. The function throws
    // the first time: the exception comes out of submit(), nothing is queued or counted, the
    // schema stays open (a variable may still be declared), and the next submit() tries again.
    Agent agent;
    int x = 0;
    int runs = 0;
    agent.input("x", &x);
    agent.bind_driver({}, [&] {
        if (++runs == 1)
        {
            throw std::invalid_argument("driver: clash");
        }
    });
    CHECK(vehicle_sil::unit::throws_with<std::invalid_argument>(
        [&] { static_cast<void>(agent.submit(Command{1, {{"x", std::int64_t{1}}}, std::nullopt})); }, "driver: clash"));
    CHECK_EQ(agent.stats().submitted, std::uint64_t{0});
    CHECK_EQ(agent.stats().invalid, std::uint64_t{0});
    int y = 0;
    agent.input("y", &y); // still open
    CHECK(agent.submit(Command{2, {{"y", std::int64_t{5}}}, std::nullopt}).status == SubmitStatus::Queued);
    CHECK_EQ(runs, 2);
    CHECK_EQ(agent.stats().submitted, std::uint64_t{1});
    agent.on_step_begin(SimTime{});
    CHECK_EQ(y, 5);
}

TEST_CASE(control_agent_completes_once_from_two_threads)
{
    // The transport's first submit() and the driver's complete_schema() at the same time: the
    // function runs once and the schema both see is the complete one (meaningful under TSan).
    for (int round = 0; round < 50; ++round)
    {
        Agent agent;
        int x = 0;
        int extra = 0;
        std::atomic<int> runs{0};
        agent.input("x", &x);
        agent.bind_driver({}, [&] {
            runs.fetch_add(1);
            agent.output("driver.extra", &extra);
        });
        std::atomic<bool> go{false};
        std::atomic<int> queued{0};
        {
            std::jthread transport([&] {
                while (!go.load())
                {
                }
                if (agent.submit(Command{1, {{"x", std::int64_t{3}}}, std::nullopt}).status == SubmitStatus::Queued)
                {
                    queued.fetch_add(1);
                }
            });
            std::jthread driver([&] {
                while (!go.load())
                {
                }
                agent.complete_schema();
            });
            go = true;
        }
        CHECK_EQ(runs.load(), 1);
        CHECK_EQ(queued.load(), 1);
        CHECK_EQ(agent.schema().size(), std::size_t{2});
        agent.on_step_begin(SimTime{});
        CHECK_EQ(x, 3);
    }
}

TEST_CASE(control_agent_step_needs_the_driver_to_complete_the_schema)
{
    // A driver that gave a completion function and steps without complete_schema(): the step
    // refuses, instead of closing the registration without the driver's outputs.
    Agent agent;
    int x = 0;
    agent.input("x", &x);
    agent.bind_driver({}, [&] { agent.output("driver.extra", &x); });
    CHECK(vehicle_sil::unit::throws_with<std::logic_error>([&] { agent.on_step_begin(SimTime{}); }, "complete_schema()"));
    agent.complete_schema();
    agent.on_step_begin(SimTime{});
    CHECK_EQ(agent.schema().size(), std::size_t{2});
    // Without a completion function, the first step closes the registration by itself.
    Agent plain;
    plain.input("x", &x);
    plain.bind_driver();
    plain.on_step_begin(SimTime{});
    CHECK(throws<std::logic_error>([&] { plain.input("late", &x); }));
}

TEST_CASE(control_agent_options_are_checked_on_their_own)
{
    CHECK(vehicle_sil::unit::throws_with<std::invalid_argument>([] { Agent::check_options({.max_pending = 0}); }, "max_pending"));
    CHECK(throws<std::invalid_argument>([] { Agent::check_options({.max_events = 0}); }));
    CHECK(vehicle_sil::unit::throws_with<std::invalid_argument>(
        [] { Agent::check_options({.sample_period = -1ms}); }, "sample_period"));
    Agent::check_options({});
    Agent::check_options({.sample_period = SimDuration::zero()});
    CHECK(throws<std::invalid_argument>([] { Agent agent({.max_pending = 0}); }));
}

TEST_CASE(control_agent_counts_its_transports)
{
    Agent agent;
    CHECK_EQ(agent.transports(), std::size_t{0});
    {
        TransportLease first(agent);
        TransportLease second(agent);
        CHECK_EQ(agent.transports(), std::size_t{2});
    }
    CHECK_EQ(agent.transports(), std::size_t{0});
}

TEST_CASE(control_agent_of_an_ecu_names_it_after_the_schema_is_complete)
{
    // An ECU's agent (local Simulation): declaring after the schema was completed (as an
    // AgentTransport does) is std::logic_error naming the ECU and why.
    Simulation sim;
    Ecu& ecu = sim.add_ecu("Gauge", 10ms);
    int x = 0;
    ecu.input("gauge.x", &x);
    ecu.agent().complete_schema();
    CHECK(vehicle_sil::unit::throws_with<std::logic_error>([&] { ecu.output("gauge.y", &x); }, "\"Gauge\""));
    CHECK(vehicle_sil::unit::throws_with<std::logic_error>([&] { ecu.output("gauge.y", &x); }, "after the schema was complete"));
    CHECK(vehicle_sil::unit::throws_if<std::logic_error>([&] { ecu.output("gauge.y", &x); }, [](const std::logic_error& e) {
        return dynamic_cast<const std::invalid_argument*>(&e) == nullptr; // a std::logic_error, not std::invalid_argument
    }));
}

TEST_CASE(control_agent_step_sink_gets_each_step_and_its_sample)
{
    AgentOptions options;
    options.sample_period = 10ms;
    Agent agent(options);
    std::int64_t level = 0;
    agent.input("level", &level);

    struct Call
    {
        SimTime now;
        bool sampled = false;
        std::uint64_t sequence = 0;
        std::int64_t level = 0;
        std::size_t results = 0;
        std::thread::id thread;
    };
    std::vector<Call> calls;
    CHECK(throws<std::invalid_argument>([&] { agent.set_step_sink({}); }));
    agent.set_step_sink([&](SimTime now, const Snapshot* sample) {
        Call call;
        call.now = now;
        call.thread = std::this_thread::get_id();
        if (sample != nullptr)
        {
            call.sampled = true;
            call.sequence = sample->sequence;
            call.level = std::get<std::int64_t>(sample->values.at(0));
            CHECK(sample->time == now);
            // What the sink is given is what latest() reports.
            CHECK_EQ(agent.latest().sequence, sample->sequence);
        }
        // The results of this step are there: the sink may play the transport.
        std::vector<CommandResult> results;
        call.results = agent.drain_results(results);
        calls.push_back(call);
    });
    // One sink per agent.
    CHECK(throws<std::logic_error>([&] { agent.set_step_sink([](SimTime, const Snapshot*) {}); }));

    CHECK(agent.submit(Command{1, {{"level", Value{std::int64_t{7}}}}, std::nullopt, LatePolicy::Reject}).status
          == SubmitStatus::Queued);
    for (int i = 0; i < 25; ++i)
    {
        const SimTime now = at(1ms * i);
        agent.on_step_begin(now);
        agent.on_step_end(now);
    }
    // Every step, in order, on the step thread; a sample at 0, 10 and 20 ms.
    CHECK_EQ(calls.size(), std::size_t{25});
    for (std::size_t i = 0; i < calls.size(); ++i)
    {
        CHECK(calls[i].now == at(1ms * static_cast<int>(i)));
        CHECK(calls[i].thread == std::this_thread::get_id());
        CHECK_EQ(calls[i].sampled, i % 10 == 0);
        CHECK_EQ(calls[i].results, std::size_t{i == 0 ? 1U : 0U});
    }
    CHECK_EQ(calls[0].sequence, std::uint64_t{1});
    CHECK_EQ(calls[0].level, std::int64_t{7}); // sampled after the write of this step
    CHECK_EQ(calls[10].sequence, std::uint64_t{2});
    CHECK_EQ(calls[20].sequence, std::uint64_t{3});
}

TEST_CASE(control_agent_step_sink_is_set_before_the_first_step)
{
    {
        Agent agent;
        agent.on_step_begin(at(0ms));
        agent.on_step_end(at(0ms));
        CHECK(vehicle_sil::unit::throws_with<std::logic_error>([&] { agent.set_step_sink([](SimTime, const Snapshot*) {}); },
                                            "before the first step"));
    }
    {
        Agent agent;
        agent.finish();
        CHECK(throws<std::logic_error>([&] { agent.set_step_sink([](SimTime, const Snapshot*) {}); }));
    }
    {
        // What the sink throws fails the step (it comes out of on_step_end()).
        Agent agent;
        agent.set_step_sink([](SimTime, const Snapshot*) { throw std::runtime_error("sink"); });
        agent.on_step_begin(at(0ms));
        CHECK(throws<std::runtime_error>([&] { agent.on_step_end(at(0ms)); }));
    }
}

TEST_CASE(control_agent_result_says_how_many_writes_were_applied)
{
    // "b" throws for a negative value; "p" is a parameter.
    Agent agent;
    double a = 0.0;
    double b = 0.0;
    double c = 0.0;
    double p = 0.0;
    agent.input("m.a", [&] { return a; }, [&](double v) { a = v; });
    agent.input("m.b", [&] { return b; }, [&](double v) {
        if (v < 0.0)
        {
            throw std::runtime_error("b cannot be negative");
        }
        b = v;
    });
    agent.input("m.c", [&] { return c; }, [&](double v) { c = v; });
    agent.input("m.p", &p, {.parameter = true});
    std::vector<CommandResult> results;
    const auto step = [&](SimTime now) {
        results.clear();
        agent.on_step_begin(now);
        agent.on_step_end(now);
        agent.drain_results(results);
    };
    const auto queued = [&](Command command) { return agent.submit(std::move(command)).status == SubmitStatus::Queued; };
    const auto count = [](std::uint32_t n) { return std::optional<std::uint32_t>{n}; };

    // A parameter and an input in one command, due after the first step: no setter is called.
    CHECK(queued(Command{1, {{"m.a", 9.0}, {"m.p", 2.0}}, at(10ms), LatePolicy::Reject}));
    // Applied: all of them. The same variable twice counts twice.
    CHECK(queued(Command{2, {{"m.a", 1.0}, {"m.c", 2.0}, {"m.a", 3.0}}, SimTime{}, LatePolicy::Reject}));
    step(SimTime{});
    CHECK_EQ(results.size(), std::size_t{1});
    CHECK(results[0].status == CommandStatus::Applied);
    CHECK(results[0].applied_writes == count(3));
    CHECK_EQ(a, 3.0);
    step(at(10ms));
    CHECK_EQ(results.size(), std::size_t{1});
    CHECK(results[0].status == CommandStatus::Rejected);
    CHECK(results[0].applied_writes == count(0));
    CHECK_EQ(a, 3.0);

    // A setter that throws: the position of its write, which is the number applied before it.
    CHECK(queued(Command{3, {{"m.a", 4.0}, {"m.c", 5.0}, {"m.b", -1.0}, {"m.a", 6.0}}, at(20ms), LatePolicy::Reject}));
    step(at(20ms));
    CHECK(results[0].status == CommandStatus::Rejected);
    CHECK(results[0].applied_writes == count(2));
    CHECK_EQ(a, 4.0);
    CHECK_EQ(c, 5.0);
    CHECK(queued(Command{4, {{"m.b", -1.0}, {"m.a", 6.0}}, at(30ms), LatePolicy::Reject}));
    step(at(30ms));
    CHECK(results[0].applied_writes == count(0));
    // The same variable twice, the second time with the value its setter refuses: the position,
    // which the name alone could not tell.
    CHECK(queued(Command{5, {{"m.b", 1.0}, {"m.a", 7.0}, {"m.b", -1.0}}, at(40ms), LatePolicy::Reject}));
    step(at(40ms));
    CHECK(results[0].status == CommandStatus::Rejected);
    CHECK(results[0].applied_writes == count(2));
    CHECK_EQ(b, 1.0);

    // Late (refused) and cancelled: none. Applied late: all.
    CHECK(queued(Command{6, {{"m.a", 8.0}, {"m.c", 8.0}}, at(40ms), LatePolicy::Reject}));
    CHECK(queued(Command{7, {{"m.a", 9.0}, {"m.c", 9.0}}, at(40ms), LatePolicy::ApplyNext}));
    CHECK(queued(Command{8, {{"m.a", 0.0}}, at(900ms), LatePolicy::Reject}));
    step(at(50ms));
    CHECK_EQ(results.size(), std::size_t{2});
    CHECK(results[0].status == CommandStatus::Late);
    CHECK(results[0].applied_writes == count(0));
    CHECK(results[1].status == CommandStatus::Applied);
    CHECK(results[1].late);
    CHECK(results[1].applied_writes == count(2));
    agent.finish();
    results.clear();
    agent.drain_results(results);
    CHECK_EQ(results.size(), std::size_t{1});
    CHECK(results[0].status == CommandStatus::Cancelled);
    CHECK(results[0].applied_writes == count(0));
}

TEST_CASE(control_agent_submit_says_which_write_it_refused)
{
    Fixture f;
    const auto position = [](std::uint32_t n) { return std::optional<std::uint32_t>{n}; };
    const auto submit = [&](std::vector<Write> writes) { return f.agent.submit(Command{++f.seq, std::move(writes), std::nullopt}); };

    SubmitResult r = submit({{"engine.coolant", 300.0}});
    CHECK(r.status == SubmitStatus::Invalid);
    CHECK(r.failed_write == position(0));
    r = submit({{"engine.coolant", 90.0}, {"engine.trim", std::int64_t{1}}, {"nope", 1.0}, {"engine.trim", 1.5}});
    CHECK(r.status == SubmitStatus::Invalid);
    CHECK(r.failed_write == position(2)); // the first one that is refused
    // The same variable twice, the second time out of range: its position, not the first one's.
    r = submit({{"engine.coolant", 90.0}, {"engine.trim", std::int64_t{1}}, {"engine.coolant", 300.0}});
    CHECK(r.status == SubmitStatus::Invalid);
    CHECK(r.failed_write == position(2));
    CHECK(r.reason.rfind("engine.coolant: ", 0) == 0);

    // A refusal that is about no single write, and no refusal: nothing.
    r = submit({});
    CHECK(r.status == SubmitStatus::Invalid);
    CHECK(!r.failed_write);
    r = submit({{"engine.coolant", 90.0}, {"engine.trim", std::int64_t{1}}});
    CHECK(r.status == SubmitStatus::Queued);
    CHECK(!r.failed_write);
    f.step(SimTime{});
    r = submit({{"engine.coolant", 91.0}, {"vehicle.mass", 1600.0}}); // a parameter after the first step
    CHECK(r.status == SubmitStatus::Invalid);
    CHECK(!r.failed_write);
    f.agent.finish();
    r = submit({{"engine.coolant", 92.0}});
    CHECK(r.status == SubmitStatus::Invalid);
    CHECK(!r.failed_write);

    Fixture busy(AgentOptions{.max_pending = 1});
    CHECK(busy.write("engine.trim", std::int64_t{1}).status == SubmitStatus::Queued);
    r = busy.write("engine.trim", std::int64_t{2});
    CHECK(r.status == SubmitStatus::Busy);
    CHECK(!r.failed_write);
}

TEST_CASE(control_agent_availability_is_declared_and_set_from_the_steps)
{
    Model m;
    Agent agent;
    agent.input("a", &m.coolant, {.availability = Availability::Unknown});
    agent.input("b", &m.mass);
    agent.output("c", [&] { return m.speed; }, {.availability = Availability::Inactive});
    CHECK(agent.schema()[0].availability == std::optional(Availability::Unknown));
    CHECK(!agent.schema()[1].availability);
    CHECK(agent.schema()[2].availability == std::optional(Availability::Inactive));
    CHECK(throws<std::invalid_argument>(
        [&] { agent.input("d", &m.trim, {.availability = static_cast<Availability>(3)}); }));
    // Before the schema is complete there is no state yet: the declaration gives the first one.
    CHECK(agent.availability().empty());
    CHECK(vehicle_sil::unit::throws_with<std::logic_error>([&] { agent.set_availability("a", Availability::Active); },
                                                           "VariableOptions::availability"));

    agent.complete_schema();
    const std::vector<Availability> declared{Availability::Unknown, Availability::Active, Availability::Inactive};
    CHECK(std::vector<Availability>(agent.availability().begin(), agent.availability().end()) == declared);
    CHECK_EQ(agent.availability_version(), std::uint64_t{0});
    // On the set-up thread before the first step, and in the steps.
    agent.set_availability("a", Availability::Active);
    CHECK_EQ(agent.availability_version(), std::uint64_t{1});
    agent.on_step_begin(at(0ms));
    agent.set_availability("c", Availability::Active);
    agent.on_step_end(at(0ms));
    CHECK(agent.availability()[2] == Availability::Active);
    CHECK_EQ(agent.availability_version(), std::uint64_t{2});
    // The same state again changes nothing.
    for (int i = 1; i < 5; ++i)
    {
        agent.on_step_begin(at(1ms * i));
        agent.set_availability("a", Availability::Active);
        agent.set_availability("c", Availability::Active);
        agent.on_step_end(at(1ms * i));
    }
    CHECK_EQ(agent.availability_version(), std::uint64_t{2});

    CHECK(vehicle_sil::unit::throws_with<std::invalid_argument>([&] { agent.set_availability("x", Availability::Active); },
                                                                "has no variable 'x'"));
    CHECK(vehicle_sil::unit::throws_with<std::invalid_argument>([&] { agent.set_availability("b", Availability::Inactive); },
                                                                "'b' does not report its availability"));
    CHECK(throws<std::invalid_argument>([&] { agent.set_availability("a", static_cast<Availability>(3)); }));
    CHECK_EQ(agent.availability_version(), std::uint64_t{2});
}

TEST_CASE(control_agent_inactive_input_is_written_as_any_other)
{
    // The availability is information for whoever looks: a write to an Inactive input is checked
    // and applied as before, and its setter runs in that step.
    Model m;
    Agent agent;
    int step = 0;
    std::vector<std::pair<int, double>> set;
    agent.input(
        "level", [&] { return m.coolant; },
        [&](double v) {
            m.coolant = v;
            set.emplace_back(step, v);
        },
        {.availability = Availability::Unknown});
    agent.complete_schema();
    agent.set_availability("level", Availability::Inactive);
    CHECK(agent.submit(Command{1, {{"level", Value{4.5}}}, at(2ms), LatePolicy::Reject}).status == SubmitStatus::Queued);
    std::vector<CommandResult> results;
    for (int i = 0; i < 4; ++i)
    {
        step = i;
        agent.on_step_begin(at(1ms * i));
        agent.on_step_end(at(1ms * i));
        agent.drain_results(results);
    }
    CHECK_EQ(results.size(), std::size_t{1});
    CHECK(results.at(0).status == CommandStatus::Applied);
    CHECK(results.at(0).applied_at == std::optional(at(2ms)));
    CHECK_EQ(set.size(), std::size_t{1});
    CHECK(set.at(0) == std::pair(2, 4.5));
    CHECK(agent.availability()[0] == Availability::Inactive);
}

TEST_CASE(control_agent_availability_does_not_touch_the_samples)
{
    // The same model with and without set_availability() in every step: the same samples (time,
    // sequence, values), and the sink is called in the same steps.
    const auto run = [](bool report) {
        Model m;
        Agent agent(AgentOptions{.sample_period = 3ms});
        agent.input("a", &m.coolant, {.availability = Availability::Unknown});
        agent.output("b", [&] { return m.speed; }, {.availability = Availability::Unknown});
        std::vector<std::tuple<SimTime, std::uint64_t, std::vector<Value>>> samples;
        std::vector<SimTime> calls;
        agent.set_step_sink([&](SimTime now, const Snapshot* sample) {
            calls.push_back(now);
            if (sample != nullptr)
            {
                samples.emplace_back(sample->time, sample->sequence, sample->values);
            }
        });
        CHECK(agent.submit(Command{1, {{"a", Value{2.5}}}, at(4ms), LatePolicy::Reject}).status == SubmitStatus::Queued);
        for (int i = 0; i < 12; ++i)
        {
            agent.on_step_begin(at(1ms * i));
            m.speed += 1.0;
            if (report)
            {
                agent.set_availability("a", i % 2 == 0 ? Availability::Active : Availability::Inactive);
                agent.set_availability("b", Availability::Active);
            }
            agent.on_step_end(at(1ms * i));
        }
        if (report)
        {
            CHECK_EQ(agent.availability_version(), std::uint64_t{13}); // "a" 12 times, "b" once
        }
        return std::pair(samples, calls);
    };
    const auto with = run(true);
    const auto without = run(false);
    CHECK_EQ(with.first.size(), std::size_t{4});
    CHECK(with.first == without.first);
    CHECK(with.second == without.second);
}

TEST_CASE(control_agent_reports_diagnostic_reasons_for_invalid_writes)
{
    Fixture f;
    std::int32_t max_only = 0;
    std::int32_t pct = 0;
    double wheel_speed = 0.0;
    f.agent.input("limit.max_only", &max_only, {.max = 10.0});
    f.agent.input("engine.load", &pct, {.unit = "%", .min = 0.0, .max = 100.0});
    f.agent.input("wheel.speed", &wheel_speed, {.unit = "km/h"});

    // Out-of-range real with min, max, and unit.
    {
        const auto r = f.write("engine.coolant", 300.0);
        CHECK(r.status == SubmitStatus::Invalid);
        CHECK(r.reason.find("is out of range (allowed: -40 to 210 degC)") != std::string::npos);
    }
    // Out-of-range real with min only and unit.
    {
        const auto r = f.write("vehicle.mass", 100.0);
        CHECK(r.status == SubmitStatus::Invalid);
        CHECK(r.reason.find("is out of range (allowed: >= 500 kg)") != std::string::npos);
    }
    // Out-of-range integer with max only and no unit.
    {
        const auto r = f.write("limit.max_only", std::int64_t{11});
        CHECK(r.status == SubmitStatus::Invalid);
        CHECK(r.reason == "limit.max_only: 11 is out of range (allowed: <= 10)");
    }
    // Out-of-range integer with both bounds and unit.
    {
        const auto r = f.write("engine.load", std::int64_t{105});
        CHECK(r.status == SubmitStatus::Invalid);
        CHECK(r.reason == "engine.load: 105 is out of range (allowed: 0 to 100 %)");
    }
    // Invalid enum value lists allowed items as name (value).
    {
        const auto r = f.write("trans.gear", std::int64_t{7});
        CHECK(r.status == SubmitStatus::Invalid);
        CHECK(r.reason == "trans.gear: 7 is not one of its values (allowed: P (0), R (1), N (2), D (3))");
    }
    // Unknown variable with close typo.
    {
        const auto r = f.write("engine.coolnt", 50.0);
        CHECK(r.status == SubmitStatus::Invalid);
        CHECK(r.reason == "unknown variable 'engine.coolnt': did you mean 'engine.coolant'?");
    }
    // Unknown variable matching a single leaf name.
    {
        const auto r = f.write("gear", std::int64_t{1});
        CHECK(r.status == SubmitStatus::Invalid);
        CHECK(r.reason == "unknown variable 'gear': did you mean 'trans.gear'?");
    }
    // Unknown variable matching multiple leaf names.
    {
        const auto r = f.write("speed", 10.0);
        CHECK(r.status == SubmitStatus::Invalid);
        CHECK(r.reason == "unknown variable 'speed': did you mean one of 'vehicle.speed' or 'wheel.speed'?");
    }
    // Unknown variable with no close match produces no spurious suggestion.
    {
        const auto r = f.write("zzzz_unrelated", 1.0);
        CHECK(r.status == SubmitStatus::Invalid);
        CHECK(r.reason == "unknown variable 'zzzz_unrelated'");
    }
}

TEST_CASE(control_agent_on_pre_step_applies_pre_step_inputs_before_step_begin)
{
    Agent agent(AgentOptions{.sample_period = SimDuration::zero()});
    bool gate_rx = true;
    bool gate_tx = true;
    bool connected = true;
    int mode = 0;
    int param = 1;
    std::vector<std::string> log;
    agent.input(
        "ecu.connected", [&] { return connected; },
        [&](bool v) {
            connected = v;
            log.push_back("connected=" + std::string(v ? "1" : "0"));
        });
    agent.input(
        "app.mode", [&] { return mode; },
        [&](int v) {
            mode = v;
            log.push_back("mode=" + std::to_string(v));
        });
    agent.input("app.param", &param, {.parameter = true});
    agent.pre_step_input(
        "ecu.bus.CAN1.rx", [&] { return gate_rx; },
        [&](bool v) {
            gate_rx = v;
            log.push_back("rx=" + std::string(v ? "1" : "0"));
            agent.log(EventLevel::Info, "pre_rx=" + std::string(v ? "1" : "0"));
        });
    agent.pre_step_input(
        "ecu.bus.CAN1.tx", [&] { return gate_tx; },
        [&](bool v) {
            gate_tx = v;
            log.push_back("tx=" + std::string(v ? "1" : "0"));
        });

    // Step 0: pre-step write runs in on_pre_step(0ms) without blocking step-0 parameter write,
    // while regular writes wait for on_step_begin(0ms).
    CHECK(agent.submit(Command{1, {{"app.param", std::int64_t{7}}}, std::nullopt}).status == SubmitStatus::Queued);
    CHECK(agent.submit(Command{2, {{"ecu.bus.CAN1.rx", false}}, at(0ms)}).status == SubmitStatus::Queued);
    CHECK(agent.submit(Command{3, {{"app.mode", std::int64_t{1}}}, at(0ms)}).status == SubmitStatus::Queued);

    agent.on_pre_step(at(0ms));
    CHECK(!gate_rx);
    CHECK_EQ(mode, 0);
    CHECK_EQ(param, 1);
    CHECK((log == std::vector<std::string>{"rx=0"}));

    // Parameter writes are still allowed until on_step_begin() finishes step 0.
    agent.on_step_begin(at(0ms));
    CHECK_EQ(param, 7);
    CHECK_EQ(mode, 1);
    CHECK((log == std::vector<std::string>{"rx=0", "mode=1"}));
    agent.on_step_end(at(0ms));

    // Snapshot sampled at on_step_end(0ms) reflects the pre-step change (gate_rx == false).
    const auto snap0 = agent.latest();
    CHECK(snap0.time == at(0ms));
    CHECK(std::get<bool>(snap0.values[3]) == false);

    // Step 1 (10 ms): multiple pre-step commands in (at, seq) order + late rejection + regular command.
    log.clear();
    CHECK(agent.submit(Command{4, {{"ecu.bus.CAN1.rx", true}}, at(0ms), LatePolicy::Reject}).status == SubmitStatus::Queued);
    CHECK(agent.submit(Command{6, {{"ecu.bus.CAN1.tx", false}}, at(10ms)}).status == SubmitStatus::Queued);
    CHECK(agent.submit(Command{5, {{"ecu.bus.CAN1.tx", true}}, at(10ms)}).status == SubmitStatus::Queued);
    CHECK(agent.submit(Command{7, {{"ecu.bus.CAN1.rx", true}}, at(5ms)}).status == SubmitStatus::Queued);
    CHECK(agent.submit(Command{8, {{"ecu.connected", false}}, at(10ms)}).status == SubmitStatus::Queued);
    CHECK(agent.submit(Command{9, {{"ecu.bus.CAN1.tx", true}}, at(20ms)}).status == SubmitStatus::Queued);

    agent.on_pre_step(at(10ms));
    // Order: seq 7 (at 5ms), seq 5 (at 10ms), seq 6 (at 10ms); seq 4 is Late; seq 8 waits for on_step_begin; seq 9 waits for 20ms.
    CHECK(gate_rx);
    CHECK(!gate_tx);
    CHECK(connected);
    CHECK((log == std::vector<std::string>{"rx=1", "tx=1", "tx=0"}));

    agent.on_step_begin(at(10ms));
    CHECK(!connected);
    CHECK((log == std::vector<std::string>{"rx=1", "tx=1", "tx=0", "connected=0"}));
    agent.on_step_end(at(10ms));

    // Step 2 (20 ms): waiting pre-step command seq 9 applies in on_pre_step(20ms).
    log.clear();
    agent.on_pre_step(at(20ms));
    CHECK(gate_tx);
    CHECK((log == std::vector<std::string>{"tx=1"}));
    agent.on_step_begin(at(20ms));
    agent.on_step_end(at(20ms));

    std::vector<CommandResult> results;
    agent.drain_results(results);
    CHECK_EQ(results.size(), std::size_t{9});
    const auto by_seq = [&](std::uint64_t s) -> const CommandResult& {
        for (const auto& r : results)
        {
            if (r.seq == s)
            {
                return r;
            }
        }
        throw vehicle_sil::unit::Failure("missing seq " + std::to_string(s));
    };
    CHECK(by_seq(2).status == CommandStatus::Applied && by_seq(2).applied_at == std::optional<SimTime>(at(0ms)));
    CHECK(by_seq(4).status == CommandStatus::Late && by_seq(4).late);
    CHECK(by_seq(5).status == CommandStatus::Applied && by_seq(5).applied_at == std::optional<SimTime>(at(10ms)));
    CHECK(by_seq(6).status == CommandStatus::Applied && by_seq(6).applied_at == std::optional<SimTime>(at(10ms)));
    CHECK(by_seq(7).status == CommandStatus::Applied && by_seq(7).applied_at == std::optional<SimTime>(at(10ms)));
    CHECK(by_seq(8).status == CommandStatus::Applied && by_seq(8).applied_at == std::optional<SimTime>(at(10ms)));
    CHECK(by_seq(9).status == CommandStatus::Applied && by_seq(9).applied_at == std::optional<SimTime>(at(20ms)));

    // Events logged from pre-step setters stamp the current step time.
    std::vector<Event> events;
    agent.drain_events(events);
    CHECK_EQ(events.size(), std::size_t{2});
    CHECK(events[0].time == at(0ms) && events[0].text == "pre_rx=0");
    CHECK(events[1].time == at(10ms) && events[1].text == "pre_rx=1");
}

TEST_CASE(control_agent_on_pre_step_preserves_mixed_command_order_and_finish_cancels_deferred)
{
    // Mixed command (pre-step + regular) applies its pre-step writes immediately in on_pre_step()
    // in strict (at, seq) order alongside pure pre-step commands (including transitive chains and
    // commands coming from waiting_), while deferring regular writes and CommandResult to on_step_begin().
    {
        Agent agent;
        bool gate_a = true;
        bool gate_b = true;
        int x = 0;
        std::vector<std::string> order;
        agent.pre_step_input(
            "bus.a", [&] { return gate_a; },
            [&](bool v) {
                gate_a = v;
                order.push_back(v ? "a=1" : "a=0");
            });
        agent.pre_step_input(
            "bus.b", [&] { return gate_b; },
            [&](bool v) {
                gate_b = v;
                order.push_back(v ? "b=1" : "b=0");
            });
        agent.input(
            "app.x", [&] { return x; },
            [&](int v) {
                x = v;
                order.push_back("x=" + std::to_string(v));
            });

        // Put seq 1 (mixed) and seq 3 (pure) into waiting_ via step 0, then submit seq 2 (pure) before step 10ms.
        CHECK(agent.submit(Command{1, {{"app.x", std::int64_t{42}}, {"bus.a", false}}, at(10ms)}).status ==
              SubmitStatus::Queued);
        CHECK(agent.submit(Command{3, {{"bus.b", true}}, at(10ms)}).status == SubmitStatus::Queued);
        agent.on_pre_step(at(0ms));
        agent.on_step_begin(at(0ms));
        agent.on_step_end(at(0ms));

        CHECK(agent.submit(Command{2, {{"bus.a", true}, {"bus.b", false}}, at(10ms)}).status == SubmitStatus::Queued);

        agent.on_pre_step(at(10ms));
        // Forward pass over sorted (at, seq) [1, 2, 3]:
        // seq 1 sets a=0 (x deferred); seq 2 sets a=1, b=0; seq 3 sets b=1.
        CHECK(gate_a);
        CHECK(gate_b);
        CHECK_EQ(x, 0);
        CHECK((order == std::vector<std::string>{"a=0", "a=1", "b=0", "b=1"}));

        agent.on_step_begin(at(10ms));
        // seq 1 applies only its regular write (x=42) without re-running a=0.
        CHECK(gate_a);
        CHECK(gate_b);
        CHECK_EQ(x, 42);
        CHECK((order == std::vector<std::string>{"a=0", "a=1", "b=0", "b=1", "x=42"}));
        agent.on_step_end(at(10ms));

        std::vector<CommandResult> results;
        agent.drain_results(results);
        CHECK_EQ(results.size(), std::size_t{3});
        const auto by_seq = [&](std::uint64_t s) -> const CommandResult& {
            for (const auto& r : results)
            {
                if (r.seq == s)
                {
                    return r;
                }
            }
            throw vehicle_sil::unit::Failure("missing seq " + std::to_string(s));
        };
        CHECK(by_seq(1).status == CommandStatus::Applied && by_seq(1).applied_writes == std::optional<std::uint32_t>{2U});
        CHECK(by_seq(2).status == CommandStatus::Applied && by_seq(2).applied_writes == std::optional<std::uint32_t>{2U});
        CHECK(by_seq(3).status == CommandStatus::Applied && by_seq(3).applied_writes == std::optional<std::uint32_t>{1U});
    }

    // Mixed command containing a parameter write due after step 0 must not partially apply its
    // pre-step write in on_pre_step(); on_step_begin() rejects it with applied_writes == 0.
    {
        Agent agent;
        bool rx = true;
        int param = 1;
        agent.pre_step_input("bus.rx", &rx);
        agent.input("app.param", &param, {.parameter = true});
        CHECK(agent.submit(Command{1, {{"bus.rx", false}, {"app.param", std::int64_t{9}}}, at(10ms)}).status ==
              SubmitStatus::Queued);
        agent.on_pre_step(at(0ms));
        agent.on_step_begin(at(0ms));
        agent.on_step_end(at(0ms));

        agent.on_pre_step(at(10ms));
        CHECK(rx); // untouched because the mixed command is invalid after step 0
        agent.on_step_begin(at(10ms));
        CHECK(rx);
        CHECK_EQ(param, 1);
        agent.on_step_end(at(10ms));

        std::vector<CommandResult> results;
        agent.drain_results(results);
        CHECK_EQ(results.size(), std::size_t{1});
        CHECK(results[0].status == CommandStatus::Rejected);
        CHECK(results[0].applied_writes == std::optional<std::uint32_t>{0U});
    }

    // If finish() is called after on_pre_step() before on_step_begin() (e.g. a receive handler threw),
    // deferred regular commands must still receive Cancelled results.
    {
        Agent agent;
        bool rx = true;
        int x = 0;
        agent.pre_step_input("bus.rx", &rx);
        agent.input("app.x", &x);
        CHECK(agent.submit(Command{1, {{"bus.rx", false}}, at(0ms)}).status == SubmitStatus::Queued);
        CHECK(agent.submit(Command{2, {{"app.x", std::int64_t{9}}}, at(0ms)}).status == SubmitStatus::Queued);

        agent.on_pre_step(at(0ms));
        CHECK(!rx);
        CHECK_EQ(x, 0);
        agent.finish();

        std::vector<CommandResult> results;
        agent.drain_results(results);
        CHECK_EQ(results.size(), std::size_t{2});
        CHECK(results[0].seq == 1 && results[0].status == CommandStatus::Applied);
        CHECK(results[1].seq == 2 && results[1].status == CommandStatus::Cancelled);
        CHECK(results[1].applied_writes == std::optional<std::uint32_t>{0U});
    }
}

TEST_CASE(control_agent_mixed_command_applied_writes_keeps_contiguous_prefix_contract)
{
    // Non-contiguous in on_step_begin(): [0: app.bad(throws), 1: pre.rx] -> pre.rx ran in
    // on_pre_step(), app.bad throws in on_step_begin(); applied set {1} is not a contiguous
    // prefix [0, k) -> applied_writes == nullopt.
    {
        Agent agent;
        bool rx = true;
        int bad = 0;
        agent.input(
            "app.bad", [&] { return bad; },
            [&](int v) {
                if (v < 0)
                {
                    throw std::runtime_error("boom");
                }
                bad = v;
            });
        agent.pre_step_input("pre.rx", &rx);
        CHECK(agent.submit(Command{1, {{"app.bad", std::int64_t{-1}}, {"pre.rx", false}}, at(0ms)}).status ==
              SubmitStatus::Queued);

        agent.on_pre_step(at(0ms));
        CHECK(!rx);
        agent.on_step_begin(at(0ms));
        agent.on_step_end(at(0ms));

        std::vector<CommandResult> results;
        agent.drain_results(results);
        CHECK_EQ(results.size(), std::size_t{1});
        CHECK(results[0].status == CommandStatus::Rejected);
        CHECK(results[0].reason == "app.bad: a setter threw: boom");
        CHECK(!results[0].applied_writes.has_value());
        CHECK(!rx);
        CHECK_EQ(bad, 0);
    }

    // Contiguous prefix in on_step_begin(): [0: pre.rx, 1: app.bad(throws)] -> applied set {0} is
    // exact contiguous prefix [0, 1) -> applied_writes == 1.
    {
        Agent agent;
        bool rx = true;
        int bad = 0;
        agent.pre_step_input("pre.rx", &rx);
        agent.input(
            "app.bad", [&] { return bad; },
            [&](int v) {
                if (v < 0)
                {
                    throw std::runtime_error("boom");
                }
                bad = v;
            });
        CHECK(agent.submit(Command{1, {{"pre.rx", false}, {"app.bad", std::int64_t{-1}}}, at(0ms)}).status ==
              SubmitStatus::Queued);

        agent.on_pre_step(at(0ms));
        CHECK(!rx);
        agent.on_step_begin(at(0ms));
        agent.on_step_end(at(0ms));

        std::vector<CommandResult> results;
        agent.drain_results(results);
        CHECK_EQ(results.size(), std::size_t{1});
        CHECK(results[0].status == CommandStatus::Rejected);
        CHECK(results[0].reason == "app.bad: a setter threw: boom");
        CHECK(results[0].applied_writes == std::optional<std::uint32_t>{1U});
    }

    // Non-contiguous in on_pre_step(): [0: app.x, 1: pre.bad(throws)] -> app.x was skipped in
    // on_pre_step() before pre.bad threw at index 1 -> applied_writes == nullopt.
    {
        Agent agent;
        int x = 0;
        bool pre_bad = true;
        agent.input("app.x", &x);
        agent.pre_step_input(
            "pre.bad", [&] { return pre_bad; },
            [&](bool v) {
                if (!v)
                {
                    throw std::runtime_error("pre boom");
                }
                pre_bad = v;
            });
        CHECK(agent.submit(Command{1, {{"app.x", std::int64_t{7}}, {"pre.bad", false}}, at(0ms)}).status ==
              SubmitStatus::Queued);

        agent.on_pre_step(at(0ms));
        agent.on_step_begin(at(0ms));
        agent.on_step_end(at(0ms));

        std::vector<CommandResult> results;
        agent.drain_results(results);
        CHECK_EQ(results.size(), std::size_t{1});
        CHECK(results[0].status == CommandStatus::Rejected);
        CHECK(results[0].reason == "pre.bad: a setter threw: pre boom");
        CHECK(!results[0].applied_writes.has_value());
        CHECK_EQ(x, 0);
    }

    // Contiguous prefix in on_pre_step(): [0: pre.rx, 1: pre.bad(throws), 2: app.x] -> applied set
    // {0} is exact contiguous prefix [0, 1) -> applied_writes == 1.
    {
        Agent agent;
        bool rx = true;
        bool pre_bad = true;
        int x = 0;
        agent.pre_step_input("pre.rx", &rx);
        agent.pre_step_input(
            "pre.bad", [&] { return pre_bad; },
            [&](bool v) {
                if (!v)
                {
                    throw std::runtime_error("pre boom");
                }
                pre_bad = v;
            });
        agent.input("app.x", &x);
        CHECK(agent.submit(Command{1, {{"pre.rx", false}, {"pre.bad", false}, {"app.x", std::int64_t{7}}}, at(0ms)}).status ==
              SubmitStatus::Queued);

        agent.on_pre_step(at(0ms));
        agent.on_step_begin(at(0ms));
        agent.on_step_end(at(0ms));

        std::vector<CommandResult> results;
        agent.drain_results(results);
        CHECK_EQ(results.size(), std::size_t{1});
        CHECK(results[0].status == CommandStatus::Rejected);
        CHECK(results[0].applied_writes == std::optional<std::uint32_t>{1U});
        CHECK(!rx);
        CHECK_EQ(x, 0);
    }

    // Mixed command cancelled by finish() after on_pre_step() and before on_step_begin()
    // already applied its pre-step writes -> applied_writes == nullopt (not 0).
    {
        Agent agent;
        bool rx = true;
        int x = 0;
        agent.pre_step_input("pre.rx", &rx);
        agent.input("app.x", &x);
        CHECK(agent.submit(Command{1, {{"pre.rx", false}, {"app.x", std::int64_t{9}}}, at(0ms)}).status ==
              SubmitStatus::Queued);

        agent.on_pre_step(at(0ms));
        CHECK(!rx);
        CHECK_EQ(x, 0);
        agent.finish();

        std::vector<CommandResult> results;
        agent.drain_results(results);
        CHECK_EQ(results.size(), std::size_t{1});
        CHECK(results[0].status == CommandStatus::Cancelled);
        CHECK(!results[0].applied_writes.has_value());
    }
}

TEST_CASE(control_integer_and_enum_range_helpers_and_agent_boundaries)
{
    constexpr std::int64_t kTwo53 = 9007199254740992LL;
    constexpr std::int64_t kMaxI64 = std::numeric_limits<std::int64_t>::max();
    constexpr std::int64_t kMinI64 = std::numeric_limits<std::int64_t>::min();
    const double kBelowTwo63 = std::nextafter(kTwoPow63, 0.0);  // 2^63 - 1024 = 9223372036854774784
    const double kBelowNegTwo63 = std::nextafter(-kTwoPow63, -std::numeric_limits<double>::infinity());
    const double kInf = std::numeric_limits<double>::infinity();
    const double kNan = std::numeric_limits<double>::quiet_NaN();

    // Direct helper boundary checks: ±2^53, ±2^63, ±inf, NaN, fractional, unbounded.
    CHECK(integer_at_least(static_cast<double>(kTwo53)) == std::optional<std::int64_t>{kTwo53});
    CHECK(integer_at_most(static_cast<double>(kTwo53)) == std::optional<std::int64_t>{kTwo53});
    CHECK(integer_at_least(-kTwoPow63) == std::optional<std::int64_t>{kMinI64});
    CHECK(integer_at_most(-kTwoPow63) == std::optional<std::int64_t>{kMinI64});
    CHECK(!integer_at_least(kTwoPow63).has_value());
    CHECK(integer_at_most(kTwoPow63) == std::optional<std::int64_t>{kMaxI64});
    CHECK(!integer_at_most(kBelowNegTwo63).has_value());
    CHECK(integer_at_least(-kInf) == std::optional<std::int64_t>{kMinI64});
    CHECK(!integer_at_least(kInf).has_value());
    CHECK(integer_at_most(kInf) == std::optional<std::int64_t>{kMaxI64});
    CHECK(!integer_at_most(-kInf).has_value());
    CHECK(!integer_at_least(kNan).has_value());
    CHECK(!integer_at_most(kNan).has_value());

    CHECK(integer_at_least(0.2) == std::optional<std::int64_t>{1});
    CHECK(integer_at_most(0.8) == std::optional<std::int64_t>{0});
    CHECK(integer_range_is_empty(0.2, 0.8));
    CHECK(!integer_range_is_empty(0.2, 1.8));
    CHECK(integer_range_is_empty(-0.8, -0.2));
    CHECK(!integer_range_is_empty(-1.8, -0.2));

    CHECK(!integer_in_range(kMaxI64, kTwoPow63, std::nullopt));
    CHECK(integer_in_range(kMaxI64, std::nullopt, kTwoPow63));
    CHECK(!integer_in_range(kMinI64, std::nullopt, kBelowNegTwo63));
    CHECK(integer_in_range(kMinI64, std::nullopt, -kTwoPow63));
    CHECK(!integer_in_range(kMinI64 + 1, std::nullopt, -kTwoPow63));
    CHECK(!integer_in_range(0, 0.2, 0.8));
    CHECK(!integer_in_range(1, 0.2, 0.8));
    CHECK(integer_in_range(1, 0.2, 1.8));
    CHECK(!integer_in_range(0, 0.2, 1.8));
    CHECK(!integer_in_range(2, 0.2, 1.8));
    CHECK(integer_in_range(-1, -1.8, -0.2));
    CHECK(!integer_in_range(0, -1.8, -0.2));
    CHECK(!integer_in_range(-2, -1.8, -0.2));
    CHECK(integer_in_range(kMaxI64, -kInf, kInf));
    CHECK(integer_in_range(kMinI64, -kInf, kInf));
    CHECK(!integer_in_range(0, kInf, std::nullopt));
    CHECK(!integer_in_range(0, std::nullopt, -kInf));
    CHECK(!integer_in_range(0, kNan, std::nullopt));
    CHECK(!integer_in_range(0, std::nullopt, kNan));

    // Agent::add rejects bounds outside int64_t representable range (including min = 2^63).
    {
        std::int64_t x = 0;
        Agent bad;
        CHECK(throws<std::invalid_argument>([&] { bad.input("hi", &x, {.min = kTwoPow63}); }));
        CHECK(throws<std::invalid_argument>([&] { bad.input("lo", &x, {.max = kBelowNegTwo63}); }));
        CHECK(throws<std::invalid_argument>([&] { bad.input("pinf", &x, {.min = kInf}); }));
        CHECK(throws<std::invalid_argument>([&] { bad.input("ninf", &x, {.max = -kInf}); }));
    }

    // Agent::submit exact checks on ±2^53, ±2^63, fractional, unbounded, and enum max/min.
    std::int64_t max53 = 0;
    std::int64_t min53 = 0;
    std::int64_t i64_hi = 0;
    std::int64_t i64_lo = 0;
    std::int64_t i64_cap = 0;
    std::int64_t unbounded = 0;
    std::int64_t frac_empty = 0;
    std::int64_t frac_one = 0;
    std::int64_t inf_ok = 0;
    std::int64_t gear = 1;

    Agent agent;
    agent.input("max53", &max53, {.max = static_cast<double>(kTwo53)});
    agent.input("min53", &min53, {.min = static_cast<double>(-kTwo53)});
    agent.input("i64_hi", &i64_hi, {.min = kBelowTwo63});
    agent.input("i64_lo", &i64_lo, {.max = -kTwoPow63});
    agent.input("i64_cap", &i64_cap, {.max = kTwoPow63});
    agent.input("unbounded", &unbounded);
    agent.input("frac_empty", &frac_empty, {.min = 0.2, .max = 0.8});
    agent.input("frac_one", &frac_one, {.min = 0.2, .max = 1.8});
    agent.input("inf_ok", &inf_ok, {.min = -kInf, .max = kInf});
    agent.input_enum("gear", &gear, {{"D", 1}, {"R", 2}}, {.max = 1.0});

    std::uint64_t seq = 0;
    const auto put = [&](const char* name, std::int64_t v) {
        return agent.submit(Command{++seq, {{name, Value{v}}}, std::nullopt});
    };

    CHECK(put("max53", kTwo53 - 1).status == SubmitStatus::Queued);
    CHECK(put("max53", kTwo53).status == SubmitStatus::Queued);
    CHECK(put("max53", kTwo53 + 1).status == SubmitStatus::Invalid);
    CHECK(put("max53", kTwo53 + 2).status == SubmitStatus::Invalid);

    CHECK(put("min53", -kTwo53 + 1).status == SubmitStatus::Queued);
    CHECK(put("min53", -kTwo53).status == SubmitStatus::Queued);
    CHECK(put("min53", -kTwo53 - 1).status == SubmitStatus::Invalid);
    CHECK(put("min53", -kTwo53 - 2).status == SubmitStatus::Invalid);

    const auto below_i64_hi = static_cast<std::int64_t>(kBelowTwo63);
    CHECK(put("i64_hi", below_i64_hi - 1).status == SubmitStatus::Invalid);
    CHECK(put("i64_hi", below_i64_hi).status == SubmitStatus::Queued);
    CHECK(put("i64_hi", kMaxI64).status == SubmitStatus::Queued);

    CHECK(put("i64_lo", kMinI64).status == SubmitStatus::Queued);
    CHECK(put("i64_lo", kMinI64 + 1).status == SubmitStatus::Invalid);

    CHECK(put("i64_cap", kMaxI64).status == SubmitStatus::Queued);
    CHECK(put("i64_cap", kMinI64).status == SubmitStatus::Queued);

    CHECK(put("unbounded", kMinI64).status == SubmitStatus::Queued);
    CHECK(put("unbounded", kMaxI64).status == SubmitStatus::Queued);

    const SubmitResult empty_res = put("frac_empty", 0);
    CHECK(empty_res.status == SubmitStatus::Invalid);
    CHECK(empty_res.reason == "frac_empty: 0 is out of range (allowed: 0.2 to 0.8)");
    CHECK(put("frac_empty", 1).status == SubmitStatus::Invalid);

    CHECK(put("frac_one", 0).status == SubmitStatus::Invalid);
    CHECK(put("frac_one", 1).status == SubmitStatus::Queued);
    CHECK(put("frac_one", 2).status == SubmitStatus::Invalid);

    CHECK(put("inf_ok", kMinI64).status == SubmitStatus::Queued);
    CHECK(put("inf_ok", kMaxI64).status == SubmitStatus::Queued);

    CHECK(put("gear", 1).status == SubmitStatus::Queued);
    const SubmitResult gear_bad = put("gear", 2);
    CHECK(gear_bad.status == SubmitStatus::Invalid);
    CHECK(gear_bad.reason == "gear: 2 is out of range (allowed: <= 1)");
}

TEST_CASE(agent_initial_inputs_applies_inputs_pre_step_and_parameters_in_order)
{
    constexpr std::int64_t kBeyond53 = (std::int64_t{1} << 53) + 1;

    Agent agent;
    bool flag = false;
    bool driver_pre = false;
    std::int64_t count = 0;
    double gain = 0.0;
    int mode = 1;
    int out_val = 9;
    int complete_calls = 0;
    std::vector<std::string> order;

    agent.bind_driver({}, [&] {
        ++complete_calls;
        agent.pre_step_input(
            "driver.pre", [&] { return driver_pre; },
            [&](bool v) {
                driver_pre = v;
                order.emplace_back("driver.pre");
            });
    });
    agent.input(
        "app.flag", [&] { return flag; },
        [&](bool v) {
            flag = v;
            order.emplace_back("app.flag");
        });
    agent.input(
        "app.count", [&] { return count; },
        [&](std::int64_t v) {
            count = v;
            order.emplace_back("app.count");
        });
    agent.input(
        "app.gain", [&] { return gain; },
        [&](double v) {
            gain = v;
            order.emplace_back("app.gain");
        });
    agent.input_enum("app.mode", &mode, {{"Off", 1}, {"On", 2}}, {.parameter = true});
    agent.output("app.out", &out_val);

    const std::vector<Write> writes = {
        {"app.flag", true},
        {"driver.pre", true},
        {"app.count", kBeyond53},
        {"app.gain", std::int64_t{7}},
        {"app.mode", std::int64_t{2}},
    };
    control::detail::apply_initial_inputs(agent, writes);

    CHECK_EQ(complete_calls, 1);
    CHECK(flag);
    CHECK(driver_pre);
    CHECK_EQ(count, kBeyond53);
    CHECK_EQ(gain, 7.0);
    CHECK_EQ(mode, 2);
    CHECK((order == std::vector<std::string>{"app.flag", "driver.pre", "app.count", "app.gain"}));

    // Schema is complete: further declarations are refused.
    bool extra = false;
    CHECK(throws<std::logic_error>([&] { agent.input("app.extra", &extra); }));

    // Not delivered through the normal command queue: stats and results remain empty.
    const AgentStats st = agent.stats();
    CHECK_EQ(st.submitted, 0u);
    CHECK_EQ(st.applied, 0u);
    CHECK_EQ(st.invalid, 0u);
    CHECK_EQ(st.rejected, 0u);
    std::vector<CommandResult> results;
    CHECK_EQ(agent.drain_results(results), 0u);

    // Adjacent startup/step-0 operations still work: set_step_sink(), step-0 Parameter write,
    // first sample reflects initial inputs, and normal submit allows duplicate same-name writes.
    int sink_calls = 0;
    agent.set_step_sink([&](SimTime, const Snapshot*) { ++sink_calls; });
    CHECK(agent.submit(Command{1, {{"app.mode", std::int64_t{1}}}, at(0ms)}).status == SubmitStatus::Queued);
    agent.on_pre_step(at(0ms));
    agent.on_step_begin(at(0ms));
    CHECK_EQ(mode, 1);
    agent.on_step_end(at(0ms));
    CHECK_EQ(sink_calls, 1);

    const Snapshot snap = agent.latest();
    CHECK_EQ(snap.sequence, 1u);
    CHECK(std::get<bool>(snap.values[0]));
    CHECK_EQ(std::get<std::int64_t>(snap.values[1]), kBeyond53);
    CHECK_EQ(std::get<double>(snap.values[2]), 7.0);
    CHECK_EQ(std::get<std::int64_t>(snap.values[3]), 1);
    CHECK(std::get<bool>(snap.values[5])); // driver.pre registered during complete_schema()

    // Parameter writes are still rejected after step 0; normal repeated writes stay allowed.
    CHECK(agent.submit(Command{2, {{"app.mode", std::int64_t{2}}}, at(10ms)}).status == SubmitStatus::Invalid);
    CHECK(agent.submit(Command{3, {{"app.flag", false}, {"app.flag", true}}, at(10ms)}).status == SubmitStatus::Queued);
    agent.on_step_begin(at(10ms));
    CHECK(flag);
}

TEST_CASE(agent_initial_inputs_rejects_invalid_and_duplicate_before_calling_any_setter)
{
    constexpr std::int64_t kTwo53 = std::int64_t{1} << 53;

    auto expect_invalid = [](const std::function<void()>& fn, const std::string& expect_pos,
                             const std::string& expect_name) {
        bool caught = false;
        try
        {
            fn();
        }
        catch (const std::invalid_argument& e)
        {
            caught = true;
            const std::string msg = e.what();
            CHECK(msg.find(expect_pos) != std::string::npos);
            CHECK(msg.find(expect_name) != std::string::npos);
        }
        CHECK(caught);
    };

    Agent agent;
    bool first = false;
    std::int64_t bounded = 0;
    int mode = 1;
    int out_val = 0;
    int setter_calls = 0;

    agent.input(
        "app.first", [&] { return first; },
        [&](bool v) {
            first = v;
            ++setter_calls;
        });
    agent.input(
        "app.bounded", [&] { return bounded; },
        [&](std::int64_t v) {
            bounded = v;
            ++setter_calls;
        },
        {.max = static_cast<double>(kTwo53)});
    agent.input_enum("app.mode", &mode, {{"Off", 1}, {"On", 2}});
    agent.output("app.out", &out_val);

    // Empty write list is rejected.
    CHECK(throws<std::invalid_argument>([&] { control::detail::apply_initial_inputs(agent, {}); }));
    CHECK_EQ(setter_calls, 0);

    // 2nd entry wrong type -> 0 setters called.
    const std::vector<Write> wrong_type = {{"app.first", true}, {"app.bounded", true}};
    expect_invalid([&] { control::detail::apply_initial_inputs(agent, wrong_type); }, "#1", "app.bounded");
    CHECK_EQ(setter_calls, 0);

    // 2nd entry out of range above 2^53 -> 0 setters called (precision preserved).
    const std::vector<Write> out_of_range = {{"app.first", true}, {"app.bounded", kTwo53 + 1}};
    expect_invalid([&] { control::detail::apply_initial_inputs(agent, out_of_range); }, "#1", "app.bounded");
    CHECK_EQ(setter_calls, 0);

    // 2nd entry invalid enum item -> 0 setters called.
    const std::vector<Write> bad_enum = {{"app.first", true}, {"app.mode", std::int64_t{99}}};
    expect_invalid([&] { control::detail::apply_initial_inputs(agent, bad_enum); }, "#1", "app.mode");
    CHECK_EQ(setter_calls, 0);

    // 2nd entry unknown variable -> 0 setters called.
    const std::vector<Write> unknown = {{"app.first", true}, {"app.missing", true}};
    expect_invalid([&] { control::detail::apply_initial_inputs(agent, unknown); }, "#1", "app.missing");
    CHECK_EQ(setter_calls, 0);

    // 2nd entry output variable -> 0 setters called.
    const std::vector<Write> output_write = {{"app.first", true}, {"app.out", std::int64_t{1}}};
    expect_invalid([&] { control::detail::apply_initial_inputs(agent, output_write); }, "#1", "app.out");
    CHECK_EQ(setter_calls, 0);

    // 2nd entry duplicate actual name (same target index) -> 0 setters called.
    const std::vector<Write> duplicate = {{"app.first", true}, {"app.first", false}};
    expect_invalid([&] { control::detail::apply_initial_inputs(agent, duplicate); }, "#1", "app.first");
    CHECK_EQ(setter_calls, 0);
    CHECK(!first);

    // Active transport lease rejects initial inputs without calling any setter.
    {
        const TransportLease lease(agent);
        const std::vector<Write> valid = {{"app.first", true}};
        CHECK(throws<std::logic_error>([&] { control::detail::apply_initial_inputs(agent, valid); }));
        CHECK_EQ(setter_calls, 0);
    }

    // After on_pre_step() / on_step_begin() / finish(), initial inputs are rejected.
    {
        Agent pre_stepped;
        bool v = false;
        int calls = 0;
        pre_stepped.input("x", [&] { return v; }, [&](bool b) { v = b; ++calls; });
        pre_stepped.on_pre_step(at(0ms));
        const std::vector<Write> valid = {{"x", true}};
        CHECK(throws<std::logic_error>([&] { control::detail::apply_initial_inputs(pre_stepped, valid); }));
        CHECK_EQ(calls, 0);
    }
    {
        Agent stepped;
        bool v = false;
        int calls = 0;
        stepped.input("x", [&] { return v; }, [&](bool b) { v = b; ++calls; });
        stepped.on_step_begin(at(0ms));
        const std::vector<Write> valid = {{"x", true}};
        CHECK(throws<std::logic_error>([&] { control::detail::apply_initial_inputs(stepped, valid); }));
        CHECK_EQ(calls, 0);
    }
    {
        Agent finished;
        bool v = false;
        int calls = 0;
        finished.input("x", [&] { return v; }, [&](bool b) { v = b; ++calls; });
        finished.finish();
        const std::vector<Write> valid = {{"x", true}};
        CHECK(throws<std::logic_error>([&] { control::detail::apply_initial_inputs(finished, valid); }));
        CHECK_EQ(calls, 0);
    }
}

TEST_CASE(agent_initial_inputs_reports_position_and_name_on_std_and_non_std_setter_throw)
{
    // std::exception thrown by 2nd setter: 1st ran, 3rd never runs, error includes #1, variable name, and what().
    {
        Agent agent;
        bool first = false;
        bool third = false;
        int calls_0 = 0, calls_1 = 0, calls_2 = 0;
        agent.input("a.first", [&] { return first; }, [&](bool v) { first = v; ++calls_0; });
        agent.input("a.second", [] { return false; }, [&](bool) {
            ++calls_1;
            throw std::runtime_error("sensor fault");
        });
        agent.input("a.third", [&] { return third; }, [&](bool v) { third = v; ++calls_2; });

        const std::vector<Write> writes = {{"a.first", true}, {"a.second", true}, {"a.third", true}};
        bool caught = false;
        try
        {
            control::detail::apply_initial_inputs(agent, writes);
        }
        catch (const std::runtime_error& e)
        {
            caught = true;
            const std::string msg = e.what();
            CHECK(msg.find("#1") != std::string::npos);
            CHECK(msg.find("a.second") != std::string::npos);
            CHECK(msg.find("sensor fault") != std::string::npos);
        }
        CHECK(caught);
        CHECK(first);
        CHECK(!third);
        CHECK_EQ(calls_0, 1);
        CHECK_EQ(calls_1, 1);
        CHECK_EQ(calls_2, 0);
    }

    // Non-std::exception thrown by 2nd setter: wrapped with #1 and variable name; 3rd never runs.
    {
        Agent agent;
        bool first = false;
        bool third = false;
        int calls_0 = 0, calls_1 = 0, calls_2 = 0;
        agent.input("b.first", [&] { return first; }, [&](bool v) { first = v; ++calls_0; });
        agent.input("b.second", [] { return false; }, [&](bool) {
            ++calls_1;
            throw 42;
        });
        agent.input("b.third", [&] { return third; }, [&](bool v) { third = v; ++calls_2; });

        const std::vector<Write> writes = {{"b.first", true}, {"b.second", true}, {"b.third", true}};
        bool caught = false;
        try
        {
            control::detail::apply_initial_inputs(agent, writes);
        }
        catch (const std::runtime_error& e)
        {
            caught = true;
            const std::string msg = e.what();
            CHECK(msg.find("#1") != std::string::npos);
            CHECK(msg.find("b.second") != std::string::npos);
        }
        CHECK(caught);
        CHECK(first);
        CHECK(!third);
        CHECK_EQ(calls_0, 1);
        CHECK_EQ(calls_1, 1);
        CHECK_EQ(calls_2, 0);
    }
}

TEST_CASE(control_check_write_against_info_matches_agent_check_boundaries)
{
    using control::detail::WriteCheckError;
    using control::detail::check_write_against_info;

    const auto make_info = [](std::string name, ValueType type, Causality causality = Causality::Input,
                              std::optional<double> min = std::nullopt, std::optional<double> max = std::nullopt,
                              std::vector<EnumItem> items = {}) {
        VariableInfo info;
        info.name = std::move(name);
        info.type = type;
        info.causality = causality;
        info.min = min;
        info.max = max;
        info.items = std::move(items);
        return info;
    };

    const VariableInfo ro = make_info("ro", ValueType::Real, Causality::Output);
    const VariableInfo b = make_info("b", ValueType::Bool);
    const VariableInfo e = make_info("e", ValueType::Enum, Causality::Parameter, std::nullopt, std::nullopt,
                                     {{"off", 0}, {"on", 1}});
    const VariableInfo i_big = make_info("i_big", ValueType::Integer, Causality::Input, -9007199254740992.0,
                                         9007199254740992.0);
    const VariableInfo i_empty = make_info("i_empty", ValueType::Integer, Causality::Input, 0.2, 0.8);
    const VariableInfo i_all = make_info("i_all", ValueType::Integer);
    const VariableInfo r = make_info("r", ValueType::Real, Causality::Input, -10.0, 10.0);

    Value norm;
    const auto ro_err = check_write_against_info(ro, 1.0, norm);
    CHECK(ro_err.has_value() && ro_err->kind == WriteCheckError::NotWritable);

    CHECK(!check_write_against_info(b, true, norm).has_value());
    CHECK(std::get<bool>(norm) == true);
    CHECK(check_write_against_info(b, std::int64_t{1}, norm)->kind == WriteCheckError::Type);

    // Exact-integer double accepted for Enum and Integer, normalized to int64_t.
    CHECK(!check_write_against_info(e, 1.0, norm).has_value());
    CHECK_EQ(std::get<std::int64_t>(norm), std::int64_t{1});
    CHECK(check_write_against_info(e, 1.5, norm)->kind == WriteCheckError::Type);
    CHECK(check_write_against_info(e, std::int64_t{2}, norm)->kind == WriteCheckError::Value);

    constexpr std::int64_t kTwoPow53 = 9007199254740992LL;
    CHECK(!check_write_against_info(i_big, static_cast<double>(kTwoPow53), norm).has_value());
    CHECK_EQ(std::get<std::int64_t>(norm), kTwoPow53);
    CHECK(check_write_against_info(i_big, kTwoPow53 + 1, norm)->kind == WriteCheckError::Value);

    CHECK(check_write_against_info(i_empty, 0.0, norm)->kind == WriteCheckError::Value);

    CHECK(!check_write_against_info(i_all, std::numeric_limits<std::int64_t>::lowest(), norm).has_value());
    CHECK(!check_write_against_info(i_all, std::numeric_limits<std::int64_t>::max(), norm).has_value());
    CHECK(!check_write_against_info(i_all, -9223372036854775808.0, norm).has_value());
    CHECK(check_write_against_info(i_all, 9223372036854775808.0, norm)->kind == WriteCheckError::Type);

    CHECK(!check_write_against_info(r, std::int64_t{5}, norm).has_value());
    CHECK(std::get<double>(norm) == 5.0);
    CHECK(check_write_against_info(r, std::numeric_limits<double>::quiet_NaN(), norm)->kind == WriteCheckError::Type);
    CHECK(check_write_against_info(r, 10.5, norm)->kind == WriteCheckError::Value);
}
