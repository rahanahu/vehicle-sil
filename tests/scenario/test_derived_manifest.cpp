// SPDX-License-Identifier: MIT
//
// Unit tests for declarative derived-variable manifests (derived_manifest.hpp), catalog/scenario
// integration, read-only enforcement, recording-independent source subscription, and ScenarioEngine
// DerivedEvaluator integration (3-state outputs, invalidation, error handling, prior-fail preservation).
#include "scenario_test_support.hpp"
#include "vehicle_sil/scenario/derived_manifest.hpp"
#include "vehicle_sil/scenario/scenario_check.hpp"
#include "vehicle_sil/scenario/scenario_run.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <functional>
#include <iostream>
#include <limits>
#include <memory>
#include <optional>
#include <string>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::scenario::test;

namespace {

control::VariableInfo make_real_var(std::string name, control::Causality causality)
{
    control::VariableInfo vi;
    vi.name = std::move(name);
    vi.type = control::ValueType::Real;
    vi.causality = causality;
    return vi;
}

ScenarioCatalog make_base_catalog()
{
    ScenarioCatalog cat;
    auto add_ecu = [&](std::string name, std::int64_t step_ms) {
        CatalogParticipant p;
        p.name = std::move(name);
        p.step = std::chrono::milliseconds(step_ms);
        p.variables.push_back(make_real_var("probe.cmd", control::Causality::Input));
        p.variables.push_back(make_real_var("probe.echo", control::Causality::Output));
        cat.push_back(std::move(p));
    };
    add_ecu("PressureEcu", 1);
    add_ecu("CurrentEcu", 5);
    return cat;
}

std::string valid_manifest_json()
{
    return R"({
  "vehicle_sil_derived": 1,
  "plugins": [
    {
      "id": "eff_fast",
      "plugin": "efficiency_monitor",
      "participant": "Derived",
      "step_ms": 1,
      "trigger": "PressureEcu.probe.echo",
      "inputs": ["PressureEcu.probe.echo", "CurrentEcu.probe.echo"],
      "outputs": ["eff.ratio", "eff.consec_fault"],
      "config": {"ratio_min": 0.4, "ratio_max": 0.6}
    }
  ]
})";
}

class MockDerivedEvaluator final : public DerivedEvaluator
{
public:
    std::vector<std::string> derived_names{"Derived"};
    std::vector<std::string> source_parts{"PressureEcu", "CurrentEcu"};
    std::vector<std::string> source_vars{"PressureEcu.probe.echo", "CurrentEcu.probe.echo"};

    int eval_calls = 0;
    bool fail_next = false;
    std::optional<int> fail_on_call{};
    int consec = 0;

    const std::vector<std::string>& derived_participant_names() const override { return derived_names; }
    const std::vector<std::string>& watched_participants() const override { return source_parts; }
    const std::vector<std::string>& watched_variables() const override { return source_vars; }

    DerivedEvalResult evaluate(std::int64_t /*at_ns*/,
                               std::int64_t /*tick_ns*/,
                               const std::vector<DerivedInputSample>& inputs,
                               std::vector<DerivedOutputValue>& outputs) override
    {
        ++eval_calls;
        outputs.clear();
        if (fail_next || (fail_on_call && eval_calls == *fail_on_call))
        {
            return DerivedEvalResult{DerivedEvalStatus::Error, "derived-error", "eff_fast", "div-by-zero", "rc=2"};
        }
        bool healthy = inputs.size() == 2;
        for (const DerivedInputSample& s : inputs)
        {
            const bool conn = (s.flags & 1u) != 0;
            const bool stp = (s.flags & 2u) != 0;
            const bool val = (s.flags & 4u) != 0 && s.value.has_value();
            if (!conn || stp || !val)
            {
                healthy = false;
            }
        }
        if (!healthy)
        {
            consec = 0;
            outputs.push_back(DerivedOutputValue{"Derived", "eff.ratio", DerivedOutputState::Invalid, std::nullopt});
            outputs.push_back(DerivedOutputValue{"Derived", "eff.consec_fault", DerivedOutputState::Invalid, std::nullopt});
            return {};
        }
        const double p = *inputs[0].value;
        const double c = *inputs[1].value;
        if (c == 0.0)
        {
            return DerivedEvalResult{DerivedEvalStatus::Error, "derived-error", "eff_fast", "div-by-zero", "rc=2"};
        }
        const double ratio = p / c;
        if (ratio < 0.4 || ratio > 0.6)
        {
            ++consec;
        }
        else
        {
            consec = 0;
        }
        outputs.push_back(DerivedOutputValue{"Derived", "eff.ratio", DerivedOutputState::NewSample, ratio});
        outputs.push_back(DerivedOutputValue{"Derived", "eff.consec_fault", DerivedOutputState::NewSample,
                                             static_cast<double>(consec)});
        return {};
    }
};

struct NoOpPort final : ScenarioPort
{
    std::uint64_t next_ticket = 1;
    std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return next_ticket++; }
    void settle() override {}
    std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
    std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
};

void test_manifest_valid_and_rejections()
{
    const DerivedManifestRead ok = read_derived_manifest(valid_manifest_json(), "derived.json");
    CHECK(ok.findings.empty());
    CHECK(ok.manifest.has_value());
    CHECK(ok.manifest->plugins.size() == 1);
    CHECK(ok.manifest->plugins[0].id == "eff_fast");
    CHECK(ok.manifest->plugins[0].plugin == "efficiency_monitor");
    CHECK(ok.manifest->participants.size() == 1);
    CHECK(ok.manifest->participants[0].name == "Derived");
    CHECK(ok.manifest->participants[0].step_ms == 1);
    const std::vector<std::string> expected_parts{"PressureEcu", "CurrentEcu"};
    const std::vector<std::string> expected_vars{"PressureEcu.probe.echo", "CurrentEcu.probe.echo"};
    CHECK(ok.manifest->source_participants == expected_parts);
    CHECK(ok.manifest->source_variables == expected_vars);

    const ScenarioCatalog base = make_base_catalog();
    CHECK(validate_derived_manifest(*ok.manifest, base).empty());

    // Forbidden runtime/path keys at top-level and per-plugin must be rejected.
    {
        const DerivedManifestRead r = read_derived_manifest(R"({
          "vehicle_sil_derived": 1,
          "allowed_plugins": {"eff": "/tmp/a.so"},
          "plugins": [{
            "plugin": "eff", "participant": "Derived", "step_ms": 1,
            "trigger": "PressureEcu.probe.echo",
            "inputs": ["PressureEcu.probe.echo"], "outputs": ["x"]
          }]
        })", "bad.json");
        CHECK(!r.manifest.has_value());
        CHECK(!r.findings.empty());
        CHECK(r.findings[0].code == "derived-manifest");
        CHECK(r.findings[0].message.find("--allow-derived-plugin") != std::string::npos);
    }
    {
        const DerivedManifestRead r = read_derived_manifest(R"({
          "vehicle_sil_derived": 1,
          "plugins": [{
            "plugin": "eff", "library": "/tmp/a.so", "participant": "Derived", "step_ms": 1,
            "trigger": "PressureEcu.probe.echo",
            "inputs": ["PressureEcu.probe.echo"], "outputs": ["x"]
          }]
        })", "bad_lib.json");
        CHECK(!r.manifest.has_value());
        CHECK(!r.findings.empty());
    }
    // Trigger must appear in inputs.
    {
        const DerivedManifestRead r = read_derived_manifest(R"({
          "vehicle_sil_derived": 1,
          "plugins": [{
            "plugin": "eff", "participant": "Derived", "step_ms": 1,
            "trigger": "CurrentEcu.probe.echo",
            "inputs": ["PressureEcu.probe.echo"], "outputs": ["x"]
          }]
        })", "bad_trig.json");
        CHECK(!r.manifest.has_value());
    }
    // Derived-to-derived chaining rejected.
    {
        const DerivedManifestRead r = read_derived_manifest(R"({
          "vehicle_sil_derived": 1,
          "plugins": [
            {
              "id": "p1", "plugin": "eff", "participant": "DerivedA", "step_ms": 1,
              "trigger": "PressureEcu.probe.echo",
              "inputs": ["PressureEcu.probe.echo"], "outputs": ["x"]
            },
            {
              "id": "p2", "plugin": "eff", "participant": "DerivedB", "step_ms": 1,
              "trigger": "DerivedA.x",
              "inputs": ["DerivedA.x"], "outputs": ["y"]
            }
          ]
        })", "chain.json");
        CHECK(!r.manifest.has_value());
        CHECK(!r.findings.empty());
        CHECK(r.findings[0].message.find("chaining") != std::string::npos);
    }
    // Conflicting step_ms on same derived participant rejected.
    {
        const DerivedManifestRead r = read_derived_manifest(R"({
          "vehicle_sil_derived": 1,
          "plugins": [
            {
              "id": "p1", "plugin": "eff", "participant": "Derived", "step_ms": 1,
              "trigger": "PressureEcu.probe.echo",
              "inputs": ["PressureEcu.probe.echo"], "outputs": ["x"]
            },
            {
              "id": "p2", "plugin": "eff", "participant": "Derived", "step_ms": 5,
              "trigger": "CurrentEcu.probe.echo",
              "inputs": ["CurrentEcu.probe.echo"], "outputs": ["y"]
            }
          ]
        })", "step_conflict.json");
        CHECK(!r.manifest.has_value());
    }
    // Collision with real participant name rejected by catalog validation.
    {
        const DerivedManifestRead r = read_derived_manifest(R"({
          "vehicle_sil_derived": 1,
          "plugins": [{
            "plugin": "eff", "participant": "CurrentEcu", "step_ms": 1,
            "trigger": "PressureEcu.probe.echo",
            "inputs": ["PressureEcu.probe.echo"], "outputs": ["x"]
          }]
        })", "clash.json");
        CHECK(r.manifest.has_value());
        const auto errs = validate_derived_manifest(*r.manifest, base);
        CHECK(!errs.empty());
        CHECK(errs[0].message.find("conflicts") != std::string::npos);
    }
    // Unknown source variable rejected by catalog validation.
    {
        const DerivedManifestRead r = read_derived_manifest(R"({
          "vehicle_sil_derived": 1,
          "plugins": [{
            "plugin": "eff", "participant": "Derived", "step_ms": 1,
            "trigger": "PressureEcu.probe.missing",
            "inputs": ["PressureEcu.probe.missing"], "outputs": ["x"]
          }]
        })", "missing_var.json");
        CHECK(r.manifest.has_value());
        const auto errs = validate_derived_manifest(*r.manifest, base);
        CHECK(!errs.empty());
        CHECK(errs[0].message.find("probe.missing") != std::string::npos);
    }
}

void test_read_scenario_readonly_and_source_subscription()
{
    const DerivedManifestRead mr = read_derived_manifest(valid_manifest_json(), "derived.json");
    CHECK(mr.manifest.has_value());

    ScenarioCatalog catalog = make_base_catalog();
    CatalogParticipant dp;
    dp.name = "Derived";
    dp.step = 1ms;
    dp.variables.push_back(make_real_var("eff.ratio", control::Causality::Output));
    dp.variables.push_back(make_real_var("eff.consec_fault", control::Causality::Output));
    catalog.push_back(std::move(dp));

    ScenarioContext ctx;
    ctx.derived_manifest = &*mr.manifest;

    // 1. Writing to Derived.* must be rejected as read-only.
    {
        const std::string bad_sc = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 0
    set: { Derived.eff.ratio: 1.0 }
)";
        const ScenarioRead r = read_scenario(bad_sc, catalog, ctx);
        CHECK(!r.scenario.has_value());
        CHECK(std::any_of(r.findings.begin(), r.findings.end(),
                          [](const config::Finding& f) { return f.code == "scenario-not-writable"; }));
    }

    // 2. Reading ONLY Derived.eff.consec_fault must auto-include PressureEcu & CurrentEcu in
    //    participants_read(), while adding ZERO unrequested input variables to Scenario::variables.
    {
        const std::string good_sc = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 0
    wait_until: { Derived.eff.consec_fault: { ge: 2 } }
    timeout_ms: 20
)";
        const ScenarioRead r = read_scenario(good_sc, catalog, ctx);
        CHECK(r.findings.empty());
        CHECK(r.scenario.has_value());
        CHECK(r.scenario->variables.size() == 1);
        CHECK(r.scenario->variables[0].text == "Derived.eff.consec_fault");
        const std::vector<bool> read = participants_read(*r.scenario);
        bool saw_p = false;
        bool saw_c = false;
        for (std::size_t i = 0; i < r.scenario->participants.size(); ++i)
        {
            if (r.scenario->participants[i].name == "PressureEcu")
            {
                saw_p = read[i];
            }
            if (r.scenario->participants[i].name == "CurrentEcu")
            {
                saw_c = read[i];
            }
        }
        CHECK(saw_p);
        CHECK(saw_c);
    }
}

void test_engine_derived_evaluation_and_error_handling()
{
    const DerivedManifestRead mr = read_derived_manifest(valid_manifest_json(), "derived.json");
    CHECK(mr.manifest.has_value());

    ScenarioCatalog catalog = make_base_catalog();
    CatalogParticipant dp;
    dp.name = "Derived";
    dp.step = 1ms;
    dp.variables.push_back(make_real_var("eff.ratio", control::Causality::Output));
    dp.variables.push_back(make_real_var("eff.consec_fault", control::Causality::Output));
    catalog.push_back(std::move(dp));

    ScenarioContext ctx;
    ctx.derived_manifest = &*mr.manifest;

    const std::string sc_text = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 0
    wait_until: { Derived.eff.consec_fault: { ge: 3 } }
    timeout_ms: 10
)";
    const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
    CHECK(sr.scenario.has_value());

    auto make_peers = [&](const Scenario& sc) {
        std::vector<EnginePeer> peers(sc.participants.size());
        for (std::size_t i = 0; i < sc.participants.size(); ++i)
        {
            peers[i].connected = true;
            peers[i].first_step = SimTime{0ns};
            if (sc.participants[i].name == "Derived")
            {
                peers[i].schema = {
                    make_real_var("eff.ratio", control::Causality::Output),
                    make_real_var("eff.consec_fault", control::Causality::Output),
                };
            }
            else
            {
                peers[i].schema = {
                    make_real_var("probe.cmd", control::Causality::Input),
                    make_real_var("probe.echo", control::Causality::Output),
                };
            }
        }
        return peers;
    };

    const auto find_part = [&](const Scenario& sc, std::string_view name) -> std::size_t {
        for (std::size_t i = 0; i < sc.participants.size(); ++i)
        {
            if (sc.participants[i].name == name)
            {
                return i;
            }
        }
        return sc.participants.size();
    };

    // Nominal pass + Timeline contains ONLY Derived.eff.consec_fault (zero leaked source inputs).
    {
        NoOpPort port;
        TimelineRecord rec(*sr.scenario);
        MockDerivedEvaluator eval;
        ScenarioEngine eng(*sr.scenario, 1ms, port, {}, &rec);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));

        const std::size_t p_idx = find_part(*sr.scenario, "PressureEcu");
        const std::size_t c_idx = find_part(*sr.scenario, "CurrentEcu");
        CHECK(p_idx < sr.scenario->participants.size());
        CHECK(c_idx < sr.scenario->participants.size());

        for (std::int64_t ms = 0; ms <= 5 && !eng.over(); ++ms)
        {
            auto sp = std::make_shared<control::Snapshot>();
            sp->time = SimTime{std::chrono::milliseconds(ms)};
            sp->sequence = static_cast<std::uint64_t>(ms + 1);
            sp->values = {0.0, 9.0}; // ratio = 9/10 = 0.9 -> out of [0.4, 0.6]
            eng.sample(p_idx, sp);
            auto sc = std::make_shared<control::Snapshot>();
            sc->time = SimTime{std::chrono::milliseconds(ms)};
            sc->sequence = static_cast<std::uint64_t>(ms + 1);
            sc->values = {0.0, 10.0};
            eng.sample(c_idx, sc);
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 1)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(rec.series().size() == 1);
        CHECK(!rec.series()[0].samples.empty());
    }

    // Plugin runtime error (div-by-zero) fails closed with code "derived-error".
    {
        NoOpPort port;
        MockDerivedEvaluator eval;
        ScenarioEngine eng(*sr.scenario, 1ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));

        const std::size_t p_idx = find_part(*sr.scenario, "PressureEcu");
        const std::size_t c_idx = find_part(*sr.scenario, "CurrentEcu");
        auto sp = std::make_shared<control::Snapshot>();
        sp->time = SimTime{0ms};
        sp->sequence = 1;
        sp->values = {0.0, 5.0};
        eng.sample(p_idx, sp);
        auto sc = std::make_shared<control::Snapshot>();
        sc->time = SimTime{0ms};
        sc->sequence = 1;
        sc->values = {0.0, 0.0}; // triggers div-by-zero
        eng.sample(c_idx, sc);
        (void)eng.tick(SimTime{1ms});

        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().code == "derived-error");
        CHECK(eng.run().message.find("div-by-zero") != std::string::npos);
    }
}

void test_engine_lifecycle_regressions()
{
    // Build a single-input 5ms EcuA + 5ms Derived catalog for focused state-machine regressions.
    const std::string manifest_text = R"({
      "vehicle_sil_derived": 1,
      "plugins": [{
        "id": "p1",
        "plugin": "pass_through",
        "participant": "Derived",
        "step_ms": 5,
        "trigger": "EcuA.x",
        "inputs": ["EcuA.x"],
        "outputs": ["out"]
      }]
    })";
    const DerivedManifestRead mr = read_derived_manifest(manifest_text, "reg.json");
    CHECK(mr.findings.empty());
    CHECK(mr.manifest.has_value());

    ScenarioCatalog catalog;
    {
        CatalogParticipant a;
        a.name = "EcuA";
        a.step = 5ms;
        a.variables.push_back(make_real_var("x", control::Causality::Output));
        catalog.push_back(std::move(a));
        CatalogParticipant d;
        d.name = "Derived";
        d.step = 5ms;
        d.variables.push_back(make_real_var("out", control::Causality::Output));
        catalog.push_back(std::move(d));
    }
    ScenarioContext ctx;
    ctx.derived_manifest = &*mr.manifest;

    const auto make_peers = [](const Scenario& sc) {
        std::vector<EnginePeer> peers(sc.participants.size());
        for (std::size_t i = 0; i < sc.participants.size(); ++i)
        {
            peers[i].connected = true;
            peers[i].first_step = SimTime{0ns};
            peers[i].schema = {make_real_var(sc.participants[i].name == "Derived" ? "out" : "x",
                                             control::Causality::Output)};
        }
        return peers;
    };
    const auto find_part = [](const Scenario& sc, std::string_view name) -> std::size_t {
        for (std::size_t i = 0; i < sc.participants.size(); ++i)
        {
            if (sc.participants[i].name == name)
            {
                return i;
            }
        }
        return sc.participants.size();
    };

    struct ScriptedEval final : DerivedEvaluator
    {
        std::vector<std::string> dnames{"Derived"};
        std::vector<std::string> sparts{"EcuA"};
        std::vector<std::string> svars{"EcuA.x"};
        std::optional<std::int64_t> hold_at_ms{};
        std::optional<std::int64_t> fail_at_ms{};
        bool fail_on_reset = false;
        int reset_count = 0;
        std::uint64_t last_seen_gen = 0;

        const std::vector<std::string>& derived_participant_names() const override { return dnames; }
        const std::vector<std::string>& watched_participants() const override { return sparts; }
        const std::vector<std::string>& watched_variables() const override { return svars; }

        DerivedEvalResult evaluate(std::int64_t at_ns,
                                   std::int64_t /*tick_ns*/,
                                   const std::vector<DerivedInputSample>& inputs,
                                   std::vector<DerivedOutputValue>& outputs) override
        {
            outputs.clear();
            const std::int64_t at_ms = at_ns / 1'000'000LL;
            if (fail_at_ms && at_ms == *fail_at_ms)
            {
                return DerivedEvalResult{DerivedEvalStatus::Error, "derived-error", "p1", "injected-failure", "rc=-7"};
            }
            const DerivedInputSample& s = inputs[0];
            const bool healthy = (s.flags & 1u) != 0 && (s.flags & 2u) == 0 && (s.flags & 4u) != 0 && s.value.has_value();
            if (!healthy)
            {
                ++reset_count;
                if (fail_on_reset)
                {
                    return DerivedEvalResult{DerivedEvalStatus::Error, "derived-error", "p1",
                                             "reset() failed during dependency invalidation", "rc=-9"};
                }
                outputs.push_back(DerivedOutputValue{"Derived", "out", DerivedOutputState::Invalid, std::nullopt});
                return {};
            }
            last_seen_gen = s.gen;
            if (hold_at_ms && at_ms == *hold_at_ms)
            {
                outputs.push_back(DerivedOutputValue{"Derived", "out", DerivedOutputState::Held, std::nullopt});
                return {};
            }
            outputs.push_back(DerivedOutputValue{"Derived", "out", DerivedOutputState::NewSample, *s.value});
            return {};
        }
    };

    // Regression 1: samples: every_step MUST NOT falsely pass when a derived sample is missed inside (from, until].
    {
        const std::string sc_text = R"(
vehicle_sil_scenario: 2
samples: every_step
steps:
  - at_ms: 10
    expect: { Derived.out: { eq: 10 } }
    hold_for_ms: 10
)";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.scenario.has_value());
        NoOpPort port;
        ScriptedEval eval;
        eval.hold_at_ms = 15; // omit 15 ms sample inside (10, 20]
        ScenarioEngine eng(*sr.scenario, 5ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        for (std::int64_t ms = 0; ms <= 25 && !eng.over(); ms += 5)
        {
            auto snap = std::make_shared<control::Snapshot>();
            snap->time = SimTime{std::chrono::milliseconds(ms)};
            snap->sequence = static_cast<std::uint64_t>(ms / 5 + 1);
            snap->values = {10.0};
            eng.sample(a_idx, snap);
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 5)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().steps[0].code == "scenario-missing-sample");
    }

    // Regression 2: fail_derived() MUST finalize Running steps to Unfinished and preserve Timeline up to failure time.
    {
        const std::string sc_text = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 0
    wait_until: { Derived.out: { ge: 999 } }
    timeout_ms: 100
)";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.scenario.has_value());
        NoOpPort port;
        TimelineRecord rec(*sr.scenario);
        ScriptedEval eval;
        eval.fail_at_ms = 20;
        ScenarioEngine eng(*sr.scenario, 5ms, port, {}, &rec);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        for (std::int64_t ms = 0; ms <= 25 && !eng.over(); ms += 5)
        {
            auto snap = std::make_shared<control::Snapshot>();
            snap->time = SimTime{std::chrono::milliseconds(ms)};
            snap->sequence = static_cast<std::uint64_t>(ms / 5 + 1);
            snap->values = {static_cast<double>(ms + 1)};
            eng.sample(a_idx, snap);
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 5)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().code == "derived-error");
        CHECK(eng.run().failed_at == std::optional<SimTime>(SimTime{20ms}));
        CHECK(eng.run().steps[0].status == StepStatus::Unfinished);
        CHECK(rec.recorded_to() == SimTime{20ms});
        CHECK(rec.series()[0].samples.size() == 4); // 0, 5, 10, 15 ms preserved!
    }

    // Regression 3: stop: EcuA (retire_peer) without prior peer_disconnected() MUST reset & invalidate derived immediately.
    {
        struct ImmediateStopPort final : ScenarioPort
        {
            PeerActionResult peer_action(const ScenarioStep&, bool) override { return PeerActionResult::success(); }
            std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return 1; }
            void settle() override {}
            std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
            std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
        };
        const std::string sc_text = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 5
    expect: { Derived.out: { eq: 10 } }
  - at_ms: 10
    stop: EcuA
  - after_ms: 10
    expect: { Derived.out: { eq: 10 } }
)";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.scenario.has_value());
        ImmediateStopPort port;
        ScriptedEval eval;
        ScenarioEngine eng(*sr.scenario, 5ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        for (std::int64_t ms = 0; ms <= 30 && !eng.over(); ms += 5)
        {
            if (ms <= 5)
            {
                auto snap = std::make_shared<control::Snapshot>();
                snap->time = SimTime{std::chrono::milliseconds(ms)};
                snap->sequence = static_cast<std::uint64_t>(ms / 5 + 1);
                snap->values = {10.0};
                eng.sample(a_idx, snap);
            }
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 5)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eval.reset_count >= 1);
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[1].status == StepStatus::Passed);
        CHECK(eng.run().steps[2].status == StepStatus::Failed);
    }

    // Regression 4: peer_disconnected() followed by sample reconnect without peer_started() MUST restore connection & bump gen.
    {
        const std::string sc_text = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 25
    expect: { Derived.out: { eq: 42 } }
)";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.scenario.has_value());
        NoOpPort port;
        ScriptedEval eval;
        ScenarioEngine eng(*sr.scenario, 5ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        for (std::int64_t ms = 0; ms <= 30 && !eng.over(); ms += 5)
        {
            if (ms == 10)
            {
                eng.peer_disconnected(a_idx, SimTime{10ms});
            }
            else
            {
                auto snap = std::make_shared<control::Snapshot>();
                snap->time = SimTime{std::chrono::milliseconds(ms)};
                snap->sequence = static_cast<std::uint64_t>(ms < 10 ? (ms / 5 + 1) : ((ms - 15) / 5 + 1));
                snap->values = {ms < 10 ? 10.0 : 42.0};
                eng.sample(a_idx, snap);
            }
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 5)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eval.reset_count == 1);
        CHECK(eval.last_seen_gen >= 2);
    }

    // Regression 5: stop: EcuA as the LAST step when reset() fails MUST stay Failed/derived-error
    // and keep step 1 Unfinished (never overwritten to Passed).
    {
        struct ImmediateStopPort final : ScenarioPort
        {
            PeerActionResult peer_action(const ScenarioStep&, bool) override { return PeerActionResult::success(); }
            std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return 1; }
            void settle() override {}
            std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
            std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
        };
        const std::string sc_text = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 5
    expect: { Derived.out: { eq: 10 } }
  - after_ms: 5
    stop: EcuA
)";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.scenario.has_value());
        ImmediateStopPort port;
        ScriptedEval eval;
        eval.fail_on_reset = true;
        ScenarioEngine eng(*sr.scenario, 5ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        for (std::int64_t ms = 0; ms <= 20 && !eng.over(); ms += 5)
        {
            if (ms <= 5)
            {
                auto snap = std::make_shared<control::Snapshot>();
                snap->time = SimTime{std::chrono::milliseconds(ms)};
                snap->sequence = static_cast<std::uint64_t>(ms / 5 + 1);
                snap->values = {10.0};
                eng.sample(a_idx, snap);
            }
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 5)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().code == "derived-error");
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[1].status == StepStatus::Unfinished);
    }
}

void test_derived_invalid_timeline_gaps()
{
    const std::string manifest_text = R"({
      "vehicle_sil_derived": 1,
      "plugins": [
        {
          "id": "pair_monitor",
          "plugin": "pair_diff",
          "participant": "Derived",
          "step_ms": 5,
          "trigger": "Engine.rpm",
          "inputs": ["Engine.rpm", "Dashboard.rpm"],
          "outputs": ["out.delta", "out.extra_only"]
        },
        {
          "id": "dash_only",
          "plugin": "dash_pass",
          "participant": "Derived",
          "step_ms": 5,
          "trigger": "Dashboard.rpm",
          "inputs": ["Dashboard.rpm"],
          "outputs": ["out.dash_healthy"]
        }
      ]
    })";
    const DerivedManifestRead mr = read_derived_manifest(manifest_text, "derived_gaps.json");
    CHECK(mr.findings.empty());
    CHECK(mr.manifest.has_value());

    ScenarioCatalog catalog;
    {
        CatalogParticipant eng;
        eng.name = "Engine";
        eng.step = 5ms;
        eng.variables.push_back(make_real_var("cmd", control::Causality::Input));
        eng.variables.push_back(make_real_var("rpm", control::Causality::Output));
        catalog.push_back(std::move(eng));

        CatalogParticipant dash;
        dash.name = "Dashboard";
        dash.step = 5ms;
        dash.variables.push_back(make_real_var("cmd", control::Causality::Input));
        dash.variables.push_back(make_real_var("rpm", control::Causality::Output));
        catalog.push_back(std::move(dash));

        CatalogParticipant drv;
        drv.name = "Derived";
        drv.step = 5ms;
        drv.variables.push_back(make_real_var("out.delta", control::Causality::Output));
        drv.variables.push_back(make_real_var("out.extra_only", control::Causality::Output));
        drv.variables.push_back(make_real_var("out.dash_healthy", control::Causality::Output));
        catalog.push_back(std::move(drv));
    }
    ScenarioContext ctx;
    ctx.derived_manifest = &*mr.manifest;

    const auto make_peers = [](const Scenario& sc) {
        std::vector<EnginePeer> peers(sc.participants.size());
        for (std::size_t i = 0; i < sc.participants.size(); ++i)
        {
            peers[i].connected = true;
            peers[i].first_step = SimTime{0ns};
            if (sc.participants[i].name == "Derived")
            {
                peers[i].schema = {
                    make_real_var("out.delta", control::Causality::Output),
                    make_real_var("out.extra_only", control::Causality::Output),
                    make_real_var("out.dash_healthy", control::Causality::Output),
                };
            }
            else
            {
                peers[i].schema = {
                    make_real_var("cmd", control::Causality::Input),
                    make_real_var("rpm", control::Causality::Output),
                };
            }
        }
        return peers;
    };
    const auto find_part = [](const Scenario& sc, std::string_view name) -> std::size_t {
        for (std::size_t i = 0; i < sc.participants.size(); ++i)
        {
            if (sc.participants[i].name == name)
            {
                return i;
            }
        }
        return sc.participants.size();
    };
    const auto find_var = [](const Scenario& sc, std::string_view text) -> std::size_t {
        for (std::size_t i = 0; i < sc.variables.size(); ++i)
        {
            if (sc.variables[i].text == text)
            {
                return i;
            }
        }
        return sc.variables.size();
    };
    const auto find_sampled_series = [](const TimelineRecord& rec, std::size_t var_idx) -> const TimelineRecord::Series* {
        for (const TimelineRecord::Series& s : rec.series())
        {
            if (s.sampled && s.variable == var_idx)
            {
                return &s;
            }
        }
        return nullptr;
    };
    const auto make_snap = [](std::int64_t ms, std::uint64_t seq, double rpm) {
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = SimTime{std::chrono::milliseconds(ms)};
        snap->sequence = seq;
        snap->values = {0.0, rpm};
        return snap;
    };

    struct TwoPluginDerivedEval final : DerivedEvaluator
    {
        std::vector<std::string> dnames{"Derived"};
        std::vector<std::string> sparts{"Engine", "Dashboard"};
        std::vector<std::string> svars{"Engine.rpm", "Dashboard.rpm"};

        struct PluginState
        {
            bool has_trig = false;
            std::tuple<std::uint64_t, std::int64_t, std::uint64_t> last_trig{};
            bool need_new_trigger = true;
        };
        PluginState pair_state{};
        PluginState dash_state{};

        const std::vector<std::string>& derived_participant_names() const override { return dnames; }
        const std::vector<std::string>& watched_participants() const override { return sparts; }
        const std::vector<std::string>& watched_variables() const override { return svars; }
        std::vector<std::string> derived_participants_for_source(std::string_view) const override { return dnames; }

        static bool is_healthy(const DerivedInputSample& s)
        {
            return (s.flags & 1u) != 0 && (s.flags & 2u) == 0 && (s.flags & 4u) != 0 && s.value.has_value() &&
                   s.sample_ns.has_value();
        }

        DerivedEvalResult evaluate_impl(const std::vector<DerivedInputSample>& inputs,
                                        std::vector<DerivedOutputValue>& outputs,
                                        std::optional<std::string_view> source_filter)
        {
            outputs.clear();
            const DerivedInputSample& eng = inputs[0];
            const DerivedInputSample& dash = inputs[1];

            // Plugin 1: pair_monitor (depends on Engine & Dashboard, trigger = Engine.rpm)
            if (!source_filter || *source_filter == "Engine" || *source_filter == "Dashboard")
            {
                if (!is_healthy(eng) || !is_healthy(dash))
                {
                    pair_state.need_new_trigger = true;
                    if (is_healthy(eng))
                    {
                        const auto k = std::tuple{eng.gen, *eng.sample_ns, eng.seq};
                        if (!pair_state.has_trig || k >= pair_state.last_trig)
                        {
                            pair_state.has_trig = true;
                            pair_state.last_trig = k;
                        }
                    }
                    outputs.push_back({"Derived", "out.delta", DerivedOutputState::Invalid, std::nullopt});
                    outputs.push_back({"Derived", "out.extra_only", DerivedOutputState::Invalid, std::nullopt});
                }
                else
                {
                    const auto k = std::tuple{eng.gen, *eng.sample_ns, eng.seq};
                    if (!pair_state.has_trig || k > pair_state.last_trig)
                    {
                        pair_state.has_trig = true;
                        pair_state.last_trig = k;
                        pair_state.need_new_trigger = false;
                        const double delta = *eng.value - *dash.value;
                        outputs.push_back({"Derived", "out.delta", DerivedOutputState::NewSample, delta});
                        outputs.push_back({"Derived", "out.extra_only", DerivedOutputState::NewSample, delta});
                    }
                    else
                    {
                        const auto st =
                            pair_state.need_new_trigger ? DerivedOutputState::Invalid : DerivedOutputState::Held;
                        outputs.push_back({"Derived", "out.delta", st, std::nullopt});
                        outputs.push_back({"Derived", "out.extra_only", st, std::nullopt});
                    }
                }
            }

            // Plugin 2: dash_only (depends ONLY on Dashboard, trigger = Dashboard.rpm)
            if (!source_filter || *source_filter == "Dashboard")
            {
                if (!is_healthy(dash))
                {
                    dash_state.need_new_trigger = true;
                    outputs.push_back({"Derived", "out.dash_healthy", DerivedOutputState::Invalid, std::nullopt});
                }
                else
                {
                    const auto k = std::tuple{dash.gen, *dash.sample_ns, dash.seq};
                    if (!dash_state.has_trig || k > dash_state.last_trig)
                    {
                        dash_state.has_trig = true;
                        dash_state.last_trig = k;
                        dash_state.need_new_trigger = false;
                        outputs.push_back({"Derived", "out.dash_healthy", DerivedOutputState::NewSample, *dash.value});
                    }
                    else
                    {
                        const auto st =
                            dash_state.need_new_trigger ? DerivedOutputState::Invalid : DerivedOutputState::Held;
                        outputs.push_back({"Derived", "out.dash_healthy", st, std::nullopt});
                    }
                }
            }
            return {};
        }

        DerivedEvalResult evaluate(std::int64_t, std::int64_t, const std::vector<DerivedInputSample>& inputs,
                                   std::vector<DerivedOutputValue>& outputs) override
        {
            return evaluate_impl(inputs, outputs, std::nullopt);
        }

        DerivedEvalResult evaluate_for_source(std::string_view source_participant, std::int64_t, std::int64_t,
                                              const std::vector<DerivedInputSample>& inputs,
                                              std::vector<DerivedOutputValue>& outputs) override
        {
            return evaluate_impl(inputs, outputs, source_participant);
        }
    };

    struct LifecyclePort final : ScenarioPort
    {
        std::uint64_t next_ticket = 1;
        std::vector<control::OperationResult> results;
        std::function<void(const ScenarioStep&)> on_peer_action;

        PeerActionResult peer_action(const ScenarioStep& step, bool) override
        {
            if (on_peer_action)
            {
                on_peer_action(step);
            }
            return PeerActionResult::success();
        }
        std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at) override
        {
            const std::uint64_t ticket = next_ticket++;
            control::OperationResult res;
            res.seq = ticket;
            res.request.at = at;
            res.request.writes = std::move(writes);
            for (const auto& w : res.request.writes)
            {
                control::TargetResult tr;
                tr.peer = w.peer;
                tr.status = control::TargetStatus::Applied;
                tr.applied_at = at;
                tr.applied_writes = 1;
                res.targets.push_back(std::move(tr));
            }
            results.push_back(std::move(res));
            return ticket;
        }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t ticket) override
        {
            for (const auto& r : results)
            {
                if (r.seq == ticket)
                {
                    return r;
                }
            }
            return std::nullopt;
        }
        std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
    };

    const auto make_ecu_schema = []() {
        return std::vector<control::VariableInfo>{
            make_real_var("cmd", control::Causality::Input),
            make_real_var("rpm", control::Causality::Output),
        };
    };

    // Case 1: Trigger ECU stop & restart + shared derived participant sibling isolation + --record extra-only variable.
    // Engine stops at 15ms (last derived sample at 10ms) and restarts at 30ms (first recovered sample at 35ms).
    // Derived.out.delta & --record Derived.out.extra_only MUST record one closed derived_invalid gap [10ms, 35ms]
    // with same-value recovery (0 -> Invalid -> 0) NOT RLE-collapsed, while healthy sibling Derived.out.dash_healthy
    // on the SAME "Derived" participant MUST have 0 gaps.
    {
        const std::string sc_text = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 10
    expect:
      Derived.out.delta: { eq: 0 }
      Derived.out.dash_healthy: { eq: 100 }
  - at_ms: 15
    stop: Engine
  - after_ms: 15
    start: Engine
  - after_ms: 10
    expect:
      Derived.out.delta: { eq: 0 }
      Derived.out.dash_healthy: { eq: 100 }
)";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.findings.empty());
        CHECK(sr.scenario.has_value());

        const std::vector<RecordedVariable> extras{
            RecordedVariable{"Derived", "out.extra_only", "Derived.out.extra_only", control::ValueType::Real, {}},
        };
        TimelineRecord rec(*sr.scenario, {}, extras);
        LifecyclePort port;
        TwoPluginDerivedEval eval;
        ScenarioEngine eng(*sr.scenario, 5ms, port, {}, &rec);
        eng.set_derived_evaluator(&eval);
        port.on_peer_action = [&](const ScenarioStep& step) {
            if (step.kind == StepKind::Start)
            {
                eng.peer_started(step.ecu, EnginePeer{true, make_ecu_schema(), SimTime{35ms}});
            }
        };
        eng.begin(make_peers(*sr.scenario));

        const std::size_t eng_idx = find_part(*sr.scenario, "Engine");
        const std::size_t dash_idx = find_part(*sr.scenario, "Dashboard");
        std::uint64_t eng_seq = 0;
        std::uint64_t dash_seq = 0;
        for (std::int64_t ms = 0; ms <= 80 && !eng.over(); ms += 5)
        {
            eng.sample(dash_idx, make_snap(ms, ++dash_seq, 100.0));
            if (ms <= 10)
            {
                eng.sample(eng_idx, make_snap(ms, ++eng_seq, 100.0));
            }
            else if (ms >= 35)
            {
                if (ms == 35)
                {
                    eng_seq = 0;
                }
                eng.sample(eng_idx, make_snap(ms, ++eng_seq, 100.0));
            }
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 5)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Passed);

        const std::size_t delta_v = find_var(*sr.scenario, "Derived.out.delta");
        const std::size_t healthy_v = find_var(*sr.scenario, "Derived.out.dash_healthy");
        const std::size_t extra_v = sr.scenario->variables.size();
        const auto* delta_s = find_sampled_series(rec, delta_v);
        const auto* healthy_s = find_sampled_series(rec, healthy_v);
        const auto* extra_s = find_sampled_series(rec, extra_v);
        CHECK(delta_s != nullptr);
        CHECK(healthy_s != nullptr);
        CHECK(extra_s != nullptr);

        // Derived.out.delta: 1 closed derived_invalid gap [10ms, 35ms], same-value recovery NOT RLE-collapsed.
        CHECK_EQ(delta_s->gaps.size(), std::size_t{1});
        CHECK(delta_s->gaps[0].kind == "derived_invalid");
        CHECK(delta_s->gaps[0].after == SimTime{10ms});
        CHECK(delta_s->gaps[0].before == std::optional<SimTime>(SimTime{35ms}));
        CHECK_EQ(delta_s->gaps[0].from_generation, std::uint64_t{1});
        CHECK(delta_s->gaps[0].to_generation == std::optional<std::uint64_t>(1));
        // Samples: [0..10ms (val=0)] and [35..40ms (val=0, repeats=false)] -> 2 distinct runs!
        CHECK_EQ(delta_s->samples.size(), std::size_t{2});
        CHECK(delta_s->samples[0].first == SimTime{0ms});
        CHECK(delta_s->samples[0].last == SimTime{10ms});
        CHECK(delta_s->samples[1].first == SimTime{35ms});
        CHECK(!delta_s->samples[1].repeats);

        // Healthy sibling on shared "Derived" participant: 0 gaps!
        CHECK(healthy_s->gaps.empty());

        // --record extra-only derived variable: identical closed derived_invalid gap + break_hold!
        CHECK_EQ(extra_s->gaps.size(), std::size_t{1});
        CHECK(extra_s->gaps[0].kind == "derived_invalid");
        CHECK(extra_s->gaps[0].after == SimTime{10ms});
        CHECK(extra_s->gaps[0].before == std::optional<SimTime>(SimTime{35ms}));
        CHECK_EQ(extra_s->gaps[0].from_generation, std::uint64_t{1});
        CHECK(extra_s->gaps[0].to_generation == std::optional<std::uint64_t>(1));
        CHECK_EQ(extra_s->samples.size(), std::size_t{2});
        CHECK(extra_s->samples[1].first == SimTime{35ms});
        CHECK(!extra_s->samples[1].repeats);
    }

    // Case 2: Non-trigger dependency (Dashboard) stop & restart with same-value recovery (0 -> Invalid -> 0).
    // Trigger Engine keeps running every 5ms during Dashboard outage (consecutive Invalid ticks must merge into 1 gap).
    {
        const std::string sc_text = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 10
    expect: { Derived.out.delta: { eq: 0 } }
  - at_ms: 15
    stop: Dashboard
  - after_ms: 15
    start: Dashboard
  - after_ms: 10
    expect: { Derived.out.delta: { eq: 0 } }
)";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.scenario.has_value());
        TimelineRecord rec(*sr.scenario);
        LifecyclePort port;
        TwoPluginDerivedEval eval;
        ScenarioEngine eng(*sr.scenario, 5ms, port, {}, &rec);
        eng.set_derived_evaluator(&eval);
        port.on_peer_action = [&](const ScenarioStep& step) {
            if (step.kind == StepKind::Start)
            {
                eng.peer_started(step.ecu, EnginePeer{true, make_ecu_schema(), SimTime{35ms}});
            }
        };
        eng.begin(make_peers(*sr.scenario));

        const std::size_t eng_idx = find_part(*sr.scenario, "Engine");
        const std::size_t dash_idx = find_part(*sr.scenario, "Dashboard");
        std::uint64_t eng_seq = 0;
        std::uint64_t dash_seq = 0;
        for (std::int64_t ms = 0; ms <= 80 && !eng.over(); ms += 5)
        {
            // Trigger Engine runs continuously throughout the Dashboard outage!
            eng.sample(eng_idx, make_snap(ms, ++eng_seq, 250.0));
            if (ms <= 10)
            {
                eng.sample(dash_idx, make_snap(ms, ++dash_seq, 250.0));
            }
            else if (ms >= 35)
            {
                if (ms == 35)
                {
                    dash_seq = 0;
                }
                eng.sample(dash_idx, make_snap(ms, ++dash_seq, 250.0));
            }
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 5)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Passed);

        const auto* delta_s = find_sampled_series(rec, find_var(*sr.scenario, "Derived.out.delta"));
        CHECK(delta_s != nullptr);
        CHECK_EQ(delta_s->gaps.size(), std::size_t{1});
        CHECK(delta_s->gaps[0].kind == "derived_invalid");
        CHECK(delta_s->gaps[0].after == SimTime{10ms});
        CHECK(delta_s->gaps[0].before == std::optional<SimTime>(SimTime{35ms}));
        CHECK_EQ(delta_s->gaps[0].from_generation, std::uint64_t{1});
        CHECK(delta_s->gaps[0].to_generation == std::optional<std::uint64_t>(1));
        CHECK_EQ(delta_s->samples.size(), std::size_t{2});
        CHECK(delta_s->samples[0].last == SimTime{10ms});
        CHECK(delta_s->samples[1].first == SimTime{35ms});
        CHECK(!delta_s->samples[1].repeats);
    }

    // Case 3: Multiple dependencies consecutive stop (stop Engine -> stop Dashboard -> start Engine -> start Dashboard)
    // MUST merge into a single continuous derived_invalid gap.
    {
        const std::string sc_text = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 10
    expect: { Derived.out.delta: { eq: 50 } }
  - at_ms: 15
    stop: Engine
  - after_ms: 10
    stop: Dashboard
  - after_ms: 10
    start: Engine
  - after_ms: 10
    start: Dashboard
  - after_ms: 10
    expect: { Derived.out.delta: { eq: 50 } }
)";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.scenario.has_value());
        TimelineRecord rec(*sr.scenario);
        LifecyclePort port;
        TwoPluginDerivedEval eval;
        ScenarioEngine eng(*sr.scenario, 5ms, port, {}, &rec);
        eng.set_derived_evaluator(&eval);
        port.on_peer_action = [&](const ScenarioStep& step) {
            if (step.kind == StepKind::Start)
            {
                const SimTime first = step.ecu == "Engine" ? SimTime{50ms} : SimTime{65ms};
                eng.peer_started(step.ecu, EnginePeer{true, make_ecu_schema(), first});
            }
        };
        eng.begin(make_peers(*sr.scenario));

        const std::size_t eng_idx = find_part(*sr.scenario, "Engine");
        const std::size_t dash_idx = find_part(*sr.scenario, "Dashboard");
        std::uint64_t eng_seq = 0;
        std::uint64_t dash_seq = 0;
        for (std::int64_t ms = 0; ms <= 90 && !eng.over(); ms += 5)
        {
            if (ms <= 10 || ms >= 50)
            {
                if (ms == 50)
                {
                    eng_seq = 0;
                }
                eng.sample(eng_idx, make_snap(ms, ++eng_seq, 150.0));
            }
            if (ms <= 25 || ms >= 65)
            {
                if (ms == 65)
                {
                    dash_seq = 0;
                }
                eng.sample(dash_idx, make_snap(ms, ++dash_seq, 100.0));
            }
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 5)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Passed);

        const auto* delta_s = find_sampled_series(rec, find_var(*sr.scenario, "Derived.out.delta"));
        CHECK(delta_s != nullptr);
        CHECK_EQ(delta_s->gaps.size(), std::size_t{1});
        CHECK(delta_s->gaps[0].kind == "derived_invalid");
        CHECK(delta_s->gaps[0].after == SimTime{10ms});
        CHECK(delta_s->gaps[0].before == std::optional<SimTime>(SimTime{65ms}));
        CHECK_EQ(delta_s->samples.size(), std::size_t{2});
        CHECK(delta_s->samples[1].first == SimTime{65ms});
        CHECK(!delta_s->samples[1].repeats);
    }

    // Case 4: Initial unobserved (startup Invalid ticks before first valid sample) + Held continuous ticks -> 0 gaps!
    {
        const std::string sc_text = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 25
    expect: { Derived.out.delta: { eq: 20 } }
)";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.scenario.has_value());
        TimelineRecord rec(*sr.scenario);
        NoOpPort port;
        TwoPluginDerivedEval eval;
        ScenarioEngine eng(*sr.scenario, 5ms, port, {}, &rec);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));

        const std::size_t eng_idx = find_part(*sr.scenario, "Engine");
        const std::size_t dash_idx = find_part(*sr.scenario, "Dashboard");
        std::uint64_t eng_seq = 0;
        std::uint64_t dash_seq = 0;
        for (std::int64_t ms = 0; ms <= 30 && !eng.over(); ms += 5)
        {
            // Startup Invalid: Engine emits at 0, 5ms while Dashboard has not emitted yet.
            // At 10ms Dashboard emits -> first valid sample!
            // At 15, 20ms only Dashboard emits (Engine does not emit) -> pair_monitor emits Held!
            // At 25ms Engine emits -> NewSample.
            if (ms == 0 || ms == 5 || ms == 10 || ms == 25)
            {
                eng.sample(eng_idx, make_snap(ms, ++eng_seq, 120.0));
            }
            if (ms >= 10)
            {
                eng.sample(dash_idx, make_snap(ms, ++dash_seq, 100.0));
            }
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 5)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Passed);

        const auto* delta_s = find_sampled_series(rec, find_var(*sr.scenario, "Derived.out.delta"));
        CHECK(delta_s != nullptr);
        CHECK(delta_s->gaps.empty());
        CHECK(delta_s->first_sample == std::optional<SimTime>(SimTime{10ms}));
    }

    // Case 5: Fail-closed expect failure during outage -> fails closed AND preserves trailing open gap
    // (before == null, to_generation == null).
    {
        const std::string sc_text = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 10
    expect: { Derived.out.delta: { eq: 0 } }
  - at_ms: 15
    stop: Dashboard
  - after_ms: 10
    expect: { Derived.out.delta: { eq: 0 } }
)";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.scenario.has_value());
        TimelineRecord rec(*sr.scenario);
        LifecyclePort port;
        TwoPluginDerivedEval eval;
        ScenarioEngine eng(*sr.scenario, 5ms, port, {}, &rec);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));

        const std::size_t eng_idx = find_part(*sr.scenario, "Engine");
        const std::size_t dash_idx = find_part(*sr.scenario, "Dashboard");
        std::uint64_t eng_seq = 0;
        std::uint64_t dash_seq = 0;
        for (std::int64_t ms = 0; ms <= 30 && !eng.over(); ms += 5)
        {
            eng.sample(eng_idx, make_snap(ms, ++eng_seq, 100.0));
            if (ms <= 10)
            {
                eng.sample(dash_idx, make_snap(ms, ++dash_seq, 100.0));
            }
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 5)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[1].status == StepStatus::Passed);
        CHECK(eng.run().steps[2].status == StepStatus::Failed);

        const auto* delta_s = find_sampled_series(rec, find_var(*sr.scenario, "Derived.out.delta"));
        CHECK(delta_s != nullptr);
        CHECK_EQ(delta_s->gaps.size(), std::size_t{1});
        CHECK(delta_s->gaps[0].kind == "derived_invalid");
        CHECK(delta_s->gaps[0].after == SimTime{10ms});
        CHECK(!delta_s->gaps[0].before.has_value());
        CHECK_EQ(delta_s->gaps[0].from_generation, std::uint64_t{1});
        CHECK(!delta_s->gaps[0].to_generation.has_value());
    }

    // Case 6: Interaction with start + after_ms 0 conditional set (observe_started_peer_before_p):
    // Engine stops at 15ms, restarts at 30ms with a pre-boundary sample at 25ms (< 30ms), followed
    // immediately by `after_ms: 0` conditional set on Derived.out.delta.
    // The derived_invalid gap closes monotonically at 25ms while healthy sibling Derived.out.dash_healthy keeps 0 gaps.
    {
        const std::string sc_text = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 10
    expect:
      Derived.out.delta: { eq: 0 }
      Derived.out.dash_healthy: { eq: 100 }
  - at_ms: 15
    stop: Engine
  - after_ms: 15
    start: Engine
  - after_ms: 0
    if: { Derived.out.delta: { eq: 0 } }
    set: { Engine.cmd: 1 }
  - after_ms: 10
    expect:
      Derived.out.delta: { eq: 0 }
      Derived.out.dash_healthy: { eq: 100 }
)";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.findings.empty());
        CHECK(sr.scenario.has_value());
        TimelineRecord rec(*sr.scenario);
        LifecyclePort port;
        TwoPluginDerivedEval eval;
        ScenarioEngine eng(*sr.scenario, 5ms, port, {}, &rec);
        eng.set_derived_evaluator(&eval);
        const std::size_t eng_idx = find_part(*sr.scenario, "Engine");
        const std::size_t dash_idx = find_part(*sr.scenario, "Dashboard");
        std::uint64_t eng_seq = 0;
        std::uint64_t dash_seq = 0;
        port.on_peer_action = [&](const ScenarioStep& step) {
            if (step.kind == StepKind::Start)
            {
                eng.peer_started("Engine", EnginePeer{true, make_ecu_schema(), SimTime{30ms}});
                eng_seq = 0;
                eng.sample(eng_idx, make_snap(30, ++eng_seq, 100.0));
            }
        };
        eng.begin(make_peers(*sr.scenario));

        for (std::int64_t ms = 0; ms <= 80 && !eng.over(); ms += 5)
        {
            eng.sample(dash_idx, make_snap(ms, ++dash_seq, 100.0));
            if (ms <= 10 || ms >= 35)
            {
                eng.sample(eng_idx, make_snap(ms, ++eng_seq, 100.0));
            }
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 5)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Passed);
        CHECK(eng.run().steps[3].status == StepStatus::Passed);
        CHECK(eng.run().steps[3].condition != nullptr);
        CHECK(eng.run().steps[3].condition->matched);

        const auto* delta_s = find_sampled_series(rec, find_var(*sr.scenario, "Derived.out.delta"));
        const auto* healthy_s = find_sampled_series(rec, find_var(*sr.scenario, "Derived.out.dash_healthy"));
        CHECK(delta_s != nullptr);
        CHECK(healthy_s != nullptr);
        CHECK_EQ(delta_s->gaps.size(), std::size_t{1});
        CHECK(delta_s->gaps[0].kind == "derived_invalid");
        CHECK(delta_s->gaps[0].after == SimTime{10ms});
        CHECK(delta_s->gaps[0].before == std::optional<SimTime>(SimTime{30ms}));
        CHECK(healthy_s->gaps.empty());
    }
}

void test_timeline_record_derived_invalidated_edge_cases()
{
    const std::vector<RecordedVariable> rec_vars{
        RecordedVariable{"Derived", "out.a", "Derived.out.a", control::ValueType::Real, {}},
    };

    // 1. Initial unobserved guard, duplicate-open suppression, same-value recovery break_hold,
    //    zero-width close (at == last_sample), and post-close no-op.
    {
        TimelineRecord rec(rec_vars);
        // Before first valid sample -> no-op (no leading gap).
        rec.derived_invalidated(0);
        CHECK(rec.series()[0].gaps.empty());

        rec.sampled(0, SimTime{10ms}, control::Value{0.0});
        // Consecutive invalidations -> single open gap at 10ms.
        rec.derived_invalidated(0);
        rec.derived_invalidated(0);
        CHECK_EQ(rec.series()[0].gaps.size(), std::size_t{1});
        CHECK(rec.series()[0].gaps[0].kind == "derived_invalid");
        CHECK(rec.series()[0].gaps[0].after == SimTime{10ms});
        CHECK(!rec.series()[0].gaps[0].before.has_value());
        CHECK_EQ(rec.series()[0].gaps[0].from_generation, std::uint64_t{1});
        CHECK(!rec.series()[0].gaps[0].to_generation.has_value());

        // Same-value recovery closes the gap with break_hold = true (not RLE-collapsed).
        rec.sampled(0, SimTime{30ms}, control::Value{0.0});
        CHECK_EQ(rec.series()[0].gaps.size(), std::size_t{1});
        CHECK(rec.series()[0].gaps[0].before == std::optional<SimTime>(SimTime{30ms}));
        CHECK(rec.series()[0].gaps[0].to_generation == std::optional<std::uint64_t>(1));
        CHECK_EQ(rec.series()[0].samples.size(), std::size_t{2});
        CHECK(!rec.series()[0].samples[1].repeats);

        // Zero-width recovery at exact same timestamp as last_sample (30ms -> 30ms).
        rec.derived_invalidated(0);
        CHECK_EQ(rec.series()[0].gaps.size(), std::size_t{2});
        rec.sampled(0, SimTime{30ms}, control::Value{0.0});
        CHECK(rec.series()[0].gaps[1].after == SimTime{30ms});
        CHECK(rec.series()[0].gaps[1].before == std::optional<SimTime>(SimTime{30ms}));
        CHECK(rec.series()[0].gaps[1].to_generation == std::optional<std::uint64_t>(1));
        CHECK_EQ(rec.series()[0].samples.size(), std::size_t{3});
        CHECK(!rec.series()[0].samples[2].repeats);

        // Out-of-bounds variable index -> safe no-op.
        rec.derived_invalidated(99);
        rec.close(SimTime{40ms});
        // Post-close invalidation -> no-op.
        rec.derived_invalidated(0);
        CHECK_EQ(rec.series()[0].gaps.size(), std::size_t{2});
    }

    // 2. close(limit) clips before > limit into an open trailing gap and erases gaps with after > limit.
    {
        TimelineRecord rec(rec_vars);
        rec.sampled(0, SimTime{10ms}, control::Value{1.0});
        rec.derived_invalidated(0);
        rec.sampled(0, SimTime{40ms}, control::Value{2.0});
        rec.derived_invalidated(0);
        rec.sampled(0, SimTime{60ms}, control::Value{3.0});
        rec.close(SimTime{25ms});

        CHECK_EQ(rec.series()[0].gaps.size(), std::size_t{1});
        CHECK(rec.series()[0].gaps[0].kind == "derived_invalid");
        CHECK(rec.series()[0].gaps[0].after == SimTime{10ms});
        CHECK(!rec.series()[0].gaps[0].before.has_value());
        CHECK_EQ(rec.series()[0].gaps[0].from_generation, std::uint64_t{1});
        CHECK(!rec.series()[0].gaps[0].to_generation.has_value());
    }

    // 3. Capacity eviction (drop_oldest) prunes evicted closed derived_invalid gaps while keeping active ones.
    {
        TimelineLimits lim{};
        lim.points_per_series = 2;
        lim.points_total = 4;
        TimelineRecord rec(rec_vars, lim);
        rec.sampled(0, SimTime{10ms}, control::Value{1.0});
        rec.derived_invalidated(0);
        rec.sampled(0, SimTime{20ms}, control::Value{2.0}); // gap 0: [10ms, 20ms]
        rec.sampled(0, SimTime{30ms}, control::Value{3.0});
        rec.sampled(0, SimTime{40ms}, control::Value{4.0});
        rec.derived_invalidated(0);
        rec.sampled(0, SimTime{50ms}, control::Value{5.0}); // gap 1: [40ms, 50ms]
        rec.close(SimTime{50ms});

        // Oldest kept sample is 40ms -> gap 0 ([10, 20]) evicted, gap 1 ([40, 50]) preserved.
        CHECK_EQ(rec.series()[0].samples.size(), std::size_t{2});
        CHECK(rec.series()[0].samples.front().first == SimTime{40ms});
        CHECK_EQ(rec.series()[0].gaps.size(), std::size_t{1});
        CHECK(rec.series()[0].gaps[0].kind == "derived_invalid");
        CHECK(rec.series()[0].gaps[0].after == SimTime{40ms});
        CHECK(rec.series()[0].gaps[0].before == std::optional<SimTime>(SimTime{50ms}));
    }
}

void test_derived_invalid_diagnostics()
{
    const std::string manifest_text = R"({
      "vehicle_sil_derived": 1,
      "plugins": [
        {
          "id": "p_diag",
          "plugin": "diag",
          "participant": "Derived",
          "step_ms": 10,
          "trigger": "EcuA.x",
          "inputs": ["EcuA.x"],
          "outputs": ["out.a", "out.b"]
        }
      ]
    })";
    const DerivedManifestRead mr = read_derived_manifest(manifest_text, "derived_diag.json");
    CHECK(mr.manifest.has_value());

    ScenarioCatalog catalog;
    {
        CatalogParticipant a;
        a.name = "EcuA";
        a.step = 10ms;
        a.variables.push_back(make_real_var("x", control::Causality::Output));
        a.variables.push_back(make_real_var("cmd", control::Causality::Input));
        catalog.push_back(std::move(a));

        CatalogParticipant b;
        b.name = "EcuB";
        b.step = 10ms;
        b.variables.push_back(make_real_var("y", control::Causality::Output));
        catalog.push_back(std::move(b));

        CatalogParticipant d;
        d.name = "Derived";
        d.step = 10ms;
        d.variables.push_back(make_real_var("out.a", control::Causality::Output));
        d.variables.push_back(make_real_var("out.b", control::Causality::Output));
        catalog.push_back(std::move(d));
    }
    ScenarioContext ctx;
    ctx.derived_manifest = &*mr.manifest;

    const auto make_peers = [](const Scenario& sc) {
        std::vector<EnginePeer> peers(sc.participants.size());
        for (std::size_t i = 0; i < sc.participants.size(); ++i)
        {
            peers[i].connected = true;
            peers[i].first_step = SimTime{0ns};
            if (sc.participants[i].name == "EcuA")
            {
                peers[i].schema = {make_real_var("x", control::Causality::Output),
                                   make_real_var("cmd", control::Causality::Input)};
            }
            else if (sc.participants[i].name == "EcuB")
            {
                peers[i].schema = {make_real_var("y", control::Causality::Output)};
            }
            else
            {
                peers[i].schema = {make_real_var("out.a", control::Causality::Output),
                                   make_real_var("out.b", control::Causality::Output)};
            }
        }
        return peers;
    };
    const auto find_part = [](const Scenario& sc, std::string_view name) -> std::size_t {
        for (std::size_t i = 0; i < sc.participants.size(); ++i)
        {
            if (sc.participants[i].name == name)
            {
                return i;
            }
        }
        return sc.participants.size();
    };
    const auto find_var = [](const Scenario& sc, std::string_view text) -> std::size_t {
        for (std::size_t i = 0; i < sc.variables.size(); ++i)
        {
            if (sc.variables[i].text == text)
            {
                return i;
            }
        }
        return sc.variables.size();
    };
    const auto find_sampled_series = [](const TimelineRecord& rec, std::size_t var_idx) -> const TimelineRecord::Series* {
        for (const TimelineRecord::Series& s : rec.series())
        {
            if (s.sampled && s.variable == var_idx)
            {
                return &s;
            }
        }
        return nullptr;
    };
    const auto expect_contains = [](const std::string& label, const std::string& msg, std::string_view needle) {
        if (msg.find(needle) == std::string::npos)
        {
            std::cerr << "[diag-check:" << label << "] expected '" << needle << "' in: " << msg << "\n";
        }
        CHECK(msg.find(needle) != std::string::npos);
    };
    const auto expect_not_contains = [](const std::string& label, const std::string& msg, std::string_view needle) {
        if (msg.find(needle) != std::string::npos)
        {
            std::cerr << "[diag-check:" << label << "] unexpected '" << needle << "' in: " << msg << "\n";
        }
        CHECK(msg.find(needle) == std::string::npos);
    };

    struct DiagEval final : DerivedEvaluator
    {
        std::vector<std::string> dnames{"Derived"};
        std::vector<std::string> sparts{"EcuA"};
        std::vector<std::string> svars{"EcuA.x"};
        std::function<DerivedOutputState(std::int64_t, double)> mode_a;
        std::function<DerivedOutputState(std::int64_t, double)> mode_b;

        const std::vector<std::string>& derived_participant_names() const override { return dnames; }
        const std::vector<std::string>& watched_participants() const override { return sparts; }
        const std::vector<std::string>& watched_variables() const override { return svars; }

        DerivedEvalResult evaluate(std::int64_t at_ns,
                                   std::int64_t /*tick_ns*/,
                                   const std::vector<DerivedInputSample>& inputs,
                                   std::vector<DerivedOutputValue>& outputs) override
        {
            outputs.clear();
            const std::int64_t at_ms = at_ns / 1'000'000LL;
            const DerivedInputSample& s = inputs[0];
            const bool healthy = (s.flags & 1u) != 0 && (s.flags & 2u) == 0 && (s.flags & 4u) != 0 && s.value.has_value();
            const double val = healthy ? *s.value : 0.0;
            const DerivedOutputState st_a = healthy && mode_a ? mode_a(at_ms, val)
                                                              : (healthy ? DerivedOutputState::NewSample
                                                                         : DerivedOutputState::Invalid);
            const DerivedOutputState st_b = healthy && mode_b ? mode_b(at_ms, val)
                                                              : (healthy ? DerivedOutputState::NewSample
                                                                         : DerivedOutputState::Invalid);
            outputs.push_back(DerivedOutputValue{
                "Derived", "out.a", st_a, st_a == DerivedOutputState::NewSample ? std::optional<double>(val) : std::nullopt});
            outputs.push_back(DerivedOutputValue{
                "Derived", "out.b", st_b, st_b == DerivedOutputState::NewSample ? std::optional<double>(val) : std::nullopt});
            return {};
        }
    };

    const auto feed_a = [](ScenarioEngine& eng, std::size_t a_idx, std::int64_t ms, std::uint64_t seq, double x) {
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = SimTime{std::chrono::milliseconds(ms)};
        snap->sequence = seq;
        snap->values = {x, 0.0};
        eng.sample(a_idx, snap);
    };
    const auto feed_b = [](ScenarioEngine& eng, std::size_t b_idx, std::int64_t ms, std::uint64_t seq, double y) {
        auto snap = std::make_shared<control::Snapshot>();
        snap->time = SimTime{std::chrono::milliseconds(ms)};
        snap->sequence = seq;
        snap->values = {y};
        eng.sample(b_idx, snap);
    };

    // 1. Point expect on LHS invalid derived variable (all real ECUs remain connected) + Timeline derived_invalid gap.
    {
        const std::string sc_text = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 10
    expect: { Derived.out.a: { eq: 10 } }
  - at_ms: 40
    expect: { Derived.out.a: { eq: 10 } }
)";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.scenario.has_value());
        NoOpPort port;
        TimelineRecord rec(*sr.scenario);
        DiagEval eval;
        eval.mode_a = [](std::int64_t ms, double) {
            return ms >= 30 ? DerivedOutputState::Invalid : DerivedOutputState::NewSample;
        };
        ScenarioEngine eng(*sr.scenario, 10ms, port, {}, &rec);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        for (std::int64_t ms = 0; ms <= 50 && !eng.over(); ms += 10)
        {
            feed_a(eng, a_idx, ms, static_cast<std::uint64_t>(ms / 10 + 1), 10.0);
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[1].status == StepStatus::Failed);
        CHECK(eng.run().steps[1].code == "scenario-failed");
        expect_contains("lhs_point_expect", eng.run().steps[1].message, "derived variable invalid at 40 ms");
        expect_not_contains("lhs_point_expect", eng.run().steps[1].message, "disconnected");

        const auto* sa = find_sampled_series(rec, find_var(*sr.scenario, "Derived.out.a"));
        CHECK(sa != nullptr);
        CHECK_EQ(sa->gaps.size(), std::size_t{1});
        CHECK(sa->gaps[0].kind == "derived_invalid");
        CHECK(sa->gaps[0].after == SimTime{20ms});
    }

    // 2. Re-activation (Invalid -> NewSample -> normal value mismatch, then Invalid again):
    //    derived_invalid_at must reset on NewSample and update cleanly on subsequent Invalid.
    {
        const std::string sc_text = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 20
    expect: { Derived.out.a: { eq: 42 } }
)";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.scenario.has_value());
        NoOpPort port;
        DiagEval eval;
        eval.mode_a = [](std::int64_t ms, double) {
            return ms == 10 ? DerivedOutputState::Invalid : DerivedOutputState::NewSample;
        };
        ScenarioEngine eng(*sr.scenario, 10ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        for (std::int64_t ms = 0; ms <= 30 && !eng.over(); ms += 10)
        {
            feed_a(eng, a_idx, ms, static_cast<std::uint64_t>(ms / 10 + 1), ms == 20 ? 99.0 : 10.0);
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        expect_contains("reactivated", eng.run().steps[0].message, "it was 99 (its sample of 20 ms)");
        expect_not_contains("reactivated", eng.run().steps[0].message, "invalid");
        expect_not_contains("reactivated", eng.run().steps[0].message, "disconnected");
    }

    // 3. RHS derived variable invalid under BOTH as_sent and every_step.
    for (const bool every_step : {false, true})
    {
        const std::string sc_text =
            std::string("vehicle_sil_scenario: 2\n") +
            (every_step ? "samples: every_step\n" : "samples: as_sent\n") +
            "steps:\n"
            "  - at_ms: 20\n"
            "    expect: { EcuB.y: { eq: { variable: Derived.out.a } } }\n";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.scenario.has_value());
        NoOpPort port;
        DiagEval eval;
        eval.mode_a = [](std::int64_t ms, double) {
            return ms >= 20 ? DerivedOutputState::Invalid : DerivedOutputState::NewSample;
        };
        ScenarioEngine eng(*sr.scenario, 10ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        const std::size_t b_idx = find_part(*sr.scenario, "EcuB");
        for (std::int64_t ms = 0; ms <= 30 && !eng.over(); ms += 10)
        {
            const std::uint64_t seq = static_cast<std::uint64_t>(ms / 10 + 1);
            feed_a(eng, a_idx, ms, seq, 10.0);
            feed_b(eng, b_idx, ms, seq, 10.0);
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-failed");
        expect_contains(every_step ? "rhs_every_step" : "rhs_as_sent", eng.run().steps[0].message,
                        "while Derived.out.a was unavailable (derived variable invalid at 20 ms)");
        expect_not_contains(every_step ? "rhs_every_step" : "rhs_as_sent", eng.run().steps[0].message, "disconnected");
    }

    // 4. Mixed LHS invalid derived variable + RHS real ECU disconnect in the same condition:
    //    LHS reports derived invalid while RHS preserves actual participant disconnect wording.
    {
        const std::string sc_text = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 20
    expect: { Derived.out.a: { eq: { variable: EcuB.y } } }
)";
        const ScenarioRead sr = read_scenario(sc_text, catalog, ctx);
        CHECK(sr.scenario.has_value());
        NoOpPort port;
        DiagEval eval;
        eval.mode_a = [](std::int64_t ms, double) {
            return ms >= 20 ? DerivedOutputState::Invalid : DerivedOutputState::NewSample;
        };
        ScenarioEngine eng(*sr.scenario, 10ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        const std::size_t b_idx = find_part(*sr.scenario, "EcuB");
        for (std::int64_t ms = 0; ms <= 30 && !eng.over(); ms += 10)
        {
            const std::uint64_t seq = static_cast<std::uint64_t>(ms / 10 + 1);
            feed_a(eng, a_idx, ms, seq, 10.0);
            if (ms < 20)
            {
                feed_b(eng, b_idx, ms, seq, 10.0);
            }
            else if (ms == 20)
            {
                eng.peer_disconnected(b_idx, SimTime{20ms});
            }
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        expect_contains("mixed_lhs_derived", eng.run().steps[0].message,
                        "it was unavailable (derived variable invalid at 20 ms)");
        expect_contains("mixed_rhs_real", eng.run().steps[0].message,
                        "while EcuB.y was unavailable (participant 'EcuB' disconnected at 20 ms)");
    }

    // 5. hold_for_ms, wait_until timeout, and expect: any: with invalid derived variable.
    {
        const std::string sc_hold = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 10
    expect: { Derived.out.a: { eq: 10 } }
    hold_for_ms: 30
)";
        const ScenarioRead sr = read_scenario(sc_hold, catalog, ctx);
        CHECK(sr.scenario.has_value());
        NoOpPort port;
        DiagEval eval;
        eval.mode_a = [](std::int64_t ms, double) {
            return ms >= 20 ? DerivedOutputState::Invalid : DerivedOutputState::NewSample;
        };
        ScenarioEngine eng(*sr.scenario, 10ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        for (std::int64_t ms = 0; ms <= 40 && !eng.over(); ms += 10)
        {
            feed_a(eng, a_idx, ms, static_cast<std::uint64_t>(ms / 10 + 1), 10.0);
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].at == std::optional<SimTime>(SimTime{20ms}));
        expect_contains("hold_for_ms", eng.run().steps[0].message, "derived variable invalid at 20 ms");
        expect_not_contains("hold_for_ms", eng.run().steps[0].message, "disconnected");
    }
    {
        const std::string sc_wait = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 0
    wait_until: { Derived.out.a: { eq: 99 } }
    timeout_ms: 30
)";
        const ScenarioRead sr = read_scenario(sc_wait, catalog, ctx);
        CHECK(sr.scenario.has_value());
        NoOpPort port;
        DiagEval eval;
        eval.mode_a = [](std::int64_t ms, double) {
            return ms >= 10 ? DerivedOutputState::Invalid : DerivedOutputState::NewSample;
        };
        ScenarioEngine eng(*sr.scenario, 10ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        for (std::int64_t ms = 0; ms <= 40 && !eng.over(); ms += 10)
        {
            feed_a(eng, a_idx, ms, static_cast<std::uint64_t>(ms / 10 + 1), 10.0);
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-timeout");
        expect_contains("wait_until_timeout", eng.run().steps[0].message, "derived variable invalid at 30 ms");
        expect_not_contains("wait_until_timeout", eng.run().steps[0].message, "disconnected");
    }

    // 6. if: conditional step reading an invalid derived variable (both as_sent and every_step).
    for (const bool every_step : {false, true})
    {
        const std::string sc_if =
            std::string("vehicle_sil_scenario: 2\n") +
            (every_step ? "samples: every_step\n" : "samples: as_sent\n") +
            "steps:\n"
            "  - at_ms: 40\n"
            "    if: { Derived.out.a: { ge: 5 } }\n"
            "    set: { EcuA.cmd: 1.0 }\n";
        const ScenarioRead sr = read_scenario(sc_if, catalog, ctx);
        CHECK(sr.scenario.has_value());
        NoOpPort port;
        DiagEval eval;
        eval.mode_a = [](std::int64_t ms, double) {
            return ms >= 20 ? DerivedOutputState::Invalid : DerivedOutputState::NewSample;
        };
        ScenarioEngine eng(*sr.scenario, 10ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        for (std::int64_t ms = 0; ms <= 40 && !eng.over(); ms += 10)
        {
            feed_a(eng, a_idx, ms, static_cast<std::uint64_t>(ms / 10 + 1), 10.0);
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].code == "scenario-failed");
        expect_contains(every_step ? "if_every_step" : "if_as_sent", eng.run().steps[0].message,
                        "derived variable invalid at 20 ms");
        expect_not_contains(every_step ? "if_every_step" : "if_as_sent", eng.run().steps[0].message, "disconnected");
    }

    // 7. Shared derived participant sibling isolation: out.a stays valid while out.b emits Invalid.
    {
        const std::string sc_sib = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 20
    expect: { Derived.out.a: { eq: 10 } }
  - at_ms: 30
    expect: { Derived.out.b: { eq: 10 } }
)";
        const ScenarioRead sr = read_scenario(sc_sib, catalog, ctx);
        CHECK(sr.scenario.has_value());
        NoOpPort port;
        DiagEval eval;
        eval.mode_b = [](std::int64_t ms, double) {
            return ms >= 20 ? DerivedOutputState::Invalid : DerivedOutputState::NewSample;
        };
        ScenarioEngine eng(*sr.scenario, 10ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        for (std::int64_t ms = 0; ms <= 40 && !eng.over(); ms += 10)
        {
            feed_a(eng, a_idx, ms, static_cast<std::uint64_t>(ms / 10 + 1), 10.0);
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        CHECK(eng.run().steps[0].status == StepStatus::Passed);
        CHECK(eng.run().steps[1].status == StepStatus::Failed);
        expect_contains("sibling_invalid", eng.run().steps[1].message, "derived variable invalid at 30 ms");
        expect_not_contains("sibling_invalid", eng.run().steps[1].message, "disconnected");
    }

    // 8. Real ECU disconnect wording remains unchanged.
    {
        const std::string sc_disc = R"(
vehicle_sil_scenario: 2
steps:
  - at_ms: 20
    expect: { EcuB.y: { eq: 10 } }
)";
        const ScenarioRead sr = read_scenario(sc_disc, catalog, ctx);
        CHECK(sr.scenario.has_value());
        NoOpPort port;
        ScenarioEngine eng(*sr.scenario, 10ms, port);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t b_idx = find_part(*sr.scenario, "EcuB");
        feed_b(eng, b_idx, 0, 1, 10.0);
        (void)eng.tick(SimTime{10ms});
        feed_b(eng, b_idx, 10, 2, 10.0);
        (void)eng.tick(SimTime{20ms});
        eng.peer_disconnected(b_idx, SimTime{20ms});
        (void)eng.tick(SimTime{30ms});
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        expect_contains("real_ecu_disconnect", eng.run().steps[0].message, "participant 'EcuB' disconnected at 20 ms");
    }

    // 9. expect beside ramp (since window) with invalid derived variable on LHS and RHS.
    for (const bool rhs_derived : {false, true})
    {
        struct AppliedPort final : ScenarioPort
        {
            std::uint64_t next_ticket = 1;
            std::vector<control::OperationResult> results;
            std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at) override
            {
                const std::uint64_t ticket = next_ticket++;
                control::OperationResult res;
                res.seq = ticket;
                res.request.at = at;
                res.request.writes = std::move(writes);
                for (const auto& w : res.request.writes)
                {
                    control::TargetResult tr;
                    tr.peer = w.peer;
                    tr.status = control::TargetStatus::Applied;
                    tr.applied_at = at;
                    tr.applied_writes = 1;
                    res.targets.push_back(std::move(tr));
                }
                results.push_back(std::move(res));
                return ticket;
            }
            void settle() override {}
            std::optional<control::OperationResult> result(std::uint64_t ticket) override
            {
                for (const auto& r : results)
                {
                    if (r.seq == ticket)
                    {
                        return r;
                    }
                }
                return std::nullopt;
            }
            std::optional<control::OperationResult> wait_done(std::uint64_t t) override { return result(t); }
        };
        const std::string sc_beside =
            std::string("vehicle_sil_scenario: 2\nsteps:\n"
                        "  - at_ms: 20\n"
                        "    ramp: { EcuA.cmd: { from: 0.0, to: 10.0, over_ms: 30 } }\n"
                        "    expect: ") +
            (rhs_derived ? "{ EcuB.y: { eq: { variable: Derived.out.a } } }\n"
                         : "{ Derived.out.a: { eq: 10 } }\n");
        const ScenarioRead sr = read_scenario(sc_beside, catalog, ctx);
        CHECK(sr.scenario.has_value());
        AppliedPort port;
        DiagEval eval;
        eval.mode_a = [](std::int64_t ms, double) {
            return ms >= 30 ? DerivedOutputState::Invalid : DerivedOutputState::NewSample;
        };
        ScenarioEngine eng(*sr.scenario, 10ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        const std::size_t b_idx = find_part(*sr.scenario, "EcuB");
        for (std::int64_t ms = 0; ms <= 60 && !eng.over(); ms += 10)
        {
            const std::uint64_t seq = static_cast<std::uint64_t>(ms / 10 + 1);
            feed_a(eng, a_idx, ms, seq, 10.0);
            feed_b(eng, b_idx, ms, seq, 10.0);
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Failed);
        expect_contains(rhs_derived ? "beside_rhs" : "beside_lhs", eng.run().steps[0].message,
                        "derived variable invalid at 30 ms");
        expect_not_contains(rhs_derived ? "beside_rhs" : "beside_lhs", eng.run().steps[0].message, "disconnected");
        CHECK(eng.run().steps[0].code == "scenario-failed");
    }

    // 10. Single-output (all outputs invalid) derived participant under samples: every_step
    //     for within_ms, wait_until, and expect: any: within_ms (both valid->invalid and 0ms-invalid),
    //     plus prior-missing-sample preservation and unobserved Held staying Incomplete.
    {
        const std::string single_manifest = R"({
          "vehicle_sil_derived": 1,
          "plugins": [
            {
              "id": "p_single",
              "plugin": "single",
              "participant": "Derived",
              "step_ms": 10,
              "trigger": "EcuA.x",
              "inputs": ["EcuA.x"],
              "outputs": ["only"]
            }
          ]
        })";
        const DerivedManifestRead smr = read_derived_manifest(single_manifest, "derived_single.json");
        CHECK(smr.manifest.has_value());

        ScenarioCatalog scat;
        {
            CatalogParticipant a;
            a.name = "EcuA";
            a.step = 10ms;
            a.variables.push_back(make_real_var("x", control::Causality::Output));
            scat.push_back(std::move(a));

            CatalogParticipant b;
            b.name = "EcuB";
            b.step = 10ms;
            b.variables.push_back(make_real_var("y", control::Causality::Output));
            scat.push_back(std::move(b));

            CatalogParticipant d;
            d.name = "Derived";
            d.step = 10ms;
            d.variables.push_back(make_real_var("only", control::Causality::Output));
            scat.push_back(std::move(d));
        }
        ScenarioContext sctx;
        sctx.derived_manifest = &*smr.manifest;

        const auto make_single_peers = [](const Scenario& sc) {
            std::vector<EnginePeer> peers(sc.participants.size());
            for (std::size_t i = 0; i < sc.participants.size(); ++i)
            {
                peers[i].connected = true;
                peers[i].first_step = sc.participants[i].name == "Derived" ? std::nullopt : std::optional<SimTime>(SimTime{0ns});
                if (sc.participants[i].name == "EcuA")
                {
                    peers[i].schema = {make_real_var("x", control::Causality::Output)};
                }
                else if (sc.participants[i].name == "EcuB")
                {
                    peers[i].schema = {make_real_var("y", control::Causality::Output)};
                }
                else
                {
                    peers[i].schema = {make_real_var("only", control::Causality::Output)};
                }
            }
            return peers;
        };

        struct SingleEval final : DerivedEvaluator
        {
            std::vector<std::string> dnames{"Derived"};
            std::vector<std::string> sparts{"EcuA"};
            std::vector<std::string> svars{"EcuA.x"};
            std::function<DerivedOutputState(std::int64_t)> mode;

            const std::vector<std::string>& derived_participant_names() const override { return dnames; }
            const std::vector<std::string>& watched_participants() const override { return sparts; }
            const std::vector<std::string>& watched_variables() const override { return svars; }

            DerivedEvalResult evaluate(std::int64_t at_ns,
                                       std::int64_t /*tick_ns*/,
                                       const std::vector<DerivedInputSample>& inputs,
                                       std::vector<DerivedOutputValue>& outputs) override
            {
                outputs.clear();
                const std::int64_t at_ms = at_ns / 1'000'000LL;
                const DerivedInputSample& s = inputs[0];
                const bool healthy = (s.flags & 1u) != 0 && (s.flags & 2u) == 0 && (s.flags & 4u) != 0 && s.value.has_value();
                const DerivedOutputState st = healthy && mode ? mode(at_ms) : DerivedOutputState::Invalid;
                outputs.push_back(DerivedOutputValue{
                    "Derived", "only", st,
                    st == DerivedOutputState::NewSample ? std::optional<double>(*s.value) : std::nullopt});
                return {};
            }
        };

        const auto feed_sa = [](ScenarioEngine& eng, std::size_t a_idx, std::int64_t ms, std::uint64_t seq, double x) {
            auto snap = std::make_shared<control::Snapshot>();
            snap->time = SimTime{std::chrono::milliseconds(ms)};
            snap->sequence = seq;
            snap->values = {x};
            eng.sample(a_idx, snap);
        };

        struct SingleCase
        {
            const char* label;
            const char* yaml;
            const char* expected_code;
            std::int64_t invalid_from_ms;
        };
        const SingleCase cases[] = {
            {
                "single_within_valid_to_invalid",
                "vehicle_sil_scenario: 2\n"
                "samples: every_step\n"
                "steps:\n"
                "  - at_ms: 10\n"
                "    expect: { Derived.only: { eq: 99 } }\n"
                "    within_ms: 30\n",
                "scenario-failed",
                30,
            },
            {
                "single_within_invalid_from_zero",
                "vehicle_sil_scenario: 2\n"
                "samples: every_step\n"
                "steps:\n"
                "  - at_ms: 10\n"
                "    expect: { Derived.only: { eq: 99 } }\n"
                "    within_ms: 30\n",
                "scenario-failed",
                0,
            },
            {
                "single_wait_until_valid_to_invalid",
                "vehicle_sil_scenario: 2\n"
                "samples: every_step\n"
                "steps:\n"
                "  - at_ms: 10\n"
                "    wait_until: { Derived.only: { eq: 99 } }\n"
                "    timeout_ms: 30\n",
                "scenario-timeout",
                30,
            },
            {
                "single_wait_until_invalid_from_zero",
                "vehicle_sil_scenario: 2\n"
                "samples: every_step\n"
                "steps:\n"
                "  - at_ms: 10\n"
                "    wait_until: { Derived.only: { eq: 99 } }\n"
                "    timeout_ms: 30\n",
                "scenario-timeout",
                0,
            },
            {
                "single_any_within_valid_to_invalid",
                "vehicle_sil_scenario: 2\n"
                "samples: every_step\n"
                "steps:\n"
                "  - at_ms: 10\n"
                "    expect:\n"
                "      any:\n"
                "        - EcuB.y: { ge: 10 }\n"
                "        - Derived.only: { gt: 100 }\n"
                "    within_ms: 30\n",
                "scenario-failed",
                30,
            },
            {
                "single_any_within_invalid_from_zero",
                "vehicle_sil_scenario: 2\n"
                "samples: every_step\n"
                "steps:\n"
                "  - at_ms: 10\n"
                "    expect:\n"
                "      any:\n"
                "        - EcuB.y: { ge: 10 }\n"
                "        - Derived.only: { gt: 100 }\n"
                "    within_ms: 30\n",
                "scenario-failed",
                0,
            },
        };

        for (const SingleCase& tc : cases)
        {
            const ScenarioRead sr = read_scenario(tc.yaml, scat, sctx);
            CHECK(sr.scenario.has_value());
            NoOpPort port;
            SingleEval eval;
            eval.mode = [inv = tc.invalid_from_ms](std::int64_t ms) {
                return ms >= inv ? DerivedOutputState::Invalid : DerivedOutputState::NewSample;
            };
            ScenarioEngine eng(*sr.scenario, 10ms, port);
            eng.set_derived_evaluator(&eval);
            eng.begin(make_single_peers(*sr.scenario));
            const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
            const std::size_t b_idx = find_part(*sr.scenario, "EcuB");
            for (std::int64_t ms = 0; ms <= 50 && !eng.over(); ms += 10)
            {
                const std::uint64_t seq = static_cast<std::uint64_t>(ms / 10 + 1);
                feed_sa(eng, a_idx, ms, seq, 10.0);
                if (b_idx < sr.scenario->participants.size())
                {
                    feed_b(eng, b_idx, ms, seq, ms >= tc.invalid_from_ms ? 20.0 : 5.0);
                }
                (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
            }
            CHECK(eng.over());
            CHECK(eng.run().status == ScenarioStatus::Failed);
            CHECK(eng.run().steps[0].code == tc.expected_code);
            expect_contains(tc.label, eng.run().steps[0].message, "derived variable invalid at 40 ms");
            expect_not_contains(tc.label, eng.run().steps[0].message, "disconnected");
        }

        // Prior missing sample (Held at 20 ms) BEFORE invalidation at 30 ms must stay Incomplete (scenario-missing-sample).
        {
            const std::string sc_prior_miss =
                "vehicle_sil_scenario: 2\n"
                "samples: every_step\n"
                "steps:\n"
                "  - at_ms: 10\n"
                "    expect: { Derived.only: { eq: 99 } }\n"
                "    within_ms: 30\n";
            const ScenarioRead sr = read_scenario(sc_prior_miss, scat, sctx);
            CHECK(sr.scenario.has_value());
            NoOpPort port;
            SingleEval eval;
            eval.mode = [](std::int64_t ms) {
                if (ms == 20)
                {
                    return DerivedOutputState::Held;
                }
                return ms >= 30 ? DerivedOutputState::Invalid : DerivedOutputState::NewSample;
            };
            ScenarioEngine eng(*sr.scenario, 10ms, port);
            eng.set_derived_evaluator(&eval);
            eng.begin(make_single_peers(*sr.scenario));
            const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
            for (std::int64_t ms = 0; ms <= 50 && !eng.over(); ms += 10)
            {
                feed_sa(eng, a_idx, ms, static_cast<std::uint64_t>(ms / 10 + 1), 10.0);
                (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
            }
            CHECK(eng.over());
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().steps[0].code == "scenario-missing-sample");
        }

        // Unobserved Held (never emitted NewSample or Invalid) must stay Incomplete (scenario-first-step-unobserved).
        {
            const std::string sc_held =
                "vehicle_sil_scenario: 2\n"
                "samples: every_step\n"
                "steps:\n"
                "  - at_ms: 10\n"
                "    expect: { Derived.only: { eq: 99 } }\n"
                "    within_ms: 30\n";
            const ScenarioRead sr = read_scenario(sc_held, scat, sctx);
            CHECK(sr.scenario.has_value());
            NoOpPort port;
            SingleEval eval;
            eval.mode = [](std::int64_t) { return DerivedOutputState::Held; };
            ScenarioEngine eng(*sr.scenario, 10ms, port);
            eng.set_derived_evaluator(&eval);
            eng.begin(make_single_peers(*sr.scenario));
            const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
            for (std::int64_t ms = 0; ms <= 50 && !eng.over(); ms += 10)
            {
                feed_sa(eng, a_idx, ms, static_cast<std::uint64_t>(ms / 10 + 1), 10.0);
                (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
            }
            CHECK(eng.over());
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().steps[0].code == "scenario-first-step-unobserved");
        }

        // Re-activation after Invalid followed by a Held (missing sample) before reaching the target
        // must NOT falsely pass in wait_until or expect: any: ... within_ms (must be Incomplete).
        const char* const reactivate_miss_yamls[] = {
            "vehicle_sil_scenario: 2\n"
            "samples: every_step\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    wait_until: { Derived.only: { eq: 99 } }\n"
            "    timeout_ms: 60\n",
            "vehicle_sil_scenario: 2\n"
            "samples: every_step\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    expect:\n"
            "      any:\n"
            "        - EcuB.y: { ge: 50 }\n"
            "        - Derived.only: { eq: 99 }\n"
            "    within_ms: 60\n",
        };
        for (const char* yaml : reactivate_miss_yamls)
        {
            const ScenarioRead sr = read_scenario(yaml, scat, sctx);
            CHECK(sr.scenario.has_value());
            NoOpPort port;
            SingleEval eval;
            // 0, 10, 20 ms: valid (10); 30 ms: Invalid; 40 ms: reactivated valid (10);
            // 50 ms: Held (missed sample!); 60 ms: target value (99).
            eval.mode = [](std::int64_t ms) {
                if (ms == 30)
                {
                    return DerivedOutputState::Invalid;
                }
                if (ms == 50)
                {
                    return DerivedOutputState::Held;
                }
                return DerivedOutputState::NewSample;
            };
            ScenarioEngine eng(*sr.scenario, 10ms, port);
            eng.set_derived_evaluator(&eval);
            eng.begin(make_single_peers(*sr.scenario));
            const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
            const std::size_t b_idx = find_part(*sr.scenario, "EcuB");
            for (std::int64_t ms = 0; ms <= 70 && !eng.over(); ms += 10)
            {
                const std::uint64_t seq = static_cast<std::uint64_t>(ms / 10 + 1);
                feed_sa(eng, a_idx, ms, seq, ms == 60 ? 99.0 : 10.0);
                if (b_idx < sr.scenario->participants.size())
                {
                    feed_b(eng, b_idx, ms, seq, 5.0);
                }
                (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
            }
            CHECK(eng.over());
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().steps[0].code == "scenario-missing-sample");
        }

        // Control: re-activation after Invalid with NO post-reactivation miss passes cleanly.
        {
            const std::string sc_ok =
                "vehicle_sil_scenario: 2\n"
                "samples: every_step\n"
                "steps:\n"
                "  - at_ms: 10\n"
                "    wait_until: { Derived.only: { eq: 99 } }\n"
                "    timeout_ms: 60\n";
            const ScenarioRead sr = read_scenario(sc_ok, scat, sctx);
            CHECK(sr.scenario.has_value());
            NoOpPort port;
            SingleEval eval;
            eval.mode = [](std::int64_t ms) {
                return ms == 30 ? DerivedOutputState::Invalid : DerivedOutputState::NewSample;
            };
            ScenarioEngine eng(*sr.scenario, 10ms, port);
            eng.set_derived_evaluator(&eval);
            eng.begin(make_single_peers(*sr.scenario));
            const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
            for (std::int64_t ms = 0; ms <= 70 && !eng.over(); ms += 10)
            {
                feed_sa(eng, a_idx, ms, static_cast<std::uint64_t>(ms / 10 + 1), ms == 60 ? 99.0 : 10.0);
                (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
            }
            CHECK(eng.over());
            CHECK(eng.run().status == ScenarioStatus::Passed);
        }

        // Double invalidation: valid -> Invalid (30 ms) -> reactivated (40 ms) -> Held miss (50 ms)
        // -> second Invalid (60 ms) must latch the post-reactivation drop as Incomplete (scenario-missing-sample).
        {
            const std::string sc_double_inv =
                "vehicle_sil_scenario: 2\n"
                "samples: every_step\n"
                "steps:\n"
                "  - at_ms: 10\n"
                "    expect: { Derived.only: { eq: 99 } }\n"
                "    within_ms: 60\n";
            const ScenarioRead sr = read_scenario(sc_double_inv, scat, sctx);
            CHECK(sr.scenario.has_value());
            NoOpPort port;
            SingleEval eval;
            eval.mode = [](std::int64_t ms) {
                if (ms == 30 || ms >= 60)
                {
                    return DerivedOutputState::Invalid;
                }
                if (ms == 50)
                {
                    return DerivedOutputState::Held;
                }
                return DerivedOutputState::NewSample;
            };
            ScenarioEngine eng(*sr.scenario, 10ms, port);
            eng.set_derived_evaluator(&eval);
            eng.begin(make_single_peers(*sr.scenario));
            const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
            for (std::int64_t ms = 0; ms <= 80 && !eng.over(); ms += 10)
            {
                feed_sa(eng, a_idx, ms, static_cast<std::uint64_t>(ms / 10 + 1), 10.0);
                (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
            }
            CHECK(eng.over());
            CHECK(eng.run().status == ScenarioStatus::Incomplete);
            CHECK(eng.run().steps[0].code == "scenario-missing-sample");
        }
    }

    // 11. Multi-output derived participant (out.a, out.b) under samples: every_step:
    //     both outputs missing at w.from (10 ms) or mid-window (20 ms) via Held, followed by
    //     out.a = Invalid while out.b = NewSample (so first_ns stays set), MUST stay Incomplete
    //     (scenario-missing-sample) instead of bypassing every_step coverage checks.
    for (const std::int64_t miss_ms : {std::int64_t{10}, std::int64_t{20}})
    {
        const std::string sc_multi =
            "vehicle_sil_scenario: 2\n"
            "samples: every_step\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    expect: { Derived.out.a: { eq: 99 } }\n"
            "    within_ms: 30\n";
        const ScenarioRead sr = read_scenario(sc_multi, catalog, ctx);
        CHECK(sr.scenario.has_value());
        NoOpPort port;
        DiagEval eval;
        eval.mode_a = [miss_ms](std::int64_t ms, double) {
            if (ms == miss_ms)
            {
                return DerivedOutputState::Held;
            }
            return ms >= 30 ? DerivedOutputState::Invalid : DerivedOutputState::NewSample;
        };
        eval.mode_b = [miss_ms](std::int64_t ms, double) {
            return ms == miss_ms ? DerivedOutputState::Held : DerivedOutputState::NewSample;
        };
        ScenarioEngine eng(*sr.scenario, 10ms, port);
        eng.set_derived_evaluator(&eval);
        eng.begin(make_peers(*sr.scenario));
        const std::size_t a_idx = find_part(*sr.scenario, "EcuA");
        for (std::int64_t ms = 0; ms <= 50 && !eng.over(); ms += 10)
        {
            feed_a(eng, a_idx, ms, static_cast<std::uint64_t>(ms / 10 + 1), 10.0);
            (void)eng.tick(SimTime{std::chrono::milliseconds(ms + 10)});
        }
        CHECK(eng.over());
        CHECK(eng.run().status == ScenarioStatus::Incomplete);
        CHECK(eng.run().steps[0].code == "scenario-missing-sample");
    }
}

} // namespace

TEST_CASE(derived_manifest_valid_and_rejections) { test_manifest_valid_and_rejections(); }
TEST_CASE(derived_read_scenario_readonly_and_source_subscription)
{
    test_read_scenario_readonly_and_source_subscription();
}
TEST_CASE(derived_engine_evaluation_and_error_handling) { test_engine_derived_evaluation_and_error_handling(); }
TEST_CASE(derived_engine_lifecycle_regressions) { test_engine_lifecycle_regressions(); }
TEST_CASE(derived_invalid_timeline_gaps) { test_derived_invalid_timeline_gaps(); }
TEST_CASE(timeline_record_derived_invalidated_edge_cases) { test_timeline_record_derived_invalidated_edge_cases(); }
TEST_CASE(derived_invalid_diagnostics) { test_derived_invalid_diagnostics(); }
