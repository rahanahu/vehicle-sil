// SPDX-License-Identifier: MIT
//
// Unit tests for CAN/J1939 scenario assertions:
// - Unified codec loader (Codec YAML + JSON + DBC, J1939 indicator profile, selector, proprietary_a/b, enums, raw CAN)
// - Scenario YAML `codecs:` and `expect_can:` `check` diagnostics (file+line, Q8 conflicts, targets, signal types)
// - ScenarioEngine deterministic CAN/J1939 evaluation & CanEvidence (Acceptance A/B, same-ts bursts, boundaries, TP, Raw)
#include "scenario_test_support.hpp"

#include "vehicle_sil/config/codec_loader.hpp"
#include "vehicle_sil/scenario/scenario_check.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <limits>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::lines;
using namespace vehicle_sil::scenario::test;

namespace {

constexpr const char* kTestCodecYaml = R"(
vehicle_sil_codec: 1
indicators: j1939
messages:
  - name: SpeedResp
    proprietary_b: 0x10
    length: 8
    selector:
      start_bit: 0
      length: 8
      value: 0x01
    signals:
      - name: Speed
        start_bit: 8
        length: 16
        scale: 1
        offset: 0
        unit: rpm
      - name: Mode
        start_bit: 24
        length: 2
        values:
          Off: 0
          On: 1
      - name: Flag
        start_bit: 26
        length: 6
        indicators: none
        values:
          Idle: 0
          Run: 1
          Fault: 2

  - name: TempResp
    proprietary_b: 0x10
    length: 8
    selector:
      start_bit: 0
      length: 8
      value: 0x02
    signals:
      - name: Temp
        start_bit: 8
        length: 8
        scale: 1
        offset: -40
        unit: degC

  - name: LongBamMsg
    pgn: 0xFF20
    length: 20
    signals:
      - name: HighWord
        start_bit: 96
        length: 16
        scale: 0.5
        offset: 0
        unit: kPa

  - name: RawStd11
    can_id: 0x123
    extended: false
    length: 8
    signals:
      - name: Counter
        start_bit: 0
        length: 8
        indicators: none

  - name: RawExt29
    can_id: 0x123
    extended: true
    length: 8
    signals:
      - name: Torque
        start_bit: 0
        length: 16
        signed: true
        scale: 0.1
        offset: 0
        indicators: none
)";

ScenarioContext can_context(std::map<std::string, std::string> files = {})
{
    ScenarioContext ctx;
    ctx.can_networks = {"CAN1", "CAN2"};
    ctx.non_can_networks = {{"Body_LIN", NetworkKind::Lin}, {"Eth0", NetworkKind::Ethernet}};
    if (!files.empty())
    {
        ctx.read_codec = [files = std::move(files)](const std::string& path, std::string& problem)
            -> std::optional<std::string> {
            const auto it = files.find(path);
            if (it == files.end())
            {
                problem = "does not exist";
                return std::nullopt;
            }
            return it->second;
        };
    }
    return ctx;
}

class NullPort final : public ScenarioPort
{
public:
    std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return ++ticket_; }
    void settle() override {}
    std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
    std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }

private:
    std::uint64_t ticket_ = 0;
};

CanObservation make_speed_obs(std::string net, SimTime at, std::uint16_t speed_raw, std::uint8_t sa = 0x10,
                              std::uint8_t mode_bits = 1)
{
    CanObservation obs;
    obs.network = std::move(net);
    obs.kind = can_codec::MatchKind::J1939;
    obs.started_at = at;
    obs.at = at;
    obs.observable_at = at;
    obs.pgn = 0xFF10;
    obs.sa = sa;
    obs.payload = {
        0x01,
        static_cast<std::uint8_t>(speed_raw & 0xFFu),
        static_cast<std::uint8_t>((speed_raw >> 8u) & 0xFFu),
        static_cast<std::uint8_t>((mode_bits & 0x03u) | (1u << 2u)),
        0xFF, 0xFF, 0xFF, 0xFF,
    };
    obs.transfer_status = can_codec::TransferStatus::Complete;
    return obs;
}

CanObservation make_temp_obs(std::string net, SimTime at, std::uint8_t temp_raw, std::uint8_t sa = 0x10)
{
    CanObservation obs;
    obs.network = std::move(net);
    obs.kind = can_codec::MatchKind::J1939;
    obs.started_at = at;
    obs.at = at;
    obs.observable_at = at;
    obs.pgn = 0xFF10;
    obs.sa = sa;
    obs.payload = {0x02, temp_raw, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
    obs.transfer_status = can_codec::TransferStatus::Complete;
    return obs;
}

bool has_finding_code(const std::vector<Finding>& findings, std::string_view code, std::string_view substr = {})
{
    for (const Finding& f : findings)
    {
        if (f.code == code && (substr.empty() || f.message.find(substr) != std::string::npos))
        {
            return true;
        }
    }
    return false;
}

} // namespace

// ============================================================================
// 1. Unified Codec Loader (YAML + JSON + DBC)
// ============================================================================

TEST_CASE(codec_yaml_loader_parses_j1939_profiles_selectors_proprietary_enums_and_raw)
{
    const auto parsed = load_codec_document("codecs/test.yaml", kTestCodecYaml);
    CHECK(parsed.ok());
    CHECK(parsed.document.has_value());
    CHECK_EQ(parsed.document->messages.size(), std::size_t{5});

    // SpeedResp: proprietary_b 0x10 => PGN 0xFF10, selector 0x01, J1939 indicator narrowing.
    const auto& speedMsg = parsed.document->messages[0];
    CHECK(speedMsg.name == "SpeedResp");
    CHECK(speedMsg.kind == can_codec::MatchKind::J1939);
    CHECK_EQ(speedMsg.pgn, 0xFF10u);
    CHECK(speedMsg.selector.has_value());
    CHECK_EQ(speedMsg.selector->value, 0x01u);
    CHECK_EQ(speedMsg.signals.size(), std::size_t{3});

    // 16-bit unsigned with j1939 profile => raw_min=0, raw_max=0xFAFF, 4 special ranges.
    const auto& speedSig = speedMsg.signals[0];
    CHECK(speedSig.name == "Speed");
    CHECK_EQ(speedSig.layout.raw_min, 0u);
    CHECK_EQ(speedSig.layout.raw_max, 0xFAFFu);
    CHECK_EQ(speedSig.special_values.size(), std::size_t{4});

    // 2-bit enum with j1939 profile => error=2, not_available=3.
    const auto& modeSig = speedMsg.signals[1];
    CHECK(modeSig.kind == can_codec::SignalKind::Enum);
    CHECK_EQ(modeSig.special_values.size(), std::size_t{2});
    CHECK_EQ(modeSig.enumerators.size(), std::size_t{2});

    // Raw 11-bit and 29-bit messages.
    CHECK(parsed.document->messages[3].kind == can_codec::MatchKind::Raw);
    CHECK(!parsed.document->messages[3].extended);
    CHECK_EQ(parsed.document->messages[3].can_id, 0x123u);
    CHECK(parsed.document->messages[4].kind == can_codec::MatchKind::Raw);
    CHECK(parsed.document->messages[4].extended);
    CHECK_EQ(parsed.document->messages[4].can_id, 0x123u);
}

TEST_CASE(codec_yaml_loader_supports_proprietary_a_negative_scale_and_raw_bounds)
{
    const std::string yaml = R"(
vehicle_sil_codec: 1
messages:
  - name: PropAMsg
    proprietary_a:
      data_page: 1
    sa: 0x20
    da: 0x30
    length: 8
    signals:
      - name: Inverted
        start_bit: 0
        length: 8
        scale: -0.5
        offset: 100
        min: 50
        max: 90
      - name: NarrowBounds
        start_bit: 8
        length: 8
        min: 10
        max: 200
)";
    const auto parsed = load_codec_document("prop.yml", yaml);
    CHECK(parsed.ok());
    const auto& msg = parsed.document->messages[0];
    CHECK_EQ(msg.pgn, 0x1EF00u);
    CHECK(msg.sa == 0x20u);
    CHECK(msg.da == 0x30u);
    // Inverted: phys = 100 - 0.5*raw; 50 <= phys <= 90 => 20 <= raw <= 100.
    CHECK_EQ(msg.signals[0].layout.raw_min, 20u);
    CHECK_EQ(msg.signals[0].layout.raw_max, 100u);
    CHECK_EQ(msg.signals[1].layout.raw_min, 10u);
    CHECK_EQ(msg.signals[1].layout.raw_max, 200u);
}

TEST_CASE(codec_loader_dispatches_json_dbc_and_rejects_unknown_extension)
{
    const std::string json = R"({
      "schema_version": 1,
      "messages": [{
        "name": "JsonRaw",
        "kind": "raw",
        "can_id": 256,
        "extended": false,
        "length": 8,
        "signals": [{
          "name": "Val",
          "start_bit": 0,
          "length": 8,
          "byte_order": "little",
          "signed": false,
          "kind": "numeric",
          "scale": 1.0,
          "offset": 0.0,
          "raw_min": "0",
          "raw_max": "255"
        }]
      }]
    })";
    const auto jres = load_codec_document("bus.json", json);
    CHECK(jres.ok());
    CHECK_EQ(jres.document->messages.size(), std::size_t{1});

    const std::string dbc =
        "VERSION \"\"\n"
        "BO_ 2364539904 EEC1: 8 Engine\n"
        " SG_ EngineSpeed : 24|16@1+ (0.125,0) [0|8031.875] \"rpm\" Vector__XXX\n"
        "BA_DEF_ \"ProtocolType\" STRING;\n"
        "BA_ \"ProtocolType\" \"J1939\";\n";
    const auto dres = load_codec_document("engine.dbc", dbc, can_codec::DbcMode::Auto);
    CHECK(dres.ok());
    CHECK(dres.document->messages[0].kind == can_codec::MatchKind::J1939);
    CHECK_EQ(dres.document->messages[0].pgn, 0xF004u);

    const auto badExt = load_codec_document("bus.txt", "hello");
    CHECK(!badExt.ok());
    CHECK(badExt.error.find("unsupported codec file extension") != std::string::npos);
}

// ============================================================================
// 2. Scenario YAML `codecs:` & `expect_can:` `check` Diagnostics
// ============================================================================

TEST_CASE(scenario_can_check_valid_scenario_params_and_helpers)
{
    auto ctx = can_context({{"codecs/bus.yaml", kTestCodecYaml}});
    const std::string text = R"(
vehicle_sil_scenario: 2
name: can check
params:
  target_sa: 0x10
  target_rpm: 3469
  win_ms: 50
codecs:
  - network: CAN1
    file: codecs/bus.yaml
steps:
  - at_ms: 10
    within_ms: ${win_ms}
    expect_can:
      network: CAN1
      j1939:
        message: SpeedResp
        sa: ${target_sa}
      match: any
      expect:
        Speed: { near: "${target_rpm}", tolerance: 5 }
        Mode: On
  - after_ms: 0
    within_ms: 20
    expect_can:
      network: CAN1
      raw:
        message: RawStd11
      match: first
      expect:
        Counter: 42
)";
    const ScenarioRead r = read_scenario(text, {}, ctx);
    CHECK(r.findings.empty());
    CHECK(r.scenario.has_value());
    CHECK(r.scenario->codecs != nullptr);
    CHECK(r.scenario->uses_can_assertions());
    CHECK(r.scenario->uses_can_j1939("CAN1"));
    CHECK(r.scenario->uses_can_raw("CAN1"));
    CHECK(!r.scenario->uses_can_j1939("CAN2"));
    CHECK(!r.scenario->uses_can_raw("CAN2"));
    // Does NOT emit scenario-nothing-checked!
    CHECK(!has_finding_code(r.findings, "scenario-nothing-checked"));
}

TEST_CASE(scenario_can_check_diagnostics_for_networks_conflicts_targets_and_signals)
{
    // 1. Unknown and non-CAN networks.
    {
        auto ctx = can_context({{"bus.yaml", kTestCodecYaml}});
        const std::string text = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN9
    file: bus.yaml
  - network: Body_LIN
    file: bus.yaml
steps:
  - within_ms: 10
    expect_can:
      network: Eth0
      raw: { id: 0x100 }
      match: first
)";
        const ScenarioRead r = read_scenario(text, {}, ctx);
        CHECK(!r.scenario.has_value());
        CHECK(has_finding_code(r.findings, "scenario-can-network", "did you mean 'CAN1'"));
        CHECK(has_finding_code(r.findings, "scenario-can-network", "lin network, not a CAN network"));
        CHECK(has_finding_code(r.findings, "scenario-can-network", "ethernet network, not a CAN network"));
    }

    // 2. Q8 conflict across simulation.yaml network_codecs and scenario codecs.
    {
        auto ctx = can_context({{"dup.yaml", kTestCodecYaml}});
        PreloadedNetworkCodec pre;
        pre.network = "CAN1";
        pre.file = "sim_bus.yaml";
        pre.config_file = "simulation.yaml";
        pre.line = 7;
        pre.text = kTestCodecYaml;
        ctx.network_codecs.push_back(pre);

        const std::string text = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: dup.yaml
steps:
  - within_ms: 10
    expect_can:
      network: CAN1
      j1939: { pgn: 0xFF10 }
      match: first
)";
        const ScenarioRead r = read_scenario(text, {}, ctx);
        CHECK(!r.scenario.has_value());
        CHECK(has_finding_code(r.findings, "scenario-codec-conflict", "sim_bus.yaml"));
        CHECK(has_finding_code(r.findings, "scenario-codec-conflict", "dup.yaml"));
        CHECK(has_finding_code(r.findings, "scenario-codec-conflict", "SpeedResp"));
    }

    // 3. Unknown message, ambiguous message, contradictory PGN/ID/extended, DA on PDU2, id>0x7FF w/ extended:false.
    {
        const std::string otherBus = R"(
vehicle_sil_codec: 1
messages:
  - name: SpeedResp
    pgn: 0xFF99
    length: 8
    signals: []
)";
        auto ctx = can_context({{"a.yaml", kTestCodecYaml}, {"b.yaml", otherBus}});
        const std::string text = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: a.yaml
  - network: CAN1
    file: b.yaml
steps:
  - within_ms: 10
    expect_can:
      network: CAN1
      j1939: { message: TempRes }
      match: first
  - within_ms: 10
    expect_can:
      network: CAN1
      j1939: { message: SpeedResp }
      match: first
  - within_ms: 10
    expect_can:
      network: CAN1
      j1939: { message: TempResp, pgn: 0xFF11, da: 0x05 }
      match: first
  - within_ms: 10
    expect_can:
      network: CAN1
      raw: { id: 0x800, extended: false }
      match: first
  - within_ms: 10
    expect_can:
      network: CAN1
      raw: { message: RawStd11, id: 0x124, extended: true }
      match: first
)";
        const ScenarioRead r = read_scenario(text, {}, ctx);
        CHECK(!r.scenario.has_value());
        CHECK(has_finding_code(r.findings, "scenario-can-message", "did you mean 'TempResp'"));
        CHECK(has_finding_code(r.findings, "scenario-can-message", "ambiguous codec message 'SpeedResp'"));
        CHECK(has_finding_code(r.findings, "scenario-can-target", "contradicts codec message 'TempResp'"));
        CHECK(has_finding_code(r.findings, "scenario-can-target", "only valid for PDU1 PGNs"));
        CHECK(has_finding_code(r.findings, "scenario-can-target", "exceeds 11-bit standard CAN range"));
        CHECK(has_finding_code(r.findings, "scenario-can-target", "contradicts codec message 'RawStd11'"));
    }

    // 4. Signal expect errors: expect without message, unknown signal, type mismatch, unknown enum/state/special, near w/o tol.
    {
        auto ctx = can_context({{"bus.yaml", kTestCodecYaml}});
        const std::string text = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: bus.yaml
steps:
  - within_ms: 10
    expect_can:
      network: CAN1
      j1939: { pgn: 0xFF10 }
      match: first
      expect:
        Speed: 100
  - within_ms: 10
    expect_can:
      network: CAN1
      j1939: { message: SpeedResp }
      match: first
      expect:
        Sped: 100
        Speed: "NotANumber"
        Mode: 1
        Flag: UnknownEnum
  - within_ms: 10
    expect_can:
      network: CAN1
      j1939: { message: SpeedResp }
      match: first
      expect:
        Speed: { state: bogus_state }
        Mode: { special: bogus_special }
        Flag: { near: Run, tolerance: 1 }
  - within_ms: 10
    expect_can:
      network: CAN1
      j1939: { message: SpeedResp }
      match: first
      expect:
        Speed: { near: 1000 }
)";
        const ScenarioRead r = read_scenario(text, {}, ctx);
        CHECK(!r.scenario.has_value());
        CHECK(has_finding_code(r.findings, "scenario-can-expect", "requires a codec message name"));
        CHECK(has_finding_code(r.findings, "scenario-can-signal", "did you mean 'Speed'"));
        CHECK(has_finding_code(r.findings, "scenario-can-value", "expects a number"));
        CHECK(has_finding_code(r.findings, "scenario-can-value", "expects an enumerator name"));
        CHECK(has_finding_code(r.findings, "scenario-can-value", "unknown enumerator 'UnknownEnum'"));
        CHECK(has_finding_code(r.findings, "scenario-can-value", "bogus_state"));
        CHECK(has_finding_code(r.findings, "scenario-can-value", "unknown special value 'bogus_special'"));
        CHECK(has_finding_code(r.findings, "scenario-can-value", "'near' cannot be used on enum signal"));
        CHECK(has_finding_code(r.findings, "missing-key", "'near' requires 'tolerance'"));
    }
}

// ============================================================================
// 3. ScenarioEngine Deterministic CAN/J1939 Evaluation & Evidence
// ============================================================================

TEST_CASE(scenario_engine_acceptance_a_and_b_prompt_sequence)
{
    const auto make_scenario = [](const std::string& match_mode) {
        auto ctx = can_context({{"bus.yaml", kTestCodecYaml}});
        const std::string text =
            "vehicle_sil_scenario: 2\n"
            "codecs:\n"
            "  - network: CAN1\n"
            "    file: bus.yaml\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    within_ms: 50\n"
            "    expect_can:\n"
            "      network: CAN1\n"
            "      j1939: { message: SpeedResp, sa: 0x10 }\n"
            "      match: " + match_mode + "\n"
            "      expect:\n"
            "        Speed: { near: 3469, tolerance: 5 }\n";
        const ScenarioRead r = read_scenario(text, {}, ctx);
        CHECK(r.findings.empty());
        return *r.scenario;
    };

    const auto feed_prompt_sequence = [](ScenarioEngine& engine) {
        // Pre-stimulus at 5ms (SpeedResp=3469) -> MUST be ignored (before window [10ms, 60ms]).
        engine.can_observation(make_speed_obs("CAN1", SimTime{} + 5ms, 3469));
        // +10ms (20ms): TempResp (same PGN 0xFF10, different selector 0x02) -> MUST be ignored.
        engine.can_observation(make_temp_obs("CAN1", SimTime{} + 20ms, 100));
        // +20ms (30ms): SpeedResp=1000 (first target).
        engine.can_observation(make_speed_obs("CAN1", SimTime{} + 30ms, 1000));
        // +30ms (40ms): SpeedResp=3469 (second target).
        engine.can_observation(make_speed_obs("CAN1", SimTime{} + 40ms, 3469));
    };

    // Acceptance A (`match: first`): fails immediately on +20ms (30ms) Speed=1000; +30ms (40ms) 3469 does not save it!
    {
        const Scenario s = make_scenario("first");
        NullPort port;
        TimelineRecord rec(s);
        ScenarioEngine engine(s, 10ms, port, {}, &rec);
        engine.begin({});
        feed_prompt_sequence(engine);
        for (int ms = 10; ms <= 80 && !engine.over(); ms += 10)
        {
            engine.tick(SimTime{} + std::chrono::milliseconds(ms));
        }
        CHECK(engine.over());
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[0].status == StepStatus::Failed);
        CHECK(engine.run().steps[0].code == "scenario-failed");
        CHECK(engine.run().steps[0].at == SimTime{} + 30ms);
        CHECK(engine.run().steps[0].can_evidence.has_value());
        CHECK_EQ(engine.run().steps[0].can_evidence->matched_count, 1u);
        CHECK_EQ(engine.run().steps[0].can_evidence->signals.size(), std::size_t{1});
        CHECK(!engine.run().steps[0].can_evidence->signals[0].matched);
        CHECK(engine.run().steps[0].can_evidence->signals[0].actual == "1000 rpm");
        CHECK(rec.recorded_to() == SimTime{} + 30ms);
    }

    // Acceptance B (`match: any`): passes on +30ms (40ms) Speed=3469 with matched_count=2!
    {
        const Scenario s = make_scenario("any");
        NullPort port;
        TimelineRecord rec(s);
        ScenarioEngine engine(s, 10ms, port, {}, &rec);
        engine.begin({});
        feed_prompt_sequence(engine);
        for (int ms = 10; ms <= 80 && !engine.over(); ms += 10)
        {
            engine.tick(SimTime{} + std::chrono::milliseconds(ms));
        }
        CHECK(engine.over());
        CHECK(engine.run().status == ScenarioStatus::Passed);
        CHECK(engine.run().steps[0].status == StepStatus::Passed);
        CHECK(engine.run().steps[0].at == SimTime{} + 40ms);
        CHECK(engine.run().steps[0].can_evidence.has_value());
        CHECK_EQ(engine.run().steps[0].can_evidence->matched_count, 2u);
        CHECK(engine.run().steps[0].can_evidence->signals[0].matched);
        CHECK(engine.run().steps[0].can_evidence->signals[0].actual == "3469 rpm");
        CHECK(rec.recorded_to() == SimTime{} + 40ms);
    }
}

TEST_CASE(scenario_engine_match_any_distinguishes_mismatch_vs_no_target)
{
    auto ctx = can_context({{"bus.yaml", kTestCodecYaml}});
    const std::string text = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: bus.yaml
steps:
  - at_ms: 10
    within_ms: 50
    expect_can:
      network: CAN1
      j1939: { message: SpeedResp, sa: 0x10 }
      match: any
      expect:
        Speed: { near: 3469, tolerance: 5 }
)";
    const Scenario s = *read_scenario(text, {}, ctx).scenario;

    // Case 1: Only Speed=1000 arrived (no +30ms 3469).
    {
        NullPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({});
        engine.can_observation(make_temp_obs("CAN1", SimTime{} + 20ms, 80));
        engine.can_observation(make_speed_obs("CAN1", SimTime{} + 30ms, 1000));
        for (int ms = 10; ms <= 80 && !engine.over(); ms += 10)
        {
            engine.tick(SimTime{} + std::chrono::milliseconds(ms));
        }
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[0].at == SimTime{} + 60ms);
        CHECK(engine.run().steps[0].message.find("matched 1") != std::string::npos);
        CHECK(engine.run().steps[0].message.find("none satisfied expectation") != std::string::npos);
        CHECK(engine.run().steps[0].can_evidence->matched_count == 1u);
    }

    // Case 2: No SpeedResp arrived at all (only TempResp).
    {
        NullPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({});
        engine.can_observation(make_temp_obs("CAN1", SimTime{} + 20ms, 80));
        for (int ms = 10; ms <= 80 && !engine.over(); ms += 10)
        {
            engine.tick(SimTime{} + std::chrono::milliseconds(ms));
        }
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[0].at == SimTime{} + 60ms);
        CHECK(engine.run().steps[0].message.find("no matching") != std::string::npos);
        CHECK(engine.run().steps[0].can_evidence->matched_count == 0u);
    }
}

TEST_CASE(scenario_engine_same_timestamp_burst_never_coalesced)
{
    const auto run_burst = [](const std::string& match_mode) {
        auto ctx = can_context({{"bus.yaml", kTestCodecYaml}});
        const std::string text =
            "vehicle_sil_scenario: 2\n"
            "codecs:\n"
            "  - network: CAN1\n"
            "    file: bus.yaml\n"
            "steps:\n"
            "  - at_ms: 10\n"
            "    within_ms: 50\n"
            "    expect_can:\n"
            "      network: CAN1\n"
            "      j1939: { message: SpeedResp }\n"
            "      match: " + match_mode + "\n"
            "      expect:\n"
            "        Speed: 3469\n";
        const Scenario s = *read_scenario(text, {}, ctx).scenario;
        NullPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({});
        // Same exact timestamp 30ms: 1000 arrives BEFORE 3469!
        engine.can_observation(make_speed_obs("CAN1", SimTime{} + 30ms, 1000));
        engine.can_observation(make_speed_obs("CAN1", SimTime{} + 30ms, 3469));
        for (int ms = 10; ms <= 60 && !engine.over(); ms += 10)
        {
            engine.tick(SimTime{} + std::chrono::milliseconds(ms));
        }
        return engine.run();
    };

    const ScenarioRun firstRun = run_burst("first");
    CHECK(firstRun.status == ScenarioStatus::Failed);
    CHECK(firstRun.steps[0].at == SimTime{} + 30ms);
    CHECK_EQ(firstRun.steps[0].can_evidence->matched_count, 1u);

    const ScenarioRun anyRun = run_burst("any");
    CHECK(anyRun.status == ScenarioStatus::Passed);
    CHECK(anyRun.steps[0].at == SimTime{} + 30ms);
    CHECK_EQ(anyRun.steps[0].can_evidence->matched_count, 2u);
}

TEST_CASE(scenario_engine_inclusive_window_boundaries_from_and_until)
{
    auto ctx = can_context({{"bus.yaml", kTestCodecYaml}});
    const std::string text = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: bus.yaml
steps:
  - at_ms: 10
    within_ms: 20
    expect_can:
      network: CAN1
      j1939: { message: SpeedResp }
      match: first
      expect:
        Speed: 3469
)";
    const Scenario s = *read_scenario(text, {}, ctx).scenario;

    // Exact `from` (10ms) passes (watch opens BEFORE feeding obs at 10ms).
    {
        NullPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({});
        engine.can_observation(make_speed_obs("CAN1", SimTime{} + 10ms, 3469));
        engine.tick(SimTime{} + 10ms);
        engine.tick(SimTime{} + 20ms);
        CHECK(engine.run().status == ScenarioStatus::Passed);
        CHECK(engine.run().steps[0].at == SimTime{} + 10ms);
    }

    // Exact `until` (30ms) passes (obs at 30ms fed BEFORE closing watch at 30ms).
    {
        NullPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({});
        engine.can_observation(make_speed_obs("CAN1", SimTime{} + 30ms, 3469));
        for (int ms = 10; ms <= 40 && !engine.over(); ms += 10)
        {
            engine.tick(SimTime{} + std::chrono::milliseconds(ms));
        }
        CHECK(engine.run().status == ScenarioStatus::Passed);
        CHECK(engine.run().steps[0].at == SimTime{} + 30ms);
    }

    // Exact `until` (30ms) on `stopped_at(30ms)` (final_boundary == true) passes!
    {
        NullPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({});
        engine.can_observation(make_speed_obs("CAN1", SimTime{} + 30ms, 3469));
        engine.tick(SimTime{} + 10ms);
        engine.tick(SimTime{} + 20ms);
        engine.stopped_at(SimTime{} + 30ms);
        CHECK(engine.run().status == ScenarioStatus::Passed);
        CHECK(engine.run().steps[0].at == SimTime{} + 30ms);
    }

    // 1ns before `from` and 1ns after `until` both miss the window.
    {
        NullPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({});
        engine.can_observation(make_speed_obs("CAN1", SimTime{} + 10ms - 1ns, 3469));
        engine.can_observation(make_speed_obs("CAN1", SimTime{} + 30ms + 1ns, 3469));
        for (int ms = 10; ms <= 40 && !engine.over(); ms += 10)
        {
            engine.tick(SimTime{} + std::chrono::milliseconds(ms));
        }
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[0].at == SimTime{} + 30ms);
        CHECK_EQ(engine.run().steps[0].can_evidence->matched_count, 0u);
    }
}

TEST_CASE(scenario_engine_tp_started_before_stimulus_20b_bam_incomplete_and_short_payloads)
{
    auto ctx = can_context({{"bus.yaml", kTestCodecYaml}});

    // 1. 20-byte BAM / RTS-CTS TP started at 5ms (before stimulus 10ms), last DT at 25ms, EOMA ack at 30ms!
    {
        const std::string text = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: bus.yaml
steps:
  - at_ms: 10
    within_ms: 40
    expect_can:
      network: CAN1
      j1939: { message: LongBamMsg, sa: 0x10 }
      match: first
      expect:
        HighWord: { near: 500.5, tolerance: 0.1 }
)";
        const Scenario s = *read_scenario(text, {}, ctx).scenario;
        NullPort port;
        TimelineRecord rec(s);
        ScenarioEngine engine(s, 10ms, port, {}, &rec);
        engine.begin({});

        // Aborted TP transfer at 15ms -> MUST be ignored (never decoded!).
        CanObservation aborted;
        aborted.network = "CAN1";
        aborted.kind = can_codec::MatchKind::J1939;
        aborted.started_at = SimTime{} + 12ms;
        aborted.at = SimTime{} + 15ms;
        aborted.observable_at = SimTime{} + 15ms;
        aborted.pgn = 0xFF20;
        aborted.sa = 0x10;
        aborted.payload.assign(20, 0x00);
        aborted.transfer_status = can_codec::TransferStatus::AbortedBySender;
        engine.can_observation(aborted);

        // Complete 20-byte TP: signal HighWord at start_bit=96 (bytes 12..13), raw=1001 => 500.5 kPa!
        CanObservation tp;
        tp.network = "CAN1";
        tp.kind = can_codec::MatchKind::J1939;
        tp.started_at = SimTime{} + 5ms;
        tp.at = SimTime{} + 25ms;
        tp.ack_at = SimTime{} + 30ms;
        tp.observable_at = SimTime{} + 30ms;
        tp.seq = 101;
        tp.last_seq = 105;
        tp.pgn = 0xFF20;
        tp.sa = 0x10;
        tp.payload.assign(20, 0xFF);
        tp.payload[12] = static_cast<std::uint8_t>(1001u & 0xFFu);
        tp.payload[13] = static_cast<std::uint8_t>((1001u >> 8u) & 0xFFu);
        tp.transfer_status = can_codec::TransferStatus::Complete;
        engine.can_observation(tp);

        for (int ms = 10; ms <= 50 && !engine.over(); ms += 10)
        {
            engine.tick(SimTime{} + std::chrono::milliseconds(ms));
        }
        CHECK(engine.run().status == ScenarioStatus::Passed);
        CHECK(engine.run().steps[0].at == SimTime{} + 30ms);
        const auto& ev = *engine.run().steps[0].can_evidence;
        CHECK(ev.started_at == SimTime{} + 5ms);
        CHECK(ev.at == SimTime{} + 25ms);
        CHECK(ev.ack_at == SimTime{} + 30ms);
        CHECK(ev.observable_at == SimTime{} + 30ms);
        CHECK(ev.seq == 101u);
        CHECK(ev.last_seq == 105u);
        CHECK_EQ(ev.matched_count, 1u);
        CHECK(rec.recorded_to() == SimTime{} + 30ms);
    }

    // 2. Short payload: unreadable selector (0 bytes) is ignored, while readable selector (2 bytes) fails target!
    {
        const std::string text = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: bus.yaml
steps:
  - at_ms: 10
    within_ms: 40
    expect_can:
      network: CAN1
      j1939: { message: SpeedResp }
      match: first
      expect:
        Speed: 100
)";
        const Scenario s = *read_scenario(text, {}, ctx).scenario;
        NullPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({});

        // 0-byte payload: selector unreadable => ignored!
        CanObservation emptySel;
        emptySel.network = "CAN1";
        emptySel.kind = can_codec::MatchKind::J1939;
        emptySel.started_at = emptySel.at = emptySel.observable_at = SimTime{} + 15ms;
        emptySel.pgn = 0xFF10;
        emptySel.sa = 0x10;
        engine.can_observation(emptySel);

        // 2-byte payload starting with selector 0x01: target SpeedResp matched, but payload too short => fails!
        CanObservation shortTarget;
        shortTarget.network = "CAN1";
        shortTarget.kind = can_codec::MatchKind::J1939;
        shortTarget.started_at = shortTarget.at = shortTarget.observable_at = SimTime{} + 25ms;
        shortTarget.pgn = 0xFF10;
        shortTarget.sa = 0x10;
        shortTarget.payload = {0x01, 0x64};
        engine.can_observation(shortTarget);

        for (int ms = 10; ms <= 50 && !engine.over(); ms += 10)
        {
            engine.tick(SimTime{} + std::chrono::milliseconds(ms));
        }
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[0].at == SimTime{} + 25ms);
        CHECK(engine.run().steps[0].message.find("shorter than definition length") != std::string::npos);
        CHECK_EQ(engine.run().steps[0].can_evidence->matched_count, 1u);
    }
}

TEST_CASE(scenario_engine_raw_11bit_29bit_bus_and_sa_isolation_and_special_states)
{
    auto ctx = can_context({{"bus.yaml", kTestCodecYaml}});

    // 1. Raw 11-bit vs 29-bit same ID, RTR ignored, different bus ignored.
    {
        const std::string text = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: bus.yaml
steps:
  - at_ms: 0
    within_ms: 40
    expect_can:
      network: CAN1
      raw: { message: RawExt29 }
      match: first
      expect:
        Torque: { near: -12.5, tolerance: 0.05 }
)";
        const Scenario s = *read_scenario(text, {}, ctx).scenario;
        NullPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({});

        // Wrong bus (CAN2), standard 11-bit with same ID, and RTR frame are all ignored.
        CanObservation wrongBus;
        wrongBus.network = "CAN2";
        wrongBus.kind = can_codec::MatchKind::Raw;
        wrongBus.at = wrongBus.started_at = wrongBus.observable_at = SimTime{} + 5ms;
        wrongBus.can_id = 0x123;
        wrongBus.extended = true;
        wrongBus.payload = {0x00, 0x00, 0, 0, 0, 0, 0, 0};
        engine.can_observation(wrongBus);

        CanObservation std11 = wrongBus;
        std11.network = "CAN1";
        std11.extended = false;
        std11.at = std11.started_at = std11.observable_at = SimTime{} + 10ms;
        engine.can_observation(std11);

        CanObservation rtr = std11;
        rtr.extended = true;
        rtr.rtr = true;
        rtr.at = rtr.started_at = rtr.observable_at = SimTime{} + 15ms;
        engine.can_observation(rtr);

        // Actual 29-bit extended frame: -125 (0xFF83) * 0.1 = -12.5.
        CanObservation ext29;
        ext29.network = "CAN1";
        ext29.kind = can_codec::MatchKind::Raw;
        ext29.at = ext29.started_at = ext29.observable_at = SimTime{} + 20ms;
        ext29.seq = 7;
        ext29.can_id = 0x123;
        ext29.extended = true;
        ext29.payload = {0x83, 0xFF, 0, 0, 0, 0, 0, 0};
        engine.can_observation(ext29);

        for (int ms = 10; ms <= 40 && !engine.over(); ms += 10)
        {
            engine.tick(SimTime{} + std::chrono::milliseconds(ms));
        }
        CHECK(engine.run().status == ScenarioStatus::Passed);
        CHECK(engine.run().steps[0].at == SimTime{} + 20ms);
        CHECK(engine.run().steps[0].can_evidence->seq == 7u);
        CHECK_EQ(engine.run().steps[0].can_evidence->matched_count, 1u);
    }

    // 2. Different SA ignored; J1939 special values & states (`not_available`, `parameter_specific`).
    {
        const std::string text = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: bus.yaml
steps:
  - at_ms: 0
    within_ms: 40
    expect_can:
      network: CAN1
      j1939: { message: SpeedResp, sa: 0x10 }
      match: first
      expect:
        Speed: { special: parameter_specific }
        Mode: { state: not_available }
)";
        const Scenario s = *read_scenario(text, {}, ctx).scenario;
        NullPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({});

        // Wrong SA (0x20) with valid value -> ignored!
        engine.can_observation(make_speed_obs("CAN1", SimTime{} + 5ms, 100, /*sa=*/0x20, /*mode=*/0));
        // Right SA (0x10) with Speed=0xFB00 (parameter_specific) and Mode=3 (not_available)!
        engine.can_observation(make_speed_obs("CAN1", SimTime{} + 15ms, 0xFB00, /*sa=*/0x10, /*mode=*/3));

        for (int ms = 10; ms <= 40 && !engine.over(); ms += 10)
        {
            engine.tick(SimTime{} + std::chrono::milliseconds(ms));
        }
        CHECK(engine.run().status == ScenarioStatus::Passed);
        CHECK(engine.run().steps[0].at == SimTime{} + 15ms);
        CHECK(engine.run().steps[0].can_evidence->signals[0].state == "special");
        CHECK(engine.run().steps[0].can_evidence->signals[1].state == "not_available");
    }

    // 3. `not_available` signal NEVER satisfies `{ ne: 0 }`!
    {
        const std::string text = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: bus.yaml
steps:
  - at_ms: 0
    within_ms: 30
    expect_can:
      network: CAN1
      j1939: { message: SpeedResp }
      match: first
      expect:
        Speed: { ne: 0 }
)";
        const Scenario s = *read_scenario(text, {}, ctx).scenario;
        NullPort port;
        ScenarioEngine engine(s, 10ms, port);
        engine.begin({});
        engine.can_observation(make_speed_obs("CAN1", SimTime{} + 10ms, 0xFFFF)); // not_available
        engine.tick(SimTime{} + 10ms);
        engine.tick(SimTime{} + 20ms);
        CHECK(engine.run().status == ScenarioStatus::Failed);
        CHECK(engine.run().steps[0].at == SimTime{} + 10ms);
    }
}

TEST_CASE(codec_yaml_64bit_ranges_scientific_plus_and_unquoted_float_rejection)
{
    // 1. Full 64-bit unsigned and signed signals (including length 64 and 63, and 64-bit selector) without UB.
    const std::string yaml64 = R"(
vehicle_sil_codec: 1
messages:
  - name: WideUnsigned
    can_id: 0x100
    extended: false
    length: 16
    selector:
      start_bit: 64
      length: 64
      value: 0xFFFFFFFFFFFFFFFF
    signals:
      - name: FullU64
        start_bit: 0
        length: 64
        min: 0
        max: 0xFFFFFFFFFFFFFFFF
        not_available: 0xFFFFFFFFFFFFFFFF
  - name: WideSigned
    can_id: 0x101
    extended: false
    length: 16
    signals:
      - name: FullI64
        start_bit: 0
        length: 64
        signed: true
        min: -9223372036854775808
        max: 9223372036854775807
        not_available: 0x7FFFFFFFFFFFFFFF
      - name: Signed63
        start_bit: 64
        length: 63
        signed: true
        min: -4611686018427387904
        max: 4611686018427387903
)";
    const auto parsed64 = load_codec_document("wide64.yaml", yaml64);
    CHECK(parsed64.ok());
    CHECK_EQ(parsed64.document->messages.size(), std::size_t{2});
    CHECK_EQ(parsed64.document->messages[0].selector->value, 0xFFFFFFFFFFFFFFFFULL);
    // not_available at 0xFFFFFFFFFFFFFFFF narrows valid raw_max to 0xFFFFFFFFFFFFFFFE.
    CHECK_EQ(parsed64.document->messages[0].signals[0].layout.raw_min, 0ULL);
    CHECK_EQ(parsed64.document->messages[0].signals[0].layout.raw_max, 0xFFFFFFFFFFFFFFFEULL);
    CHECK_EQ(parsed64.document->messages[1].signals[0].layout.raw_min,
             static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::min()));
    CHECK_EQ(parsed64.document->messages[1].signals[0].layout.raw_max,
             static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::max() - 1));
    CHECK_EQ(parsed64.document->messages[1].signals[1].layout.raw_min,
             static_cast<std::uint64_t>(-(std::int64_t{1} << 62)));
    CHECK_EQ(parsed64.document->messages[1].signals[1].layout.raw_max,
             static_cast<std::uint64_t>((std::int64_t{1} << 62) - 1));

    // 2. Scientific notation with explicit '+' exponent and leading '+' decimals.
    const std::string yamlSci = R"(
vehicle_sil_codec: 1
messages:
  - name: SciMsg
    can_id: 0x200
    extended: false
    length: 8
    signals:
      - name: Pressure
        start_bit: 0
        length: 16
        scale: 1e+3
        offset: +1.5
        min: +1.5e+4
        max: 2.5E+5
        unit: "1.5"
      - name: Rate
        start_bit: 16
        length: 8
        scale: +2.5e+0
        offset: -1.0e+1
        unit: 1/s
)";
    const auto parsedSci = load_codec_document("sci.yaml", yamlSci);
    CHECK(parsedSci.ok());
    const auto& pSig = parsedSci.document->messages[0].signals[0];
    CHECK(pSig.layout.scale == 1000.0);
    CHECK(pSig.layout.offset == 1.5);
    // (15000 - 1.5) / 1000 = 14.9985 => ceil = 15; (250000 - 1.5) / 1000 = 249.9985 => floor = 249.
    CHECK_EQ(pSig.layout.raw_min, 15u);
    CHECK_EQ(pSig.layout.raw_max, 249u);
    CHECK(pSig.unit == "1.5");
    CHECK(parsedSci.document->messages[0].signals[1].layout.scale == 2.5);
    CHECK(parsedSci.document->messages[0].signals[1].layout.offset == -10.0);
    CHECK(parsedSci.document->messages[0].signals[1].unit == "1/s");

    // Malformed double signs must still be rejected.
    const std::string badPlus = R"(
vehicle_sil_codec: 1
messages:
  - name: BadPlus
    can_id: 0x201
    length: 8
    signals:
      - name: S
        start_bit: 0
        length: 8
        scale: 1e++3
)";
    CHECK(!load_codec_document("bad_plus.yaml", badPlus).ok());

    const std::string badLeadPlus = R"(
vehicle_sil_codec: 1
messages:
  - name: BadLeadPlus
    can_id: 0x202
    length: 8
    signals:
      - name: S
        start_bit: 0
        length: 8
        offset: ++1.5
)";
    CHECK(!load_codec_document("bad_lead_plus.yaml", badLeadPlus).ok());

    // 3. Unquoted floats in string positions (e.g. unit: 1.5, unit: 1e3) are rejected (Minor #13).
    const std::string badUnitFloat = R"(
vehicle_sil_codec: 1
messages:
  - name: BadUnit
    can_id: 0x203
    length: 8
    signals:
      - name: S
        start_bit: 0
        length: 8
        unit: 1.5
)";
    const auto unitRes = load_codec_document("bad_unit.yaml", badUnitFloat);
    CHECK(!unitRes.ok());
    CHECK(unitRes.error.find("expected a string") != std::string::npos);
}

TEST_CASE(scenario_engine_stopped_at_does_not_open_unopened_can_watch_at_boundary)
{
    auto ctx = can_context({{"bus.yaml", kTestCodecYaml}});
    const std::string text = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: bus.yaml
steps:
  - at_ms: 50
    within_ms: 100
    expect_can:
      network: CAN1
      j1939: { message: SpeedResp }
      match: first
      expect:
        Speed: 3469
)";
    const Scenario s = *read_scenario(text, {}, ctx).scenario;
    NullPort port;
    bool stepStartedCallbackFired = false;
    ScenarioEngine engine(s, 10ms, port,
                          [&](const ScenarioStepRun& stepRun) {
                              if (stepRun.status == StepStatus::Running)
                              {
                                  stepStartedCallbackFired = true;
                              }
                          });
    engine.begin({});
    for (int ms = 10; ms <= 40; ms += 10)
    {
        engine.tick(SimTime{} + std::chrono::milliseconds(ms));
    }
    // Even if a CAN frame arrives at exactly stop_at_ms (50ms), an unopened watch starting at 50ms
    // must stay NotRun (matching variable `expect` behavior).
    engine.can_observation(make_speed_obs("CAN1", SimTime{} + 50ms, 3469));
    engine.stopped_at(SimTime{} + 50ms);

    CHECK(!stepStartedCallbackFired);
    CHECK(engine.run().status == ScenarioStatus::Incomplete);
    CHECK(engine.run().steps[0].status == StepStatus::NotRun);

    // Conversely, an already-opened CanWatch with `until == stop_at_ms` DOES observe at `t == p`
    // and passes if a matching observation arrives at `t == p`.
    const std::string openedText = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: bus.yaml
steps:
  - at_ms: 10
    within_ms: 40
    expect_can:
      network: CAN1
      j1939: { message: SpeedResp }
      match: first
      expect:
        Speed: 3469
)";
    const Scenario s2 = *read_scenario(openedText, {}, ctx).scenario;
    ScenarioEngine engine2(s2, 10ms, port);
    engine2.begin({});
    for (int ms = 10; ms <= 40; ms += 10)
    {
        engine2.tick(SimTime{} + std::chrono::milliseconds(ms));
    }
    engine2.can_observation(make_speed_obs("CAN1", SimTime{} + 50ms, 3469));
    engine2.stopped_at(SimTime{} + 50ms);
    CHECK(engine2.run().status == ScenarioStatus::Passed);
    CHECK(engine2.run().steps[0].status == StepStatus::Passed);
    CHECK(engine2.run().steps[0].at == SimTime{} + 50ms);
}

TEST_CASE(scenario_engine_numeric_signal_partial_val_enumerators_ne_unlabeled_value)
{
    const std::string dbc =
        "VERSION \"\"\n"
        "BO_ 256 GearMsg: 8 ECU\n"
        " SG_ Gear : 0|8@1+ (1,0) [0|10] \"\" Vector__XXX\n"
        "VAL_ 256 Gear 0 \"Off\" 1 \"On\" ;\n";
    auto ctx = can_context({{"gear.dbc", dbc}});
    const std::string text = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: gear.dbc
    dbc_mode: raw
steps:
  - at_ms: 0
    within_ms: 40
    expect_can:
      network: CAN1
      raw: { message: GearMsg }
      match: first
      expect:
        Gear: { ne: Off }
)";
    const ScenarioRead read = read_scenario(text, {}, ctx);
    CHECK(read.scenario.has_value());

    const auto make_gear = [](SimTime at, std::uint8_t raw) {
        CanObservation obs;
        obs.network = "CAN1";
        obs.kind = can_codec::MatchKind::Raw;
        obs.at = obs.started_at = obs.observable_at = at;
        obs.can_id = 256;
        obs.extended = false;
        obs.payload = {raw, 0, 0, 0, 0, 0, 0, 0};
        return obs;
    };

    // Unlabeled valid raw value 2 (state == Valid, enum_name == nullopt) must satisfy `ne: Off`.
    {
        NullPort port;
        ScenarioEngine engine(*read.scenario, 10ms, port);
        engine.begin({});
        engine.can_observation(make_gear(SimTime{} + 10ms, 2));
        engine.tick(SimTime{} + 10ms);
        engine.tick(SimTime{} + 20ms);
        CHECK(engine.run().status == ScenarioStatus::Passed);
    }
    // Labeled value 0 ("Off") must fail `ne: Off`.
    {
        NullPort port;
        ScenarioEngine engine(*read.scenario, 10ms, port);
        engine.begin({});
        engine.can_observation(make_gear(SimTime{} + 10ms, 0));
        engine.tick(SimTime{} + 10ms);
        engine.tick(SimTime{} + 20ms);
        CHECK(engine.run().status == ScenarioStatus::Failed);
    }
    // Out-of-range raw value 11 (state == OutOfRange) must NEVER satisfy `ne: Off`.
    {
        NullPort port;
        ScenarioEngine engine(*read.scenario, 10ms, port);
        engine.begin({});
        engine.can_observation(make_gear(SimTime{} + 10ms, 11));
        engine.tick(SimTime{} + 10ms);
        engine.tick(SimTime{} + 20ms);
        CHECK(engine.run().status == ScenarioStatus::Failed);
    }
}

TEST_CASE(scenario_can_cli_param_accepts_yaml_keyword_and_numeric_enum_names_and_codecs_network_rejects_unquoted_scalars)
{
    const std::string switchYaml = R"(
vehicle_sil_codec: 1
messages:
  - name: SwitchMsg
    pgn: 0xFF30
    length: 8
    signals:
      - name: Switch
        start_bit: 0
        length: 8
        values:
          "false": 0
          "true": 1
          "null": 2
          "~": 3
          "0": 4
          "1": 5
          Gear2: 6
)";
    const std::string scenarioText = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: switch.yaml
steps:
  - at_ms: 0
    within_ms: 30
    expect_can:
      network: CAN1
      j1939: { message: SwitchMsg }
      match: first
      expect:
        Switch: "${sw}"
)";
    // CLI --param values "true", "false", "null", "~", "0", "1" must work in string-only enum positions.
    const std::vector<std::pair<std::string, std::uint8_t>> cases = {
        {"false", 0}, {"true", 1}, {"null", 2}, {"~", 3}, {"0", 4}, {"1", 5}, {"Gear2", 6},
    };
    for (const auto& [cliVal, rawByte] : cases)
    {
        auto ctx = can_context({{"switch.yaml", switchYaml}});
        ParamValue pv;
        pv.name = "sw";
        pv.text = cliVal;
        pv.quoted = false;
        pv.from_cli = true;
        pv.source = ParamSource::CommandLine;
        ctx.params.push_back(pv);

        const ScenarioRead r = read_scenario(scenarioText, {}, ctx);
        CHECK(r.scenario.has_value());
        CHECK(r.findings.empty());

        NullPort port;
        ScenarioEngine engine(*r.scenario, 10ms, port);
        engine.begin({});
        CanObservation obs;
        obs.network = "CAN1";
        obs.kind = can_codec::MatchKind::J1939;
        obs.at = obs.started_at = obs.observable_at = SimTime{} + 10ms;
        obs.pgn = 0xFF30;
        obs.sa = 0x10;
        obs.payload = {rawByte, 0, 0, 0, 0, 0, 0, 0};
        obs.transfer_status = can_codec::TransferStatus::Complete;
        engine.can_observation(obs);
        engine.tick(SimTime{} + 10ms);
        engine.tick(SimTime{} + 20ms);
        CHECK(engine.run().status == ScenarioStatus::Passed);
    }

    // Unquoted YAML param `sw: true` (from_cli == false) is still rejected as a non-string.
    {
        auto ctx = can_context({{"switch.yaml", switchYaml}});
        const std::string yamlUnquoted = R"(
vehicle_sil_scenario: 2
params:
  sw: true
codecs:
  - network: CAN1
    file: switch.yaml
steps:
  - at_ms: 0
    within_ms: 30
    expect_can:
      network: CAN1
      j1939: { message: SwitchMsg }
      match: first
      expect:
        Switch: "${sw}"
)";
        const ScenarioRead r = read_scenario(yamlUnquoted, {}, ctx);
        CHECK(!r.scenario.has_value());
        CHECK(has_finding_code(r.findings, "scenario-can-value"));
    }

    // Minor #12: `codecs[].network` rejects unquoted numbers/booleans just like `expect_can.network`.
    {
        auto ctx = can_context({{"switch.yaml", switchYaml}});
        const std::string badNetNum = R"(
vehicle_sil_scenario: 2
codecs:
  - network: 7
    file: switch.yaml
  - network: true
    file: switch.yaml
steps:
  - at_ms: 0
    within_ms: 30
    expect_can:
      network: CAN1
      j1939: { pgn: 0xFF30 }
      match: first
)";
        const ScenarioRead r = read_scenario(badNetNum, {}, ctx);
        CHECK(!r.scenario.has_value());
        CHECK(has_finding_code(r.findings, "value", "codecs[0]: network must be a non-empty CAN network name"));
        CHECK(has_finding_code(r.findings, "value", "codecs[1]: network must be a non-empty CAN network name"));
    }
}

TEST_CASE(inspect_scenario_suppresses_catalog_dependent_can_errors_for_case_and_param_inspection)
{
    const std::string caselessCan = R"(
vehicle_sil_scenario: 2
params:
  target: 1000
codecs:
  - network: CAN1
    file: codecs/bus.yaml
steps:
  - at_ms: 0
    within_ms: 50
    expect_can:
      network: CAN1
      j1939: { message: SpeedResp }
      match: first
      expect:
        Speed: "${target}"
)";
    ScenarioContext emptyCtx;
    const ScenarioInspection ins = inspect_scenario(caselessCan, emptyCtx);
    CHECK(!ins.has_cases);
    CHECK(ins.cases.empty());
    CHECK(ins.findings.empty());
    CHECK(!ins.params_incomplete);
    CHECK(std::find(ins.param_names.begin(), ins.param_names.end(), "target") != ins.param_names.end());

    const std::string multiCaseCan = R"(
vehicle_sil_scenario: 2
cases:
  nominal:
    params: { target: 1000 }
  high:
    params: { target: 3000 }
steps:
  - at_ms: 0
    within_ms: 50
    expect_can:
      network: CAN1
      j1939: { message: SpeedResp }
      match: any
      expect:
        Speed: { near: "${target}", tolerance: 5 }
)";
    const ScenarioInspection multi = inspect_scenario(multiCaseCan, emptyCtx);
    CHECK(multi.has_cases);
    CHECK_EQ(multi.cases.size(), std::size_t{2});
    CHECK(multi.findings.empty());
    CHECK(!multi.params_incomplete);
    CHECK_EQ(multi.case_inspections.size(), std::size_t{2});
    CHECK(!multi.case_inspections[0].has_error);
    CHECK(!multi.case_inspections[1].has_error);
    CHECK(std::find(multi.param_names.begin(), multi.param_names.end(), "target") != multi.param_names.end());
}

TEST_CASE(codec_error_preserves_source_file_line_and_collects_multiple_errors)
{
    // 1. Multi-error codec YAML: errors across multiple signals/messages are all collected with
    // exact 1-based line numbers inside the codec YAML file.
    const std::string multiErrYaml =
        "vehicle_sil_codec: 1\n"            // 1
        "messages:\n"                       // 2
        "  - name: Engine\n"                // 3
        "    pgn: 0xF004\n"                 // 4
        "    length: 8\n"                   // 5
        "    signals:\n"                    // 6
        "      - name: BadScale\n"          // 7
        "        start_bit: 0\n"            // 8
        "        length: 8\n"               // 9
        "        scale: 0\n"                // 10 -> error 1 (line 10)
        "      - name: BadEnum\n"           // 11
        "        start_bit: 8\n"            // 12
        "        length: 8\n"               // 13
        "        unit: rpm\n"               // 14
        "        values: { off: 0, on: 1 }\n" // 15 -> error 2 (line 15)
        "  - name: BadDaMsg\n"              // 16
        "    pgn: 0xFF20\n"                 // 17
        "    da: 0x21\n"                    // 18 -> error 3 (line 18, PDU2 DA with 4-digit hex 0xFF20)
        "    length: 8\n"                   // 19
        "    signals: []\n";                // 20

    const auto parsed = load_codec_document("codecs/multi_err.yaml", multiErrYaml);
    CHECK(!parsed.ok());
    CHECK_EQ(parsed.diagnostics.size(), std::size_t{3});
    CHECK_EQ(parsed.diagnostics[0].line, std::size_t{10});
    CHECK(parsed.diagnostics[0].message.find("must not be 0") != std::string::npos);
    CHECK_EQ(parsed.diagnostics[1].line, std::size_t{15});
    CHECK(parsed.diagnostics[1].message.find("an enumerated signal") != std::string::npos);
    CHECK_EQ(parsed.diagnostics[2].line, std::size_t{18});
    CHECK(parsed.diagnostics[2].message.find("0xFF20") != std::string::npos);
    CHECK(parsed.diagnostics[2].message.find("0x0FF20") == std::string::npos);

    // 2. Network-level preload (`register_preloaded_network_codecs`) sets Finding.file/line to
    // the actual codec file and line (not simulation.yaml), keeping network context in message.
    config::PreloadedNetworkCodec nc;
    nc.network = "CAN1";
    nc.file = "codecs/multi_err.yaml";
    nc.config_file = "simulation.yaml";
    nc.line = 42;
    nc.text = multiErrYaml;
    can_codec::CodecRegistry reg;
    std::vector<config::Finding> netFindings;
    config::register_preloaded_network_codecs(std::span<const config::PreloadedNetworkCodec>(&nc, 1), reg, netFindings);
    CHECK_EQ(netFindings.size(), std::size_t{3});
    for (const auto& f : netFindings)
    {
        CHECK(f.code == "scenario-codec");
        CHECK(f.file == "codecs/multi_err.yaml");
        CHECK(f.network == "CAN1");
        CHECK(f.message.find("network 'CAN1'") != std::string::npos);
    }
    CHECK_EQ(netFindings[0].line, std::size_t{10});
    CHECK_EQ(netFindings[1].line, std::size_t{15});
    CHECK_EQ(netFindings[2].line, std::size_t{18});

    // 3. Scenario-level `codecs:` also sets Finding.file/line to the actual codec file and line
    // (not the scenario file) and preserves referencing network context in message.
    const std::string scenText =
        "vehicle_sil_scenario: 2\n"
        "codecs:\n"
        "  - network: CAN1\n"
        "    file: codecs/multi_err.yaml\n"
        "steps:\n"
        "  - at_ms: 0\n"
        "    within_ms: 50\n"
        "    expect_can:\n"
        "      network: CAN1\n"
        "      j1939: { pgn: 0xF004 }\n"
        "      match: first\n";
    auto ctx = can_context({{"codecs/multi_err.yaml", multiErrYaml}});
    const ScenarioRead scenRead = read_scenario(scenText, {}, ctx);
    std::vector<config::Finding> codecFindings;
    for (const auto& f : scenRead.findings)
    {
        if (f.code == "scenario-codec")
        {
            codecFindings.push_back(f);
        }
    }
    CHECK_EQ(codecFindings.size(), std::size_t{3});
    for (const auto& f : codecFindings)
    {
        CHECK(f.file == "codecs/multi_err.yaml");
        CHECK(f.network == "CAN1");
        CHECK(f.message.find("CAN1") != std::string::npos);
    }
    CHECK_EQ(codecFindings[0].line, std::size_t{10});
    CHECK_EQ(codecFindings[1].line, std::size_t{15});
    CHECK_EQ(codecFindings[2].line, std::size_t{18});
}

TEST_CASE(scenario_can_n03_multiline_sig_valtype_rejected_in_static_and_dynamic_scenarios)
{
    const std::string n03FloatDbc =
        "BO_ 256 M: 8 ECU\n"
        " SG_ V : 0|32@1+ (1,0) [0|0] \"kPa\" ECU\n"
        "SIG_VALTYPE_ 256 V :\n"
        " 1;\n";
    const std::string n03Scenario = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: repro_n03.dbc
steps:
  - at_ms: 0
    within_ms: 40
    expect_can:
      network: CAN1
      raw: { message: M }
      match: first
      expect:
        V: { ge: 100 }
)";

    // Both static (`dynamic == false`) and dynamic (`dynamic == true`) scenarios must reject
    // the multiline float `SIG_VALTYPE_` DBC before execution, preventing the IEEE-754 1.0
    // payload (`00 00 80 3f 00 00 00 00` == uint32 1065353216) from falsely passing `V >= 100`.
    for (const bool isDynamic : {false, true})
    {
        auto ctx = can_context({{"repro_n03.dbc", n03FloatDbc}});
        ctx.dynamic = isDynamic;
        const ScenarioRead r = read_scenario(n03Scenario, {}, ctx);
        CHECK(!r.scenario.has_value());
        bool foundCodecErr = false;
        for (const auto& f : r.findings)
        {
            if (f.code == "scenario-codec")
            {
                foundCodecErr = true;
                CHECK(f.file == "repro_n03.dbc");
                CHECK_EQ(f.line, std::size_t{3});
                CHECK(f.message.find("message 'M'") != std::string::npos);
                CHECK(f.message.find("signal 'V'") != std::string::npos);
                CHECK(f.message.find("SIG_VALTYPE_ 1") != std::string::npos);
            }
        }
        CHECK(foundCodecErr);
    }

    // Control: when `SIG_VALTYPE_` explicitly declares integer type 0 across lines, the same
    // scenario loads cleanly in both static and dynamic modes and evaluates the exact payload.
    const std::string validIntDbc =
        "BO_ 256 M: 8 ECU\n"
        " SG_ V : 0|32@1+ (1,0) [0|0] \"kPa\" ECU\n"
        "SIG_VALTYPE_ 256 V :\n"
        " 0;\n";
    for (const bool isDynamic : {false, true})
    {
        auto ctx = can_context({{"repro_n03.dbc", validIntDbc}});
        ctx.dynamic = isDynamic;
        const ScenarioRead r = read_scenario(n03Scenario, {}, ctx);
        CHECK(r.findings.empty());
        CHECK(r.scenario.has_value());

        NullPort port;
        ScenarioEngine engine(*r.scenario, 10ms, port);
        engine.begin({});
        CanObservation obs;
        obs.network = "CAN1";
        obs.kind = can_codec::MatchKind::Raw;
        obs.at = obs.started_at = obs.observable_at = SimTime{} + 10ms;
        obs.can_id = 256;
        obs.extended = false;
        obs.payload = {0x00, 0x00, 0x80, 0x3F, 0x00, 0x00, 0x00, 0x00};
        engine.can_observation(obs);
        engine.tick(SimTime{} + 10ms);
        engine.tick(SimTime{} + 20ms);
        CHECK(engine.run().status == ScenarioStatus::Passed);
    }
}

TEST_CASE(scenario_can_fractional_10_8ms_raw_and_j1939_single_and_tp_evidence_and_timeline)
{
    auto ctx = can_context({{"bus.yaml", kTestCodecYaml}});
    ScenarioCatalog cat;
    control::VariableInfo lvl;
    lvl.name = "level";
    lvl.type = control::ValueType::Integer;
    lvl.causality = control::Causality::Input;
    cat.push_back(CatalogParticipant{"Body", "", 500us, {lvl}});

    const auto make_snap = [](SimTime t, std::int64_t val, std::uint64_t seq) {
        control::Snapshot snap;
        snap.time = t;
        snap.sequence = seq;
        snap.values = {control::Value{val}};
        return std::make_shared<const control::Snapshot>(std::move(snap));
    };

    // 1. Raw CAN at 10.8 ms, J1939 single-frame at 10.8 ms, and J1939 multi-frame TP
    // (started_at = 10.2 ms, last DT at = 10.5 ms, ack_at = observable_at = 10.8 ms)
    // verified across tick = 0.5 ms, 1 ms, and 10 ms against 10 ms / 10.5 ms / 11 ms samples.
    for (const SimDuration tick : {SimDuration{500us}, SimDuration{1ms}, SimDuration{10ms}})
    {
        // (a) Raw CAN at 10.8 ms (passing + timeline ordering vs 10 ms, 10.5 ms, 11 ms samples).
        {
            const std::string yaml = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: bus.yaml
steps:
  - at_ms: 0
    within_ms: 20
    expect_can:
      network: CAN1
      raw: { message: RawStd11 }
      match: first
      expect:
        Counter: 7
)";
            const Scenario s = *read_scenario(yaml, cat, ctx).scenario;
            TimelineRecord record(s);
            NullPort port;
            ScenarioEngine engine(s, tick, port, {}, &record);
            EnginePeer peer;
            peer.connected = true;
            peer.schema = {lvl};
            engine.begin({peer});

            engine.sample(0, make_snap(SimTime{} + 10ms, 10, 1));
            engine.sample(0, make_snap(SimTime{} + 10500us, 15, 2));
            engine.sample(0, make_snap(SimTime{} + 11ms, 20, 3));

            CanObservation obs;
            obs.network = "CAN1";
            obs.kind = can_codec::MatchKind::Raw;
            obs.started_at = obs.at = obs.observable_at = SimTime{} + 10800us;
            obs.seq = 42;
            obs.can_id = 0x123;
            obs.extended = false;
            obs.payload = {7, 0, 0, 0, 0, 0, 0, 0};
            engine.can_observation(obs);

            bool over = false;
            for (SimTime p{}; p <= SimTime{} + 30ms && !over; p += tick)
            {
                over = engine.tick(p);
            }
            CHECK(over);
            CHECK(engine.run().status == ScenarioStatus::Passed);
            CHECK(engine.run().steps[0].at == std::optional<SimTime>(SimTime{} + 10800us));
            CHECK(engine.run().steps[0].can_evidence.has_value());
            const CanEvidence& ev = *engine.run().steps[0].can_evidence;
            CHECK(ev.at == std::optional<SimTime>(SimTime{} + 10800us));
            CHECK(!ev.started_at.has_value());
            CHECK(ev.observable_at == std::optional<SimTime>(SimTime{} + 10800us));
            CHECK(!ev.ack_at.has_value());
            CHECK(ev.seq == std::optional<std::uint64_t>(42));
            CHECK(record.recorded_to() == std::optional<SimTime>(SimTime{} + 10800us));
        }

        // (b) J1939 single-frame at 10.8 ms (mismatch verifies ms_text == "10.8" and exact CanEvidence).
        {
            const std::string yaml = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: bus.yaml
steps:
  - at_ms: 0
    within_ms: 20
    expect_can:
      network: CAN1
      j1939: { message: SpeedResp }
      match: first
      expect:
        Speed: 3469
)";
            const Scenario s = *read_scenario(yaml, cat, ctx).scenario;
            NullPort port;
            ScenarioEngine engine(s, tick, port);
            engine.begin({});
            engine.can_observation(make_speed_obs("CAN1", SimTime{} + 10800us, 1200));

            bool over = false;
            for (SimTime p{}; p <= SimTime{} + 30ms && !over; p += tick)
            {
                over = engine.tick(p);
            }
            CHECK(over);
            CHECK(engine.run().status == ScenarioStatus::Failed);
            CHECK(engine.run().steps[0].at == std::optional<SimTime>(SimTime{} + 10800us));
            CHECK(engine.run().steps[0].message.find("at 10.8 ms") != std::string::npos);
            CHECK(engine.run().steps[0].can_evidence.has_value());
            CHECK(engine.run().steps[0].can_evidence->at == std::optional<SimTime>(SimTime{} + 10800us));
            CHECK(engine.run().steps[0].can_evidence->observable_at == std::optional<SimTime>(SimTime{} + 10800us));
        }

        // (c) J1939 multi-frame TP: started_at = 10.2 ms, last DT at = 10.5 ms, ack_at = observable_at = 10.8 ms.
        {
            const std::string yaml = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: bus.yaml
steps:
  - at_ms: 10
    expect:
      Body.level: 10
  - at_ms: 10
    within_ms: 20
    expect_can:
      network: CAN1
      j1939: { message: LongBamMsg }
      match: first
      expect:
        HighWord: 200
)";
            const Scenario s = *read_scenario(yaml, cat, ctx).scenario;
            TimelineRecord record(s);
            NullPort port;
            ScenarioEngine engine(s, tick, port, {}, &record);
            EnginePeer peer;
            peer.connected = true;
            peer.schema = {lvl};
            engine.begin({peer});

            engine.sample(0, make_snap(SimTime{} + 10ms, 10, 1));
            engine.sample(0, make_snap(SimTime{} + 10500us, 15, 2));
            engine.sample(0, make_snap(SimTime{} + 11ms, 20, 3));

            CanObservation tp;
            tp.network = "CAN1";
            tp.kind = can_codec::MatchKind::J1939;
            tp.started_at = SimTime{} + 10200us;
            tp.at = SimTime{} + 10500us;
            tp.ack_at = SimTime{} + 10800us;
            tp.observable_at = SimTime{} + 10800us;
            tp.seq = 100;
            tp.last_seq = 104;
            tp.pgn = 0xFF20;
            tp.sa = 0x11;
            tp.da = 0x22;
            tp.payload.assign(20, 0);
            // HighWord at start_bit 96 (bytes 12..13), scale 0.5 -> raw 400 (0x0190) = 200 kPa.
            tp.payload[12] = 0x90;
            tp.payload[13] = 0x01;
            tp.transfer_status = can_codec::TransferStatus::Complete;
            engine.can_observation(tp);

            bool over = false;
            for (SimTime p{}; p <= SimTime{} + 30ms && !over; p += tick)
            {
                over = engine.tick(p);
            }
            CHECK(over);
            CHECK(engine.run().status == ScenarioStatus::Passed);
            CHECK(engine.run().steps[1].at == std::optional<SimTime>(SimTime{} + 10800us));
            CHECK(engine.run().steps[1].can_evidence.has_value());
            const CanEvidence& ev = *engine.run().steps[1].can_evidence;
            CHECK(ev.started_at == std::optional<SimTime>(SimTime{} + 10200us));
            CHECK(ev.at == std::optional<SimTime>(SimTime{} + 10500us));
            CHECK(ev.ack_at == std::optional<SimTime>(SimTime{} + 10800us));
            CHECK(ev.observable_at == std::optional<SimTime>(SimTime{} + 10800us));
            CHECK(ev.seq == std::optional<std::uint64_t>(100));
            CHECK(ev.last_seq == std::optional<std::uint64_t>(104));
            CHECK(record.recorded_to() == std::optional<SimTime>(SimTime{} + 10800us));
            // Body variable series must preserve 10 ms and 10.5 ms samples in order, excluding 11 ms (> 10.8 ms).
            CHECK(record.series()[0].sampled);
            const auto& sampled = record.series()[0].samples;
            CHECK_EQ(sampled.size(), std::size_t{2});
            CHECK(sampled[0].first == SimTime{} + 10ms);
            CHECK(sampled[1].first == SimTime{} + 10500us);
            CHECK(record.series()[0].last_sample == std::optional<SimTime>(SimTime{} + 10500us));
        }
    }
}

TEST_CASE(scenario_can_fractional_10_8ms_match_first_ng_suppresses_11ms_and_12ms_writes)
{
    auto ctx = can_context({{"bus.yaml", kTestCodecYaml}});
    ScenarioCatalog cat;
    control::VariableInfo lvl;
    lvl.name = "level";
    lvl.type = control::ValueType::Integer;
    lvl.causality = control::Causality::Input;
    cat.push_back(CatalogParticipant{"Body", "", 1ms, {lvl}});

    struct CountingPort final : public ScenarioPort
    {
        std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at) override
        {
            const std::uint64_t ticket = ++next_ticket;
            control::OperationResult op;
            op.seq = ticket;
            op.request.writes = writes;
            op.request.at = at;
            const std::int64_t at_ns = to_ns(at);
            const std::int64_t step_ns = SimDuration{1ms}.count();
            const SimTime applied_at{SimDuration{at_ns <= 0 ? 0 : ((at_ns + step_ns - 1) / step_ns) * step_ns}};
            op.targets.push_back(control::TargetResult{"Body", control::TargetStatus::Applied, applied_at, false, "",
                                                       static_cast<std::uint32_t>(writes.size())});
            results[ticket] = std::move(op);
            written_times.push_back(at);
            return ticket;
        }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t ticket) override
        {
            const auto it = results.find(ticket);
            return it == results.end() ? std::nullopt : std::optional<control::OperationResult>(it->second);
        }
        std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
        std::uint64_t next_ticket = 0;
        std::map<std::uint64_t, control::OperationResult> results;
        std::vector<SimTime> written_times;
    };

    const auto make_raw = [](SimTime at, std::uint8_t counter) {
        CanObservation obs;
        obs.network = "CAN1";
        obs.kind = can_codec::MatchKind::Raw;
        obs.started_at = obs.at = obs.observable_at = at;
        obs.can_id = 0x123;
        obs.extended = false;
        obs.payload = {counter, 0, 0, 0, 0, 0, 0, 0};
        return obs;
    };

    const auto run_case = [&](SimDuration tick, std::uint8_t counter) {
        const std::string yaml = R"(
vehicle_sil_scenario: 2
codecs:
  - network: CAN1
    file: bus.yaml
inputs:
  Body.level:
    dither: { triangle: { amplitude: 2, period_ms: 4 } }
steps:
  - at_ms: 0
    set:
      Body.level: 10
  - at_ms: 0
    within_ms: 20
    expect_can:
      network: CAN1
      raw: { message: RawStd11 }
      match: first
      expect:
        Counter: 7
  - after_ms: 0
    set:
      Body.level: 80
)";
        const ScenarioRead parsed = read_scenario(yaml, cat, ctx);
        CHECK(parsed.scenario.has_value());
        const Scenario& s = *parsed.scenario;
        CountingPort port;
        ScenarioEngine engine(s, tick, port);
        EnginePeer peer;
        peer.connected = true;
        peer.schema = {lvl};
        engine.begin({peer});

        bool delivered = false;
        for (SimTime p{}; p <= SimTime{} + 25ms; p += tick)
        {
            if (!delivered && SimTime{} + 10800us < p)
            {
                engine.can_observation(make_raw(SimTime{} + 10800us, counter));
                delivered = true;
            }
            auto req = engine.tick_begin(p);
            if (!req)
            {
                if (engine.over())
                {
                    break;
                }
            }
            else
            {
                if (req->can && !delivered && SimTime{} + 10800us <= p)
                {
                    engine.can_observation(make_raw(SimTime{} + 10800us, counter));
                    delivered = true;
                }
                ScenarioEngine::SettleRequest next;
                if (engine.tick_after_settle(p, &next))
                {
                    break;
                }
                CHECK(!next.needed());
            }
        }
        return std::make_pair(engine.run(), port.written_times);
    };

    const auto has_write_at = [](const std::vector<SimTime>& times, SimTime target) {
        return std::find(times.begin(), times.end(), target) != times.end();
    };

    // Case 1: tick = 0.2 ms -> 10.8 ms match:first NG suppresses 11 ms write (dither & step 2); passing control applies 11 ms write.
    {
        const auto [ng_run, ng_writes] = run_case(200us, 9);
        CHECK(ng_run.status == ScenarioStatus::Failed);
        CHECK(ng_run.steps[1].status == StepStatus::Failed);
        CHECK(ng_run.steps[1].at == std::optional<SimTime>(SimTime{} + 10800us));
        CHECK(ng_run.steps[1].message.find("at 10.8 ms") != std::string::npos);
        CHECK(ng_run.steps[2].status == StepStatus::NotRun);
        CHECK(!ng_run.steps[2].issued);
        CHECK(!has_write_at(ng_writes, SimTime{} + 11ms));

        const auto [ok_run, ok_writes] = run_case(200us, 7);
        CHECK(ok_run.status == ScenarioStatus::Passed);
        CHECK(ok_run.steps[1].status == StepStatus::Passed);
        CHECK(ok_run.steps[1].at == std::optional<SimTime>(SimTime{} + 10800us));
        CHECK(ok_run.steps[1].end == std::optional<SimTime>(SimTime{} + 11200us));
        CHECK(ok_run.steps[2].status == StepStatus::Passed);
        CHECK(ok_run.steps[2].at == std::optional<SimTime>(SimTime{} + 12ms));
        CHECK(has_write_at(ok_writes, SimTime{} + 11ms));
    }

    // Case 2: tick = 1 ms -> 10.8 ms match:first NG suppresses 12 ms write; passing control applies 12 ms write.
    {
        const auto [ng_run, ng_writes] = run_case(1ms, 9);
        CHECK(ng_run.status == ScenarioStatus::Failed);
        CHECK(ng_run.steps[1].status == StepStatus::Failed);
        CHECK(ng_run.steps[1].at == std::optional<SimTime>(SimTime{} + 10800us));
        CHECK(ng_run.steps[2].status == StepStatus::NotRun);
        CHECK(!ng_run.steps[2].issued);
        CHECK(!has_write_at(ng_writes, SimTime{} + 12ms));

        const auto [ok_run, ok_writes] = run_case(1ms, 7);
        CHECK(ok_run.status == ScenarioStatus::Passed);
        CHECK(ok_run.steps[2].status == StepStatus::Passed);
        CHECK(ok_run.steps[2].at == std::optional<SimTime>(SimTime{} + 12ms));
        CHECK(has_write_at(ok_writes, SimTime{} + 12ms));
    }
}
