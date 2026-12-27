// SPDX-License-Identifier: MIT
//
// Acceptance and unit tests for I/O availability conditions in scenarios:
// parser & static check boundaries, ScenarioEngine simultaneous-observation evaluation,
// expect-beside-motion windows, disconnect & FailingTail handling, and TimelineRecord eviction.
#include "scenario_test_support.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::check_text;
using vehicle_sil::config::test::lines;
using namespace vehicle_sil::scenario::test;
using namespace vehicle_sil::scenario::test::scenario_model;

namespace {

using control::Availability;
using control::AvailabilitySnapshot;
using control::Causality;
using control::Snapshot;
using control::Value;
using control::ValueType;
using control::VariableInfo;

VariableInfo make_var(std::string name, ValueType type, Causality causality,
                      std::optional<Availability> initial_avail = std::nullopt, bool reports_avail = false)
{
    VariableInfo v;
    v.name = std::move(name);
    v.type = type;
    v.causality = causality;
    v.availability = initial_avail;
    v.reports_availability = reports_avail;
    return v;
}

/// Simple ScenarioPort that immediately accepts and applies every write.
class AcceptingPort final : public ScenarioPort
{
public:
    std::vector<std::pair<SimTime, std::vector<control::PeerWrite>>> written;

    std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime time) override
    {
        const std::uint64_t ticket = ++next_;
        control::OperationResult op;
        op.seq = ticket;
        op.request.writes = writes;
        op.request.at = time;
        const std::int64_t step_ns = 10'000'000LL;
        const std::int64_t rem = to_ns(time) % step_ns;
        const SimTime applied_at = time + SimDuration(rem == 0 ? 0 : step_ns - rem);
        std::vector<std::string> peers;
        for (const auto& w : writes)
        {
            if (std::find(peers.begin(), peers.end(), w.peer) == peers.end())
            {
                peers.push_back(w.peer);
                const auto cnt = static_cast<std::uint32_t>(
                    std::count_if(writes.begin(), writes.end(), [&](const auto& x) { return x.peer == w.peer; }));
                op.targets.push_back(
                    control::TargetResult{w.peer, control::TargetStatus::Applied, applied_at, false, "", cnt});
            }
        }
        written.emplace_back(time, std::move(writes));
        results_[ticket] = std::move(op);
        return ticket;
    }

    void settle() override {}

    std::optional<control::OperationResult> result(std::uint64_t ticket) override
    {
        const auto it = results_.find(ticket);
        return it == results_.end() ? std::nullopt : std::optional(it->second);
    }

    std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }

private:
    std::uint64_t next_ = 0;
    std::map<std::uint64_t, control::OperationResult> results_;
};

std::shared_ptr<const Snapshot> make_snap(SimDuration t, std::uint64_t seq, std::vector<Value> values)
{
    auto s = std::make_shared<Snapshot>();
    s->time = at(t);
    s->sequence = seq;
    s->values = std::move(values);
    return s;
}

std::shared_ptr<const AvailabilitySnapshot> make_avail(SimDuration t, std::uint64_t version,
                                                       std::vector<Availability> states,
                                                       std::vector<std::optional<SimDuration>> since_durs)
{
    auto a = std::make_shared<AvailabilitySnapshot>();
    a->time = at(t);
    a->version = version;
    a->states = std::move(states);
    a->since.reserve(since_durs.size());
    for (const auto& d : since_durs)
    {
        a->since.push_back(d ? std::optional(at(*d)) : std::nullopt);
    }
    return a;
}

ScenarioCatalog make_aux_catalog()
{
    ScenarioCatalog cat;
    CatalogParticipant aux;
    aux.name = "AuxEcu";
    aux.step = 10ms;
    aux.wire_revision = 1;
    aux.describe_availability = true;

    VariableInfo lever = make_var("aux.lever_pos", ValueType::Real, Causality::Input, std::nullopt, true);
    lever.min = 0.0;
    lever.max = 1.0;
    aux.variables.push_back(std::move(lever));

    VariableInfo valve = make_var("aux.valve_cmd", ValueType::Real, Causality::Output, std::nullopt, true);
    valve.min = 0.0;
    valve.max = 1000.0;
    aux.variables.push_back(std::move(valve));

    VariableInfo plain = make_var("aux.plain", ValueType::Real, Causality::Output, std::nullopt, false);
    aux.variables.push_back(std::move(plain));

    VariableInfo mode = make_var("aux.mode", ValueType::Enum, Causality::Input, std::nullopt, true);
    mode.items = {{"idle", 0}, {"active", 1}};
    aux.variables.push_back(std::move(mode));

    VariableInfo connected = make_var("ecu.connected", ValueType::Bool, Causality::Input, std::nullopt, false);
    aux.variables.push_back(std::move(connected));

    cat.push_back(std::move(aux));

    CatalogParticipant other;
    other.name = "Other";
    other.step = 10ms;
    other.wire_revision = 1;
    other.describe_availability = true;
    other.variables.push_back(make_var("y", ValueType::Real, Causality::Output, std::nullopt, true));
    cat.push_back(std::move(other));

    return cat;
}

std::vector<EnginePeer> make_aux_peers()
{
    EnginePeer aux;
    aux.connected = true;
    aux.schema.push_back(make_var("aux.lever_pos", ValueType::Real, Causality::Input, Availability::Unknown));
    aux.schema.push_back(make_var("aux.valve_cmd", ValueType::Real, Causality::Output, Availability::Unknown));
    aux.schema.push_back(make_var("aux.plain", ValueType::Real, Causality::Output, std::nullopt));
    VariableInfo mode = make_var("aux.mode", ValueType::Enum, Causality::Input, Availability::Unknown);
    mode.items = {{"idle", 0}, {"active", 1}};
    aux.schema.push_back(std::move(mode));
    VariableInfo connected = make_var("ecu.connected", ValueType::Bool, Causality::Input, std::nullopt);
    aux.schema.push_back(std::move(connected));

    EnginePeer other;
    other.connected = true;
    other.schema.push_back(make_var("y", ValueType::Real, Causality::Output, Availability::Unknown));
    return {aux, other};
}

} // namespace

TEST_CASE(scenario_availability_as_sent_compound_and_retransition)
{
    const ScenarioCatalog cat = make_aux_catalog();
    const auto aux_peer = make_aux_peers()[0];

    // 2a: timeout_ms: 50 -> 0 ms (0.8, Unknown), 30 ms (Availability Active only, no ValueSample)
    // Must NOT false-pass on stale 0.8; must fail at 50 ms with no_value_since_availability.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "samples: as_sent\n"
                                "steps:\n"
                                "  - at_ms: 0\n"
                                "    wait_until: { AuxEcu.aux.lever_pos: { availability: active, ge: 0.5 } }\n"
                                "    timeout_ms: 50\n",
                                cat);
        AcceptingPort port;
        TimelineRecord record(s);
        ScenarioEngine engine(s, 10ms, port, {}, &record);
        engine.begin({aux_peer});
        engine.sample(0, make_snap(0ms, 1, {0.8, 0.0, 0.0, std::int64_t{0}, true}));
        engine.availability(0, make_avail(0ms, 0,
                                          {Availability::Unknown, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        CHECK(!engine.tick(at(0ms)));
        CHECK(!engine.tick(at(10ms)));
        CHECK(!engine.tick(at(20ms)));
        engine.availability(0, make_avail(30ms, 1,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {30ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        CHECK(!engine.tick(at(30ms)));
        CHECK(!engine.tick(at(40ms)));
        CHECK(!engine.tick(at(50ms)));
        CHECK(engine.tick(at(60ms)));

        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK_EQ(run.steps.size(), std::size_t{1});
        CHECK(run.steps[0].code == "scenario-timeout");
        CHECK(run.steps[0].at == std::optional(at(50ms)));
        check_text(run.steps[0].message,
                   "timed out at 50 ms (50 ms after 0 ms): AuxEcu.aux.lever_pos ge 0.5 with availability active, "
                   "but no value sample arrived after its availability became active at 30 ms "
                   "(last value was 0.8 at 0 ms; availability active since 30 ms, last seen at 30 ms)");
        CHECK(run.steps[0].failure.has_value());
        CHECK_EQ(run.steps[0].failure->conditions.size(), std::size_t{1});
        const auto& c = run.steps[0].failure->conditions[0];
        CHECK(c.actual == std::optional(Value{0.8}));
        CHECK(c.sample == std::optional(at(0ms)));
        CHECK(c.expected_availability == std::optional(Availability::Active));
        CHECK(c.actual_availability == std::optional(Availability::Active));
        CHECK(c.availability_ms == std::optional(at(30ms)));
        CHECK(c.availability_since_ms == std::optional(at(30ms)));
        CHECK(c.availability_reason == std::optional(AvailabilityReason::NoValueSinceAvailability));
    }

    // 2b-1: timeout_ms: 150, 100 ms ValueSample(0.0) arrives -> simultaneous observation holds,
    // value fails (< 0.5), so availability_reason is nullopt.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "samples: as_sent\n"
                                "steps:\n"
                                "  - at_ms: 0\n"
                                "    wait_until: { AuxEcu.aux.lever_pos: { availability: active, ge: 0.5 } }\n"
                                "    timeout_ms: 150\n",
                                cat);
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({aux_peer});
        engine.sample(0, make_snap(0ms, 1, {0.8, 0.0, 0.0, std::int64_t{0}, true}));
        engine.availability(0, make_avail(0ms, 0,
                                          {Availability::Unknown, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.availability(0, make_avail(30ms, 1,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {30ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.sample(0, make_snap(100ms, 2, {0.0, 0.0, 0.0, std::int64_t{0}, true}));
        for (int ms = 0; ms <= 160 && !engine.over(); ms += 10)
        {
            engine.tick(at(std::chrono::milliseconds(ms)));
        }
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].at == std::optional(at(150ms)));
        CHECK(run.steps[0].failure.has_value());
        const auto& c = run.steps[0].failure->conditions[0];
        CHECK(c.actual == std::optional(Value{0.0}));
        CHECK(c.sample == std::optional(at(100ms)));
        CHECK(c.expected_availability == std::optional(Availability::Active));
        CHECK(c.actual_availability == std::optional(Availability::Active));
        CHECK(c.availability_ms == std::optional(at(30ms)));
        CHECK(c.availability_since_ms == std::optional(at(30ms)));
        CHECK(!c.availability_reason.has_value());
    }

    // 2b-2: eq: 0.0 -> pending at 30 ms, passes at 100 ms when ValueSample(100 ms, 0.0) arrives.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "samples: as_sent\n"
                                "steps:\n"
                                "  - at_ms: 0\n"
                                "    wait_until: { AuxEcu.aux.lever_pos: { availability: active, eq: 0.0 } }\n"
                                "    timeout_ms: 150\n",
                                cat);
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({aux_peer});
        engine.sample(0, make_snap(0ms, 1, {0.8, 0.0, 0.0, std::int64_t{0}, true}));
        engine.availability(0, make_avail(0ms, 0,
                                          {Availability::Unknown, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.availability(0, make_avail(30ms, 1,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {30ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        for (int ms = 0; ms <= 100; ms += 10)
        {
            CHECK(!engine.tick(at(std::chrono::milliseconds(ms))));
        }
        engine.sample(0, make_snap(100ms, 2, {0.0, 0.0, 0.0, std::int64_t{0}, true}));
        CHECK(engine.tick(at(110ms)));
        CHECK(engine.run().status == ScenarioStatus::Passed);
        CHECK(engine.run().steps[0].at == std::optional(at(100ms)));
    }

    // 2c: re-transition to Inactive at 60 ms before ValueSample(100 ms, 0.0) -> fails at 150 ms with Mismatch.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "samples: as_sent\n"
                                "steps:\n"
                                "  - at_ms: 0\n"
                                "    wait_until: { AuxEcu.aux.lever_pos: { availability: active, eq: 0.0 } }\n"
                                "    timeout_ms: 150\n",
                                cat);
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({aux_peer});
        engine.sample(0, make_snap(0ms, 1, {0.8, 0.0, 0.0, std::int64_t{0}, true}));
        engine.availability(0, make_avail(0ms, 0,
                                          {Availability::Unknown, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.availability(0, make_avail(30ms, 1,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {30ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.availability(0, make_avail(60ms, 2,
                                          {Availability::Inactive, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {60ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.sample(0, make_snap(100ms, 2, {0.0, 0.0, 0.0, std::int64_t{0}, true}));
        for (int ms = 0; ms <= 160 && !engine.over(); ms += 10)
        {
            engine.tick(at(std::chrono::milliseconds(ms)));
        }
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].at == std::optional(at(150ms)));
        const auto& c = run.steps[0].failure->conditions[0];
        CHECK(c.actual == std::optional(Value{0.0}));
        CHECK(c.sample == std::optional(at(100ms)));
        CHECK(c.actual_availability == std::optional(Availability::Inactive));
        CHECK(c.availability_ms == std::optional(at(60ms)));
        CHECK(c.availability_since_ms == std::optional(at(60ms)));
        CHECK(c.availability_reason == std::optional(AvailabilityReason::Mismatch));
    }
}

TEST_CASE(scenario_availability_engine_never_advances_availability_ms_on_value_sample)
{
    const ScenarioCatalog cat = make_aux_catalog();
    const auto aux_peer = make_aux_peers()[0];
    const Scenario s = read("vehicle_sil_scenario: 2\n"
                            "steps:\n"
                            "  - at_ms: 0\n"
                            "    wait_until: { AuxEcu.aux.lever_pos: { availability: inactive } }\n"
                            "    timeout_ms: 50\n",
                            cat);
    AcceptingPort port;
    ScenarioEngine engine(s, 10ms, port);
    engine.begin({aux_peer});
    engine.sample(0, make_snap(0ms, 1, {0.8, 0.0, 0.0, std::int64_t{0}, true}));
    engine.availability(0, make_avail(0ms, 0,
                                      {Availability::Active, Availability::Unknown, Availability::Active,
                                       Availability::Unknown, Availability::Active},
                                      {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
    // Subsequent steps deliver only ValueSamples (availability part at 30 ms was dropped upstream).
    engine.sample(0, make_snap(30ms, 2, {0.0, 0.0, 0.0, std::int64_t{0}, true}));
    engine.sample(0, make_snap(40ms, 3, {0.0, 0.0, 0.0, std::int64_t{0}, true}));
    for (int ms = 0; ms <= 60 && !engine.over(); ms += 10)
    {
        engine.tick(at(std::chrono::milliseconds(ms)));
    }
    const ScenarioRun& run = engine.run();
    CHECK(run.status == ScenarioStatus::Failed);
    CHECK(run.steps[0].code == "scenario-timeout");
    CHECK(run.steps[0].at == std::optional(at(50ms)));
    check_text(run.steps[0].message,
               "timed out at 50 ms (50 ms after 0 ms): AuxEcu.aux.lever_pos availability inactive, "
               "but its availability was active (since 0 ms, last seen at 0 ms)");
    const auto& c = run.steps[0].failure->conditions[0];
    CHECK(c.actual_availability == std::optional(Availability::Active));
    CHECK(c.availability_ms == std::optional(at(0ms)));
    CHECK(c.availability_since_ms == std::optional(at(0ms)));
    CHECK(c.availability_reason == std::optional(AvailabilityReason::Mismatch));
}

TEST_CASE(scenario_availability_unfitted_inactive_write_compound_hold_and_failure)
{
    const ScenarioCatalog cat = make_aux_catalog();
    const auto aux_peer = make_aux_peers()[0];
    const std::string yaml =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - wait_until: { AuxEcu.aux.lever_pos: { availability: inactive } }\n"
        "    timeout_ms: 500\n"
        "  - set: { AuxEcu.aux.lever_pos: 0.8 }\n"
        "  - expect:\n"
        "      AuxEcu.aux.valve_cmd: { near: 0.0, tolerance: 1.0 }\n"
        "      AuxEcu.aux.lever_pos: { availability: inactive, near: 0.8, tolerance: 0.05 }\n"
        "    hold_for_ms: 200\n";
    const Scenario s = read(yaml, cat);

    // 7a: Unfitted passing case: lever_pos becomes Inactive at 80 ms, write 0.8 succeeds on Inactive,
    // compound hold passes for 200 ms.
    {
        AcceptingPort port;
        TimelineRecord record(s);
        ScenarioEngine engine(s, 10ms, port, {}, &record);
        engine.begin({aux_peer});
        double lever = 0.0;
        std::uint64_t seq = 0;
        for (int ms = 0; ms <= 400 && !engine.over(); ms += 10)
        {
            const auto t = std::chrono::milliseconds(ms);
            for (const auto& [wtime, writes] : port.written)
            {
                if (wtime == at(t))
                {
                    for (const auto& w : writes)
                    {
                        if (w.name == "aux.lever_pos" && w.value.has_value())
                        {
                            lever = std::get<double>(*w.value);
                        }
                    }
                }
            }
            engine.sample(0, make_snap(t, ++seq, {lever, 0.0, 0.0, std::int64_t{0}, true}));
            if (ms == 0)
            {
                engine.availability(0, make_avail(0ms, 0,
                                                  {Availability::Unknown, Availability::Unknown, Availability::Active,
                                                   Availability::Unknown, Availability::Active},
                                                  {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
            }
            else if (ms == 80)
            {
                engine.availability(0, make_avail(80ms, 1,
                                                  {Availability::Inactive, Availability::Inactive, Availability::Active,
                                                   Availability::Unknown, Availability::Active},
                                                  {80ms, 80ms, std::nullopt, 0ms, std::nullopt}));
            }
            engine.tick(at(t));
        }
        CHECK(engine.run().status == ScenarioStatus::Passed);
        CHECK(engine.run().steps[0].at == std::optional(at(80ms)));
        CHECK(engine.run().steps[1].status == StepStatus::Passed);
        CHECK(engine.run().steps[2].status == StepStatus::Passed);
    }

    // 7b: Failure case: valve_cmd = 0.0 (ok) and lever_pos = 0.8 (value ok),
    // but lever_pos flips to Active during hold -> fails with Mismatch on lever_pos only.
    {
        AcceptingPort port;
        TimelineRecord record(s);
        ScenarioEngine engine(s, 10ms, port, {}, &record);
        engine.begin({aux_peer});
        double lever = 0.0;
        std::uint64_t seq = 0;
        for (int ms = 0; ms <= 400 && !engine.over(); ms += 10)
        {
            const auto t = std::chrono::milliseconds(ms);
            for (const auto& [wtime, writes] : port.written)
            {
                if (wtime == at(t))
                {
                    for (const auto& w : writes)
                    {
                        if (w.name == "aux.lever_pos" && w.value.has_value())
                        {
                            lever = std::get<double>(*w.value);
                        }
                    }
                }
            }
            engine.sample(0, make_snap(t, ++seq, {lever, 0.0, 0.0, std::int64_t{0}, true}));
            if (ms == 0)
            {
                engine.availability(0, make_avail(0ms, 0,
                                                  {Availability::Unknown, Availability::Unknown, Availability::Active,
                                                   Availability::Unknown, Availability::Active},
                                                  {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
            }
            else if (ms == 80)
            {
                engine.availability(0, make_avail(80ms, 1,
                                                  {Availability::Inactive, Availability::Inactive, Availability::Active,
                                                   Availability::Unknown, Availability::Active},
                                                  {80ms, 80ms, std::nullopt, 0ms, std::nullopt}));
            }
            else if (ms == 150)
            {
                engine.availability(0, make_avail(150ms, 2,
                                                  {Availability::Active, Availability::Inactive, Availability::Active,
                                                   Availability::Unknown, Availability::Active},
                                                  {150ms, 80ms, std::nullopt, 0ms, std::nullopt}));
            }
            engine.tick(at(t));
        }
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[2].status == StepStatus::Failed);
        CHECK(run.steps[2].at == std::optional(at(150ms)));
        CHECK(run.steps[2].failure.has_value());
        CHECK_EQ(run.steps[2].failure->conditions.size(), std::size_t{1});
        const auto& fc = run.steps[2].failure->conditions[0];
        CHECK(fc.variable == "AuxEcu.aux.lever_pos"); // lever_pos only; valve_cmd passed
        CHECK(fc.actual == std::optional(Value{0.8}));
        CHECK(fc.expected_availability == std::optional(Availability::Inactive));
        CHECK(fc.actual_availability == std::optional(Availability::Active));
        CHECK(fc.availability_ms == std::optional(at(150ms)));
        CHECK(fc.availability_since_ms == std::optional(at(150ms)));
        CHECK(fc.availability_reason == std::optional(AvailabilityReason::Mismatch));
    }
}

TEST_CASE(scenario_availability_unknown_hello_only_failing_tail_and_rhs_disconnect)
{
    const ScenarioCatalog cat = make_aux_catalog();
    const auto peers = make_aux_peers();

    // 8a: Explicit Unknown passes and records {"at_ms": 0.0, "state": "unknown"} in TimelineRecord.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "steps:\n"
                                "  - at_ms: 0\n"
                                "    expect: { AuxEcu.aux.lever_pos: { availability: unknown } }\n",
                                cat);
        AcceptingPort port;
        TimelineRecord record(s);
        ScenarioEngine engine(s, 10ms, port, {}, &record);
        engine.begin({peers[0]});
        engine.sample(0, make_snap(0ms, 1, {0.0, 0.0, 0.0, std::int64_t{0}, true}));
        engine.availability(0, make_avail(0ms, 0,
                                          {Availability::Unknown, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        CHECK(!engine.tick(at(0ms)));
        CHECK(engine.tick(at(10ms)));
        CHECK(engine.run().status == ScenarioStatus::Passed);
        bool found = false;
        for (const auto& ser : record.series())
        {
            if (ser.sampled && ser.availability_watched)
            {
                found = true;
                CHECK_EQ(ser.availability.size(), std::size_t{1});
                CHECK(ser.availability[0].at == at(0ms));
                CHECK(ser.availability[0].state == std::optional(Availability::Unknown));
            }
        }
        CHECK(found);
    }

    // 8b: Hello(Unknown) only (no AvailabilitySnapshot arrived) -> fails with no_sample_yet and 3 null fields.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "steps:\n"
                                "  - at_ms: 0\n"
                                "    expect: { AuxEcu.aux.lever_pos: { availability: unknown } }\n",
                                cat);
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({peers[0]});
        engine.sample(0, make_snap(0ms, 1, {0.0, 0.0, 0.0, std::int64_t{0}, true}));
        CHECK(!engine.tick(at(0ms)));
        CHECK(engine.tick(at(10ms)));
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        const auto& fc = run.steps[0].failure->conditions[0];
        CHECK(fc.expected_availability == std::optional(Availability::Unknown));
        CHECK(!fc.actual_availability.has_value());
        CHECK(!fc.availability_ms.has_value());
        CHECK(!fc.availability_since_ms.has_value());
        CHECK(fc.availability_reason == std::optional(AvailabilityReason::NoSampleYet));
    }

    // 8c: Failure at 20 ms with record_after_fail = 100 ms, disconnect at 50 ms during FailingTail ->
    // series.availability records { at: 50 ms, state: nullopt } and is not clipped by close(to).
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "samples: as_sent\n"
                                "steps:\n"
                                "  - at_ms: 20\n"
                                "    expect: { AuxEcu.aux.lever_pos: { availability: active } }\n",
                                cat);
        AcceptingPort port;
        TimelineRecord record(s);
        ScenarioEngine engine(s, 10ms, port, {}, &record, std::nullopt, 100ms);
        engine.begin({peers[0]});
        engine.sample(0, make_snap(0ms, 1, {0.0, 0.0, 0.0, std::int64_t{0}, true}));
        engine.availability(0, make_avail(0ms, 0,
                                          {Availability::Unknown, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        CHECK(!engine.tick(at(0ms)));
        CHECK(!engine.tick(at(10ms)));
        CHECK(!engine.tick(at(20ms)));
        // Fails at 20 ms on tick(30 ms) and enters FailingTail (until 120 ms).
        CHECK(!engine.tick(at(30ms)));
        CHECK(engine.in_failing_tail());
        CHECK(!engine.tick(at(40ms)));
        engine.peer_disconnected(0, at(50ms));
        CHECK(!engine.tick(at(50ms)));
        CHECK(!engine.tick(at(60ms)));
        // Cut short early at 60 ms (no samples arrived after 0 ms, only disconnect at 50 ms):
        // close(to) must NOT clip the disconnect null transition at 50 ms.
        engine.cut_short();
        CHECK(record.recorded_to().has_value());
        CHECK(*record.recorded_to() >= at(50ms));
        bool found_disc = false;
        for (const auto& ser : record.series())
        {
            if (ser.sampled && ser.availability_watched)
            {
                CHECK_EQ(ser.availability.size(), std::size_t{2});
                CHECK(ser.availability[0].at == at(0ms));
                CHECK(ser.availability[0].state == std::optional(Availability::Unknown));
                CHECK(ser.availability[1].at == at(50ms));
                CHECK(!ser.availability[1].state.has_value());
                found_disc = true;
            }
        }
        CHECK(found_disc);
    }

    // 8d: RHS variable disconnect leaves LHS actual_availability intact with availability_reason == nullopt.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "steps:\n"
                                "  - at_ms: 20\n"
                                "    expect: { AuxEcu.aux.lever_pos: { eq: { variable: Other.y }, availability: active } }\n",
                                cat);
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin(peers);
        engine.sample(0, make_snap(0ms, 1, {0.5, 0.0, 0.0, std::int64_t{0}, true}));
        engine.availability(0, make_avail(0ms, 0,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.sample(1, make_snap(0ms, 1, {0.5}));
        CHECK(!engine.tick(at(0ms)));
        CHECK(!engine.tick(at(10ms)));
        engine.peer_disconnected(1, at(15ms));
        engine.sample(0, make_snap(20ms, 2, {0.5, 0.0, 0.0, std::int64_t{0}, true}));
        CHECK(!engine.tick(at(20ms)));
        CHECK(engine.tick(at(30ms)));

        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        const auto& fc = run.steps[0].failure->conditions[0];
        CHECK(fc.actual == std::optional(Value{0.5}));
        CHECK(fc.sample == std::optional(at(20ms)));
        CHECK(fc.expected_availability == std::optional(Availability::Active));
        CHECK(fc.actual_availability == std::optional(Availability::Active));
        CHECK(fc.availability_ms == std::optional(at(0ms)));
        CHECK(fc.availability_since_ms == std::optional(at(0ms)));
        CHECK(!fc.availability_reason.has_value());
        CHECK_EQ(fc.compared.size(), std::size_t{1});
        CHECK(!fc.compared[0].value.has_value());
        CHECK(!fc.compared[0].sample.has_value());
    }
}

TEST_CASE(scenario_availability_every_step_simultaneous_transition)
{
    const ScenarioCatalog cat = make_aux_catalog();
    const auto aux_peer = make_aux_peers()[0];

    const auto run_case = [&](const std::string& cond) {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "steps:\n"
                                "  - at_ms: 0\n"
                                "    wait_until: { AuxEcu.aux.lever_pos: " + cond + " }\n"
                                "    timeout_ms: 50\n",
                                cat);
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({aux_peer});
        engine.sample(0, make_snap(0ms, 1, {0.8, 0.0, 0.0, std::int64_t{0}, true}));
        engine.availability(0, make_avail(0ms, 0,
                                          {Availability::Unknown, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.sample(0, make_snap(10ms, 2, {0.8, 0.0, 0.0, std::int64_t{0}, true}));
        engine.sample(0, make_snap(20ms, 3, {0.8, 0.0, 0.0, std::int64_t{0}, true}));
        // Same-step simultaneous transition at 30 ms: value 0.8 -> 0.0 and availability Unknown -> Active.
        engine.sample(0, make_snap(30ms, 4, {0.0, 0.0, 0.0, std::int64_t{0}, true}));
        engine.availability(0, make_avail(30ms, 1,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {30ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.sample(0, make_snap(40ms, 5, {0.0, 0.0, 0.0, std::int64_t{0}, true}));
        engine.sample(0, make_snap(50ms, 6, {0.0, 0.0, 0.0, std::int64_t{0}, true}));
        for (int ms = 0; ms <= 60 && !engine.over(); ms += 10)
        {
            engine.tick(at(std::chrono::milliseconds(ms)));
        }
        return engine.run();
    };

    // 9a: { availability: active, ge: 0.5 } must NOT false-pass on old 0.8.
    const ScenarioRun r9a = run_case("{ availability: active, ge: 0.5 }");
    CHECK(r9a.status == ScenarioStatus::Failed);
    CHECK(r9a.steps[0].code == "scenario-timeout");
    CHECK(r9a.steps[0].at == std::optional(at(50ms)));
    CHECK(!r9a.steps[0].failure->conditions[0].availability_reason.has_value());

    // 9b: { availability: active, eq: 0.0 } passes at exactly 30 ms.
    const ScenarioRun r9b = run_case("{ availability: active, eq: 0.0 }");
    CHECK(r9b.status == ScenarioStatus::Passed);
    CHECK(r9b.steps[0].at == std::optional(at(30ms)));
}

TEST_CASE(scenario_availability_deadline_boundary)
{
    const ScenarioCatalog cat = make_aux_catalog();
    const auto aux_peer = make_aux_peers()[0];
    const Scenario s = read("vehicle_sil_scenario: 2\n"
                            "steps:\n"
                            "  - at_ms: 0\n"
                            "    wait_until: { AuxEcu.aux.lever_pos: { availability: active } }\n"
                            "    timeout_ms: 500\n",
                            cat);

    const auto run_transition_at = [&](SimDuration transition) {
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({aux_peer});
        engine.availability(0, make_avail(0ms, 0,
                                          {Availability::Unknown, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.availability(0, make_avail(transition, 1,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {transition, 0ms, std::nullopt, 0ms, std::nullopt}));
        for (int ms = 0; ms <= 530 && !engine.over(); ms += 10)
        {
            engine.tick(at(std::chrono::milliseconds(ms)));
        }
        return engine.run();
    };

    // 10a: transition at exactly 500 ms -> Passes at 500 ms.
    const ScenarioRun pass = run_transition_at(500ms);
    CHECK(pass.status == ScenarioStatus::Passed);
    CHECK(pass.steps[0].at == std::optional(at(500ms)));

    // 10b: transition at 510 ms -> Fails at 500 ms with scenario-timeout.
    const ScenarioRun fail = run_transition_at(510ms);
    CHECK(fail.status == ScenarioStatus::Failed);
    CHECK(fail.steps[0].code == "scenario-timeout");
    CHECK(fail.steps[0].at == std::optional(at(500ms)));
}

TEST_CASE(scenario_availability_expect_beside_ramp_wave)
{
    const ScenarioCatalog cat = make_aux_catalog();
    const auto aux_peer = make_aux_peers()[0];

    // 11a: Inactive unchanged during [100, 300] ramp while only ValueSamples arrive -> Passes at 300 ms.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "steps:\n"
                                "  - at_ms: 100\n"
                                "    ramp: { AuxEcu.aux.lever_pos: { from: 0.0, to: 1.0, over_ms: 200 } }\n"
                                "    expect: { AuxEcu.aux.lever_pos: { availability: inactive } }\n",
                                cat);
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({aux_peer});
        engine.availability(0, make_avail(0ms, 0,
                                          {Availability::Inactive, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        std::uint64_t seq = 0;
        for (int ms = 0; ms <= 330 && !engine.over(); ms += 10)
        {
            engine.sample(0, make_snap(std::chrono::milliseconds(ms), ++seq, {0.0, 0.0, 0.0, std::int64_t{0}, true}));
            engine.tick(at(std::chrono::milliseconds(ms)));
        }
        CHECK(engine.run().status == ScenarioStatus::Passed);
        CHECK(engine.run().steps[0].at == std::optional(at(300ms)));
    }

    // 11b: as_sent glitch to Active at 150 ms during [100, 300] -> Fails immediately at 150 ms (Mismatch).
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "samples: as_sent\n"
                                "steps:\n"
                                "  - at_ms: 100\n"
                                "    ramp: { AuxEcu.aux.lever_pos: { from: 0.0, to: 1.0, over_ms: 200 } }\n"
                                "    expect: { AuxEcu.aux.lever_pos: { availability: inactive } }\n",
                                cat);
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({aux_peer});
        engine.availability(0, make_avail(0ms, 0,
                                          {Availability::Inactive, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.availability(0, make_avail(150ms, 1,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {150ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        for (int ms = 0; ms <= 200 && !engine.over(); ms += 10)
        {
            engine.tick(at(std::chrono::milliseconds(ms)));
        }
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].at == std::optional(at(150ms)));
        CHECK(run.steps[0].failure->conditions[0].availability_reason == std::optional(AvailabilityReason::Mismatch));
    }

    // 11c: nullopt (no availability report yet) at 100 ms when ValueSample(100 ms) arrives,
    // even though AvailabilitySnapshot(200 ms, Active) arrives later -> Fails immediately at 100 ms (NoSampleYet).
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "steps:\n"
                                "  - at_ms: 100\n"
                                "    ramp: { AuxEcu.aux.lever_pos: { from: 0.0, to: 1.0, over_ms: 200 } }\n"
                                "    expect: { AuxEcu.aux.lever_pos: { availability: active } }\n",
                                cat);
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({aux_peer});
        engine.sample(0, make_snap(100ms, 1, {0.0, 0.0, 0.0, std::int64_t{0}, true}));
        engine.availability(0, make_avail(200ms, 0,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {200ms, 200ms, std::nullopt, 200ms, std::nullopt}));
        for (int ms = 0; ms <= 150 && !engine.over(); ms += 10)
        {
            engine.tick(at(std::chrono::milliseconds(ms)));
        }
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].at == std::optional(at(100ms)));
        const auto& fc = run.steps[0].failure->conditions[0];
        CHECK(fc.availability_reason == std::optional(AvailabilityReason::NoSampleYet));
        CHECK(!fc.actual_availability.has_value());
        CHECK(!fc.availability_ms.has_value());
        CHECK(!fc.availability_since_ms.has_value());
    }

    // 11d: No samples and no availability reports in [100, 300] -> Fails at 300 ms (NoSampleInWindow).
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "samples: as_sent\n"
                                "steps:\n"
                                "  - at_ms: 100\n"
                                "    ramp: { AuxEcu.aux.lever_pos: { from: 0.0, to: 1.0, over_ms: 200 } }\n"
                                "    expect: { AuxEcu.aux.lever_pos: { availability: inactive } }\n",
                                cat);
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({aux_peer});
        engine.availability(0, make_avail(0ms, 0,
                                          {Availability::Inactive, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        for (int ms = 0; ms <= 330 && !engine.over(); ms += 10)
        {
            engine.tick(at(std::chrono::milliseconds(ms)));
        }
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].at == std::optional(at(300ms)));
        const auto& fc = run.steps[0].failure->conditions[0];
        CHECK(fc.availability_reason == std::optional(AvailabilityReason::NoSampleInWindow));
        CHECK(!fc.actual_availability.has_value());
        CHECK(!fc.availability_ms.has_value());
        CHECK(!fc.availability_since_ms.has_value());
    }

    // 11e: close(U) compound condition under as_sent (AvailabilitySnapshot in window, no ValueSample in window):
    // (i) value_time < availability_since_time -> NoValueSinceAvailability
    // (ii) value_time >= availability_since_time -> window value missing, availability_reason == nullopt
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "samples: as_sent\n"
                                "steps:\n"
                                "  - at_ms: 100\n"
                                "    ramp: { AuxEcu.aux.lever_pos: { from: 0.0, to: 1.0, over_ms: 200 } }\n"
                                "    expect: { AuxEcu.aux.lever_pos: { availability: active, ge: 0.0 } }\n",
                                cat);
        // (i) Transition to Active at 150 ms, last value was at 0 ms (< 150 ms).
        {
            AcceptingPort port;
            ScenarioEngine engine(s, 10ms, port);
            engine.begin({aux_peer});
            engine.sample(0, make_snap(0ms, 1, {0.5, 0.0, 0.0, std::int64_t{0}, true}));
            engine.availability(0, make_avail(0ms, 0,
                                              {Availability::Unknown, Availability::Unknown, Availability::Active,
                                               Availability::Unknown, Availability::Active},
                                              {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
            engine.availability(0, make_avail(150ms, 1,
                                              {Availability::Active, Availability::Unknown, Availability::Active,
                                               Availability::Unknown, Availability::Active},
                                              {150ms, 0ms, std::nullopt, 0ms, std::nullopt}));
            for (int ms = 0; ms <= 330 && !engine.over(); ms += 10)
            {
                engine.tick(at(std::chrono::milliseconds(ms)));
            }
            const ScenarioRun& run = engine.run();
            CHECK(run.status == ScenarioStatus::Failed);
            CHECK(run.steps[0].at == std::optional(at(300ms)));
            const auto& fc = run.steps[0].failure->conditions[0];
            CHECK(!fc.actual.has_value());
            CHECK(!fc.sample.has_value());
            CHECK(fc.actual_availability == std::optional(Availability::Active));
            CHECK(fc.availability_ms == std::optional(at(150ms)));
            CHECK(fc.availability_since_ms == std::optional(at(150ms)));
            CHECK(fc.availability_reason == std::optional(AvailabilityReason::NoValueSinceAvailability));
        }

        // (ii) Active since 0 ms with ValueSample(0 ms) already taken (simultaneous observation held),
        // availability resent at 150 ms (since still 0 ms), no ValueSample in [100, 300] -> availability_reason nullopt.
        {
            AcceptingPort port;
            ScenarioEngine engine(s, 10ms, port);
            engine.begin({aux_peer});
            engine.sample(0, make_snap(0ms, 1, {0.5, 0.0, 0.0, std::int64_t{0}, true}));
            engine.availability(0, make_avail(0ms, 0,
                                              {Availability::Active, Availability::Unknown, Availability::Active,
                                               Availability::Unknown, Availability::Active},
                                              {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
            engine.availability(0, make_avail(150ms, 0,
                                              {Availability::Active, Availability::Unknown, Availability::Active,
                                               Availability::Unknown, Availability::Active},
                                              {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
            for (int ms = 0; ms <= 330 && !engine.over(); ms += 10)
            {
                engine.tick(at(std::chrono::milliseconds(ms)));
            }
            const ScenarioRun& run = engine.run();
            CHECK(run.status == ScenarioStatus::Failed);
            CHECK(run.steps[0].at == std::optional(at(300ms)));
            const auto& fc = run.steps[0].failure->conditions[0];
            CHECK(!fc.actual.has_value());
            CHECK(!fc.sample.has_value());
            CHECK(fc.actual_availability == std::optional(Availability::Active));
            CHECK(fc.availability_ms == std::optional(at(150ms)));
            CHECK(fc.availability_since_ms == std::optional(at(0ms)));
            CHECK(!fc.availability_reason.has_value());
        }
    }
}

TEST_CASE(scenario_availability_pre_run_checks)
{
    ScenarioCatalog cat = make_aux_catalog();

    // Add wire_revision = 0 participant and describe: false (unusable) participant.
    CatalogParticipant rev0;
    rev0.name = "Rev0Ecu";
    rev0.step = 10ms;
    rev0.wire_revision = 0;
    rev0.describe_availability = false;
    rev0.variables.push_back(make_var("x", ValueType::Real, Causality::Output, std::nullopt, false));
    cat.push_back(std::move(rev0));

    CatalogParticipant no_desc;
    no_desc.name = "NoDesc";
    no_desc.unusable = "has describe: false";
    cat.push_back(std::move(no_desc));

    // 12a: non-reporting variable on describe-availability ECU -> Error (scenario-availability-unsupported)
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - expect: { AuxEcu.aux.plain: { availability: active } }\n", cat);
        CHECK(!r.scenario.has_value());
        CHECK(lines(r.findings).find("E 3 scenario-availability-unsupported:") != std::string::npos);
        CHECK(lines(r.findings).find("VariableOptions::availability is not set") != std::string::npos);
    }
    // 12a: built-in variable ecu.connected -> Error (scenario-availability-unsupported)
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - expect: { AuxEcu.ecu.connected: { availability: active } }\n", cat);
        CHECK(!r.scenario.has_value());
        CHECK(lines(r.findings).find("E 3 scenario-availability-unsupported:") != std::string::npos);
        CHECK(lines(r.findings).find("built-in variable") != std::string::npos);
    }
    // 12a: wire_revision == 0 -> Error (scenario-availability-unsupported)
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - expect: { Rev0Ecu.x: { availability: active } }\n", cat);
        CHECK(!r.scenario.has_value());
        CHECK(lines(r.findings).find("E 3 scenario-availability-unsupported:") != std::string::npos);
        CHECK(lines(r.findings).find("wire revision 0") != std::string::npos);
    }
    // 12b: describe: false participant -> Error (scenario-variable)
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - expect: { NoDesc.x: { availability: active } }\n", cat);
        CHECK(!r.scenario.has_value());
        CHECK(lines(r.findings).find("E 3 scenario-variable:") != std::string::npos);
    }
    // 12c: peer.steps (not in --describe catalog) -> Error (scenario-variable)
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - expect: { AuxEcu.peer.steps: { availability: active } }\n", cat);
        CHECK(!r.scenario.has_value());
        CHECK(lines(r.findings).find("E 3 scenario-variable:") != std::string::npos);
    }
    // 12d: Standalone (check --scenario-only) passes valid (literal and ${param}) without crash and rejects invalid.
    {
        const ScenarioRead ok = check_scenario_standalone(
            "vehicle_sil_scenario: 2\n"
            "params: { avail: inactive }\n"
            "steps:\n"
            "  - expect: { AnyEcu.sig: { availability: active, ge: 0 } }\n"
            "  - wait_until: { AnyEcu.sig: { availability: \"${avail}\" } }\n"
            "    timeout_ms: 100\n");
        CHECK(ok.scenario.has_value());
        CHECK(errors_only(ok.findings).empty());

        const ScenarioRead bad_word = check_scenario_standalone(
            "vehicle_sil_scenario: 2\nsteps:\n  - expect: { AnyEcu.sig: { availability: ready } }\n");
        CHECK(!bad_word.scenario.has_value());
        CHECK(lines(bad_word.findings).find("E 3 scenario-value:") != std::string::npos);

        const ScenarioRead bad_bool = check_scenario_standalone(
            "vehicle_sil_scenario: 2\nsteps:\n  - expect: { AnyEcu.sig: { availability: on } }\n");
        CHECK(!bad_bool.scenario.has_value());
        CHECK(lines(bad_bool.findings).find("E 3 scenario-value:") != std::string::npos);
    }
}

TEST_CASE(scenario_availability_old_ecu_unverified_and_immediate_not_reported)
{
    ScenarioCatalog cat;
    CatalogParticipant ecuA;
    ecuA.name = "EcuA";
    ecuA.step = 10ms;
    ecuA.wire_revision = 1;
    ecuA.describe_availability = true;
    ecuA.variables.push_back(make_var("speed", ValueType::Real, Causality::Output, std::nullopt, false));
    cat.push_back(std::move(ecuA));

    // Old ECU: wire_revision = 1, no "describe-availability" feature.
    CatalogParticipant ecuB;
    ecuB.name = "EcuB";
    ecuB.step = 10ms;
    ecuB.wire_revision = 1;
    ecuB.describe_availability = false;
    ecuB.variables.push_back(make_var("plain", ValueType::Real, Causality::Output, std::nullopt, false));
    cat.push_back(std::move(ecuB));

    const ScenarioRead r = read_scenario(
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - wait_until:\n"
        "      EcuA.speed: { ge: 100 }\n"
        "      EcuB.plain: { availability: active }\n"
        "    timeout_ms: 500\n",
        cat);
    CHECK(r.scenario.has_value());
    // Note only (0 errors, 0 warnings -> passes --strict).
    CHECK_EQ(r.findings.size(), std::size_t{1});
    CHECK(r.findings[0].severity == Severity::Note);
    CHECK(r.findings[0].code == "scenario-availability-unverified");

    // Runtime: EcuB.plain has availability == std::nullopt in Hello schema -> fails immediately at 0 ms
    // without waiting for timeout_ms: 500, and failure.conditions contains ONLY EcuB.plain.
    EnginePeer peerA;
    peerA.connected = true;
    peerA.schema.push_back(make_var("speed", ValueType::Real, Causality::Output, std::nullopt));
    EnginePeer peerB;
    peerB.connected = true;
    peerB.schema.push_back(make_var("plain", ValueType::Real, Causality::Output, std::nullopt));

    AcceptingPort port;
    ScenarioEngine engine(*r.scenario, 10ms, port);
    engine.begin({peerA, peerB});
    engine.sample(0, make_snap(0ms, 1, {50.0}));
    engine.sample(1, make_snap(0ms, 1, {0.0}));
    CHECK(!engine.tick(at(0ms)));
    CHECK(engine.tick(at(10ms)));

    const ScenarioRun& run = engine.run();
    CHECK(run.status == ScenarioStatus::Failed);
    CHECK(run.steps[0].code == "scenario-failed");
    CHECK(run.steps[0].at == std::optional(at(0ms)));
    CHECK(run.steps[0].message.rfind("cannot be satisfied at 0 ms: ", 0) == 0);
    CHECK(run.steps[0].failure.has_value());
    CHECK_EQ(run.steps[0].failure->conditions.size(), std::size_t{1});
    const auto& fc = run.steps[0].failure->conditions[0];
    CHECK(fc.variable == "EcuB.plain"); // EcuB.plain only; EcuA.speed is not overdue at 0 ms
    CHECK(fc.expected_availability == std::optional(Availability::Active));
    CHECK(!fc.actual_availability.has_value());
    CHECK(!fc.availability_ms.has_value());
    CHECK(!fc.availability_since_ms.has_value());
    CHECK(fc.availability_reason == std::optional(AvailabilityReason::NotReported));
}

TEST_CASE(scenario_availability_grammar_boundaries_unusable_and_eviction)
{
    const ScenarioCatalog cat = make_aux_catalog();
    const auto peers = make_aux_peers();

    // 14a/14b: enum member "active" vs availability key.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "steps:\n"
                                "  - at_ms: 0\n"
                                "    expect:\n"
                                "      AuxEcu.aux.mode: { eq: active, availability: inactive }\n"
                                "  - at_ms: 10\n"
                                "    expect:\n"
                                "      AuxEcu.aux.mode: { availability: active }\n",
                                cat);
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({peers[0]});
        engine.sample(0, make_snap(0ms, 1, {0.0, 0.0, 0.0, std::int64_t{1}, true}));
        engine.availability(0, make_avail(0ms, 0,
                                          {Availability::Unknown, Availability::Unknown, Availability::Active,
                                           Availability::Inactive, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.sample(0, make_snap(10ms, 2, {0.0, 0.0, 0.0, std::int64_t{0}, true}));
        engine.availability(0, make_avail(10ms, 1,
                                          {Availability::Unknown, Availability::Unknown, Availability::Active,
                                           Availability::Active, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 10ms, std::nullopt}));
        CHECK(!engine.tick(at(0ms)));
        CHECK(!engine.tick(at(10ms)));
        CHECK(engine.tick(at(20ms)));
        CHECK(engine.run().status == ScenarioStatus::Passed);
    }

    // 14c: { variable: Other.y, availability: active } rejected with guidance.
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - expect: { AuxEcu.aux.lever_pos: { variable: Other.y, availability: active } }\n",
            cat);
        CHECK(!r.scenario.has_value());
        const std::string out = lines(r.findings);
        CHECK(out.find("E 3 value:") != std::string::npos);
        CHECK(out.find("variable cannot be combined with availability") != std::string::npos);
        CHECK(out.find("{ eq: { variable: Other.y }, availability: active }") != std::string::npos);
    }

    // 14d: { availability: on } rejected with scenario-value.
    {
        const ScenarioRead r = read_scenario(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - expect: { AuxEcu.aux.lever_pos: { availability: on } }\n",
            cat);
        CHECK(!r.scenario.has_value());
        CHECK(lines(r.findings).find("E 3 scenario-value:") != std::string::npos);
    }

    // unusable(): peer disconnected at bind populates Disconnected on failure.conditions[].
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "steps:\n"
                                "  - at_ms: 0\n"
                                "    expect: { AuxEcu.aux.lever_pos: { availability: active } }\n",
                                cat);
        EnginePeer disc = peers[0];
        disc.connected = false;
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({disc});
        CHECK(engine.over());
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].failure.has_value());
        const auto& fc = run.steps[0].failure->conditions[0];
        CHECK(fc.expected_availability == std::optional(Availability::Active));
        CHECK(!fc.actual_availability.has_value());
        CHECK(!fc.availability_ms.has_value());
        CHECK(!fc.availability_since_ms.has_value());
        CHECK(fc.availability_reason == std::optional(AvailabilityReason::Disconnected));
    }

    // TimelineRecord availability eviction: final limit enforcement and close(to) setting dropped_before = nullopt
    // when all kept transitions are trimmed past `to`.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "steps:\n"
                                "  - at_ms: 0\n"
                                "    expect: { AuxEcu.aux.lever_pos: { availability: active } }\n",
                                cat);
        TimelineLimits lim;
        lim.availability_per_series = 2;
        lim.availability_total = 2;

        // (a) close(30 ms): final enforce keeps exact limit 2 ([20 ms, 30 ms]), drops 2 ([0 ms, 10 ms]).
        {
            TimelineRecord rec(s, lim);
            CHECK(rec.uses_availability());
            rec.availability(0, at(0ms), Availability::Unknown);
            rec.availability(0, at(10ms), Availability::Inactive);
            rec.availability(0, at(20ms), Availability::Active);
            rec.availability(0, at(30ms), Availability::Inactive);
            rec.close(at(30ms));
            CHECK_EQ(rec.dropped_availability(), std::uint64_t{2});
            bool checked = false;
            for (const auto& ser : rec.series())
            {
                if (ser.sampled && ser.availability_watched)
                {
                    CHECK_EQ(ser.availability.size(), std::size_t{2});
                    CHECK(ser.availability[0].at == at(20ms));
                    CHECK(ser.availability[1].at == at(30ms));
                    CHECK_EQ(ser.availability_dropped, std::uint64_t{2});
                    CHECK(ser.availability_dropped_from == std::optional(at(0ms)));
                    CHECK(ser.availability_dropped_before == std::optional(at(20ms)));
                    checked = true;
                }
            }
            CHECK(checked);
        }

        // (b) close(5 ms) after mid-run eviction (0 ms dropped, 10/20/30 ms trimmed > 5 ms):
        // remaining transitions become empty while availability_dropped > 0 -> dropped_before becomes nullopt.
        {
            TimelineRecord rec(s, lim);
            rec.availability(0, at(0ms), Availability::Unknown);
            rec.availability(0, at(10ms), Availability::Inactive);
            rec.availability(0, at(20ms), Availability::Active);
            rec.availability(0, at(30ms), Availability::Inactive);
            rec.close(at(5ms));
            CHECK_EQ(rec.dropped_availability(), std::uint64_t{1});
            bool checked = false;
            for (const auto& ser : rec.series())
            {
                if (ser.sampled && ser.availability_watched)
                {
                    CHECK(ser.availability.empty());
                    CHECK_EQ(ser.availability_dropped, std::uint64_t{1});
                    CHECK(ser.availability_dropped_from == std::optional(at(0ms)));
                    CHECK(!ser.availability_dropped_before.has_value());
                    checked = true;
                }
            }
            CHECK(checked);
        }
    }
}

TEST_CASE(scenario_availability_disconnect_stale_and_timeline_monotonic)
{
    const ScenarioCatalog cat = make_aux_catalog();
    const std::vector<EnginePeer> peers = make_aux_peers();
    const EnginePeer aux_peer = peers[0];

    const auto find_avail_series = [](const TimelineRecord& rec) -> const TimelineRecord::Series* {
        for (const auto& ser : rec.series())
        {
            if (ser.sampled && ser.availability_watched)
            {
                return &ser;
            }
        }
        return nullptr;
    };

    // Stale post-disconnect Availability(t == t_disc) and Availability(t < t_disc)
    // in observe() must neither erase {50ms: null} nor append non-monotonic {40ms: active}.
    for (const auto stale_t : {50ms, 40ms})
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "samples: as_sent\n"
                                "steps:\n"
                                "  - at_ms: 100\n"
                                "    expect: { AuxEcu.aux.lever_pos: { availability: active } }\n",
                                cat);
        AcceptingPort port;
        TimelineRecord rec(s);
        ScenarioEngine engine(s, 10ms, port, {}, &rec);
        engine.begin({aux_peer});
        engine.availability(0, make_avail(0ms, 1,
                                          {Availability::Unknown, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.peer_disconnected(0, at(50ms));
        engine.tick(at(60ms));
        // Deliver stale availability after disconnect was already processed at 50 ms.
        engine.availability(0, make_avail(stale_t, 2,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {stale_t, 0ms, std::nullopt, 0ms, std::nullopt}));
        for (int ms = 70; ms <= 120 && !engine.over(); ms += 10)
        {
            engine.tick(at(std::chrono::milliseconds(ms)));
        }
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].failure->conditions[0].availability_reason == std::optional(AvailabilityReason::Disconnected));

        const TimelineRecord::Series* ser = find_avail_series(rec);
        CHECK(ser != nullptr);
        CHECK_EQ(ser->availability.size(), std::size_t{2});
        CHECK(ser->availability[0].at == at(0ms));
        CHECK(ser->availability[0].state == std::optional(Availability::Unknown));
        CHECK(ser->availability[1].at == at(50ms));
        CHECK(!ser->availability[1].state.has_value());
    }

    // FailingTail observe_tail() must not let stale post-disconnect Availability overwrite {50ms: null}.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "samples: as_sent\n"
                                "steps:\n"
                                "  - at_ms: 20\n"
                                "    expect: { AuxEcu.aux.lever_pos: { availability: active } }\n",
                                cat);
        AcceptingPort port;
        TimelineRecord rec(s);
        ScenarioEngine engine(s, 10ms, port, {}, &rec, std::nullopt, /*record_after_fail=*/40ms);
        engine.begin({aux_peer});
        engine.availability(0, make_avail(0ms, 1,
                                          {Availability::Unknown, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.tick(at(30ms));
        CHECK(engine.in_failing_tail());
        engine.peer_disconnected(0, at(50ms));
        engine.tick(at(60ms));
        // Stale post-disconnect snapshots during FailingTail (at 50 ms and 40 ms).
        engine.availability(0, make_avail(50ms, 2,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {50ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.availability(0, make_avail(40ms, 3,
                                          {Availability::Inactive, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {40ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.tick(at(70ms));
        CHECK(engine.over());

        const TimelineRecord::Series* ser = find_avail_series(rec);
        CHECK(ser != nullptr);
        CHECK_EQ(ser->availability.size(), std::size_t{2});
        CHECK(ser->availability[0].at == at(0ms));
        CHECK(ser->availability[0].state == std::optional(Availability::Unknown));
        CHECK(ser->availability[1].at == at(50ms));
        CHECK(!ser->availability[1].state.has_value());
    }

    // Stale post-disconnect Availability sitting in avail_left_ when close_record()
    // replays leftover events up to failure time (e.g. write failure in judge() before observe())
    // must not overwrite {40ms: null}.
    {
        struct DeferredRejectPort final : ScenarioPort
        {
            std::uint64_t next = 0;
            bool reject_now = false;
            std::map<std::uint64_t, control::OperationRequest> requests;
            std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at) override
            {
                const std::uint64_t ticket = ++next;
                control::OperationRequest req;
                req.writes = std::move(writes);
                req.at = at;
                requests[ticket] = std::move(req);
                return ticket;
            }
            void settle() override {}
            std::optional<control::OperationResult> result(std::uint64_t ticket) override
            {
                const auto it = requests.find(ticket);
                if (it == requests.end())
                {
                    return std::nullopt;
                }
                control::OperationResult op;
                op.seq = ticket;
                op.request = it->second;
                op.targets.push_back(control::TargetResult{
                    it->second.writes[0].peer,
                    reject_now ? control::TargetStatus::Rejected : control::TargetStatus::Queued,
                    std::nullopt, false, reject_now ? "rejected" : ""});
                return op;
            }
            std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
        };

        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "samples: as_sent\n"
                                "steps:\n"
                                "  - at_ms: 50\n"
                                "    set: { AuxEcu.aux.lever_pos: 0.5 }\n"
                                "  - at_ms: 100\n"
                                "    expect: { AuxEcu.aux.lever_pos: { availability: active } }\n",
                                cat);
        DeferredRejectPort port;
        TimelineRecord rec(s);
        ScenarioEngine engine(s, 10ms, port, {}, &rec);
        engine.begin({aux_peer});
        engine.availability(0, make_avail(0ms, 1,
                                          {Availability::Unknown, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.peer_disconnected(0, at(40ms));
        // Tick up to 50 ms: Availability(0ms) and Disconnect(40ms) are observed; write(50ms) stays Queued.
        for (int ms = 0; ms <= 50; ms += 10)
        {
            engine.tick(at(std::chrono::milliseconds(ms)));
        }
        CHECK(!engine.over());
        // Queue a stale Availability(40 ms) before tick(60 ms) and flip write(50 ms) to Rejected;
        // judge(60 ms) fails before observe(60 ms), moving Availability(40 ms) into avail_left_ for close_record().
        port.reject_now = true;
        engine.availability(0, make_avail(40ms, 2,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {40ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.tick(at(60ms));
        CHECK(engine.over());
        CHECK(engine.run().status == ScenarioStatus::Failed);
        const TimelineRecord::Series* ser = find_avail_series(rec);
        CHECK(ser != nullptr);
        CHECK_EQ(ser->availability.size(), std::size_t{2});
        CHECK(ser->availability[0].at == at(0ms));
        CHECK(ser->availability[0].state == std::optional(Availability::Unknown));
        CHECK(ser->availability[1].at == at(40ms));
        CHECK(!ser->availability[1].state.has_value());
    }

    // TimelineRecord::availability() rejects out-of-order timestamps so close(45ms)
    // can never retain an entry past recorded_to_ms.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "steps:\n"
                                "  - at_ms: 0\n"
                                "    expect: { AuxEcu.aux.lever_pos: { availability: active } }\n",
                                cat);
        TimelineRecord rec(s);
        rec.availability(0, at(0ms), Availability::Unknown);
        rec.availability(0, at(50ms), std::nullopt);
        rec.availability(0, at(40ms), Availability::Active); // earlier than 50 ms: ignored
        rec.close(at(45ms));

        const TimelineRecord::Series* ser = find_avail_series(rec);
        CHECK(ser != nullptr);
        CHECK_EQ(ser->availability.size(), std::size_t{1});
        CHECK(ser->availability[0].at == at(0ms));
        CHECK(ser->availability[0].state == std::optional(Availability::Unknown));
    }

    // Stale Disconnect(40ms) with newer value_time=50ms must NOT wipe observed_availability
    // or record {40ms: null}; expect at 60 ms must pass.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "samples: as_sent\n"
                                "steps:\n"
                                "  - at_ms: 60\n"
                                "    expect: { AuxEcu.aux.lever_pos: { eq: 1.0, availability: active } }\n",
                                cat);
        AcceptingPort port;
        TimelineRecord rec(s);
        ScenarioEngine engine(s, 10ms, port, {}, &rec);
        engine.begin({aux_peer});
        engine.availability(0, make_avail(0ms, 1,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.sample(0, make_snap(50ms, 1, {1.0, 0.0, 0.0, std::int64_t{0}, true}));
        engine.tick(at(60ms));
        // Stale disconnect at 40 ms arrives after value_time = 50 ms was already observed.
        engine.peer_disconnected(0, at(40ms));
        engine.tick(at(70ms));
        CHECK(engine.over());
        CHECK(engine.run().status == ScenarioStatus::Passed);

        const TimelineRecord::Series* ser = find_avail_series(rec);
        CHECK(ser != nullptr);
        CHECK_EQ(ser->availability.size(), std::size_t{1});
        CHECK(ser->availability[0].at == at(0ms));
        CHECK(ser->availability[0].state == std::optional(Availability::Active));
    }

    // Symmetric stale Disconnect(40ms) with newer availability_time=50ms and value_time=0ms
    // must NOT wipe value or record {40ms: null}; expect at 60 ms passes (since=0ms <= value_time=0ms).
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "samples: as_sent\n"
                                "steps:\n"
                                "  - at_ms: 60\n"
                                "    expect: { AuxEcu.aux.lever_pos: { eq: 1.0, availability: active } }\n",
                                cat);
        AcceptingPort port;
        TimelineRecord rec(s);
        ScenarioEngine engine(s, 10ms, port, {}, &rec);
        engine.begin({aux_peer});
        engine.sample(0, make_snap(0ms, 1, {1.0, 0.0, 0.0, std::int64_t{0}, true}));
        engine.availability(0, make_avail(50ms, 1,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.tick(at(60ms));
        engine.peer_disconnected(0, at(40ms));
        engine.tick(at(70ms));
        CHECK(engine.over());
        CHECK(engine.run().status == ScenarioStatus::Passed);

        const TimelineRecord::Series* ser = find_avail_series(rec);
        CHECK(ser != nullptr);
        CHECK_EQ(ser->availability.size(), std::size_t{1});
        CHECK(ser->availability[0].at == at(50ms));
        CHECK(ser->availability[0].state == std::optional(Availability::Active));
    }
}

TEST_CASE(scenario_availability_beside_rhs_disconnect_before_lhs_step)
{
    const ScenarioCatalog cat = make_aux_catalog();
    const std::vector<EnginePeer> peers = make_aux_peers();
    const Scenario s = read("vehicle_sil_scenario: 2\n"
                            "samples: as_sent\n"
                            "steps:\n"
                            "  - at_ms: 100\n"
                            "    ramp: { AuxEcu.aux.lever_pos: { from: 0.0, to: 1.0, over_ms: 200 } }\n"
                            "    expect: { AuxEcu.aux.lever_pos: { eq: { variable: Other.y }, availability: active } }\n",
                            cat);

    // (a) LHS has pre-window Inactive at 0 ms; RHS Other disconnects at 120 ms before LHS's first step in [100, 300].
    {
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin(peers);
        engine.availability(0, make_avail(0ms, 0,
                                          {Availability::Inactive, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {0ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.peer_disconnected(1, at(120ms));
        for (int ms = 0; ms <= 150 && !engine.over(); ms += 10)
        {
            engine.tick(at(std::chrono::milliseconds(ms)));
        }
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].at == std::optional(at(120ms)));
        CHECK(run.steps[0].message.find("while Other.y was unavailable (participant 'Other' disconnected at 120 ms)") !=
              std::string::npos);
        CHECK(run.steps[0].message.find("availability was inactive") == std::string::npos);
        CHECK(run.steps[0].failure.has_value());
        const auto& fc = run.steps[0].failure->conditions[0];
        CHECK(fc.expected_availability == std::optional(Availability::Active));
        CHECK(!fc.actual_availability.has_value());
        CHECK(!fc.availability_ms.has_value());
        CHECK(!fc.availability_since_ms.has_value());
        CHECK(!fc.availability_reason.has_value());
        CHECK_EQ(fc.compared.size(), std::size_t{1});
        CHECK(fc.compared[0].variable == "Other.y");
    }

    // (b) LHS has no availability report at all yet; RHS Other disconnects at 120 ms before LHS steps in [100, 300].
    {
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin(peers);
        engine.peer_disconnected(1, at(120ms));
        for (int ms = 0; ms <= 150 && !engine.over(); ms += 10)
        {
            engine.tick(at(std::chrono::milliseconds(ms)));
        }
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].at == std::optional(at(120ms)));
        CHECK(run.steps[0].message.find("while Other.y was unavailable (participant 'Other' disconnected at 120 ms)") !=
              std::string::npos);
        CHECK(run.steps[0].message.find("no availability report had arrived yet") == std::string::npos);
        CHECK(run.steps[0].failure.has_value());
        const auto& fc = run.steps[0].failure->conditions[0];
        CHECK(fc.expected_availability == std::optional(Availability::Active));
        CHECK(!fc.actual_availability.has_value());
        CHECK(!fc.availability_ms.has_value());
        CHECK(!fc.availability_since_ms.has_value());
        CHECK(!fc.availability_reason.has_value());
        CHECK_EQ(fc.compared.size(), std::size_t{1});
        CHECK(fc.compared[0].variable == "Other.y");
    }

    // (c) LHS reported Active at 110 ms in window (no value sample yet since 110 ms), then RHS Other disconnects at 120 ms.
    {
        AcceptingPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin(peers);
        engine.availability(0, make_avail(110ms, 1,
                                          {Availability::Active, Availability::Unknown, Availability::Active,
                                           Availability::Unknown, Availability::Active},
                                          {110ms, 0ms, std::nullopt, 0ms, std::nullopt}));
        engine.peer_disconnected(1, at(120ms));
        for (int ms = 0; ms <= 150 && !engine.over(); ms += 10)
        {
            engine.tick(at(std::chrono::milliseconds(ms)));
        }
        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].at == std::optional(at(120ms)));
        CHECK(run.steps[0].message.find("while Other.y was unavailable (participant 'Other' disconnected at 120 ms)") !=
              std::string::npos);
        CHECK(run.steps[0].failure.has_value());
        const auto& fc = run.steps[0].failure->conditions[0];
        CHECK(fc.expected_availability == std::optional(Availability::Active));
        CHECK(fc.actual_availability == std::optional(Availability::Active));
        CHECK(fc.availability_ms == std::optional(at(110ms)));
        CHECK(fc.availability_since_ms == std::optional(at(110ms)));
        CHECK(!fc.availability_reason.has_value());
        CHECK_EQ(fc.compared.size(), std::size_t{1});
        CHECK(fc.compared[0].variable == "Other.y");
    }
}
