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

} // namespace

TEST_CASE(derived_manifest_valid_and_rejections) { test_manifest_valid_and_rejections(); }
TEST_CASE(derived_read_scenario_readonly_and_source_subscription)
{
    test_read_scenario_readonly_and_source_subscription();
}
TEST_CASE(derived_engine_evaluation_and_error_handling) { test_engine_derived_evaluation_and_error_handling(); }
TEST_CASE(derived_engine_lifecycle_regressions) { test_engine_lifecycle_regressions(); }
