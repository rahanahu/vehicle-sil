// SPDX-License-Identifier: MIT
//
// Control variables declared on vehicle_sil::Ecu (input(), output(), agent()): one ECU class run
// by Simulation on the local virtual buses and on SIL Kit (registry of this process) takes the
// same timed writes at the same steps, before the application, and is sampled at the same times,
// after the application; an ECU without variables has no agent; the set-up errors name the ECU;
// the agent goes after the networks and before the emplace()d objects its variables refer to.
#include "test_harness.hpp"

#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/local/local_bench.hpp"
#include "vehicle_sil/simulation/simulation.hpp"

#include <chrono>
#include <cstdint>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <tuple>
#include <variant>
#include <vector>

using namespace std::chrono_literals;
using vehicle_sil::Ecu;
using vehicle_sil::SilKitOptions;
using vehicle_sil::SimDuration;
using vehicle_sil::SimTime;
using vehicle_sil::Simulation;
using vehicle_sil::unit::throws;
using vehicle_sil::unit::throws_with;
namespace control = vehicle_sil::control;

namespace {

SimTime at(std::chrono::nanoseconds t) { return SimTime{} + t; }
long long ms(SimTime t) { return (t - SimTime{}) / 1ms; }

enum class Gear : std::int8_t
{
    Park = 0,
    Drive = 1,
    Reverse = 2,
};

/// What the application saw in one step: (time, target, gear).
using Row = std::tuple<long long, double, int>;

/// An ECU with two inputs (a real one through a getter and a setter, an enum one) and two
/// outputs (one bound to a member, one through a getter). Its application records what it sees
/// in every step and moves `position` by `target`.
class Plant
{
public:
    explicit Plant(Ecu& ecu)
    {
        ecu.input(
            "plant.target", [this] { return target_; }, [this](double v) { target_ = v; }, {.unit = "mm", .min = -100.0, .max = 100.0});
        ecu.input_enum("plant.gear", &gear_, {{"park", 0}, {"drive", 1}, {"reverse", 2}});
        ecu.output("plant.position", &position_, {.unit = "mm"});
        ecu.output("plant.steps", [this] { return steps_; });
        ecu.every(10ms, [this](SimTime now) {
            rows.emplace_back(ms(now), target_, static_cast<int>(gear_));
            position_ += target_;
            ++steps_;
        });
    }
    std::vector<Row> rows;

private:
    double target_ = 0.0;
    Gear gear_ = Gear::Park;
    double position_ = 0.0;
    std::uint32_t steps_ = 0;
};

/// An input for "do it once for each write": it always reads false, and its setter counts every
/// write it gets. Next to it, an integer input through a setter, with a range. The application
/// records, in each step, what its setters got before it in that step: (step time, name, value).
class Requester
{
public:
    explicit Requester(Ecu& ecu)
    {
        ecu.input("spy.request", [] { return false; }, [this](bool v) { got_.emplace_back("spy.request", v ? 1 : 0); });
        ecu.input(
            "spy.limit", [this] { return limit_; },
            [this](std::int64_t v) {
                limit_ = v;
                got_.emplace_back("spy.limit", v);
            },
            {.min = 0.0, .max = 100.0});
        ecu.every(10ms, [this](SimTime now) {
            for (const auto& [name, value] : got_)
            {
                calls.emplace_back(ms(now), name, value);
            }
            got_.clear();
        });
    }
    std::vector<std::tuple<long long, std::string, std::int64_t>> calls;

private:
    std::int64_t limit_ = 0;
    std::vector<std::pair<std::string, std::int64_t>> got_;
};

/// An ECU without variables.
class Idle
{
public:
    explicit Idle(Ecu& ecu)
    {
        ecu.every(10ms, [this](SimTime) { ++steps; });
    }
    int steps = 0;
};

struct PlantRun
{
    std::vector<Row> rows;
    std::vector<control::CommandResult> results;
    control::Snapshot last;
    std::vector<control::VariableInfo> schema;
};

/// Writes at a step boundary (30 ms), between two boundaries (55 ms) and two for the same step
/// (72 ms and 78 ms: both at 80 ms, in the order of their times), all queued before the run.
PlantRun run_plant(std::optional<SilKitOptions> silkit)
{
    PlantRun out;
    Simulation sim(silkit);
    Ecu& ecu = sim.add_ecu("Plant", 10ms);
    auto& plant = ecu.emplace<Plant>(ecu);
    Ecu& idle_ecu = sim.add_ecu("Idle", 10ms);
    auto& idle = idle_ecu.emplace<Idle>(idle_ecu);
    auto& agent = ecu.agent();
    const auto submit = [&](control::Command command) { CHECK(agent.submit(std::move(command)).status == control::SubmitStatus::Queued); };
    submit({1, {{"plant.target", 1.5}, {"plant.gear", std::int64_t{1}}}, at(30ms)});
    submit({2, {{"plant.target", 2.5}}, at(55ms)});
    submit({4, {{"plant.target", 7.0}}, at(78ms)});
    submit({3, {{"plant.target", 5.0}, {"plant.gear", std::int64_t{2}}}, at(72ms)});
    sim.run_for(150ms);
    CHECK_EQ(idle.steps, 15);
    // An ECU without variables has an agent from the run on, with ecu.connected only.
    const auto& idle_schema = idle_ecu.agent().schema();
    CHECK(!idle_schema.empty() && idle_schema.front().name == "ecu.connected");
    CHECK(silkit || idle_schema.size() == 1); // a peer adds its monitoring outputs
    agent.drain_results(out.results);
    out.rows = plant.rows;
    out.last = agent.latest();
    out.schema = agent.schema();
    return out;
}

/// The value of `name` in `snapshot`.
control::Value value_of(const PlantRun& run, const std::string& name)
{
    for (std::size_t i = 0; i < run.schema.size(); ++i)
    {
        if (run.schema[i].name == name)
        {
            return run.last.values.at(i);
        }
    }
    throw vehicle_sil::unit::Failure("no variable " + name);
}

void check_plant(const PlantRun& run)
{
    // Each write takes effect in the first step at or after its time, before the application.
    CHECK_EQ(run.rows.size(), std::size_t{15});
    for (const auto& [t, target, gear] : run.rows)
    {
        const double expected_target = t < 30 ? 0.0 : t < 60 ? 1.5 : t < 80 ? 2.5 : 7.0;
        const int expected_gear = t < 30 ? 0 : t < 80 ? 1 : 2;
        CHECK_EQ(target, expected_target);
        CHECK_EQ(gear, expected_gear);
    }
    CHECK_EQ(run.results.size(), std::size_t{4});
    for (const auto& r : run.results)
    {
        CHECK(r.status == control::CommandStatus::Applied);
        const long long expected = r.seq == 1 ? 30 : r.seq == 2 ? 60 : 80;
        CHECK(r.applied_at.has_value() && ms(*r.applied_at) == expected);
    }
    // The last sample (at 140 ms, after the application): 15 steps; position 3 * 1.5 + 2 * 2.5 + 7 * 7.
    CHECK_EQ(ms(run.last.time), 140LL);
    CHECK_EQ(std::get<double>(value_of(run, "plant.target")), 7.0);
    CHECK_EQ(std::get<std::int64_t>(value_of(run, "plant.gear")), std::int64_t{2});
    CHECK_EQ(std::get<double>(value_of(run, "plant.position")), 3 * 1.5 + 2 * 2.5 + 7 * 7.0);
    CHECK_EQ(std::get<std::int64_t>(value_of(run, "plant.steps")), std::int64_t{15});
    // ecu.connected first (every ECU has it), then the ECU's variables in the order declared.
    CHECK(run.schema.size() >= 5 && run.schema[0].name == "ecu.connected" && run.schema[1].name == "plant.target"
          && run.schema[2].name == "plant.gear" && run.schema[3].name == "plant.position" && run.schema[4].name == "plant.steps");
    CHECK(run.schema[2].type == control::ValueType::Enum && run.schema[2].items.size() == 3);
    CHECK(run.schema[4].causality == control::Causality::Output);
}

/// Records the times of the samples and the steps the application had run by then.
class Sampled
{
public:
    Sampled(Ecu& ecu, std::optional<SimDuration> period)
    {
        if (period)
        {
            ecu.set_agent_options({.sample_period = *period});
        }
        ecu.output("sampled.steps", [this] {
            samples.emplace_back(ms(now_), steps_);
            return steps_;
        });
        ecu.on_step([this](SimTime now) {
            now_ = now;
            ++steps_;
        });
    }
    std::vector<std::pair<long long, int>> samples; ///< (time, steps run including that one)

private:
    SimTime now_{};
    int steps_ = 0;
};

std::vector<std::pair<long long, int>> run_sampled(std::optional<SilKitOptions> silkit, std::optional<SimDuration> period)
{
    Simulation sim(silkit);
    auto& sampled = sim.add<Sampled>("Sampled", 4ms, period);
    sim.run_for(50ms);
    return sampled.samples;
}

/// Records whether the model was still there when the agent let go of the getter.
struct Lifetimes
{
    bool model_alive = false;
    bool getter_released = false;
    bool model_alive_at_release = false;
};

class Model
{
public:
    explicit Model(Ecu& ecu, Lifetimes& lifetimes) : lifetimes_(lifetimes)
    {
        lifetimes_.model_alive = true;
        /// Shared by every copy of the getter: destroyed with the last one, the agent's.
        struct Release
        {
            Model* model;
            Lifetimes* lifetimes;
            ~Release()
            {
                lifetimes->getter_released = true;
                lifetimes->model_alive_at_release = lifetimes->model_alive && model->value_ >= 0.0; // reads the model
            }
        };
        const std::shared_ptr<Release> release(new Release{this, &lifetimes_});
        ecu.output("model.value", [this, release] {
            static_cast<void>(release);
            return value_;
        });
        ecu.every(10ms, [this](SimTime) { value_ += 1.0; });
    }
    ~Model() { lifetimes_.model_alive = false; }
    Model(const Model&) = delete;
    Model& operator=(const Model&) = delete;

private:
    Lifetimes& lifetimes_;
    double value_ = 0.0;
};

} // namespace

TEST_CASE(ecu_variables_take_writes_before_the_application_locally)
{
    check_plant(run_plant(std::nullopt));
}

TEST_CASE(ecu_variables_take_writes_before_the_application_on_silkit)
{
    check_plant(run_plant(SilKitOptions{}));
}

TEST_CASE(ecu_variables_are_the_same_locally_and_on_silkit)
{
    const auto local = run_plant(std::nullopt);
    const auto silkit = run_plant(SilKitOptions{});
    check_plant(local); // not empty, and as expected
    check_plant(silkit);
    CHECK(local.rows == silkit.rows);
    CHECK(local.last.time == silkit.last.time);
    CHECK(local.last.sequence == silkit.last.sequence);
    // The local agent has ecu.connected and the ECU's variables only; the peer's adds its
    // monitoring outputs after them.
    CHECK_EQ(local.schema.size(), std::size_t{5});
    CHECK(silkit.schema.size() > 5);
    for (std::size_t i = 0; i < local.schema.size(); ++i)
    {
        CHECK(local.schema[i].name == silkit.schema[i].name);
        CHECK(local.last.values.at(i) == silkit.last.values.at(i));
    }
    CHECK_EQ(local.results.size(), silkit.results.size());
    for (std::size_t i = 0; i < local.results.size() && i < silkit.results.size(); ++i)
    {
        CHECK_EQ(local.results[i].seq, silkit.results[i].seq);
        CHECK(local.results[i].applied_at == silkit.results[i].applied_at);
    }
}

TEST_CASE(ecu_variables_are_sampled_after_the_application_at_the_same_times)
{
    // Step 4 ms. Period 0: every step. The default (10 ms): the first step at or after 0, 10, 20, ...
    std::vector<std::pair<long long, int>> every_step;
    for (long long t = 0; t < 50; t += 4)
    {
        every_step.emplace_back(t, static_cast<int>(t / 4) + 1);
    }
    const std::vector<std::pair<long long, int>> by_default{{0, 1}, {12, 4}, {20, 6}, {32, 9}, {40, 11}};
    for (const bool silkit : {false, true})
    {
        std::optional<SilKitOptions> where;
        if (silkit)
        {
            where.emplace();
        }
        CHECK(run_sampled(where, SimDuration::zero()) == every_step);
        CHECK(run_sampled(where, std::nullopt) == by_default);
    }
}

TEST_CASE(ecu_variables_call_the_setter_for_every_write_of_the_same_value)
{
    // The agent does not compare a write with the value the variable has: each write that is
    // applied calls the setter once, also when two of them take effect in the same step.
    Simulation sim;
    Ecu& ecu = sim.add_ecu("Spy", 10ms);
    auto& spy = ecu.emplace<Requester>(ecu);
    auto& agent = ecu.agent();
    const auto submit = [&](control::Command command) { return agent.submit(std::move(command)).status; };
    using control::SubmitStatus;
    CHECK(submit({1, {{"spy.request", true}}, std::nullopt}) == SubmitStatus::Queued); // no time: the first step
    CHECK(submit({2, {{"spy.request", true}}, std::nullopt}) == SubmitStatus::Queued);
    CHECK(submit({3, {{"spy.request", true}}, at(20ms)}) == SubmitStatus::Queued);    // two steps
    CHECK(submit({4, {{"spy.request", true}}, at(40ms)}) == SubmitStatus::Queued);
    CHECK(submit({6, {{"spy.request", true}}, at(60ms)}) == SubmitStatus::Queued);    // one time
    CHECK(submit({5, {{"spy.request", true}}, at(60ms)}) == SubmitStatus::Queued);
    CHECK(submit({7, {{"spy.request", true}}, at(72ms)}) == SubmitStatus::Queued);    // one step (80 ms)
    CHECK(submit({8, {{"spy.request", true}}, at(78ms)}) == SubmitStatus::Queued);
    CHECK(submit({9, {{"spy.limit", std::int64_t{5}}}, at(90ms)}) == SubmitStatus::Queued); // a stored value
    CHECK(submit({10, {{"spy.limit", std::int64_t{5}}}, at(100ms)}) == SubmitStatus::Queued);
    // Refused at submit(): the setter is not called.
    CHECK(submit({11, {{"spy.request", std::int64_t{1}}}, at(100ms)}) == SubmitStatus::Invalid); // wrong type
    CHECK(submit({12, {{"spy.limit", std::int64_t{101}}}, at(100ms)}) == SubmitStatus::Invalid); // > max
    CHECK(submit({13, {{"spy.limit", true}}, at(100ms)}) == SubmitStatus::Invalid);
    sim.run_for(120ms);

    using Call = std::tuple<long long, std::string, std::int64_t>;
    const std::vector<Call> expected{
        {0, "spy.request", 1},  {0, "spy.request", 1},  {20, "spy.request", 1}, {40, "spy.request", 1},
        {60, "spy.request", 1}, {60, "spy.request", 1}, {80, "spy.request", 1}, {80, "spy.request", 1},
        {90, "spy.limit", 5},   {100, "spy.limit", 5},
    };
    CHECK(spy.calls == expected);
    std::vector<control::CommandResult> results;
    agent.drain_results(results);
    CHECK_EQ(results.size(), std::size_t{10});
    std::vector<std::uint64_t> order;
    for (const auto& r : results)
    {
        CHECK(r.status == control::CommandStatus::Applied);
        order.push_back(r.seq);
    }
    CHECK((order == std::vector<std::uint64_t>{1, 2, 3, 4, 5, 6, 7, 8, 9, 10})); // (at, seq) within a step
    // The input still reads false: what the samples show does not change with the writes.
    const auto schema = agent.schema();
    const auto last = agent.latest();
    for (std::size_t i = 0; i < schema.size(); ++i)
    {
        if (schema[i].name == "spy.request")
        {
            CHECK(std::get<bool>(last.values.at(i)) == false);
        }
    }
}

TEST_CASE(ecu_sample_every_step_wins_over_the_agent_options_of_the_set_up)
{
    double x = 0.0;
    Simulation sim;
    // Whoever starts the ECU asks before the set-up; what the set-up says of sample_period then
    // does not count, and its other options do.
    Ecu& asked = sim.add_ecu("Pump", 1ms);
    asked.sample_every_step();
    asked.set_agent_options({.max_pending = 7, .sample_period = 50ms});
    asked.input("pump.x", &x);
    CHECK(asked.agent().options().sample_period == SimDuration::zero());
    CHECK(asked.agent().options().max_pending == 7);
    // Also when the set-up spoke first, and when it says nothing.
    Ecu& later = sim.add_ecu("Valve", 1ms);
    later.set_agent_options({.sample_period = 50ms});
    later.sample_every_step();
    CHECK(later.agent().options().sample_period == SimDuration::zero());
    Ecu& plain = sim.add_ecu("Fan", 1ms);
    plain.sample_every_step();
    CHECK(plain.agent().options().sample_period == SimDuration::zero());
    // Not asked: the set-up's value, or the default.
    Ecu& own = sim.add_ecu("Lamp", 1ms);
    own.set_agent_options({.sample_period = 50ms});
    CHECK(own.agent().options().sample_period == 50ms);
    // Only before the agent is made, as set_agent_options().
    CHECK(throws_with<std::logic_error>([&] { own.sample_every_step(); }, "\"Lamp\""));
    CHECK(throws_with<std::logic_error>([&] { own.sample_every_step(); }, "sample_every_step() after the control agent was made"));
    sim.run_for(3ms);
    CHECK(throws<std::logic_error>([&] { asked.sample_every_step(); }));
}

TEST_CASE(ecu_variables_set_up_errors_name_the_ecu)
{
    double x = 0.0;
    for (const bool silkit : {false, true})
    {
        std::optional<SilKitOptions> where;
        if (silkit)
        {
            where.emplace();
        }
        Simulation sim(where);
        Ecu& ecu = sim.add_ecu("Pump", 10ms);
        Ecu& other = sim.add_ecu("Valve", 10ms);
        // Bad options are refused where they are set, with the ECU named; the options stay.
        CHECK(throws_with<std::invalid_argument>([&] { other.set_agent_options({.max_pending = 0}); }, "\"Valve\""));
        CHECK(throws_with<std::invalid_argument>([&] { other.set_agent_options({.sample_period = -1ms}); }, "sample_period"));
        other.set_agent_options({.sample_period = 20ms});
        other.input("valve.x", &x);
        CHECK(other.agent().options().sample_period == 20ms);
        // Options only before the agent is made.
        ecu.input("pump.x", &x);
        CHECK(throws_with<std::logic_error>([&] { ecu.set_agent_options({}); }, "\"Pump\""));
        CHECK(throws_with<std::logic_error>([&] { ecu.set_agent_options({}); }, "before the first input()"));
        // A name once per ECU (another ECU may use it).
        CHECK(throws_with<std::invalid_argument>([&] { ecu.output("pump.x", &x); }, "\"Pump\""));
        CHECK(throws_with<std::invalid_argument>([&] { ecu.output("pump.x", &x); }, "'pump.x'"));
        other.output("pump.x", &x);
        Ecu& bare = sim.add_ecu("Bare", 10ms);
        sim.run_for(30ms);
        // Nothing is declared once the run has started.
        CHECK(throws_with<std::logic_error>([&] { ecu.input("pump.y", &x); }, "\"Pump\""));
        CHECK(throws_with<std::logic_error>([&] { ecu.output("pump.y", &x); }, "output()"));
        CHECK(throws<std::logic_error>([&] { ecu.set_agent_options({}); }));
        CHECK(throws<std::logic_error>([&] { other.set_agent_options({}); }));
        // The agent stays reachable (ecu.connected and pump.x, and the peer's monitoring outputs);
        // an ECU without variables has one too, made at the start.
        CHECK(silkit ? ecu.agent().schema().size() > 2 : ecu.agent().schema().size() == 2);
        CHECK(bare.agent().schema().front().name == "ecu.connected");
    }
}

TEST_CASE(ecu_variables_agent_goes_before_the_emplaced_objects)
{
    for (const bool silkit : {false, true})
    {
        Lifetimes lifetimes;
        {
            std::optional<SilKitOptions> where;
            if (silkit)
            {
                where.emplace();
            }
            Simulation sim(where);
            sim.add<Model>("Model", 10ms, lifetimes);
            sim.run_for(50ms);
            CHECK(!lifetimes.getter_released);
        }
        CHECK(lifetimes.getter_released);
        CHECK(lifetimes.model_alive_at_release);
        CHECK(!lifetimes.model_alive);
    }
}

TEST_CASE(ecu_variables_simulation_finds_an_ecu_by_name)
{
    // After add<App>(), Simulation::ecu(name) reaches the ECU and its agent, on both.
    for (const bool silkit : {false, true})
    {
        std::optional<SilKitOptions> where;
        if (silkit)
        {
            where.emplace();
        }
        Simulation sim(where);
        auto& plant = sim.add<Plant>("Plant", 10ms);
        sim.add<Idle>("Idle", 10ms);
        auto& agent = sim.ecu("Plant").agent();
        CHECK(agent.submit({1, {{"plant.target", 4.0}}, at(20ms)}).status == control::SubmitStatus::Queued);
        CHECK(throws_with<std::out_of_range>([&] { static_cast<void>(sim.ecu("Pump")); }, "\"Pump\""));
        CHECK(throws_with<std::out_of_range>([&] { static_cast<void>(sim.ecu("Pump")); }, "\"Plant\", \"Idle\""));
        sim.run_for(40ms);
        CHECK_EQ(plant.rows.size(), std::size_t{4});
        CHECK(plant.rows.size() == 4 && std::get<1>(plant.rows[2]) == 4.0 && std::get<1>(plant.rows[1]) == 0.0);
        CHECK(&sim.ecu("Plant").agent() == &agent);
    }
    Simulation empty;
    CHECK(throws_with<std::out_of_range>([&] { static_cast<void>(empty.ecu("X")); }, "none"));
}

TEST_CASE(ecu_variables_a_transport_left_on_the_agent_is_found)
{
    // The ECU's agent holder reports a transport still attached (its destructor then writes this
    // to stderr and stops the process); none once the transport is gone.
    vehicle_sil::detail::EcuAgent holder("vehicle_sil::LocalBench: ECU \"Pump\": ", [](control::Agent& a) { a.bind_driver(); });
    CHECK(holder.transports_left().empty()); // no agent yet
    auto& agent = holder.get();
    CHECK(holder.transports_left().empty());
    {
        control::TransportLease lease(agent);
        const std::string why = holder.transports_left();
        CHECK(why.find("\"Pump\"") != std::string::npos);
        CHECK(why.find("destroy the transport before the ECU") != std::string::npos);
        CHECK(why.find("do not emplace()") != std::string::npos);
    }
    CHECK(holder.transports_left().empty());
    // Through an ECU of a Simulation: the same agent is counted.
    Simulation sim;
    Ecu& ecu = sim.add_ecu("Valve", 10ms);
    control::TransportLease lease(ecu.agent());
    CHECK_EQ(ecu.agent().transports(), std::size_t{1});
}

TEST_CASE(ecu_variables_report_their_availability_from_the_steps)
{
    const std::optional<SilKitOptions> local;
    Simulation sim(local);
    Ecu& ecu = sim.add_ecu("Nvm", 10ms);
    double x = 0.0;
    double y = 0.0;
    CHECK(throws_with<std::invalid_argument>([&] { ecu.set_availability("nvm.x", control::Availability::Active); },
                                             "has no variable \"nvm.x\""));
    ecu.input("nvm.x", &x, {.availability = control::Availability::Unknown});
    ecu.output("nvm.y", &y);
    // In the set-up the declaration gives the first state.
    CHECK(throws_with<std::logic_error>([&] { ecu.set_availability("nvm.x", control::Availability::Active); }, "\"Nvm\""));
    int steps = 0;
    ecu.every(10ms, [&](SimTime) {
        if (++steps == 3)
        {
            ecu.set_availability("nvm.x", control::Availability::Inactive);
        }
    });
    sim.run_for(50ms);
    const auto& schema = ecu.agent().schema();
    std::size_t at_x = 0;
    while (at_x < schema.size() && schema[at_x].name != "nvm.x")
    {
        ++at_x;
    }
    CHECK(at_x < schema.size());
    CHECK(ecu.agent().availability()[at_x] == control::Availability::Inactive);
    CHECK(ecu.agent().availability()[0] == control::Availability::Active); // ecu.connected
    CHECK_EQ(ecu.agent().availability_version(), std::uint64_t{1});
    // The variables vehicle-sil gives an ECU never report; one declared without it does not either.
    CHECK(throws_with<std::invalid_argument>([&] { ecu.set_availability("ecu.connected", control::Availability::Inactive); },
                                             "vehicle-sil gives the ECU"));
    CHECK(throws_with<std::invalid_argument>([&] { ecu.set_availability("nvm.y", control::Availability::Inactive); },
                                             "\"Nvm\""));
}

namespace {

std::vector<control::Event> run_receive_handler_log_scenario(std::optional<SilKitOptions> silkit)
{
    constexpr vehicle_sil::j1939::Pgn kPgnDiag{0xFF20};

    Simulation sim(silkit);
    Ecu& tx = sim.add_ecu("Tx", 10ms);
    auto& txRaw = tx.can("RAW_CAN");
    auto& txNode = tx.j1939("J1939_CAN").add_node({0x10});
    auto& txEth = tx.ethernet("ETH");
    tx.on_step([&](SimTime now) {
        if (now == at(0ms) || now == at(20ms))
        {
            vehicle_sil::can::Frame raw{};
            raw.id = 0x123;
            raw.length = 1;
            raw.data[0] = static_cast<std::uint8_t>(ms(now));
            CHECK(txRaw.send(raw) == vehicle_sil::can::RawSendStatus::Ok);

            const std::uint8_t payload[1]{static_cast<std::uint8_t>(ms(now))};
            static_cast<void>(txNode.send(kPgnDiag, payload));

            const std::uint8_t ethBytes[15]{
                0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, // destination (broadcast)
                0x02, 0x00, 0x00, 0x00, 0x00, 0x01, // source
                0x88, 0xB5,                         // EtherType
                static_cast<std::uint8_t>(ms(now)), // payload
            };
            const auto ethFrame = vehicle_sil::eth::Frame::from(ethBytes);
            CHECK(ethFrame.has_value());
            CHECK(txEth.send(*ethFrame) == vehicle_sil::eth::SendStatus::Ok);
        }
    });

    Ecu& rx = sim.add_ecu("Rx", 10ms);
    int mode = 0;
    rx.input(
        "rx.mode",
        [&] { return mode; },
        [&](int v) {
            mode = v;
            rx.log(control::EventLevel::Info, "setter:" + std::to_string(v));
        });
    auto& rxRaw = rx.can("RAW_CAN");
    auto& rxNode = rx.j1939("J1939_CAN").add_node({0x20});
    auto& rxEth = rx.ethernet("ETH");
    rxRaw.on_frame([&](const vehicle_sil::can::TimedFrame&) {
        rx.log(control::EventLevel::Info, "raw:" + std::to_string(mode));
    });
    rxNode.on_message(kPgnDiag, [&](const vehicle_sil::j1939::Message&) {
        rx.log(control::EventLevel::Info, "j1939:" + std::to_string(mode));
    });
    rxEth.on_frame([&](const vehicle_sil::eth::TimedFrame&) {
        rx.log(control::EventLevel::Info, "eth:" + std::to_string(mode));
    });
    rx.on_step([&](SimTime now) {
        if (now == at(10ms) || now == at(30ms))
        {
            rx.log(control::EventLevel::Info, "step:" + std::to_string(mode));
        }
    });

    auto& rxAgent = rx.agent();
    CHECK(rxAgent.submit({1, {{"rx.mode", std::int64_t{1}}}, at(10ms)}).status == control::SubmitStatus::Queued);
    CHECK(rxAgent.submit({2, {{"rx.mode", std::int64_t{2}}}, at(30ms)}).status == control::SubmitStatus::Queued);

    sim.run_for(40ms);
    std::vector<control::Event> events;
    rxAgent.drain_events(events);
    return events;
}

void check_receive_handler_log_events(const std::vector<control::Event>& events)
{
    // Both 10 ms and 30 ms steps receive raw CAN, J1939, and Ethernet frames before rx.mode is
    // written (so receive handlers observe the pre-write mode: 0 at 10 ms, 1 at 30 ms), yet every
    // ecu.log() inside those handlers stamps the current step time (10 ms / 30 ms, not 0 ms / 20 ms).
    const std::vector<std::pair<long long, std::string>> expected{
        {10, "raw:0"},   {10, "j1939:0"}, {10, "eth:0"},   {10, "setter:1"}, {10, "step:1"},
        {30, "raw:1"},   {30, "j1939:1"}, {30, "eth:1"},   {30, "setter:2"}, {30, "step:2"},
    };
    std::vector<std::pair<long long, std::string>> actual;
    for (const auto& e : events)
    {
        actual.emplace_back(ms(e.time), e.text);
    }
    CHECK(actual == expected);
}

} // namespace

TEST_CASE(ecu_log_in_receive_handlers_stamps_current_step_time_and_preserves_order_locally)
{
    check_receive_handler_log_events(run_receive_handler_log_scenario(std::nullopt));
}

TEST_CASE(ecu_log_in_receive_handlers_stamps_current_step_time_and_preserves_order_on_silkit)
{
    check_receive_handler_log_events(run_receive_handler_log_scenario(SilKitOptions{}));
}

TEST_CASE(ecu_log_in_local_bench_receive_handler_on_step_zero_and_later)
{
    vehicle_sil::LocalBench bench;
    Ecu& ecu = bench.add_ecu("Rx", 10ms);
    int param = 0;
    ecu.input("rx.param", &param, {.parameter = true});
    auto& raw = ecu.can("RAW_CAN");
    raw.on_frame([&](const vehicle_sil::can::TimedFrame& f) {
        ecu.log(control::EventLevel::Info, "rx:" + std::to_string(f.frame.data[0]) + ":param=" + std::to_string(param));
    });
    ecu.on_step([&](SimTime now) {
        if (now == at(0ms) || now == at(10ms))
        {
            ecu.log(control::EventLevel::Info, "step:param=" + std::to_string(param));
        }
    });

    // Log before first step still stamps SimTime{}.
    ecu.log(control::EventLevel::Info, "before_run");
    CHECK(ecu.agent().submit({1, {{"rx.param", std::int64_t{5}}}, std::nullopt}).status == control::SubmitStatus::Queued);

    // Frame injected before step 0 is received in step 0 (0 ms), before rx.param = 5 takes effect;
    // frame injected at 5 ms is received in step 1 (10 ms), after rx.param = 5 took effect.
    vehicle_sil::can::Frame f0{};
    f0.id = 0x100;
    f0.length = 1;
    f0.data[0] = 0;
    CHECK(bench.inject("RAW_CAN", SimTime{} - 1ms, f0) == vehicle_sil::can::SendResult::Accepted);

    vehicle_sil::can::Frame f1{};
    f1.id = 0x100;
    f1.length = 1;
    f1.data[0] = 1;
    CHECK(bench.inject("RAW_CAN", at(5ms), f1) == vehicle_sil::can::SendResult::Accepted);

    bench.run_for(20ms);

    std::vector<control::Event> events;
    ecu.agent().drain_events(events);
    const std::vector<std::pair<long long, std::string>> expected{
        {0, "before_run"},
        {0, "rx:0:param=0"},
        {0, "step:param=5"},
        {10, "rx:1:param=5"},
        {10, "step:param=5"},
    };
    std::vector<std::pair<long long, std::string>> actual;
    for (const auto& e : events)
    {
        actual.emplace_back(ms(e.time), e.text);
    }
    CHECK(actual == expected);
}
