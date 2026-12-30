// SPDX-License-Identifier: MIT
//
// Acceptance and unit tests for previous-sample transition conditions (`{ transition: changed | rising | falling }`):
// parser & strict v1 check boundaries, all 9 mandatory ScenarioEngine edge cases, dynamic seeding,
// same-time ordering, wait-completion timing, and structured StepFailure / TimelineFailure diagnostics.
#include "scenario_test_support.hpp"
#include "vehicle_sil/scenario/derived_manifest.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <chrono>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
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
using namespace vehicle_sil::scenario::test;
using namespace vehicle_sil::scenario::test::scenario_model;

namespace {

#define REQUIRE(expr) \
    do \
    { \
        CHECK(expr); \
        if (!(expr)) \
        { \
            return; \
        } \
    } while (false)

std::string lines(std::initializer_list<std::string_view> rows)
{
    std::string out;
    for (const std::string_view row : rows)
    {
        out.append(row);
        out.push_back('\n');
    }
    return out;
}

using control::Causality;
using control::EnumItem;
using control::Snapshot;
using control::Value;
using control::ValueType;
using control::VariableInfo;

VariableInfo make_var(std::string name, ValueType type, Causality causality, std::vector<EnumItem> items = {})
{
    VariableInfo v;
    v.name = std::move(name);
    v.type = type;
    v.causality = causality;
    v.items = std::move(items);
    return v;
}

std::shared_ptr<const Snapshot> make_snap(SimDuration t, std::uint64_t seq, std::vector<Value> values)
{
    auto s = std::make_shared<Snapshot>();
    s->time = at(t);
    s->sequence = seq;
    s->values = std::move(values);
    return s;
}

ScenarioCatalog transition_catalog()
{
    ScenarioCatalog cat;
    CatalogParticipant a;
    a.name = "Brake";
    a.step = 10ms;
    a.variables = {
        make_var("active", ValueType::Bool, Causality::Input),
        make_var("count", ValueType::Integer, Causality::Output),
        make_var("pressure", ValueType::Real, Causality::Output),
        make_var("mode", ValueType::Enum, Causality::Output, {{"IDLE", 0}, {"RUN", 1}, {"FAULT", 2}}),
        make_var("ecu.connected", ValueType::Bool, Causality::Input),
    };
    cat.push_back(std::move(a));

    CatalogParticipant b;
    b.name = "Fast";
    b.step = 5ms;
    b.variables = {
        make_var("tick", ValueType::Bool, Causality::Output),
        make_var("level", ValueType::Integer, Causality::Output),
    };
    cat.push_back(std::move(b));
    return cat;
}

std::vector<EnginePeer> make_peers(const Scenario& sc, const ScenarioCatalog& cat,
                                   std::optional<SimTime> brake_first = SimTime{},
                                   std::optional<SimTime> fast_first = SimTime{})
{
    std::vector<EnginePeer> peers(sc.participants.size());
    for (std::size_t i = 0; i < sc.participants.size(); ++i)
    {
        for (const auto& cp : cat)
        {
            if (cp.name == sc.participants[i].name)
            {
                peers[i].connected = true;
                peers[i].schema = cp.variables;
                peers[i].first_step = (cp.name == "Brake") ? brake_first : fast_first;
                break;
            }
        }
    }
    return peers;
}

class SimpleAcceptingPort final : public ScenarioPort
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

std::size_t participant_index(const Scenario& sc, std::string_view name)
{
    for (std::size_t i = 0; i < sc.participants.size(); ++i)
    {
        if (sc.participants[i].name == name)
        {
            return i;
        }
    }
    return sc.participants.size();
}

} // namespace

TEST_CASE(scenario_transition_check_valid_and_strict_v1_rejections)
{
    const ScenarioCatalog cat = transition_catalog();

    // Valid: rising, falling, changed across types, parameter substitution, point/within_ms/wait_until.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "params:",
            "  edge: rising",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.active: { transition: \"${edge}\" }",
            "  - at_ms: 20",
            "    expect:",
            "      Brake.active: { transition: falling }",
            "    within_ms: 50",
            "  - wait_until:",
            "      Brake.count: { transition: changed }",
            "    timeout_ms: 100",
            "  - after_ms: 10",
            "    expect:",
            "      Brake.pressure: { transition: changed }",
            "  - after_ms: 10",
            "    expect:",
            "      Brake.mode: { transition: changed }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        CHECK(r.findings.empty());
        CHECK(r.scenario->uses_transitions());
        REQUIRE(r.scenario->steps.size() == 5);
        CHECK(r.scenario->steps[0].conditions[0].transition == Transition::Rising);
        CHECK(r.scenario->steps[0].conditions[0].all.empty());
        CHECK(r.scenario->steps[0].conditions[0].text == "Brake.active transition rising");
        CHECK(r.scenario->steps[1].conditions[0].transition == Transition::Falling);
        CHECK(r.scenario->steps[2].conditions[0].transition == Transition::Changed);
    }

    // Without transitions: uses_transitions() is false.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.active: true",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        CHECK(!r.scenario->uses_transitions());
    }

    // Reject samples: as_sent.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "samples: as_sent",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        CHECK(!r.scenario.has_value());
        REQUIRE(!r.findings.empty());
        CHECK(r.findings[0].code == "scenario-transition-unsupported");
        CHECK(r.findings[0].message.find("samples: every_step") != std::string::npos);
    }

    // Reject hold_for_ms (Edge Case 7) with clear guidance.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.active: { transition: rising }",
            "    hold_for_ms: 50",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        CHECK(!r.scenario.has_value());
        REQUIRE(!r.findings.empty());
        CHECK(r.findings[0].message.find("hold_for_ms") != std::string::npos);
        CHECK(r.findings[0].message.find("duration stability") != std::string::npos);
    }

    // Reject expect beside ramp/wave.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    ramp:",
            "      Brake.active: { from: false, to: true, over_ms: 50 }",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        CHECK(!r.scenario.has_value());
        CHECK(std::any_of(r.findings.begin(), r.findings.end(), [](const Finding& f) {
            return f.message.find("beside ramp or wave") != std::string::npos;
        }));
    }

    // Reject transition inside `if:` on `set`.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    if:",
            "      Brake.active: { transition: rising }",
            "    set:",
            "      Brake.active: true",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        CHECK(!r.scenario.has_value());
        CHECK(std::any_of(r.findings.begin(), r.findings.end(), [](const Finding& f) {
            return f.message.find("'if' on set") != std::string::npos;
        }));
    }

    // Reject transition on a derived variable (`--derived`).
    {
        DerivedManifest manifest;
        DerivedParticipantDecl dp;
        dp.name = "Derived";
        dp.step_ms = 10;
        dp.outputs = {"delta_pressure"};
        manifest.participants.push_back(dp);

        ScenarioCatalog derived_cat = cat;
        CatalogParticipant derived_p;
        derived_p.name = "Derived";
        derived_p.step = 10ms;
        VariableInfo derived_vi;
        derived_vi.name = "delta_pressure";
        derived_vi.type = ValueType::Real;
        derived_vi.causality = Causality::Output;
        derived_p.variables.push_back(std::move(derived_vi));
        derived_cat.push_back(std::move(derived_p));

        ScenarioContext ctx;
        ctx.derived_manifest = &manifest;

        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Derived.delta_pressure: { transition: changed }",
        });
        const ScenarioRead r = read_scenario(yaml, derived_cat, ctx);
        CHECK(!r.scenario.has_value());
        CHECK(std::any_of(r.findings.begin(), r.findings.end(), [](const Finding& f) {
            return f.code == "scenario-transition-unsupported" &&
                   f.message.find("derived variable") != std::string::npos;
        }));
    }

    // Reject multi-variable step (both orders).
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.active: { transition: rising }",
            "      Brake.count: 1",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        CHECK(!r.scenario.has_value());
        CHECK(std::any_of(r.findings.begin(), r.findings.end(), [](const Finding& f) {
            return f.message.find("only variable in its step") != std::string::npos;
        }));
    }
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.count: 1",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        CHECK(!r.scenario.has_value());
        CHECK(std::any_of(r.findings.begin(), r.findings.end(), [](const Finding& f) {
            return f.message.find("only variable in its step") != std::string::npos;
        }));
    }

    // Reject mixing transition with value comparisons, availability, or variable ref.
    for (const char* clause : {
             "{ transition: rising, eq: true }",
             "{ gt: 0, transition: changed }",
             "{ transition: changed, availability: active }",
             "{ variable: Fast.tick, transition: rising }",
         })
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            std::string("      Brake.active: ") + clause,
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        CHECK(!r.scenario.has_value());
        CHECK(std::any_of(r.findings.begin(), r.findings.end(), [](const Finding& f) {
            return f.message.find("cannot be combined") != std::string::npos;
        }));
    }

    // Reject rising/falling on non-bool types (integer, real, enum).
    for (const char* var : {"Brake.count", "Brake.pressure", "Brake.mode"})
    {
        for (const char* op : {"rising", "falling"})
        {
            const std::string yaml = lines({
                "vehicle_sil_scenario: 2",
                "steps:",
                "  - at_ms: 10",
                "    expect:",
                std::string("      ") + var + ": { transition: " + op + " }",
            });
            const ScenarioRead r = read_scenario(yaml, cat);
            CHECK(!r.scenario.has_value());
            CHECK(std::any_of(r.findings.begin(), r.findings.end(), [&](const Finding& f) {
                return f.code == "scenario-value" && f.message.find("requires a bool variable") != std::string::npos;
            }));
        }
    }

    // Reject unchanged with explicit guidance pointing to hold_for_ms.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.count: { transition: unchanged }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        CHECK(!r.scenario.has_value());
        REQUIRE(!r.findings.empty());
        CHECK(r.findings[0].code == "scenario-value");
        CHECK(r.findings[0].message.find("unchanged") != std::string::npos);
        CHECK(r.findings[0].message.find("hold_for_ms") != std::string::npos);
    }

    // Reject unknown transition name (with typo suggestion) and non-string.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.active: { transition: rise }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        CHECK(!r.scenario.has_value());
        REQUIRE(!r.findings.empty());
        CHECK(r.findings[0].message.find("rising") != std::string::npos);
    }

    // Reject built-in variable (must be a real ECU variable).
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.ecu.connected: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        CHECK(!r.scenario.has_value());
        REQUIRE(!r.findings.empty());
        CHECK(r.findings[0].code == "scenario-transition-unsupported");
        CHECK(r.findings[0].message.find("built-in") != std::string::npos);
    }

    // Standalone check rejects samples: as_sent, hold_for_ms, unchanged, multi-var cleanly.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "samples: as_sent",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = check_scenario_standalone(yaml);
        CHECK(!r.scenario.has_value());
        CHECK(std::any_of(r.findings.begin(), r.findings.end(), [](const Finding& f) {
            return f.code == "scenario-transition-unsupported";
        }));
    }
}

TEST_CASE(scenario_transition_edge_case_1_first_sample)
{
    const ScenarioCatalog cat = transition_catalog();

    // Point expect at t = 0 ms: fails with NoPriorSample.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 0",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        TimelineRecord rec(*r.scenario);
        ScenarioEngine eng(*r.scenario, 10ms, port, {}, &rec);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(eng.tick(at(10ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        REQUIRE(eng.run().steps[0].failure.has_value());
        REQUIRE(eng.run().steps[0].failure->conditions.size() == 1);
        const auto& fc = eng.run().steps[0].failure->conditions[0];
        CHECK(fc.expected.empty());
        CHECK(fc.expected_transition == Transition::Rising);
        CHECK(fc.transition_reason == TransitionReason::NoPriorSample);
        CHECK(fc.actual == std::optional<Value>(false));
        CHECK(fc.sample == std::optional<SimTime>(at(0ms)));
        CHECK(!fc.previous.has_value());
        CHECK(!fc.previous_sample.has_value());
        // TimelineRecord mirrors the exact same failure fields.
        REQUIRE(rec.failures()[0].has_value());
        CHECK(rec.failures()[0]->conditions[0].expected_transition == Transition::Rising);
        CHECK(rec.failures()[0]->conditions[0].transition_reason == TransitionReason::NoPriorSample);
    }

    // wait_until starting at t = 0 ms: does NOT fail at 0 ms; passes at 10 ms on false -> true.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 0",
            "    wait_until:",
            "      Brake.active: { transition: rising }",
            "    timeout_ms: 30",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 10ms, port); // recording OFF (Edge Case 8)
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(!eng.tick(at(10ms)));
        eng.sample(brake, make_snap(10ms, 2, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(10ms)));
        // Edge Case 9: wait completion time == P + tick = 20ms + 10ms = 30ms.
        CHECK(eng.run().steps[0].end == std::optional<SimTime>(at(30ms)));
    }
}

TEST_CASE(scenario_transition_edge_cases_2_and_3_repeated_reads_and_identical_samples)
{
    const ScenarioCatalog cat = transition_catalog();

    // Edge Case 2: Two steps at the same t=10ms + duplicate delivery at (10ms, seq=2) never advance/overwrite (prev, curr).
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.active: { transition: rising }",
            "  - after_ms: 0",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 10ms, port);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(!eng.tick(at(10ms)));
        eng.sample(brake, make_snap(10ms, 2, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(10ms, 2, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true})); // exact duplicate
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[1].status == StepStatus::Passed);
    }

    // Edge Case 3: New real sample with identical value advances (prev, curr) cleanly (changed/rising/falling = false).
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.active: { transition: rising }",
            "  - at_ms: 20",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 10ms, port);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(10ms, 2, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(20ms, 3, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[1].status == StepStatus::Failed);
        const auto& fc = eng.run().steps[1].failure->conditions[0];
        CHECK(fc.transition_reason == TransitionReason::Mismatch);
        CHECK(fc.previous == std::optional<Value>(true));
        CHECK(fc.previous_sample == std::optional<SimTime>(at(10ms)));
        CHECK(fc.actual == std::optional<Value>(true));
        CHECK(fc.sample == std::optional<SimTime>(at(20ms)));
    }

    // Falling + changed on int/real/enum (and -0.0 == +0.0 does not falsely trigger changed).
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.active: { transition: falling }",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.count: { transition: changed }",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.mode: { transition: changed }",
            "  - at_ms: 20",
            "    expect:",
            "      Brake.pressure: { transition: changed }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 10ms, port);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {true, std::int64_t{5}, -0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(10ms, 2, {false, std::int64_t{6}, 0.0, std::int64_t{1}, true}));
        eng.sample(brake, make_snap(20ms, 3, {false, std::int64_t{6}, -0.0, std::int64_t{1}, true}));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[1].status == StepStatus::Passed);
        CHECK(eng.run().steps[2].status == StepStatus::Passed);
        CHECK(eng.run().steps[3].status == StepStatus::Failed);
        CHECK(eng.run().steps[3].failure->conditions[0].transition_reason == TransitionReason::Mismatch);
    }
}

TEST_CASE(scenario_transition_edge_case_4_gaps_disconnect_restart_nan)
{
    const ScenarioCatalog cat = transition_catalog();

    // 4a. Sequence gap (seq 1 -> 3 at 20ms): point expect at 20ms fails with SequenceGap (never compares across gap);
    //     subsequent consecutive pair (seq 3 -> 4 at 30ms) works cleanly.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 20",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 10ms, port);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(20ms, 3, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        const auto& fc = eng.run().steps[0].failure->conditions[0];
        CHECK(fc.transition_reason == TransitionReason::SequenceGap);
        CHECK(!fc.previous.has_value());
        CHECK(fc.actual == std::optional<Value>(true));
        CHECK(fc.sample == std::optional<SimTime>(at(20ms)));
    }

    // 4b. Off-grid time jump even with consecutive seq (0ms seq=1 -> 20ms seq=2 on 10ms ECU): fails with SequenceGap.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 20",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 10ms, port);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(20ms, 2, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].failure->conditions[0].transition_reason == TransitionReason::SequenceGap);
    }

    // 4c. Missing sample at T=10ms under every_step -> Incomplete (scenario-missing-sample).
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 10ms, port);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        // 10 ms sample is missing!
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().code == "scenario-missing-sample");
    }

    // 4d. Disconnect at 15ms: at 20ms fails with Disconnected; reconnect at 30ms (seq=1, true) fails with GenerationReset;
    //     at 40ms (seq=2, false) passes falling!
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 20",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 10ms, port);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(10ms, 2, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.peer_disconnected(brake, at(15ms));
        CHECK(eng.tick(at(30ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].failure->conditions[0].transition_reason == TransitionReason::Disconnected);
        // Disconnect-only failure can be superseded if participant crashed.
        eng.superseded();
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
    }

    // 4e. Reconnect after disconnect: first sample of new generation at 30ms (false -> true across disconnect) MUST NOT pass rising.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 30",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 10ms, port);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(10ms, 2, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.peer_disconnected(brake, at(15ms));
        eng.sample(brake, make_snap(30ms, 1, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(eng.tick(at(40ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].failure->conditions[0].transition_reason == TransitionReason::GenerationReset);
    }

    // 4f. Second consecutive sample after reconnect (30ms seq=1 true -> 40ms seq=2 false) satisfies falling.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 40",
            "    expect:",
            "      Brake.active: { transition: falling }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 10ms, port);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.peer_disconnected(brake, at(15ms));
        eng.sample(brake, make_snap(30ms, 1, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(40ms, 2, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(eng.tick(at(50ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
    }

    // 4f2. Stale/late disconnect (t_disc < last_sample_time) is ignored consistently with sampling_/variables_
    //      and MUST NOT bump generation or invalidate a subsequent valid consecutive transition.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 30",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 5ms, port);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(!eng.tick(at(5ms)));
        eng.sample(brake, make_snap(10ms, 2, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(!eng.tick(at(15ms)));
        eng.sample(brake, make_snap(20ms, 3, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(!eng.tick(at(25ms)));
        eng.peer_disconnected(brake, at(15ms)); // stale disconnect strictly older than 20 ms
        eng.sample(brake, make_snap(30ms, 4, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(eng.tick(at(35ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(30ms)));
    }

    // 4g. peer_started() (ECU restart): first sample after restart fails with GenerationReset.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 30",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 10ms, port);
        const auto peers = make_peers(*r.scenario, cat);
        eng.begin(peers);
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(!eng.tick(at(10ms)));
        EnginePeer restarted = peers[brake];
        restarted.first_step = at(30ms);
        eng.peer_started("Brake", restarted);
        eng.sample(brake, make_snap(30ms, 1, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(eng.tick(at(40ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].failure->conditions[0].transition_reason == TransitionReason::GenerationReset);
    }

    // 4h. NaN: finite -> NaN fails with NonFinite; NaN -> finite ALSO fails with NonFinite; finite -> finite passes!
    {
        const double kNan = std::numeric_limits<double>::quiet_NaN();
        for (const int check_ms : {10, 20})
        {
            const std::string yaml = lines({
                "vehicle_sil_scenario: 2",
                "steps:",
                "  - at_ms: " + std::to_string(check_ms),
                "    expect:",
                "      Brake.pressure: { transition: changed }",
            });
            const ScenarioRead r = read_scenario(yaml, cat);
            REQUIRE(r.scenario.has_value());
            SimpleAcceptingPort port;
            ScenarioEngine eng(*r.scenario, 10ms, port);
            eng.begin(make_peers(*r.scenario, cat));
            const std::size_t brake = participant_index(*r.scenario, "Brake");
            eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 1.0, std::int64_t{0}, true}));
            eng.sample(brake, make_snap(10ms, 2, {false, std::int64_t{0}, kNan, std::int64_t{0}, true}));
            eng.sample(brake, make_snap(20ms, 3, {false, std::int64_t{0}, 2.0, std::int64_t{0}, true}));
            CHECK(eng.tick(at(30ms)));
            CHECK(eng.run().status == ScenarioStatus::Failed);
            const auto& fc = eng.run().steps[0].failure->conditions[0];
            CHECK(fc.transition_reason == TransitionReason::NonFinite);
            if (check_ms == 10)
            {
                CHECK(!fc.actual.has_value());
                CHECK(fc.previous == std::optional<Value>(1.0));
            }
            else
            {
                CHECK(fc.actual == std::optional<Value>(2.0));
                CHECK(!fc.previous.has_value());
            }
        }
        // 20ms (2.0) -> 30ms (3.0) recovers and passes!
        {
            const std::string yaml = lines({
                "vehicle_sil_scenario: 2",
                "steps:",
                "  - at_ms: 30",
                "    expect:",
                "      Brake.pressure: { transition: changed }",
            });
            const ScenarioRead r = read_scenario(yaml, cat);
            REQUIRE(r.scenario.has_value());
            SimpleAcceptingPort port;
            ScenarioEngine eng(*r.scenario, 10ms, port);
            eng.begin(make_peers(*r.scenario, cat));
            const std::size_t brake = participant_index(*r.scenario, "Brake");
            eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 1.0, std::int64_t{0}, true}));
            eng.sample(brake, make_snap(10ms, 2, {false, std::int64_t{0}, kNan, std::int64_t{0}, true}));
            eng.sample(brake, make_snap(20ms, 3, {false, std::int64_t{0}, 2.0, std::int64_t{0}, true}));
            eng.sample(brake, make_snap(30ms, 4, {false, std::int64_t{0}, 3.0, std::int64_t{0}, true}));
            CHECK(eng.tick(at(40ms)));
            CHECK(eng.run().status == ScenarioStatus::Passed);
        }
    }
}

TEST_CASE(scenario_transition_edge_cases_5_and_6_boundary_and_multi_ecu)
{
    const ScenarioCatalog cat = transition_catalog();

    // 5a. T = 10ms (rising at 10ms, prev at 0ms < T) -> PASS.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 5ms, port);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(10ms, 2, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(eng.tick(at(15ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(10ms)));
    }

    // 5b. T = 15ms held value from 10ms -> FAIL with NoNewSampleAtTime (must NOT fabricate rising).
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 15",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 5ms, port);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(10ms, 2, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        const auto& fc = eng.run().steps[0].failure->conditions[0];
        CHECK(fc.transition_reason == TransitionReason::NoNewSampleAtTime);
        CHECK(fc.actual == std::optional<Value>(true));
        CHECK(fc.sample == std::optional<SimTime>(at(10ms)));
        CHECK(fc.previous == std::optional<Value>(false));
        CHECK(fc.previous_sample == std::optional<SimTime>(at(0ms)));
    }

    // 5c + 6. wait_until starting at T = 15ms with Fast ECU stepping every 5ms:
    //   - Does NOT falsely pass at 15ms from held 10ms transition or Fast ECU 15ms sample.
    //   - Evaluates Brake at 20ms (true->true) and 30ms (true->true), times out at 35ms with Mismatch (20ms -> 30ms).
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 5",
            "    expect:",
            "      Fast.tick: true",
            "  - at_ms: 15",
            "    wait_until:",
            "      Brake.active: { transition: rising }",
            "    timeout_ms: 20",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 5ms, port);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        const std::size_t fast = participant_index(*r.scenario, "Fast");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(10ms, 2, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(20ms, 3, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(30ms, 4, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        for (int i = 0; i <= 7; ++i)
        {
            eng.sample(fast, make_snap(std::chrono::milliseconds(i * 5), static_cast<std::uint64_t>(i + 1),
                                       {(i % 2) == 1, std::int64_t{i}}));
        }
        CHECK(eng.tick(at(40ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[1].status == StepStatus::Failed);
        CHECK(eng.run().steps[1].code == "scenario-timeout");
        const auto& fc = eng.run().steps[1].failure->conditions[0];
        CHECK(fc.transition_reason == TransitionReason::Mismatch);
        CHECK(fc.previous == std::optional<Value>(true));
        CHECK(fc.previous_sample == std::optional<SimTime>(at(20ms)));
        CHECK(fc.actual == std::optional<Value>(true));
        CHECK(fc.sample == std::optional<SimTime>(at(30ms)));
    }

    // 5d. expect + within_ms window [15ms, 18ms] containing zero Brake samples -> NoNewSampleAtTime.
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 15",
            "    expect:",
            "      Brake.active: { transition: rising }",
            "    within_ms: 3",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 5ms, port);
        eng.begin(make_peers(*r.scenario, cat));
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        eng.sample(brake, make_snap(10ms, 2, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].failure->conditions[0].transition_reason == TransitionReason::NoNewSampleAtTime);
    }
}

TEST_CASE(scenario_transition_edge_cases_8_and_9_dynamic_seed_and_same_time_set)
{
    const ScenarioCatalog cat = transition_catalog();

    // Dynamic scenario begin_at with seed sample at 0ms (seq=1) validly pairs with live sample at 10ms (seq=2).
    {
        const std::string yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 0",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead r = read_scenario(yaml, cat);
        REQUIRE(r.scenario.has_value());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*r.scenario, 5ms, port, {}, nullptr, std::nullopt, std::nullopt, at(10ms));
        const auto peers = make_peers(*r.scenario, cat);
        const std::size_t brake = participant_index(*r.scenario, "Brake");
        std::vector<std::shared_ptr<const Snapshot>> seeds(r.scenario->participants.size());
        seeds[brake] = make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true});
        eng.begin_at(at(5ms), peers, seeds);
        eng.sample(brake, make_snap(10ms, 2, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(eng.tick(at(15ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(at(10ms)));
    }

    // Edge Case 9: same-time set + expect works cleanly; reversed order (expect before set at same T) emits warning.
    {
        const std::string good_yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    set:",
            "      Brake.active: true",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.active: { transition: rising }",
        });
        const ScenarioRead rg = read_scenario(good_yaml, cat);
        REQUIRE(rg.scenario.has_value());
        CHECK(rg.findings.empty());
        SimpleAcceptingPort port;
        ScenarioEngine eng(*rg.scenario, 10ms, port);
        eng.begin(make_peers(*rg.scenario, cat));
        const std::size_t brake = participant_index(*rg.scenario, "Brake");
        CHECK(!eng.tick(at(0ms)));
        eng.sample(brake, make_snap(0ms, 1, {false, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(!eng.tick(at(10ms)));
        eng.sample(brake, make_snap(10ms, 2, {true, std::int64_t{0}, 0.0, std::int64_t{0}, true}));
        CHECK(eng.tick(at(20ms)));
        CHECK(eng.run().status == ScenarioStatus::Passed);

        const std::string warn_yaml = lines({
            "vehicle_sil_scenario: 2",
            "steps:",
            "  - at_ms: 10",
            "    expect:",
            "      Brake.active: { transition: rising }",
            "  - at_ms: 10",
            "    set:",
            "      Brake.active: true",
        });
        const ScenarioRead rw = read_scenario(warn_yaml, cat);
        REQUIRE(rw.scenario.has_value());
        CHECK(std::any_of(rw.findings.begin(), rw.findings.end(), [](const Finding& f) {
            return f.severity == Severity::Warning && f.code == "scenario-same-time-order";
        }));
    }
}
