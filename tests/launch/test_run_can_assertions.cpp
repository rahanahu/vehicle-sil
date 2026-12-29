// SPDX-License-Identifier: MIT
//
// Real-Runner end-to-end integration tests for CAN/J1939 scenario assertions (`expect_can`).
// Exercises the full `vehicle_sil_launch` pipeline (check_file, run_file, test_file) + real SIL Kit
// + real Runner + RunCanRecorder + RunScenarioCanBridge + TransferSniffer + CanLogFileReader.
//
// usage: vehicle_sil_launch_can_assertions_test <can assertions test ECU> <scratch dir> <part>
#include "failure_trace.hpp"
#include "test_timeout_scale.hpp"

#include "vehicle_sil/can_log/can_log.hpp"
#include "vehicle_sil/can_log/j1939_messages.hpp"
#include "vehicle_sil/launch/checked.hpp"
#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/launch/test.hpp"
#include "vehicle_sil/process/paths.hpp"

#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <exception>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
namespace fs = std::filesystem;

void require(bool condition, const std::string& message)
{
    if (!condition)
    {
        throw std::runtime_error(message);
    }
}

bool contains(std::string_view haystack, std::string_view needle) noexcept
{
    return haystack.find(needle) != std::string_view::npos;
}

std::string yaml_quote(const std::string& text)
{
    std::string out = "'";
    for (const char c : text)
    {
        out += c == '\'' ? std::string("''") : std::string(1, c);
    }
    return out + "'";
}

void write_text(const fs::path& path, std::string_view content)
{
    fs::create_directories(path.parent_path());
    std::ofstream out(path, std::ios::binary | std::ios::trunc);
    require(out.good(), "failed to open for writing: " + path.string());
    out.write(content.data(), static_cast<std::streamsize>(content.size()));
    require(out.good(), "failed to write: " + path.string());
}

constexpr const char* kCodecYaml = R"(
vehicle_sil_codec: 1
indicators: j1939
messages:
  - name: SpeedResp
    pgn: 0xEF00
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

  - name: TempResp
    pgn: 0xEF00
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

fs::path setup_workspace(const fs::path& ecu, const fs::path& dir, bool attach_codecs_in_sim = true)
{
    std::error_code ec;
    fs::remove_all(dir, ec);
    fs::create_directories(dir);
    write_text(dir / "codecs" / "bus.yaml", kCodecYaml);

    std::string sim = "vehicle_sil_simulation: 3\nnetworks:\n";
    sim += "  - name: CAN_MAIN\n    kind: can\n";
    if (attach_codecs_in_sim)
    {
        sim += "    codecs:\n      - file: codecs/bus.yaml\n";
    }
    sim += "  - name: CAN_AUX\n    kind: can\n";
    if (attach_codecs_in_sim)
    {
        sim += "    codecs:\n      - file: codecs/bus.yaml\n";
    }
    sim += "participants:\n";
    sim += "  - name: Tester\n";
    sim += "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n";
    write_text(dir / "sim.yaml", sim);
    return dir;
}

launch::RunReport run_scenario(const fs::path& dir, const fs::path& scenario_path, bool record_can = false,
                               const fs::path& timeline_path = {}, std::optional<std::int64_t> stop_at_ms = 500)
{
    launch::RunRequest req;
    req.host.config = process::utf8_from_path(dir / "sim.yaml");
    req.intent.scenario = process::utf8_from_path(scenario_path);
    req.intent.stop_at_ms = stop_at_ms;
    req.intent.record_can = record_can;
    if (!timeline_path.empty())
    {
        req.host.timeline = process::utf8_from_path(timeline_path);
    }
    runner::RunObservers obs;
    obs.write_line = [](std::string_view) {};
    return launch::run_file(req, obs);
}

const scenario::ScenarioStepRun& find_expect_can_step(const launch::RunReport& report, std::size_t occurrence = 0)
{
    require(report.run.has_value() && report.run->scenario.result.has_value(),
            "missing scenario result:\n" + launch::format_run_text(report));
    std::size_t seen = 0;
    for (const auto& step : report.run->scenario.result->steps)
    {
        if (step.kind == scenario::StepKind::ExpectCan)
        {
            if (seen == occurrence)
            {
                return step;
            }
            ++seen;
        }
    }
    throw std::runtime_error("expect_can step #" + std::to_string(occurrence) + " not found:\n" +
                             launch::format_run_text(report));
}

std::string make_speed_scenario(std::string_view name, int mode, std::string_view match_mode, int within_ms = 100)
{
    std::string yaml = "vehicle_sil_scenario: 2\nname: ";
    yaml += name;
    yaml += "\nsteps:\n";
    yaml += "  - at_ms: 0\n";
    yaml += "    set: { Tester.mode: " + std::to_string(mode) + " }\n";
    yaml += "  - at_ms: 50\n";
    yaml += "    set: { Tester.trigger: 1 }\n";
    yaml += "  - expect_can:\n";
    yaml += "      network: CAN_MAIN\n";
    yaml += "      match: ";
    yaml += match_mode;
    yaml += "\n";
    yaml += "      j1939:\n";
    yaml += "        message: SpeedResp\n";
    yaml += "        pgn: 0xEF00\n";
    yaml += "        sa: 0x10\n";
    yaml += "        da: 0x20\n";
    yaml += "      expect:\n";
    yaml += "        Speed: 3469\n";
    yaml += "    within_ms: " + std::to_string(within_ms) + "\n";
    return yaml;
}

// -------------------------------------------------------------------------------------------------
// Part 1: Acceptance A & B via check_file + test_file + deadline failure differentiation
// -------------------------------------------------------------------------------------------------
void part_acceptance_ab_and_test_file(const fs::path& ecu, const fs::path& root)
{
    const fs::path dir = setup_workspace(ecu, root / "acceptance_ab");
    const fs::path scen_a = dir / "scenarios" / "a_first.yaml";
    const fs::path scen_b = dir / "scenarios" / "b_any.yaml";
    const fs::path scen_bad = dir / "scenarios" / "bad_signal.yaml";
    write_text(scen_a, make_speed_scenario("Acceptance A (first)", 1, "first", 100));
    write_text(scen_b, make_speed_scenario("Acceptance B (any)", 1, "any", 100));
    write_text(scen_bad, R"(
vehicle_sil_scenario: 2
name: invalid signal
steps:
  - at_ms: 50
    expect_can:
      network: CAN_MAIN
      match: first
      j1939: { message: SpeedResp, sa: 0x10, da: 0x20 }
      expect: { NoSuchSignal: 1 }
    within_ms: 100
)");

    // 1a. check_file succeeds on valid scenario and fails on unknown signal before running anything.
    {
        launch::RunRequest req;
        req.host.config = process::utf8_from_path(dir / "sim.yaml");
        req.intent.scenario = process::utf8_from_path(scen_a);
        const launch::Checked ok = launch::check_file(req);
        require(launch::check_exit_code(ok) == 0, "check_file failed on valid scenario:\n" + launch::format_text(ok));
        require(ok.scenario.has_value() && ok.scenario->scenario.has_value() &&
                    ok.scenario->scenario->uses_can_assertions(),
                "expected checked scenario to report uses_can_assertions()");

        req.intent.scenario = process::utf8_from_path(scen_bad);
        const launch::Checked bad = launch::check_file(req);
        require(launch::check_exit_code(bad) == 1, "check_file should fail on unknown CAN signal");
        require(contains(launch::format_text(bad), "scenario-can-signal"),
                "expected scenario-can-signal finding:\n" + launch::format_text(bad));

        // N03 static scenario false-pass prevention: multiline float SIG_VALTYPE_ DBC rejected before run.
        write_text(dir / "scenarios" / "repro_n03.dbc",
                   "BO_ 256 M: 8 ECU\n"
                   " SG_ V : 0|32@1+ (1,0) [0|0] \"kPa\" ECU\n"
                   "SIG_VALTYPE_ 256 V :\n"
                   " 1;\n");
        const fs::path scen_n03 = dir / "scenarios" / "n03_float_dbc.yaml";
        write_text(scen_n03, R"(
vehicle_sil_scenario: 2
name: N03 static float DBC rejection
codecs:
  - network: CAN_AUX
    file: repro_n03.dbc
steps:
  - at_ms: 0
    within_ms: 50
    expect_can:
      network: CAN_AUX
      match: first
      raw: { message: M }
      expect:
        V: { ge: 100 }
)");
        req.intent.scenario = process::utf8_from_path(scen_n03);
        const launch::Checked bad_n03 = launch::check_file(req);
        require(launch::check_exit_code(bad_n03) == 1, "check_file must reject multiline float SIG_VALTYPE_ DBC");
        const std::string n03_text = launch::format_text(bad_n03);
        require(contains(n03_text, "scenario-codec") && contains(n03_text, "repro_n03.dbc") &&
                    contains(n03_text, "SIG_VALTYPE_ 1"),
                "expected scenario-codec finding citing repro_n03.dbc and SIG_VALTYPE_ 1:\n" + n03_text);
    }

    // 1b. test_file runs Acceptance A and Acceptance B together (same send schedule, independent runs):
    //     A FAILS at +20 ms (70 ms, Speed=1000 rpm; later 3469 rpm does not rescue it),
    //     B PASSES at +30 ms (80 ms, Speed=3469 rpm) and is NOT aborted by A's failure!
    {
        launch::TestOptions opts;
        opts.request.host.config = process::utf8_from_path(dir / "sim.yaml");
        opts.request.intent.stop_at_ms = 500;
        opts.scenarios = {
            launch::TestScenario{process::utf8_from_path(scen_a)},
            launch::TestScenario{process::utf8_from_path(scen_b)},
        };
        opts.observers.write_line = [](std::string_view) {};

        const launch::TestReport tr = launch::test_file(opts);
        require(tr.runs.size() == 2, "expected 2 test runs, got " + std::to_string(tr.runs.size()));
        require(tr.result() == launch::TestResult::Failed, "overall test_file should be Failed because A failed");
        require(tr.runs[0].result == launch::TestRunResult::Failed,
                "Acceptance A must FAIL:\n" + launch::format_test_text(tr));
        require(tr.runs[1].result == launch::TestRunResult::Passed,
                "Acceptance B must PASS (not aborted by A):\n" + launch::format_test_text(tr));

        const auto& step_a = find_expect_can_step(*tr.runs[0].run);
        require(step_a.status == scenario::StepStatus::Failed, "step A should be Failed");
        require(step_a.at.has_value() && *step_a.at == SimTime{70ms},
                "step A must fail at 70 ms (+20 ms after 50 ms stimulus), got " +
                    (step_a.at ? std::to_string(to_ns(*step_a.at)) : std::string("null")));
        require(step_a.can_evidence.has_value(), "step A must have can_evidence");
        require(step_a.can_evidence->matched_count == 1, "step A matched_count must be 1");
        require(step_a.can_evidence->pgn == 0xEF00u && step_a.can_evidence->sa == 0x10u &&
                    step_a.can_evidence->da == 0x20u,
                "step A evidence header mismatch");
        require(step_a.can_evidence->signals.size() == 1 && !step_a.can_evidence->signals[0].matched &&
                    contains(step_a.can_evidence->signals[0].actual, "1000"),
                "step A signal evidence should report actual 1000 rpm");

        const auto& step_b = find_expect_can_step(*tr.runs[1].run);
        require(step_b.status == scenario::StepStatus::Passed, "step B should be Passed");
        require(step_b.at.has_value() && *step_b.at == SimTime{80ms},
                "step B must pass at 80 ms (+30 ms after 50 ms stimulus), got " +
                    (step_b.at ? std::to_string(to_ns(*step_b.at)) : std::string("null")));
        require(step_b.can_evidence.has_value(), "step B must have can_evidence");
        require(step_b.can_evidence->matched_count == 2,
                "step B matched_count must be 2 (1000 rpm then 3469 rpm)");
        require(step_b.can_evidence->signals.size() == 1 && step_b.can_evidence->signals[0].matched &&
                    contains(step_b.can_evidence->signals[0].actual, "3469"),
                "step B signal evidence should report actual 3469 rpm");
    }

    // 1c. B without +30 ms response -> FAILS at deadline distinguishing "matched SpeedResp, value differed (1000)"
    {
        const fs::path scen_b_wrong = dir / "scenarios" / "b_wrong_val.yaml";
        write_text(scen_b_wrong, make_speed_scenario("B wrong value", 2, "any", 100));
        const launch::RunReport rep = run_scenario(dir, scen_b_wrong);
        require(rep.result() == launch::RunResult::Failed, "B without +30ms must FAIL");
        const auto& step = find_expect_can_step(rep);
        require(step.status == scenario::StepStatus::Failed, "step must be Failed");
        require(step.at.has_value() && *step.at == SimTime{150ms}, "must fail at deadline 150 ms");
        require(step.can_evidence.has_value() && step.can_evidence->matched_count == 1,
                "must record matched_count == 1");
        require(contains(step.message, "matched 1") && contains(step.message, "1000"),
                "deadline message must distinguish matched SpeedResp with value 1000:\n" + step.message);
    }

    // 1d. B with NO SpeedResp at all -> FAILS at deadline with "no matching ... arrived"
    {
        const fs::path scen_b_none = dir / "scenarios" / "b_no_speed.yaml";
        write_text(scen_b_none, make_speed_scenario("B no SpeedResp", 3, "any", 100));
        const launch::RunReport rep = run_scenario(dir, scen_b_none);
        require(rep.result() == launch::RunResult::Failed, "B with no SpeedResp must FAIL");
        const auto& step = find_expect_can_step(rep);
        require(step.status == scenario::StepStatus::Failed, "step must be Failed");
        require(step.at.has_value() && *step.at == SimTime{150ms}, "must fail at deadline 150 ms");
        require(step.can_evidence.has_value() && step.can_evidence->matched_count == 0,
                "must record matched_count == 0");
        require(contains(step.message, "no matching"),
                "deadline message must state no matching message arrived:\n" + step.message);
    }
}

// -------------------------------------------------------------------------------------------------
// Part 2: Same virtual-time burst (1000 then 3469 at identical at_ns) & immediate same-step response
// -------------------------------------------------------------------------------------------------
void part_burst_and_immediate_step(const fs::path& ecu, const fs::path& root)
{
    const fs::path dir = setup_workspace(ecu, root / "burst_immediate");

    // 2a. Same virtual-time burst: 1000 rpm then 3469 rpm in the same ECU step at 70 ms.
    const fs::path burst_a = dir / "scenarios" / "burst_first.yaml";
    const fs::path burst_b = dir / "scenarios" / "burst_any.yaml";
    write_text(burst_a, make_speed_scenario("Burst first", 4, "first", 100));
    write_text(burst_b, make_speed_scenario("Burst any", 4, "any", 100));

    {
        const launch::RunReport rep_a = run_scenario(dir, burst_a);
        require(rep_a.result() == launch::RunResult::Failed, "burst A (first) must FAIL on 1000 rpm");
        const auto& step_a = find_expect_can_step(rep_a);
        require(step_a.at.has_value() && *step_a.at == SimTime{70ms}, "burst A must fail at 70 ms");
        require(step_a.can_evidence.has_value() && step_a.can_evidence->matched_count == 1 &&
                    contains(step_a.can_evidence->signals[0].actual, "1000"),
                "burst A must fail on first frame (1000 rpm)");

        const launch::RunReport rep_b = run_scenario(dir, burst_b);
        require(rep_b.result() == launch::RunResult::Passed, "burst B (any) must PASS on 3469 rpm");
        const auto& step_b = find_expect_can_step(rep_b);
        require(step_b.at.has_value() && *step_b.at == SimTime{70ms}, "burst B must pass at 70 ms");
        require(step_b.can_evidence.has_value() && step_b.can_evidence->matched_count == 2 &&
                    contains(step_b.can_evidence->signals[0].actual, "3469"),
                "burst B must pass on second frame (3469 rpm) at identical timestamp");
    }

    // 2b. Immediate same-step response: stimulus at 50 ms, ECU responds at 50 ms -> PASSES at 50 ms.
    {
        const fs::path imm = dir / "scenarios" / "immediate.yaml";
        write_text(imm, make_speed_scenario("Immediate same step", 5, "first", 100));
        const launch::RunReport rep = run_scenario(dir, imm);
        require(rep.result() == launch::RunResult::Passed,
                "immediate same-step response must PASS:\n" + launch::format_run_text(rep));
        const auto& step = find_expect_can_step(rep);
        require(step.at.has_value() && *step.at == SimTime{50ms},
                "immediate response must pass at 50 ms");
        require(step.can_evidence.has_value() && step.can_evidence->at == SimTime{50ms} &&
                    step.can_evidence->observable_at == SimTime{50ms},
                "immediate evidence timestamps must be 50 ms");
    }
}

// -------------------------------------------------------------------------------------------------
// Part 3: --record-can ON vs OFF parity & Trace seq/first_seq parity against .canlog file
// -------------------------------------------------------------------------------------------------
void part_record_can_parity_and_trace_seq(const fs::path& ecu, const fs::path& root)
{
    const fs::path dir = setup_workspace(ecu, root / "record_can_parity");
    const fs::path scen_a = dir / "scenarios" / "a_first.yaml";
    const fs::path scen_b = dir / "scenarios" / "b_any.yaml";
    write_text(scen_a, make_speed_scenario("Parity A", 1, "first", 100));
    write_text(scen_b, make_speed_scenario("Parity B", 1, "any", 100));

    // 3a. Acceptance A & B: --record-can OFF vs ON identical verdicts & virtual timestamps;
    //     --record-can ON CanEvidence.seq matches CanLogFileReader::query_j1939_messages()!
    for (const auto& [label, path, expect_pass] : {
             std::tuple<std::string, fs::path, bool>{"A", scen_a, false},
             std::tuple<std::string, fs::path, bool>{"B", scen_b, true},
         })
    {
        const fs::path tl_off = dir / ("tl_" + label + "_off.timeline.json");
        const fs::path tl_on = dir / ("tl_" + label + "_on.timeline.json");
        const launch::RunReport off = run_scenario(dir, path, /*record_can=*/false, tl_off);
        const launch::RunReport on = run_scenario(dir, path, /*record_can=*/true, tl_on);

        require(off.result() == (expect_pass ? launch::RunResult::Passed : launch::RunResult::Failed),
                label + " OFF unexpected verdict");
        require(on.result() == off.result(), label + " ON vs OFF verdict mismatch");

        const auto& step_off = find_expect_can_step(off);
        const auto& step_on = find_expect_can_step(on);
        require(step_off.status == step_on.status, label + " step status mismatch");
        require(step_off.at == step_on.at, label + " step.at mismatch");
        require(off.run->scenario.result->over_at == on.run->scenario.result->over_at, label + " over_at mismatch");

        require(step_off.can_evidence.has_value() && step_on.can_evidence.has_value(), label + " missing evidence");
        require(!step_off.can_evidence->seq.has_value() && !step_off.can_evidence->last_seq.has_value(),
                label + " OFF must not populate seq/last_seq");
        require(!fs::exists(can_log::can_log_path_for(tl_off)), label + " OFF must not create .canlog");

        require(step_on.can_evidence->seq.has_value() && step_on.can_evidence->last_seq.has_value(),
                label + " ON must populate seq/last_seq");
        require(step_on.can_evidence->at == step_off.can_evidence->at &&
                    step_on.can_evidence->observable_at == step_off.can_evidence->observable_at,
                label + " ON vs OFF evidence timestamp mismatch");

        const fs::path canlog_file = can_log::can_log_path_for(tl_on);
        require(fs::exists(canlog_file), label + " ON must create .canlog at " + canlog_file.string());

        can_log::CanLogFileReader reader;
        const std::string open_err = reader.open(canlog_file);
        require(open_err.empty(), label + " failed to open .canlog: " + open_err);

        can_log::CanJ1939MessagesRequest jq;
        jq.allow_unbounded = true;
        const auto msgs = can_log::query_j1939_messages(reader, jq);
        bool found_match = false;
        for (const auto& m : msgs.items)
        {
            if (m.first_seq == *step_on.can_evidence->seq)
            {
                require(m.last_seq == *step_on.can_evidence->last_seq, label + " last_seq mismatch vs .canlog");
                require(m.at_ns == to_ns(*step_on.can_evidence->at), label + " at_ns mismatch vs .canlog");
                require(m.pgn == 0xEF00u && m.sa == 0x10u && m.da == 0x20u, label + " J1939 header mismatch vs .canlog");
                found_match = true;
                break;
            }
        }
        require(found_match, label + " CanEvidence.seq (" + std::to_string(*step_on.can_evidence->seq) +
                                 ") not found in CanLogFileReader::query_j1939_messages()");
    }

    // 3b. Raw CAN --record-can ON: CanEvidence.seq matches CanLogFileReader::query()!
    {
        const fs::path scen_raw = dir / "scenarios" / "raw_seq.yaml";
        write_text(scen_raw, R"(
vehicle_sil_scenario: 2
name: Raw CAN seq parity
steps:
  - at_ms: 0
    set: { Tester.mode: 6 }
  - at_ms: 50
    set: { Tester.trigger: 1 }
  - expect_can:
      network: CAN_MAIN
      match: first
      raw: { message: RawStd11 }
      expect: { Counter: 42 }
    within_ms: 100
)");
        const fs::path tl_raw = dir / "tl_raw.timeline.json";
        const launch::RunReport rep = run_scenario(dir, scen_raw, /*record_can=*/true, tl_raw);
        require(rep.result() == launch::RunResult::Passed, "Raw seq parity run failed:\n" + launch::format_run_text(rep));
        const auto& step = find_expect_can_step(rep);
        require(step.can_evidence.has_value() && step.can_evidence->seq.has_value(), "Raw ON must populate seq");
        require(!step.can_evidence->last_seq.has_value(), "Raw CAN must omit redundant last_seq");
        const std::string raw_json = launch::format_run_json(rep);
        require(contains(raw_json, "\"seq\":") && !contains(raw_json, "\"last_seq\":"),
                "Raw CAN JSON must emit seq and omit last_seq:\n" + raw_json);

        can_log::CanLogFileReader reader;
        require(reader.open(can_log::can_log_path_for(tl_raw)).empty(), "open raw .canlog failed");
        can_log::CanQueryRequest q;
        q.allow_unbounded = true;
        const auto qr = reader.query(q);
        bool found = false;
        for (const auto& item : qr.items)
        {
            if (item.seq == *step.can_evidence->seq)
            {
                require(item.id == 0x123u && !item.extended() && item.data[0] == 42u, "Raw frame mismatch in .canlog");
                require(item.at_ns == to_ns(*step.can_evidence->at), "Raw at_ns mismatch");
                found = true;
                break;
            }
        }
        require(found, "Raw CanEvidence.seq not found in CanLogFileReader::query()");
    }

    // 3c. RTS/CTS WhenAcknowledged --record-can ON: exact started_at, at, ack_at, observable_at,
    //     first_seq, and last_seq parity with CanLogFileReader::query_j1939_messages()!
    {
        const fs::path scen_rts = dir / "scenarios" / "rts_cts_ack.yaml";
        write_text(scen_rts, R"(
vehicle_sil_scenario: 2
name: RTS/CTS ack parity
steps:
  - at_ms: 0
    set: { Tester.mode: 11 }
  - at_ms: 50
    set: { Tester.trigger: 1 }
  - expect_can:
      network: CAN_MAIN
      match: first
      j1939: { message: LongBamMsg, sa: 0x10 }
      expect: { HighWord: 1500 }
    within_ms: 100
)");
        const fs::path tl_rts = dir / "tl_rts.timeline.json";
        const launch::RunReport rep = run_scenario(dir, scen_rts, /*record_can=*/true, tl_rts);
        require(rep.result() == launch::RunResult::Passed, "RTS/CTS run failed:\n" + launch::format_run_text(rep));
        const auto& step = find_expect_can_step(rep);
        require(step.can_evidence.has_value(), "RTS/CTS missing evidence");
        const auto& ev = *step.can_evidence;
        require(ev.started_at == SimTime{60ms}, "RTS started_at must be 60 ms");
        require(ev.at == SimTime{100ms}, "RTS at (last DT) must be 100 ms");
        require(ev.ack_at == SimTime{110ms}, "RTS ack_at (EoMA) must be 110 ms");
        require(ev.observable_at == SimTime{110ms}, "RTS observable_at must equal ack_at (110 ms)");
        require(step.at == SimTime{110ms}, "RTS step.at must be observable_at (110 ms)");
        require(ev.seq.has_value() && ev.last_seq.has_value() && *ev.last_seq > *ev.seq,
                "RTS/CTS multi-frame must have last_seq > first_seq");
        require(!ev.da.has_value(), "PDU2 RTS/CTS (0xFF20) must omit CanEvidence.da");
        require(!contains(launch::format_run_json(rep), "\"da\":"),
                "PDU2 RTS/CTS JSON must omit da");

        can_log::CanLogFileReader reader;
        require(reader.open(can_log::can_log_path_for(tl_rts)).empty(), "open RTS .canlog failed");
        can_log::CanJ1939MessagesRequest jq;
        jq.allow_unbounded = true;
        const auto msgs = can_log::query_j1939_messages(reader, jq);
        bool found = false;
        for (const auto& m : msgs.items)
        {
            if (m.first_seq == *ev.seq)
            {
                require(m.last_seq == *ev.last_seq, "RTS last_seq mismatch vs .canlog");
                require(m.started_at_ns == to_ns(*ev.started_at), "RTS started_at mismatch vs .canlog");
                require(m.at_ns == to_ns(*ev.at), "RTS at_ns mismatch vs .canlog");
                require(m.ack_at_ns.has_value() && *m.ack_at_ns == to_ns(*ev.ack_at), "RTS ack_at mismatch vs .canlog");
                require(m.transport == can_log::CanJ1939Transport::RtsCts &&
                            m.status == can_log::CanJ1939MessageStatus::Complete,
                        "RTS transport/status mismatch vs .canlog");
                found = true;
                break;
            }
        }
        require(found, "RTS/CTS first_seq not found in CanLogFileReader::query_j1939_messages()");
    }
}

// -------------------------------------------------------------------------------------------------
// Part 4: Raw CAN (11-bit & 29-bit) with scenario-level codecs + different bus / SA / DA filtering
// -------------------------------------------------------------------------------------------------
void part_raw_can_and_bus_sa_filtering(const fs::path& ecu, const fs::path& root)
{
    // 4a. Scenario-level `codecs:` (not attached in simulation.yaml) + Raw 11-bit & 29-bit same ID 0x123.
    {
        const fs::path dir = setup_workspace(ecu, root / "raw_can_scen_codec", /*attach_codecs_in_sim=*/false);
        const fs::path scen_raw = dir / "raw_11_29.yaml";
        write_text(scen_raw, R"(
vehicle_sil_scenario: 2
name: Raw CAN 11-bit and 29-bit
codecs:
  - network: CAN_MAIN
    file: codecs/bus.yaml
steps:
  - at_ms: 0
    set: { Tester.mode: 6 }
  - at_ms: 50
    set: { Tester.trigger: 1 }
  - expect_can:
      network: CAN_MAIN
      match: first
      raw:
        message: RawStd11
        id: 0x123
        extended: false
      expect:
        Counter: 42
    within_ms: 50
  - after_ms: 0
    expect_can:
      network: CAN_MAIN
      match: first
      raw:
        message: RawExt29
        id: 0x123
        extended: true
      expect:
        Torque: { near: -12.5, tolerance: 0.01 }
    within_ms: 50
)");
        const launch::RunReport rep = run_scenario(dir, scen_raw);
        require(rep.result() == launch::RunResult::Passed,
                "Raw 11-bit & 29-bit scenario failed:\n" + launch::format_run_text(rep));
        const auto& s1 = find_expect_can_step(rep, 0);
        const auto& s2 = find_expect_can_step(rep, 1);
        require(s1.at == SimTime{60ms} && s1.can_evidence.has_value() && s1.can_evidence->can_id == 0x123u &&
                    s1.can_evidence->extended == false && s1.can_evidence->matched_count == 1,
                "Raw 11-bit step mismatch");
        require(s2.at == SimTime{90ms} && s2.can_evidence.has_value() && s2.can_evidence->can_id == 0x123u &&
                    s2.can_evidence->extended == true && s2.can_evidence->matched_count == 1,
                "Raw 29-bit step mismatch");
    }

    // 4b. Different bus (CAN_AUX), different SA (0x11), different DA (0x21) with same PGN 0xEF00:
    //     all 3 distractors must be ignored by `match: first` on CAN_MAIN SA 0x10 DA 0x20.
    {
        const fs::path dir = setup_workspace(ecu, root / "bus_sa_filter");
        const fs::path scen = dir / "scenarios" / "bus_sa_filter.yaml";
        write_text(scen, make_speed_scenario("Bus/SA/DA filter", 10, "first", 100));
        const launch::RunReport rep = run_scenario(dir, scen);
        require(rep.result() == launch::RunResult::Passed,
                "Bus/SA/DA filter scenario failed:\n" + launch::format_run_text(rep));
        const auto& step = find_expect_can_step(rep);
        require(step.at == SimTime{90ms}, "expected pass at 90 ms (+40 ms after 50 ms stimulus)");
        require(step.can_evidence.has_value() && step.can_evidence->matched_count == 1,
                "distractors on CAN_AUX / SA 0x11 / DA 0x21 must not increment matched_count");
    }
}

// -------------------------------------------------------------------------------------------------
// Part 5: 20-byte J1939 BAM (signal past byte 8), aborted/incomplete TP ignored, TP crossing
//         stimulus, exact deadline boundary, and consecutive test runs with zero state bleed
// -------------------------------------------------------------------------------------------------
void part_tp_bam_aborted_deadline_and_consecutive(const fs::path& ecu, const fs::path& root)
{
    const fs::path dir = setup_workspace(ecu, root / "tp_and_edges");

    // 5a. 20-byte J1939 BAM (HighWord at bit 96, past byte 8) with preceding aborted RTS/CTS and incomplete BAM.
    const fs::path scen_bam = dir / "scenarios" / "bam_20b.yaml";
    write_text(scen_bam, R"(
vehicle_sil_scenario: 2
name: 20-byte J1939 BAM ignoring aborted TP
steps:
  - at_ms: 0
    set: { Tester.mode: 7 }
  - at_ms: 50
    set: { Tester.trigger: 1 }
  - expect_can:
      network: CAN_MAIN
      match: first
      j1939:
        message: LongBamMsg
        pgn: 0xFF20
        sa: 0x10
      expect:
        HighWord: 1200
    within_ms: 100
)");
    {
        const fs::path tl_bam = dir / "tl_bam.timeline.json";
        const launch::RunReport rep = run_scenario(dir, scen_bam, /*record_can=*/true, tl_bam);
        require(rep.result() == launch::RunResult::Passed,
                "20-byte BAM scenario failed:\n" + launch::format_run_text(rep));
        const auto& step = find_expect_can_step(rep);
        require(step.at == SimTime{110ms}, "20-byte BAM should complete at 110 ms (+60 ms)");
        require(step.can_evidence.has_value(), "BAM missing evidence");
        require(step.can_evidence->matched_count == 1,
                "aborted RTS/CTS and incomplete BAM must not increment matched_count");
        require(step.can_evidence->started_at == SimTime{80ms} && step.can_evidence->at == SimTime{110ms} &&
                    step.can_evidence->observable_at == SimTime{110ms},
                "BAM timestamps mismatch");
        require(step.can_evidence->seq.has_value() && step.can_evidence->last_seq.has_value() &&
                    *step.can_evidence->last_seq > *step.can_evidence->seq,
                "BAM seq/last_seq missing");
        require(!step.can_evidence->da.has_value(), "PDU2 BAM (0xFF20) must omit CanEvidence.da");
        require(!contains(launch::format_run_json(rep), "\"da\":"),
                "PDU2 BAM JSON must omit da");

        // Verify BAM first_seq / last_seq parity against .canlog!
        can_log::CanLogFileReader reader;
        require(reader.open(can_log::can_log_path_for(tl_bam)).empty(), "open BAM .canlog failed");
        can_log::CanJ1939MessagesRequest jq;
        jq.allow_unbounded = true;
        const auto msgs = can_log::query_j1939_messages(reader, jq);
        bool found = false;
        for (const auto& m : msgs.items)
        {
            if (m.first_seq == *step.can_evidence->seq)
            {
                require(m.last_seq == *step.can_evidence->last_seq && m.pgn == 0xFF20u &&
                            m.status == can_log::CanJ1939MessageStatus::Complete && m.length == 20u,
                        "BAM .canlog parity mismatch");
                found = true;
                break;
            }
        }
        require(found, "BAM first_seq not found in .canlog");
    }

    // 5b. Aborted/incomplete TP ONLY -> never decodes physical values, fails at deadline with matched_count == 0.
    {
        const fs::path scen_aborted = dir / "scenarios" / "aborted_only.yaml";
        write_text(scen_aborted, R"(
vehicle_sil_scenario: 2
name: Aborted and incomplete TP ignored
steps:
  - at_ms: 0
    set: { Tester.mode: 12 }
  - at_ms: 50
    set: { Tester.trigger: 1 }
  - expect_can:
      network: CAN_MAIN
      match: any
      j1939:
        message: LongBamMsg
        pgn: 0xFF20
        sa: 0x10
      expect:
        HighWord: 1200
    within_ms: 100
)");
        const launch::RunReport rep = run_scenario(dir, scen_aborted);
        require(rep.result() == launch::RunResult::Failed, "aborted-only TP must FAIL");
        const auto& step = find_expect_can_step(rep);
        require(step.at == SimTime{150ms}, "aborted-only TP must fail at deadline 150 ms");
        require(step.can_evidence.has_value() && step.can_evidence->matched_count == 0,
                "aborted/incomplete TP must NEVER match or decode physical values");
        require(contains(step.message, "no matching"), "expected no matching message error:\n" + step.message);
    }

    // 5c. TP started BEFORE stimulus (30 ms) and completed AFTER stimulus (70 ms) -> PASSES at 70 ms!
    {
        const fs::path scen_cross = dir / "scenarios" / "tp_cross_stim.yaml";
        write_text(scen_cross, R"(
vehicle_sil_scenario: 2
name: TP started before stimulus and completed after
steps:
  - at_ms: 0
    set: { Tester.mode: 8 }
  - at_ms: 50
    set: { Tester.trigger: 1 }
  - expect_can:
      network: CAN_MAIN
      match: first
      j1939:
        message: LongBamMsg
        pgn: 0xFF20
        sa: 0x10
      expect:
        HighWord: 900
    within_ms: 100
)");
        const launch::RunReport rep = run_scenario(dir, scen_cross);
        require(rep.result() == launch::RunResult::Passed,
                "TP crossing stimulus must PASS:\n" + launch::format_run_text(rep));
        const auto& step = find_expect_can_step(rep);
        require(step.at == SimTime{70ms}, "TP crossing stimulus must pass at 70 ms");
        require(step.can_evidence.has_value() && step.can_evidence->started_at == SimTime{30ms} &&
                    step.can_evidence->at == SimTime{70ms} && step.can_evidence->observable_at == SimTime{70ms},
                "TP crossing stimulus timestamps mismatch");
    }

    // 5d. Exact deadline boundary: response at +50 ms (100 ms) passes with within_ms=50, fails with within_ms=40.
    {
        const fs::path scen_exact = dir / "scenarios" / "deadline_exact.yaml";
        const fs::path scen_short = dir / "scenarios" / "deadline_short.yaml";
        write_text(scen_exact, make_speed_scenario("Exact deadline pass", 9, "first", 50));
        write_text(scen_short, make_speed_scenario("Past deadline fail", 9, "first", 40));

        const launch::RunReport pass_rep = run_scenario(dir, scen_exact);
        require(pass_rep.result() == launch::RunResult::Passed,
                "exact deadline boundary (50 ms) must PASS:\n" + launch::format_run_text(pass_rep));
        require(find_expect_can_step(pass_rep).at == SimTime{100ms}, "exact deadline must pass at 100 ms");

        const launch::RunReport fail_rep = run_scenario(dir, scen_short);
        require(fail_rep.result() == launch::RunResult::Failed,
                "response after 40 ms deadline must FAIL:\n" + launch::format_run_text(fail_rep));
        require(find_expect_can_step(fail_rep).at == SimTime{90ms}, "short deadline must fail at 90 ms");
    }

    // 5e. Consecutive `test_file` runs with zero state bleed across mixed pass/fail/BAM/single scenarios.
    {
        const fs::path scen_a = dir / "scenarios" / "bleed_a.yaml";
        const fs::path scen_b = dir / "scenarios" / "bleed_b.yaml";
        write_text(scen_a, make_speed_scenario("Bleed check A", 1, "first", 100));
        write_text(scen_b, make_speed_scenario("Bleed check B", 1, "any", 100));

        launch::TestOptions opts;
        opts.request.host.config = process::utf8_from_path(dir / "sim.yaml");
        opts.request.intent.stop_at_ms = 500;
        opts.scenarios = {
            launch::TestScenario{process::utf8_from_path(scen_bam)},
            launch::TestScenario{process::utf8_from_path(scen_a)},
            launch::TestScenario{process::utf8_from_path(scen_b)},
            launch::TestScenario{process::utf8_from_path(scen_bam)},
        };
        opts.observers.write_line = [](std::string_view) {};

        const launch::TestReport tr = launch::test_file(opts);
        require(tr.runs.size() == 4, "expected 4 consecutive runs");
        require(tr.runs[0].result == launch::TestRunResult::Passed, "run 0 (BAM) failed");
        require(tr.runs[1].result == launch::TestRunResult::Failed, "run 1 (A) should fail");
        require(tr.runs[2].result == launch::TestRunResult::Passed, "run 2 (B) failed");
        require(tr.runs[3].result == launch::TestRunResult::Passed, "run 3 (BAM repeat) failed");
        require(find_expect_can_step(*tr.runs[0].run).at == find_expect_can_step(*tr.runs[3].run).at,
                "consecutive BAM runs had different timestamps (state bleed!)");
        require(find_expect_can_step(*tr.runs[0].run).can_evidence->matched_count == 1 &&
                    find_expect_can_step(*tr.runs[3].run).can_evidence->matched_count == 1,
                "consecutive BAM runs had mismatched matched_count (state bleed!)");
    }
}

struct DummyControlEndpoint final : launch::ControlEndpoint
{
    std::shared_ptr<can_log::CanRingLog> ring{};
    void set_can_log(std::shared_ptr<can_log::CanRingLog> can_log) override { ring = std::move(can_log); }
    runner::ControlServerInfo start(std::shared_ptr<control::Hub>) override { return {"inproc://test"}; }
    void end() override {}
};

// -------------------------------------------------------------------------------------------------
// Part 6: Multi-ECU same-at_ns determinism, dynamic scenario pre-origin TP, live CanRingLog cutoff
// -------------------------------------------------------------------------------------------------
void part_determinism_dynamic_tp_and_live_cutoff(const fs::path& ecu, const fs::path& root)
{
    // 6a. Two independent ECU processes (SenderA SA=0x10 1000 rpm, SenderB SA=0x11 3469 rpm)
    //     transmitting on CAN_MAIN at identical at_ns (70 ms): CAN arbitration order
    //     (0x18EF2010 < 0x18EF2011) must make match: first and match: any 100% deterministic
    //     across repeated runs and between --record-can OFF and ON.
    {
        const fs::path dir = root / "multi_ecu_determinism";
        std::error_code ec;
        fs::remove_all(dir, ec);
        fs::create_directories(dir);
        write_text(dir / "codecs" / "bus.yaml", kCodecYaml);

        std::string sim = "vehicle_sil_simulation: 3\nnetworks:\n";
        sim += "  - name: CAN_MAIN\n    kind: can\n    codecs:\n      - file: codecs/bus.yaml\n";
        sim += "  - name: CAN_AUX\n    kind: can\n";
        sim += "participants:\n";
        sim += "  - name: SenderA\n";
        sim += "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n";
        sim += "  - name: SenderB\n";
        sim += "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n";
        write_text(dir / "sim.yaml", sim);

        const auto make_multi_ecu_scenario = [](std::string_view match_mode) {
            std::string yaml = "vehicle_sil_scenario: 2\nname: Multi-ECU same-at_ns (" + std::string(match_mode) + ")\n";
            yaml += "steps:\n";
            yaml += "  - at_ms: 0\n";
            yaml += "    set: { SenderA.mode: 13, SenderB.mode: 14 }\n";
            yaml += "  - at_ms: 50\n";
            yaml += "    set: { SenderA.trigger: 1, SenderB.trigger: 1 }\n";
            yaml += "  - expect_can:\n";
            yaml += "      network: CAN_MAIN\n";
            yaml += "      match: " + std::string(match_mode) + "\n";
            yaml += "      j1939:\n";
            yaml += "        message: SpeedResp\n";
            yaml += "        pgn: 0xEF00\n";
            yaml += "        da: 0x20\n";
            yaml += "      expect:\n";
            yaml += "        Speed: 3469\n";
            yaml += "    within_ms: 100\n";
            return yaml;
        };

        const fs::path scen_first = dir / "scenarios" / "multi_first.yaml";
        const fs::path scen_any = dir / "scenarios" / "multi_any.yaml";
        write_text(scen_first, make_multi_ecu_scenario("first"));
        write_text(scen_any, make_multi_ecu_scenario("any"));

        // 4 repeated runs for match: first (2 OFF, 2 ON): must ALWAYS fail on SenderA (1000 rpm, SA=0x10).
        for (int iter = 0; iter < 4; ++iter)
        {
            const bool record_can = (iter % 2) == 1;
            const fs::path tl = record_can ? (dir / ("first_" + std::to_string(iter) + ".timeline.json")) : fs::path{};
            const launch::RunReport rep = run_scenario(dir, scen_first, record_can, tl);
            require(rep.result() == launch::RunResult::Failed,
                    "multi-ECU match:first iter " + std::to_string(iter) +
                        " must deterministically FAIL on SenderA:\n" + launch::format_run_text(rep));
            const auto& step = find_expect_can_step(rep);
            require(step.at == SimTime{70ms}, "multi-ECU match:first must decide at 70 ms");
            require(step.can_evidence.has_value(), "multi-ECU match:first missing evidence");
            require(step.can_evidence->sa == 0x10u && step.can_evidence->matched_count == 1 &&
                        contains(step.can_evidence->signals[0].actual, "1000"),
                    "multi-ECU match:first must observe SenderA (SA 0x10, 1000 rpm) first");
        }

        // match: any with --record-can OFF and ON: must ALWAYS pass on SenderB (3469 rpm, SA=0x11) with matched_count=2.
        for (const bool record_can : {false, true})
        {
            const fs::path tl = record_can ? (dir / "any_on.timeline.json") : fs::path{};
            const launch::RunReport rep = run_scenario(dir, scen_any, record_can, tl);
            require(rep.result() == launch::RunResult::Passed,
                    "multi-ECU match:any must PASS:\n" + launch::format_run_text(rep));
            const auto& step = find_expect_can_step(rep);
            require(step.at == SimTime{70ms}, "multi-ECU match:any must pass at 70 ms");
            require(step.can_evidence.has_value(), "multi-ECU match:any missing evidence");
            require(step.can_evidence->sa == 0x11u && step.can_evidence->matched_count == 2 &&
                        contains(step.can_evidence->signals[0].actual, "3469"),
                    "multi-ECU match:any must evaluate SenderA then pass on SenderB (matched_count=2)");
            if (record_can)
            {
                can_log::CanLogFileReader reader;
                require(reader.open(can_log::can_log_path_for(tl)).empty(), "open multi-ECU .canlog failed");
                can_log::CanQueryRequest q;
                q.allow_unbounded = true;
                const auto qr = reader.query(q);
                require(qr.items.size() == 2, "expected 2 frames in multi-ECU .canlog");
                require(qr.items[0].seq == 1 && (qr.items[0].id & 0xFFu) == 0x10u,
                        "seq 1 in .canlog must be SenderA (SA 0x10)");
                require(qr.items[1].seq == 2 && (qr.items[1].id & 0xFFu) == 0x11u,
                        "seq 2 in .canlog must be SenderB (SA 0x11)");
                require(step.can_evidence->seq == std::optional<std::uint64_t>{2},
                        "SenderB CanEvidence.seq must be 2");
            }
        }
    }

    // 6b. Dynamic scenario (`allow_scenarios: true`) observing a 20B J1939 BAM started BEFORE origin
    //     (30 ms, 40 ms) and completed AFTER origin (60 ms, 70 ms), with --record-can OFF and ON!
    {
        const fs::path dir = root / "dynamic_pre_origin_bam";
        std::error_code ec;
        fs::remove_all(dir, ec);
        fs::create_directories(dir);
        write_text(dir / "codecs" / "bus.yaml", kCodecYaml);
        write_text(dir / "scenarios" / "repro_n03.dbc",
                   "BO_ 256 M: 8 ECU\n"
                   " SG_ V : 0|32@1+ (1,0) [0|0] \"kPa\" ECU\n"
                   "SIG_VALTYPE_ 256 V :\n"
                   " 1;\n");
        write_text(dir / "scenarios" / "z_n03_float_dbc.yaml", R"(
vehicle_sil_scenario: 2
name: N03 dynamic float DBC rejection
codecs:
  - network: CAN_AUX
    file: repro_n03.dbc
steps:
  - at_ms: 0
    within_ms: 50
    expect_can:
      network: CAN_AUX
      match: first
      raw: { message: M }
      expect:
        V: { ge: 100 }
)");

        std::string sim = "vehicle_sil_simulation: 3\nnetworks:\n";
        sim += "  - name: CAN_MAIN\n    kind: can\n    codecs:\n      - file: codecs/bus.yaml\n";
        sim += "  - name: CAN_AUX\n    kind: can\n";
        sim += "participants:\n";
        sim += "  - name: PreOriginBam\n";
        sim += "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n";
        write_text(dir / "sim.yaml", sim);

        const std::string dyn_yaml = R"(
vehicle_sil_scenario: 2
name: Dynamic pre-origin BAM
steps:
  - at_ms: 0
    expect_can:
      network: CAN_MAIN
      match: first
      j1939:
        message: LongBamMsg
        pgn: 0xFF20
        sa: 0x10
      expect:
        HighWord: 900
    within_ms: 100
)";

        for (const bool record_can : {false, true})
        {
            runner::StopRequests stops;
            std::mutex mu;
            std::condition_variable cv;
            runner::RunState latest_state{};
            runner::RunControls::Observers ctrl_obs;
            ctrl_obs.on_state = [&](const runner::RunState& st) {
                {
                    const std::lock_guard lock(mu);
                    latest_state = st;
                }
                cv.notify_all();
            };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(ctrl_obs),
                                         /*scenario=*/false, /*allow_scenarios=*/true);
            DummyControlEndpoint endpoint;
            if (record_can)
            {
                controls.set_control_server(true);
            }

            std::string driver_err;
            std::thread driver([&] {
                const auto wait_for_state = [&](auto pred) {
                    const auto deadline = std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(10s);
                    while (std::chrono::steady_clock::now() < deadline)
                    {
                        const runner::RunState st = controls.state();
                        if (pred(st))
                        {
                            return true;
                        }
                        if (st.phase == runner::Phase::Ended)
                        {
                            return false;
                        }
                        std::unique_lock lock(mu);
                        cv.wait_for(lock, 5ms);
                    }
                    return false;
                };

                // Wait until paused at start (holding or paused at 0 ms), then run_until 50 ms so
                // BAM frames at 30 & 40 ms arrive before dynamic scenario submission.
                if (!wait_for_state([](const runner::RunState& s) {
                        return s.holding || (s.phase == runner::Phase::Running && s.paused);
                    }))
                {
                    driver_err = "timed out waiting for initial pause";
                    stops.request(runner::stop_source::kStopCommand);
                    return;
                }
                if (controls.state().holding)
                {
                    runner::DynamicScenarioRequest held_req;
                    held_req.command_id = 99;
                    held_req.yaml = dyn_yaml;
                    const runner::Command held_sub = controls.submit_dynamic_scenario(held_req, "stdin");
                    if (held_sub.accepted || held_sub.reason != runner::reason::kNotSetUp)
                    {
                        driver_err = "expected held submit_dynamic_scenario refusal with not-set-up, got accepted=" +
                                     std::string(held_sub.accepted ? "true" : "false") + " reason=" + held_sub.reason;
                        stops.request(runner::stop_source::kStopCommand);
                        return;
                    }
                }
                runner::Command ru = runner::Command::make("run_until", 1);
                ru.at_ms = 50;
                const runner::Command ru_res = controls.time().apply(ru, "stdin");
                if (!ru_res.accepted)
                {
                    driver_err = "run_until 50 refused: " + ru_res.reason + " " + ru_res.message;
                    stops.request(runner::stop_source::kStopCommand);
                    return;
                }

                if (!wait_for_state([](const runner::RunState& s) {
                        return s.phase == runner::Phase::Running && s.paused && s.paused_at_ms.has_value() &&
                               *s.paused_at_ms >= 50;
                    }))
                {
                    const std::lock_guard lock(mu);
                    driver_err = "timed out waiting for pause >= 50ms; paused=" +
                                 std::string(latest_state.paused ? "true" : "false") + " paused_at_ms=" +
                                 (latest_state.paused_at_ms ? std::to_string(*latest_state.paused_at_ms) : "null");
                    stops.request(runner::stop_source::kStopCommand);
                    return;
                }

                // N03 dynamic scenario false-pass prevention: multiline float SIG_VALTYPE_ DBC
                // must be refused before execution without disrupting subsequent valid submissions.
                {
                    runner::DynamicScenarioRequest n03_req;
                    n03_req.command_id = 100;
                    n03_req.scenario = "scenarios/z_n03_float_dbc.yaml";
                    const runner::Command n03_sub = controls.submit_dynamic_scenario(n03_req, "stdin");
                    if (n03_sub.accepted || !contains(n03_sub.message, "SIG_VALTYPE_ 1"))
                    {
                        driver_err = "expected dynamic N03 float DBC refusal citing SIG_VALTYPE_ 1, got accepted=" +
                                     std::string(n03_sub.accepted ? "true" : "false") + " reason=" + n03_sub.reason +
                                     " message=" + n03_sub.message;
                        stops.request(runner::stop_source::kStopCommand);
                        return;
                    }
                }

                // Submit dynamic scenario at p = 50 ms -> origin = 60 ms.
                runner::DynamicScenarioRequest dyn_req;
                dyn_req.command_id = 2;
                dyn_req.yaml = dyn_yaml;
                const runner::Command sub = controls.submit_dynamic_scenario(dyn_req, "stdin");
                if (!sub.accepted)
                {
                    driver_err = "submit_dynamic_scenario refused: " + sub.reason + " " + sub.message;
                    stops.request(runner::stop_source::kStopCommand);
                    return;
                }

                // Resume so 60 ms & 70 ms DT frames arrive and complete the BAM before stop_at_ms = 200 ms.
                static_cast<void>(controls.time().apply(runner::Command::make("resume", 3), "stdin"));
            });

            launch::RunRequest req;
            req.host.config = process::utf8_from_path(dir / "sim.yaml");
            req.intent.start_paused = true;
            req.intent.allow_scenarios = true;
            req.intent.record_can = record_can;
            req.intent.stop_at_ms = 200;
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            launch::RunLent lent;
            lent.controls = &controls;
            if (record_can)
            {
                lent.control_endpoint = &endpoint;
            }

            const launch::RunReport rep = launch::run_file(req, obs, lent);
            driver.join();

            require(driver_err.empty(), "driver failed: " + driver_err);

            require(rep.result() == launch::RunResult::Passed,
                    "dynamic pre-origin BAM run failed (record_can=" + std::string(record_can ? "true" : "false") +
                        "):\n" + launch::format_run_text(rep));
            require(rep.run.has_value() && rep.run->scenario.dynamic_results.size() == 1,
                    "expected 1 dynamic scenario result");
            const auto& dyn_res = rep.run->scenario.dynamic_results[0].result;
            require(dyn_res.status == scenario::ScenarioStatus::Passed,
                    "dynamic scenario must PASS on pre-origin BAM");
            require(dyn_res.start_at == SimTime{60ms}, "dynamic scenario origin must be 60 ms");
            require(dyn_res.steps.size() == 1 && dyn_res.steps[0].at == SimTime{70ms},
                    "dynamic BAM step must pass at 70 ms");
            require(dyn_res.steps[0].can_evidence.has_value(), "dynamic BAM missing can_evidence");
            const auto& ev = *dyn_res.steps[0].can_evidence;
            require(ev.started_at == SimTime{30ms} && ev.at == SimTime{70ms} && ev.observable_at == SimTime{70ms},
                    "dynamic BAM timestamps mismatch");
            require(!ev.da.has_value(), "dynamic PDU2 BAM must omit da");
            if (record_can)
            {
                require(ev.seq == std::optional<std::uint64_t>{1} && ev.last_seq == std::optional<std::uint64_t>{4},
                        "dynamic BAM must report seq=1..4 matching CanRingLog");
                require(rep.run->scenario.can_log != nullptr, "expected live CanRingLog");
                can_log::CanJ1939MessagesRequest jq;
                jq.allow_unbounded = true;
                const auto msgs = can_log::query_j1939_messages(*rep.run->scenario.can_log, jq);
                require(msgs.items.size() == 1, "expected 1 J1939 BAM in CanRingLog");
                require(msgs.items[0].started_at_ns == to_ns(SimTime{30ms}) &&
                            msgs.items[0].at_ns == to_ns(SimTime{70ms}) && msgs.items[0].first_seq == 1 &&
                            msgs.items[0].last_seq == 4,
                        "dynamic BAM must match CanRingLog::query_j1939_messages() 100%");
            }
            else
            {
                require(!ev.seq.has_value() && !ev.last_seq.has_value(),
                        "dynamic BAM with record_can=false must omit seq/last_seq");
            }
        }
    }

    // 6c. Live CanRingLog WITHOUT --timeline (`after_scenario: stop`, `time_step_ms: 50`) must apply
    //     the scenario terminal cutoff so post-scenario `(over_at, p)` burst frames never leak.
    {
        const fs::path dir = root / "live_ring_cutoff_no_timeline";
        std::error_code ec;
        fs::remove_all(dir, ec);
        fs::create_directories(dir);
        write_text(dir / "codecs" / "bus.yaml", kCodecYaml);

        std::string sim = "vehicle_sil_simulation: 3\n";
        sim += "time_step_ms: 50\n";
        sim += "networks:\n";
        sim += "  - name: CAN_MAIN\n    kind: can\n    codecs:\n      - file: codecs/bus.yaml\n";
        sim += "  - name: CAN_AUX\n    kind: can\n";
        sim += "participants:\n";
        sim += "  - name: Tester\n";
        sim += "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n";
        write_text(dir / "sim.yaml", sim);

        const fs::path scen = dir / "scenarios" / "rts_post_burst.yaml";
        write_text(scen, R"(
vehicle_sil_scenario: 2
name: RTS/CTS with post-scenario burst
steps:
  - at_ms: 0
    set: { Tester.mode: 15, Tester.trigger: 1 }
  - expect_can:
      network: CAN_MAIN
      match: first
      j1939:
        message: LongBamMsg
        pgn: 0xFF20
        sa: 0x10
      expect:
        HighWord: 1500
    within_ms: 100
)");

        for (const bool with_timeline : {true, false})
        {
            const fs::path tl = with_timeline ? (dir / "with_tl.timeline.json") : fs::path{};
            launch::RunRequest req;
            req.host.config = process::utf8_from_path(dir / "sim.yaml");
            req.intent.scenario = process::utf8_from_path(scen);
            req.intent.stop_at_ms = 500;
            req.intent.record_can = true;
            if (!tl.empty())
            {
                req.host.timeline = process::utf8_from_path(tl);
            }
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};

            runner::StopRequests stops;
            runner::RunControls controls(stops, /*start_paused=*/false, {}, /*scenario=*/true,
                                         /*allow_scenarios=*/false);
            DummyControlEndpoint endpoint;
            launch::RunLent lent;
            if (!with_timeline)
            {
                controls.set_control_server(true);
                lent.controls = &controls;
                lent.control_endpoint = &endpoint;
            }

            const launch::RunReport rep = launch::run_file(req, obs, lent);
            require(rep.result() == launch::RunResult::Passed,
                    "RTS/CTS cutoff run failed (with_timeline=" + std::string(with_timeline ? "true" : "false") +
                        "):\n" + launch::format_run_text(rep));
            const auto& step = find_expect_can_step(rep);
            require(step.at == SimTime{60ms}, "RTS/CTS must pass at EoMA 60 ms");
            require(step.can_evidence.has_value() && !step.can_evidence->da.has_value(),
                    "PDU2 RTS/CTS must omit da");
            require(rep.run.has_value() && rep.run->scenario.can_log != nullptr,
                    "expected CanRingLog with record_can=true");
            const auto ret = rep.run->scenario.can_log->summary().retention;
            require(ret.total_frames == 6 && ret.retained_frames == 6 && ret.dropped_frames == 0,
                    "CanRingLog must retain only the 6 in-scenario RTS/CTS frames (with_timeline=" +
                        std::string(with_timeline ? "true" : "false") + "), got total=" +
                        std::to_string(ret.total_frames));
            require(ret.latest_at_ns.has_value() && *ret.latest_at_ns == to_ns(SimTime{60ms}),
                    "CanRingLog latest_at_ns must be 60 ms (no post-scenario 70..90 ms leak!)");
        }
    }

    // 6d. Multi-ECU dynamic scenarios (`allow_scenarios: true, record_can: true`) with two ECUs
    //     transmitting at identical `at_ns` (50 ms): mid-run ring gating must make `CanRingLog`,
    //     `can_evidence.seq` (`first_seq`), and `match: first` / `match: any` 100% deterministic
    //     across repeated runs.
    {
        const fs::path dir = root / "dynamic_multi_ecu_seq_determinism";
        std::error_code ec;
        fs::remove_all(dir, ec);
        fs::create_directories(dir);
        write_text(dir / "codecs" / "bus.yaml", kCodecYaml);

        std::string sim = "vehicle_sil_simulation: 3\nnetworks:\n";
        sim += "  - name: CAN_MAIN\n    kind: can\n    codecs:\n      - file: codecs/bus.yaml\n";
        sim += "  - name: CAN_AUX\n    kind: can\n";
        sim += "participants:\n";
        sim += "  - name: SenderA\n";
        sim += "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n";
        sim += "  - name: SenderB\n";
        sim += "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n";
        write_text(dir / "sim.yaml", sim);

        const auto make_dyn_multi_yaml = [](std::string_view match_mode) {
            std::string yaml = "vehicle_sil_scenario: 2\nname: Dynamic multi-ECU (" + std::string(match_mode) + ")\n";
            yaml += "steps:\n";
            yaml += "  - at_ms: 0\n";
            yaml += "    set: { SenderA.mode: 13, SenderB.mode: 14 }\n";
            yaml += "  - at_ms: 20\n";
            yaml += "    set: { SenderA.trigger: 1, SenderB.trigger: 1 }\n";
            yaml += "  - expect_can:\n";
            yaml += "      network: CAN_MAIN\n";
            yaml += "      match: " + std::string(match_mode) + "\n";
            yaml += "      j1939:\n";
            yaml += "        message: SpeedResp\n";
            yaml += "        pgn: 0xEF00\n";
            yaml += "        da: 0x20\n";
            yaml += "      expect:\n";
            yaml += "        Speed: 3469\n";
            yaml += "    within_ms: 100\n";
            return yaml;
        };

        for (int iter = 0; iter < 6; ++iter)
        {
            const bool match_any = (iter % 2) == 1;
            const std::string dyn_yaml = make_dyn_multi_yaml(match_any ? "any" : "first");

            runner::StopRequests stops;
            std::mutex mu;
            std::condition_variable cv;
            runner::RunControls::Observers ctrl_obs;
            ctrl_obs.on_state = [&](const runner::RunState&) { cv.notify_all(); };
            runner::RunControls controls(stops, /*start_paused=*/true, std::move(ctrl_obs),
                                         /*scenario=*/false, /*allow_scenarios=*/true);
            controls.set_control_server(true);
            DummyControlEndpoint endpoint;

            std::string driver_err;
            std::thread driver([&] {
                const auto wait_for_state = [&](auto pred) {
                    const auto deadline = std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(10s);
                    while (std::chrono::steady_clock::now() < deadline)
                    {
                        const runner::RunState st = controls.state();
                        if (pred(st))
                        {
                            return true;
                        }
                        if (st.phase == runner::Phase::Ended)
                        {
                            return false;
                        }
                        std::unique_lock lock(mu);
                        cv.wait_for(lock, 5ms);
                    }
                    return false;
                };

                if (!wait_for_state([](const runner::RunState& s) {
                        return s.holding || (s.phase == runner::Phase::Running && s.paused);
                    }))
                {
                    driver_err = "timed out waiting for initial pause";
                    stops.request(runner::stop_source::kStopCommand);
                    return;
                }
                if (controls.state().holding)
                {
                    runner::DynamicScenarioRequest held_req;
                    held_req.command_id = 99;
                    held_req.yaml = dyn_yaml;
                    const runner::Command held_sub = controls.submit_dynamic_scenario(held_req, "stdin");
                    if (held_sub.accepted || held_sub.reason != runner::reason::kNotSetUp)
                    {
                        driver_err = "expected held submit_dynamic_scenario refusal with not-set-up, got accepted=" +
                                     std::string(held_sub.accepted ? "true" : "false") + " reason=" + held_sub.reason;
                        stops.request(runner::stop_source::kStopCommand);
                        return;
                    }
                }

                // Step past step 0 so dynamic scenario submission is allowed (`paused_at_ms >= 10`).
                runner::Command ru = runner::Command::make("run_until", 1);
                ru.at_ms = 10;
                const runner::Command ru_res = controls.time().apply(ru, "stdin");
                if (!ru_res.accepted)
                {
                    driver_err = "run_until 10 refused: " + ru_res.reason + " " + ru_res.message;
                    stops.request(runner::stop_source::kStopCommand);
                    return;
                }
                if (!wait_for_state([](const runner::RunState& s) {
                        return s.phase == runner::Phase::Running && s.paused && s.paused_at_ms.has_value() &&
                               *s.paused_at_ms >= 10;
                    }))
                {
                    driver_err = "timed out waiting for pause >= 10ms";
                    stops.request(runner::stop_source::kStopCommand);
                    return;
                }

                runner::DynamicScenarioRequest dyn_req;
                dyn_req.command_id = 2;
                dyn_req.yaml = dyn_yaml;
                const runner::Command sub = controls.submit_dynamic_scenario(dyn_req, "stdin");
                if (!sub.accepted)
                {
                    driver_err = "submit_dynamic_scenario refused: " + sub.reason + " " + sub.message;
                    stops.request(runner::stop_source::kStopCommand);
                    return;
                }

                static_cast<void>(controls.time().apply(runner::Command::make("resume", 3), "stdin"));
            });

            launch::RunRequest req;
            req.host.config = process::utf8_from_path(dir / "sim.yaml");
            req.intent.start_paused = true;
            req.intent.allow_scenarios = true;
            req.intent.record_can = true;
            req.intent.stop_at_ms = 120;
            runner::RunObservers obs;
            obs.write_line = [](std::string_view) {};
            launch::RunLent lent;
            lent.controls = &controls;
            lent.control_endpoint = &endpoint;

            const launch::RunReport rep = launch::run_file(req, obs, lent);
            driver.join();
            require(driver_err.empty(), "dynamic multi-ECU driver failed: " + driver_err);
            require(rep.run.has_value() && rep.run->scenario.dynamic_results.size() == 1,
                    "expected 1 dynamic multi-ECU result");
            require(rep.run->scenario.can_log != nullptr, "expected CanRingLog in dynamic multi-ECU run");

            const auto& dyn_res = rep.run->scenario.dynamic_results[0].result;
            require(dyn_res.status ==
                        (match_any ? scenario::ScenarioStatus::Passed : scenario::ScenarioStatus::Failed),
                    "dynamic multi-ECU verdict mismatch on iter " + std::to_string(iter));
            require(dyn_res.steps.size() == 3 && dyn_res.steps[2].can_evidence.has_value(),
                    "dynamic multi-ECU missing can_evidence");
            const auto& ev = *dyn_res.steps[2].can_evidence;
            if (match_any)
            {
                require(ev.sa == 0x11u && ev.matched_count == 2 && ev.seq == std::optional<std::uint64_t>{2},
                        "dynamic multi-ECU match:any must deterministically pass on SenderB with first_seq=2");
            }
            else
            {
                require(ev.sa == 0x10u && ev.matched_count == 1 && ev.seq == std::optional<std::uint64_t>{1},
                        "dynamic multi-ECU match:first must deterministically fail on SenderA with first_seq=1");
            }

            can_log::CanQueryRequest q;
            q.allow_unbounded = true;
            const auto qr = rep.run->scenario.can_log->query(q);
            require(qr.items.size() == 2, "expected 2 frames in dynamic multi-ECU CanRingLog");
            require(qr.items[0].seq == 1 && (qr.items[0].id & 0xFFu) == 0x10u,
                    "dynamic multi-ECU CanRingLog seq 1 must be SenderA (SA 0x10)");
            require(qr.items[1].seq == 2 && (qr.items[1].id & 0xFFu) == 0x11u,
                    "dynamic multi-ECU CanRingLog seq 2 must be SenderB (SA 0x11)");
        }
    }
}

// -------------------------------------------------------------------------------------------------
// Part 7: Mid-transfer dynamic expect_can for >1500ms BAM (31/32/60 pkts, K-1), CTS(0) hold RTS/CTS
//         (F-1a), >4096 same-bus other-SA TP flood (F-1b), and RTS/CTS [from_ns, to_ns] parity (F-4)
// -------------------------------------------------------------------------------------------------
void part_dynamic_long_tp_and_rts_window(const fs::path& ecu, const fs::path& root)
{
    const auto run_dynamic_tp_case = [&](const std::string& case_tag, const std::string& participant_name,
                                         std::int64_t pause_at_ms, std::int64_t within_ms, std::int64_t stop_at_ms,
                                         bool record_can) -> launch::RunReport {
        const fs::path dir = root / case_tag;
        std::error_code ec;
        fs::remove_all(dir, ec);
        fs::create_directories(dir);
        write_text(dir / "codecs" / "bus.yaml", kCodecYaml);

        std::string sim = "vehicle_sil_simulation: 3\nnetworks:\n";
        sim += "  - name: CAN_MAIN\n    kind: can\n    codecs:\n      - file: codecs/bus.yaml\n";
        sim += "  - name: CAN_AUX\n    kind: can\n";
        sim += "participants:\n";
        sim += "  - name: " + participant_name + "\n";
        sim += "    command: [" + yaml_quote(process::shown_path(ecu)) + "]\n";
        write_text(dir / "sim.yaml", sim);

        std::string dyn_yaml = "vehicle_sil_scenario: 2\nname: " + case_tag + "\nsteps:\n";
        dyn_yaml += "  - at_ms: 0\n";
        dyn_yaml += "    expect_can:\n";
        dyn_yaml += "      network: CAN_MAIN\n";
        dyn_yaml += "      match: first\n";
        dyn_yaml += "      j1939:\n";
        dyn_yaml += "        message: LongBamMsg\n";
        dyn_yaml += "        pgn: 0xFF20\n";
        dyn_yaml += "        sa: 0x10\n";
        dyn_yaml += "      expect:\n";
        dyn_yaml += "        HighWord: 900\n";
        dyn_yaml += "    within_ms: " + std::to_string(within_ms) + "\n";

        runner::StopRequests stops;
        std::mutex mu;
        std::condition_variable cv;
        runner::RunControls::Observers ctrl_obs;
        ctrl_obs.on_state = [&](const runner::RunState&) { cv.notify_all(); };
        runner::RunControls controls(stops, /*start_paused=*/true, std::move(ctrl_obs),
                                     /*scenario=*/false, /*allow_scenarios=*/true);
        DummyControlEndpoint endpoint;
        if (record_can)
        {
            controls.set_control_server(true);
        }

        std::string driver_err;
        std::thread driver([&] {
            const auto wait_for_state = [&](auto pred) {
                const auto deadline = std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(60s);
                while (std::chrono::steady_clock::now() < deadline)
                {
                    const runner::RunState st = controls.state();
                    if (pred(st))
                    {
                        return true;
                    }
                    if (st.phase == runner::Phase::Ended)
                    {
                        return false;
                    }
                    std::unique_lock lock(mu);
                    cv.wait_for(lock, 5ms);
                }
                return false;
            };

            if (!wait_for_state([](const runner::RunState& s) {
                    return s.holding || (s.phase == runner::Phase::Running && s.paused);
                }))
            {
                driver_err = "timed out waiting for initial pause";
                stops.request(runner::stop_source::kStopCommand);
                return;
            }

            runner::Command ru = runner::Command::make("run_until", 1);
            ru.at_ms = pause_at_ms;
            const runner::Command ru_res = controls.time().apply(ru, "stdin");
            if (!ru_res.accepted)
            {
                driver_err = "run_until refused: " + ru_res.reason + " " + ru_res.message;
                stops.request(runner::stop_source::kStopCommand);
                return;
            }

            if (!wait_for_state([pause_at_ms](const runner::RunState& s) {
                    return s.phase == runner::Phase::Running && s.paused && s.paused_at_ms.has_value() &&
                           *s.paused_at_ms >= pause_at_ms;
                }))
            {
                driver_err = "timed out waiting for pause >= " + std::to_string(pause_at_ms) + " ms";
                stops.request(runner::stop_source::kStopCommand);
                return;
            }

            runner::DynamicScenarioRequest dyn_req;
            dyn_req.command_id = 2;
            dyn_req.yaml = dyn_yaml;
            const runner::Command sub = controls.submit_dynamic_scenario(dyn_req, "stdin");
            if (!sub.accepted)
            {
                driver_err = "submit_dynamic_scenario refused: " + sub.reason + " " + sub.message;
                stops.request(runner::stop_source::kStopCommand);
                return;
            }

            static_cast<void>(controls.time().apply(runner::Command::make("resume", 3), "stdin"));
        });

        launch::RunRequest req;
        req.host.config = process::utf8_from_path(dir / "sim.yaml");
        req.intent.start_paused = true;
        req.intent.allow_scenarios = true;
        req.intent.record_can = record_can;
        req.intent.stop_at_ms = stop_at_ms;
        runner::RunObservers obs;
        obs.write_line = [](std::string_view) {};
        launch::RunLent lent;
        lent.controls = &controls;
        if (record_can)
        {
            lent.control_endpoint = &endpoint;
        }

        launch::RunReport rep = launch::run_file(req, obs, lent);
        driver.join();
        require(driver_err.empty(), case_tag + " driver failed: " + driver_err);
        return rep;
    };

    // 7a. K-1: 50 ms BAM across 31, 32 (> 1500 ms boundary), and 60 packets (3000 ms),
    //     mid-transfer dynamic attach + early-attach control, with --record-can OFF and ON.
    struct LongBamCase
    {
        const char* participant;
        std::uint8_t pkts;
        bool early;
    };
    for (const LongBamCase tc : {
             LongBamCase{"LongBam31", 31, false},
             LongBamCase{"LongBam32", 32, false},
             LongBamCase{"LongBam60", 60, false},
             LongBamCase{"LongBam60", 60, true},
         })
    {
        const std::int64_t last_dt_ms = 50 + static_cast<std::int64_t>(tc.pkts) * 50;
        const std::int64_t pause_ms = tc.early ? 10 : (last_dt_ms - 40);
        const std::int64_t within_ms = tc.early ? (last_dt_ms + 200) : 200;
        const std::int64_t stop_ms = last_dt_ms + 150;

        for (const bool record_can : {false, true})
        {
            const std::string tag = std::string("k1_") + tc.participant + (tc.early ? "_early" : "_mid") +
                                    (record_can ? "_on" : "_off");
            const launch::RunReport rep =
                run_dynamic_tp_case(tag, tc.participant, pause_ms, within_ms, stop_ms, record_can);
            require(rep.result() == launch::RunResult::Passed,
                    tag + " run failed:\n" + launch::format_run_text(rep));
            require(rep.run.has_value() && rep.run->scenario.dynamic_results.size() == 1,
                    tag + " missing dynamic result");
            const auto& dyn = rep.run->scenario.dynamic_results[0].result;
            require(dyn.status == scenario::ScenarioStatus::Passed, tag + " dynamic scenario must PASS");
            require(dyn.steps.size() == 1 && dyn.steps[0].at == SimTime{std::chrono::milliseconds(last_dt_ms)},
                    tag + " unexpected completion timestamp");
            const auto& ev = *dyn.steps[0].can_evidence;
            require(ev.started_at == SimTime{50ms} && ev.at == SimTime{std::chrono::milliseconds(last_dt_ms)},
                    tag + " evidence timestamps mismatch");
            if (record_can)
            {
                const auto exp_last = static_cast<std::uint64_t>(tc.pkts) + 1u;
                require(ev.seq == std::optional<std::uint64_t>{1} &&
                            ev.last_seq == std::optional<std::uint64_t>{exp_last},
                        tag + " seq/last_seq mismatch");
                can_log::CanJ1939MessagesRequest jq;
                jq.allow_unbounded = true;
                const auto msgs = can_log::query_j1939_messages(*rep.run->scenario.can_log, jq);
                require(msgs.items.size() == 1 && msgs.items[0].status == can_log::CanJ1939MessageStatus::Complete &&
                            msgs.items[0].first_seq == 1 && msgs.items[0].last_seq == exp_last,
                        tag + " CanRingLog parity mismatch");
            }
            else
            {
                require(!ev.seq.has_value() && !ev.last_seq.has_value(), tag + " OFF must omit seq/last_seq");
            }
        }
    }

    // 7b. F-1a: RTS/CTS with 4 x 400ms legal CTS(0) holds (EOM_ACK @ 1850 ms > 1500 ms),
    //     mid-transfer attach at p=1710ms (origin=1720ms) and early-attach control at p=10ms (origin=20ms),
    //     with --record-can OFF and ON.
    for (const bool early : {false, true})
    {
        for (const bool record_can : {false, true})
        {
            const std::string tag =
                std::string("f1a_cts_hold_") + (early ? "early" : "mid") + (record_can ? "_on" : "_off");
            const std::int64_t pause_ms = early ? 10 : 1710;
            const std::int64_t within_ms = early ? 2000 : 300;
            const launch::RunReport rep =
                run_dynamic_tp_case(tag, "CtsHoldRts", pause_ms, within_ms, 2000, record_can);
            require(rep.result() == launch::RunResult::Passed,
                    tag + " run failed:\n" + launch::format_run_text(rep));
            const auto& dyn = rep.run->scenario.dynamic_results[0].result;
            require(dyn.status == scenario::ScenarioStatus::Passed, tag + " dynamic scenario must PASS");
            require(dyn.steps[0].at == SimTime{1850ms}, tag + " must pass at EOM_ACK 1850 ms");
            const auto& ev = *dyn.steps[0].can_evidence;
            require(ev.started_at == SimTime{50ms} && ev.at == SimTime{1800ms} && ev.ack_at == SimTime{1850ms} &&
                        ev.observable_at == SimTime{1850ms},
                    tag + " RTS/CTS timestamps mismatch");
            if (record_can)
            {
                require(ev.seq == std::optional<std::uint64_t>{1} && ev.last_seq == std::optional<std::uint64_t>{10},
                        tag + " RTS/CTS seq=1..10 mismatch");
                can_log::CanJ1939MessagesRequest jq;
                jq.filter.from_ns = to_ns(SimTime{1810ms});
                jq.filter.to_ns = to_ns(SimTime{1900ms});
                const auto msgs = can_log::query_j1939_messages(*rep.run->scenario.can_log, jq);
                require(msgs.items.size() == 1 && msgs.items[0].first_seq == 1 && msgs.items[0].last_seq == 10,
                        tag + " CanRingLog F-4 observable window query mismatch");
            }
        }
    }

    // 7c. F-1b: Short 3-packet BAM (50..780 ms) concurrent with 4,200 (> 4,096) same-bus other-SA TP frames,
    //     mid-transfer attach at p=760ms (origin=770ms), with --record-can OFF and ON.
    for (const bool record_can : {false, true})
    {
        const std::string tag = std::string("f1b_flood_") + (record_can ? "on" : "off");
        const launch::RunReport rep = run_dynamic_tp_case(tag, "FloodBam", 760, 100, 900, record_can);
        require(rep.result() == launch::RunResult::Passed,
                tag + " run failed:\n" + launch::format_run_text(rep));
        const auto& dyn = rep.run->scenario.dynamic_results[0].result;
        require(dyn.status == scenario::ScenarioStatus::Passed, tag + " dynamic scenario must PASS");
        require(dyn.steps[0].at == SimTime{780ms}, tag + " must pass at 780 ms");
        const auto& ev = *dyn.steps[0].can_evidence;
        require(ev.started_at == SimTime{50ms} && ev.at == SimTime{780ms}, tag + " timestamps mismatch");
        if (record_can)
        {
            require(ev.seq == std::optional<std::uint64_t>{1} && ev.last_seq == std::optional<std::uint64_t>{4204},
                    tag + " expected seq=1..4204");
            can_log::CanJ1939MessagesRequest jq;
            jq.filter.pgns = {0xFF20u};
            jq.filter.sas = {0x10u};
            jq.allow_unbounded = true;
            const auto msgs = can_log::query_j1939_messages(*rep.run->scenario.can_log, jq);
            require(msgs.items.size() == 1 && msgs.items[0].first_seq == 1 && msgs.items[0].last_seq == 4204,
                    tag + " CanRingLog parity mismatch");
        }
    }

    // 7d. F-4 end-to-end: RTS/CTS with DT#3@50ms, EOM_ACK@200ms matched by expect_can in [100, 250 ms],
    //     queried via [from_ns=100ms, to_ns=250ms] (Forward & Backward) on both live CanRingLog and saved .canlog!
    {
        const fs::path dir = setup_workspace(ecu, root / "f4_rts_cts_window_e2e");
        const fs::path scen = dir / "scenarios" / "f4_rts_window.yaml";
        write_text(scen, R"(
vehicle_sil_scenario: 2
name: F-4 RTS/CTS delayed EOM_ACK window parity
steps:
  - at_ms: 0
    set: { Tester.mode: 22, Tester.trigger: 1 }
  - at_ms: 100
    expect_can:
      network: CAN_MAIN
      match: first
      j1939:
        message: LongBamMsg
        pgn: 0xFF20
        sa: 0x10
      expect:
        HighWord: 900
    within_ms: 150
)");
        const fs::path tl_path = dir / "f4.timeline.json";
        const launch::RunReport rep = run_scenario(dir, scen, /*record_can=*/true, tl_path, /*stop_at_ms=*/300);
        require(rep.result() == launch::RunResult::Passed, "F-4 E2E run failed:\n" + launch::format_run_text(rep));
        const auto& step = find_expect_can_step(rep);
        require(step.at == SimTime{200ms}, "F-4 expect_can must pass at observable_at 200 ms");
        require(step.can_evidence.has_value(), "F-4 missing can_evidence");
        const auto& ev = *step.can_evidence;
        require(ev.started_at == SimTime{10ms} && ev.at == SimTime{50ms} && ev.ack_at == SimTime{200ms} &&
                    ev.observable_at == SimTime{200ms} && ev.seq == std::optional<std::uint64_t>{1} &&
                    ev.last_seq == std::optional<std::uint64_t>{6},
                "F-4 can_evidence mismatch");

        can_log::CanLogFileReader reader;
        require(reader.open(can_log::can_log_path_for(tl_path)).empty(), "F-4 open .canlog failed");
        for (const auto dir_scan : {can_log::CanScanDirection::Forward, can_log::CanScanDirection::Backward})
        {
            can_log::CanJ1939MessagesRequest jq;
            jq.direction = dir_scan;
            jq.filter.pgns = {0xFF20u};
            jq.filter.from_ns = to_ns(SimTime{100ms});
            jq.filter.to_ns = to_ns(SimTime{250ms});

            const auto live_msgs = can_log::query_j1939_messages(*rep.run->scenario.can_log, jq);
            const auto file_msgs = can_log::query_j1939_messages(reader, jq);
            require(live_msgs.items.size() == 1 && file_msgs.items.size() == 1,
                    "F-4 query_j1939_messages(from=100ms, to=250ms) must return 1 RTS/CTS message");
            require(live_msgs.items[0].first_seq == 1 && file_msgs.items[0].first_seq == 1 &&
                        file_msgs.items[0].at_ns == to_ns(SimTime{50ms}) &&
                        file_msgs.items[0].ack_at_ns == std::optional<std::int64_t>{to_ns(SimTime{200ms})},
                    "F-4 returned RTS/CTS timestamps/seq mismatch");
        }
    }
}

} // namespace

static int run_case(int argc, char** argv)
{
    if (argc != 4)
    {
        std::fprintf(stderr, "usage: %s <ecu> <scratch> <part>\n", argc > 0 ? argv[0] : "test");
        return 2;
    }
    try
    {
        const fs::path ecu = argv[1];
        const fs::path scratch = argv[2];
        const std::string part = argv[3];

        if (part == "acceptance_ab_and_test_file")
        {
            part_acceptance_ab_and_test_file(ecu, scratch);
        }
        else if (part == "burst_and_immediate_step")
        {
            part_burst_and_immediate_step(ecu, scratch);
        }
        else if (part == "record_can_parity_and_trace_seq")
        {
            part_record_can_parity_and_trace_seq(ecu, scratch);
        }
        else if (part == "raw_can_and_bus_sa_filtering")
        {
            part_raw_can_and_bus_sa_filtering(ecu, scratch);
        }
        else if (part == "tp_bam_aborted_deadline_and_consecutive")
        {
            part_tp_bam_aborted_deadline_and_consecutive(ecu, scratch);
        }
        else if (part == "determinism_dynamic_tp_and_live_cutoff")
        {
            part_determinism_dynamic_tp_and_live_cutoff(ecu, scratch);
        }
        else if (part == "dynamic_long_tp_and_rts_window")
        {
            part_dynamic_long_tp_and_rts_window(ecu, scratch);
        }
        else
        {
            std::fprintf(stderr, "unknown part: %s\n", part.c_str());
            return 2;
        }
        return 0;
    }
    catch (const std::exception& e)
    {
        std::fprintf(stderr, "FAIL: %s\n", e.what());
        return 1;
    }
}

int main(int argc, char** argv)
{
    vehicle_sil::test::FailureTrace capture("launch_can_assertions", argc > 1 ? argv[argc - 1] : "unknown");
    return capture.finish(run_case(argc, argv));
}
