// SPDX-License-Identifier: MIT
//
// Unit tests for B4 fixed-time parallel output formatting (run --json, scenario text,
// scenario_step members, timeline.json) and RunReport / assess_run verdicts, including
// strict byte-for-byte backward compatibility for legacy sequential scenarios.
#include "test_harness.hpp"
#include "format/check_format.hpp"

#include "vehicle_sil/json/json_writer.hpp"
#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/launch/timeline_format.hpp"
#include "vehicle_sil/runner/detail/run_detail.hpp"
#include "vehicle_sil/scenario/scenario.hpp"
#include "vehicle_sil/scenario/scenario_result.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <rapidyaml.hpp>

#include <chrono>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::config;
using namespace vehicle_sil::launch;
using namespace vehicle_sil::runner;
using namespace vehicle_sil::scenario;

SimTime ms(std::int64_t value) { return SimTime{} + std::chrono::milliseconds(value); }

Scenario make_parallel_scenario_model()
{
    Scenario sc;
    sc.name = "boom and arm";
    sc.participants.push_back(ScenarioParticipant{"Joystick", 10ms});
    sc.participants.push_back(ScenarioParticipant{"Body", 10ms});

    ScenarioVariable vx;
    vx.participant = 0;
    vx.name = "X";
    vx.source = "X";
    vx.type = control::ValueType::Real;
    vx.text = "Joystick.X";
    sc.variables.push_back(vx);

    ScenarioVariable vy;
    vy.participant = 0;
    vy.name = "Y";
    vy.source = "Y";
    vy.type = control::ValueType::Real;
    vy.text = "Joystick.Y";
    sc.variables.push_back(vy);

    ScenarioVariable sw;
    sw.participant = 1;
    sw.name = "switch";
    sw.source = "switch";
    sw.type = control::ValueType::Bool;
    sw.text = "Body.switch";
    sc.variables.push_back(sw);

    ScenarioVariable done;
    done.participant = 1;
    done.name = "complete";
    done.source = "complete";
    done.type = control::ValueType::Bool;
    done.text = "Body.complete";
    sc.variables.push_back(done);

    ScenarioStep s1;
    s1.kind = StepKind::Ramp;
    s1.line = 6;
    s1.text = "ramp Joystick.Y from 0 to 80 over 3000 ms";
    sc.steps.push_back(s1);

    ScenarioStep s2;
    s2.kind = StepKind::Set;
    s2.line = 9;
    s2.text = "set Body.switch = true";
    sc.steps.push_back(s2);

    ScenarioStep s3;
    s3.kind = StepKind::Set;
    s3.line = 12;
    s3.text = "set Body.complete = true";
    sc.steps.push_back(s3);

    ScenarioStep s4;
    s4.kind = StepKind::Set;
    s4.line = 14;
    s4.text = "set Body.complete = false";
    sc.steps.push_back(s4);

    ScenarioParallelGroup grp;
    grp.name = "boom and arm";
    grp.file = "templates/op.yaml";
    grp.line = 4;
    grp.first_step = 0;
    grp.step_count = 2;
    grp.length_ms = 3000;
    grp.branch_first_steps = {0, 1};
    grp.start_order = {{0, 0}, {500, 1}};
    sc.parallel_groups.push_back(grp);

    return sc;
}

ScenarioRun make_parallel_scenario_run()
{
    ScenarioRun run;
    run.file = "scenarios/parallel.yaml";
    run.name = "boom and arm";
    run.status = ScenarioStatus::Failed;
    run.over_at = ms(3010);
    run.failed_at = ms(3000);

    ScenarioParallelGroupRun g1;
    g1.group = 1;
    g1.name = "boom and arm";
    g1.file = "templates/op.yaml";
    g1.line = 4;
    g1.origin = ms(0);
    g1.join = ms(3000);
    g1.status = StepStatus::Failed;
    g1.call_stack.push_back(SourceFrame{"scenarios/parallel.yaml", 10, "run op", {}});
    run.parallel_groups.push_back(g1);

    ScenarioParallelGroupRun g2;
    g2.group = 2;
    g2.line = 18;
    g2.origin = std::nullopt;
    g2.join = std::nullopt;
    g2.status = StepStatus::NotRun;
    run.parallel_groups.push_back(g2);

    ScenarioStepRun st1;
    st1.index = 1;
    st1.file = "templates/op.yaml";
    st1.line = 6;
    st1.kind = StepKind::Ramp;
    st1.status = StepStatus::Failed;
    st1.issued = true;
    st1.parallel = ParallelLeafRef{1, 1, 1};
    st1.text = "ramp Joystick.Y from 0 to 80 over 3000 ms";
    st1.start = ms(0);
    st1.at = ms(3000);
    st1.end = ms(3000);
    st1.code = "scenario-write";
    st1.message = "Joystick.Y apply time mismatch / cancelled";
    StepFailure fail;
    // Write 0: applied=true, expected=20, actual=16 (applied fact preserved on time mismatch)
    fail.writes.push_back(StepFailedWrite{"Joystick.X", ms(20), control::Value{10.0}, true,
                                          "applied at 16 ms instead of expected 20 ms", ms(20), ms(16)});
    // Write 1: explicit Cancelled(0) -> applied=false, actual_apply_at=nullopt
    fail.writes.push_back(StepFailedWrite{"Joystick.Y", ms(3000), control::Value{80.0}, false,
                                          "cancelled (0 applied)", ms(3000), std::nullopt});
    // Write 2: Cancelled(unknown) -> applied=nullopt, actual_apply_at=nullopt
    fail.writes.push_back(StepFailedWrite{"Body.switch", ms(3000), control::Value{true}, std::nullopt,
                                          "cancelled (applied count unknown)", ms(3000), std::nullopt});
    st1.failure = std::move(fail);
    run.steps.push_back(std::move(st1));

    ScenarioStepRun st2;
    st2.index = 2;
    st2.file = "templates/op.yaml";
    st2.line = 9;
    st2.kind = StepKind::Set;
    st2.status = StepStatus::Passed;
    st2.issued = true;
    st2.parallel = ParallelLeafRef{1, 2, 1};
    st2.text = "set Body.switch = true";
    st2.start = ms(500);
    st2.at = ms(500);
    st2.end = ms(500);
    run.steps.push_back(std::move(st2));

    // Post-parallel 3010 step: issued=true, unfinished
    ScenarioStepRun st3;
    st3.index = 3;
    st3.line = 12;
    st3.kind = StepKind::Set;
    st3.status = StepStatus::Unfinished;
    st3.issued = true;
    st3.text = "set Body.complete = true";
    st3.start = ms(3010);
    run.steps.push_back(std::move(st3));

    // Post-parallel 3020 step: issued=false, not_run
    ScenarioStepRun st4;
    st4.index = 4;
    st4.line = 14;
    st4.kind = StepKind::Set;
    st4.status = StepStatus::NotRun;
    st4.issued = false;
    st4.text = "set Body.complete = false";
    run.steps.push_back(std::move(st4));

    return run;
}

RunReport make_report_with_outcome(RunOutcome outcome)
{
    RunReport report;
    report.check.file = "sim.yaml";
    report.check.config.emplace();
    report.findings = runner::assess_run(outcome);
    report.run = std::move(outcome);
    return report;
}

ryml::Tree parse_json_tree(const std::string& json)
{
    return ryml::parse_in_arena(ryml::csubstr(json.data(), json.size()));
}

} // namespace

TEST_CASE(scenario_parallel_format_json_text_and_timeline)
{
    const Scenario sc = make_parallel_scenario_model();
    const ScenarioRun run = make_parallel_scenario_run();

    // 1. run --json formatting
    RunOutcome outcome;
    outcome.scenario.result = run;
    const RunReport report = make_report_with_outcome(outcome);
    const std::string run_json = format_run_json(report);
    const ryml::Tree run_tree = parse_json_tree(run_json);
    const ryml::ConstNodeRef sc_node = run_tree.rootref()["scenario"];
    CHECK(sc_node.has_child("parallel_groups"));
    const ryml::ConstNodeRef groups = sc_node["parallel_groups"];
    CHECK_EQ(groups.num_children(), std::size_t{2});

    // Group 1: named, template file, call_stack, origin=0, join=3000, failed
    CHECK(std::string(groups[0]["group"].val().str, groups[0]["group"].val().len) == "1");
    CHECK(std::string(groups[0]["name"].val().str, groups[0]["name"].val().len) == "boom and arm");
    CHECK(std::string(groups[0]["file"].val().str, groups[0]["file"].val().len) == "templates/op.yaml");
    CHECK(std::string(groups[0]["line"].val().str, groups[0]["line"].val().len) == "4");
    CHECK(std::string(groups[0]["origin_ms"].val().str, groups[0]["origin_ms"].val().len) == "0");
    CHECK(std::string(groups[0]["join_ms"].val().str, groups[0]["join_ms"].val().len) == "3000");
    CHECK(std::string(groups[0]["status"].val().str, groups[0]["status"].val().len) == "failed");
    CHECK(groups[0].has_child("call_stack"));
    CHECK_EQ(groups[0]["call_stack"].num_children(), std::size_t{1});

    // Group 2: unnamed, root file, not opened (origin_ms=null, join_ms=null), no call_stack
    CHECK(!groups[1].has_child("name"));
    CHECK(!groups[1].has_child("file"));
    CHECK(!groups[1].has_child("call_stack"));
    CHECK(std::string(groups[1]["origin_ms"].val().str, groups[1]["origin_ms"].val().len) == "null");
    CHECK(std::string(groups[1]["join_ms"].val().str, groups[1]["join_ms"].val().len) == "null");
    CHECK(std::string(groups[1]["status"].val().str, groups[1]["status"].val().len) == "not_run");

    // Steps: parallel coordinates only on leaves; issued on every step (true for 3010, false for 3020)
    const ryml::ConstNodeRef steps = sc_node["steps"];
    CHECK_EQ(steps.num_children(), std::size_t{4});
    CHECK(steps[0].has_child("parallel"));
    CHECK(std::string(steps[0]["parallel"]["group"].val().str, steps[0]["parallel"]["group"].val().len) == "1");
    CHECK(std::string(steps[0]["parallel"]["branch"].val().str, steps[0]["parallel"]["branch"].val().len) == "1");
    CHECK(std::string(steps[0]["parallel"]["leaf"].val().str, steps[0]["parallel"]["leaf"].val().len) == "1");
    CHECK(std::string(steps[0]["issued"].val().str, steps[0]["issued"].val().len) == "true");
    CHECK(steps[1].has_child("parallel"));
    CHECK(std::string(steps[1]["parallel"]["branch"].val().str, steps[1]["parallel"]["branch"].val().len) == "2");
    CHECK(!steps[2].has_child("parallel"));
    CHECK(std::string(steps[2]["issued"].val().str, steps[2]["issued"].val().len) == "true");
    CHECK(!steps[3].has_child("parallel"));
    CHECK(std::string(steps[3]["issued"].val().str, steps[3]["issued"].val().len) == "false");

    // Failed writes: expected_apply_ms & actual_apply_ms, plus applied=true / false / null
    const ryml::ConstNodeRef writes = steps[0]["failure"]["writes"];
    CHECK_EQ(writes.num_children(), std::size_t{3});
    CHECK(std::string(writes[0]["applied"].val().str, writes[0]["applied"].val().len) == "true");
    CHECK(std::string(writes[0]["expected_apply_ms"].val().str, writes[0]["expected_apply_ms"].val().len) == "20");
    CHECK(std::string(writes[0]["actual_apply_ms"].val().str, writes[0]["actual_apply_ms"].val().len) == "16");
    CHECK(std::string(writes[1]["applied"].val().str, writes[1]["applied"].val().len) == "false");
    CHECK(std::string(writes[1]["expected_apply_ms"].val().str, writes[1]["expected_apply_ms"].val().len) == "3000");
    CHECK(std::string(writes[1]["actual_apply_ms"].val().str, writes[1]["actual_apply_ms"].val().len) == "null");
    CHECK(std::string(writes[2]["applied"].val().str, writes[2]["applied"].val().len) == "null");
    CHECK(std::string(writes[2]["expected_apply_ms"].val().str, writes[2]["expected_apply_ms"].val().len) == "3000");
    CHECK(std::string(writes[2]["actual_apply_ms"].val().str, writes[2]["actual_apply_ms"].val().len) == "null");

    // 2. scenario_text keeps leaf step count (4, not double-counting parents) and shows parallel group summary
    const std::string text = launch::detail::scenario_text(run);
    CHECK(text.find("1 of 4 steps passed") != std::string::npos);
    CHECK(text.find("parallel group #1 (boom and arm) at templates/op.yaml:4: FAILED (0..3000 ms)") != std::string::npos);
    CHECK(text.find("parallel group #2 at line 18: not run") != std::string::npos);

    // 3. write_scenario_step_members (shared with scenario_step events)
    {
        vehicle_sil::json::JsonWriter w(true);
        w.begin_object();
        launch::detail::write_scenario_step_members(w, run.steps[0]);
        w.end_object();
        const std::string leaf_ev = w.take();
        CHECK(leaf_ev.find("\"parallel\":{\"group\":1,\"branch\":1,\"leaf\":1}") != std::string::npos);
    }
    {
        vehicle_sil::json::JsonWriter w(true);
        w.begin_object();
        launch::detail::write_scenario_step_members(w, run.steps[2]);
        w.end_object();
        const std::string seq_ev = w.take();
        CHECK(seq_ev.find("\"parallel\"") == std::string::npos);
    }

    // 4. format_timeline_json (both with TimelineRecord == nullptr fallback and with TimelineRecord)
    TimelineInput tl_input;
    tl_input.file = "sim.yaml";
    tl_input.time_step_ms = 10;
    tl_input.scenario = &sc;
    tl_input.run = &run;
    const std::string tl_json = format_timeline_json(tl_input);
    const ryml::Tree tl_tree = parse_json_tree(tl_json);
    CHECK(tl_tree.rootref()["scenario"].has_child("parallel_groups"));
    CHECK_EQ(tl_tree.rootref()["scenario"]["parallel_groups"].num_children(), std::size_t{2});
    const ryml::ConstNodeRef tl_steps = tl_tree.rootref()["steps"];
    CHECK_EQ(tl_steps.num_children(), std::size_t{4});
    CHECK(tl_steps[0].has_child("parallel"));
    CHECK(std::string(tl_steps[0]["issued"].val().str, tl_steps[0]["issued"].val().len) == "true");
    CHECK(!tl_steps[2].has_child("parallel"));
    CHECK(std::string(tl_steps[2]["issued"].val().str, tl_steps[2]["issued"].val().len) == "true");
    CHECK(!tl_steps[3].has_child("parallel"));
    CHECK(std::string(tl_steps[3]["issued"].val().str, tl_steps[3]["issued"].val().len) == "false");
    const ryml::ConstNodeRef tl_writes = tl_steps[0]["failure"]["writes"];
    CHECK_EQ(tl_writes.num_children(), std::size_t{3});
    CHECK(std::string(tl_writes[0]["expected_apply_ms"].val().str, tl_writes[0]["expected_apply_ms"].val().len) == "20");
    CHECK(std::string(tl_writes[0]["actual_apply_ms"].val().str, tl_writes[0]["actual_apply_ms"].val().len) == "16");
    CHECK(std::string(tl_writes[1]["applied"].val().str, tl_writes[1]["applied"].val().len) == "false");
    CHECK(std::string(tl_writes[2]["applied"].val().str, tl_writes[2]["applied"].val().len) == "null");
    CHECK(std::string(tl_writes[2]["actual_apply_ms"].val().str, tl_writes[2]["actual_apply_ms"].val().len) == "null");

    // Also verify TimelineRecord's TimelineFailedWrite path emits expected_apply_ms / actual_apply_ms.
    TimelineRecord rec(sc);
    TimelineFailure tf;
    tf.writes.push_back(TimelineFailedWrite{0, ms(20), control::Value{10.0}, std::nullopt, true, "mismatch",
                                            ms(20), ms(16)});
    tf.writes.push_back(TimelineFailedWrite{1, ms(3000), control::Value{80.0}, std::nullopt, std::nullopt, "cancelled",
                                            ms(3000), std::nullopt});
    rec.failed(0, std::move(tf));
    rec.close(ms(3000));
    tl_input.record = &rec;
    const std::string tl_rec_json = format_timeline_json(tl_input);
    const ryml::Tree tl_rec_tree = parse_json_tree(tl_rec_json);
    const ryml::ConstNodeRef rec_writes = tl_rec_tree.rootref()["steps"][0]["failure"]["writes"];
    CHECK_EQ(rec_writes.num_children(), std::size_t{2});
    CHECK(std::string(rec_writes[0]["expected_apply_ms"].val().str, rec_writes[0]["expected_apply_ms"].val().len) == "20");
    CHECK(std::string(rec_writes[0]["actual_apply_ms"].val().str, rec_writes[0]["actual_apply_ms"].val().len) == "16");
    CHECK(std::string(rec_writes[1]["applied"].val().str, rec_writes[1]["applied"].val().len) == "null");
    CHECK(std::string(rec_writes[1]["actual_apply_ms"].val().str, rec_writes[1]["actual_apply_ms"].val().len) == "null");
}

TEST_CASE(scenario_sequential_format_emits_zero_parallel_keys)
{
    Scenario sc;
    sc.participants.push_back(ScenarioParticipant{"Body", 10ms});
    ScenarioVariable v;
    v.participant = 0;
    v.name = "level";
    v.source = "level";
    v.type = control::ValueType::Integer;
    v.text = "Body.level";
    sc.variables.push_back(v);
    ScenarioStep st;
    st.kind = StepKind::Set;
    st.line = 3;
    st.text = "set Body.level = 1";
    sc.steps.push_back(st);

    ScenarioRun run;
    run.file = "scenarios/seq.yaml";
    run.status = ScenarioStatus::Failed;
    run.over_at = ms(10);
    run.failed_at = ms(10);
    ScenarioStepRun sr;
    sr.index = 1;
    sr.line = 3;
    sr.kind = StepKind::Set;
    sr.status = StepStatus::Failed;
    sr.issued = true; // even if issued is true internally, sequential JSON must omit "issued"
    sr.text = "set Body.level = 1";
    sr.start = ms(0);
    sr.at = ms(10);
    sr.code = "scenario-write";
    sr.message = "refused";
    StepFailure fail;
    fail.writes.push_back(StepFailedWrite{"Body.level", ms(0), control::Value{std::int64_t{1}}, false, "refused"});
    sr.failure = std::move(fail);
    run.steps.push_back(std::move(sr));

    RunOutcome outcome;
    outcome.scenario.result = run;
    const RunReport report = make_report_with_outcome(outcome);

    const std::string run_json = format_run_json(report);
    const std::string text = launch::detail::scenario_text(run);
    TimelineInput tl_input;
    tl_input.file = "sim.yaml";
    tl_input.time_step_ms = 10;
    tl_input.scenario = &sc;
    tl_input.run = &run;
    const std::string tl_json_no_rec = format_timeline_json(tl_input);

    TimelineRecord rec(sc);
    TimelineFailure tf;
    tf.writes.push_back(TimelineFailedWrite{0, ms(0), control::Value{std::int64_t{1}}, std::nullopt, false, "refused"});
    rec.failed(0, std::move(tf));
    rec.close(ms(10));
    tl_input.record = &rec;
    const std::string tl_json_rec = format_timeline_json(tl_input);

    for (const std::string& json : {run_json, tl_json_no_rec, tl_json_rec})
    {
        CHECK(json.find("parallel_groups") == std::string::npos);
        CHECK(json.find("\"parallel\"") == std::string::npos);
        CHECK(json.find("\"issued\"") == std::string::npos);
        CHECK(json.find("expected_apply_ms") == std::string::npos);
        CHECK(json.find("actual_apply_ms") == std::string::npos);
    }
    CHECK(text.find("parallel group") == std::string::npos);
}

TEST_CASE(scenario_parallel_assess_run_and_report_verdicts)
{
    // 1. Parallel leaf failure -> Error finding and RunResult::Failed
    {
        RunOutcome outcome;
        outcome.scenario.result = make_parallel_scenario_run();
        const RunReport report = make_report_with_outcome(outcome);
        CHECK(report.result() == RunResult::Failed);
        CHECK(report.errors() >= 1);
        CHECK(report.exit_code() != 0);
    }

    // 2. Parallel scenario-level overflow failure (start_at == nullopt, over_at == nullopt, code == scenario-time-overflow)
    {
        ScenarioRun run;
        run.file = "scenarios/overflow.yaml";
        run.status = ScenarioStatus::Failed;
        run.start_at = std::nullopt;
        run.over_at = std::nullopt;
        run.code = "scenario-time-overflow";
        run.message = "the scenario anchored at 1000000000000 ms would exceed the maximum virtual time";
        RunOutcome outcome;
        outcome.scenario.result = run;
        const RunReport report = make_report_with_outcome(outcome);
        CHECK(report.result() == RunResult::Failed);
        CHECK_EQ(report.findings.size(), std::size_t{1});
        CHECK(report.findings[0].code == "scenario-time-overflow");
    }

    // 3. Defensive guard: failed parallel group without a failed leaf or scenario.code MUST still fail the RunReport
    {
        ScenarioRun run;
        run.file = "scenarios/guard.yaml";
        run.status = ScenarioStatus::Failed;
        ScenarioParallelGroupRun grp;
        grp.group = 1;
        grp.name = "sync block";
        grp.line = 7;
        grp.status = StepStatus::Failed;
        run.parallel_groups.push_back(grp);

        RunOutcome outcome;
        outcome.scenario.result = run;
        const RunReport report = make_report_with_outcome(outcome);
        CHECK(report.result() == RunResult::Failed);
        CHECK_EQ(report.findings.size(), std::size_t{1});
        CHECK(report.findings[0].severity == Severity::Error);
        CHECK(report.findings[0].code == "scenario-failed");
        CHECK_EQ(report.findings[0].line, std::size_t{7});
        CHECK(report.findings[0].message.find("parallel group #1 ('sync block')") != std::string::npos);
    }

    // 4. Pre-start scenario-not-observed (start_at == nullopt, over_at == nullopt, empty code, non-empty not_observed)
    //    emits ONLY scenario-not-observed (no spurious duplicate fallback finding) and fails RunReport.
    {
        ScenarioRun run;
        run.file = "scenarios/dyn.yaml";
        run.status = ScenarioStatus::Failed;
        run.start_at = std::nullopt;
        run.over_at = std::nullopt;
        DynamicScenarioResult dyn1;
        dyn1.scenario_id = 1;
        dyn1.result = run;
        dyn1.not_observed.push_back(ScenarioNotObserved{"Body", 50ms, 10ms, true});

        RunOutcome outcome;
        outcome.scenario.dynamic_results.push_back(std::move(dyn1));
        const RunReport report = make_report_with_outcome(outcome);
        CHECK(report.result() == RunResult::Failed);
        CHECK_EQ(report.findings.size(), std::size_t{1});
        CHECK(report.findings[0].code == "scenario-not-observed");
    }

    // 5. Failed dynamic scenario #1 followed by passed dynamic scenario #2 keeps overall RunReport as Failed
    {
        DynamicScenarioResult dyn1;
        dyn1.scenario_id = 1;
        dyn1.result = make_parallel_scenario_run();

        DynamicScenarioResult dyn2;
        dyn2.scenario_id = 2;
        dyn2.result.file = "scenarios/pass.yaml";
        dyn2.result.status = ScenarioStatus::Passed;
        dyn2.result.start_at = ms(4000);
        dyn2.result.over_at = ms(4020);
        ScenarioStepRun ok_step;
        ok_step.index = 1;
        ok_step.line = 3;
        ok_step.status = StepStatus::Passed;
        ok_step.text = "set Body.complete = true";
        dyn2.result.steps.push_back(ok_step);

        RunOutcome outcome;
        outcome.scenario.dynamic_results.push_back(std::move(dyn1));
        outcome.scenario.dynamic_results.push_back(std::move(dyn2));
        const RunReport report = make_report_with_outcome(outcome);
        CHECK(report.result() == RunResult::Failed);
        CHECK_EQ(report.errors(), std::size_t{1});
        CHECK(report.findings[0].message.find("[scenario #1]") != std::string::npos);
    }
}

TEST_CASE(scenario_prestart_failure_json_emits_code_message_and_null_start_ms)
{
    // 1. Pre-start dynamic failure (no failed step, non-empty scenario.code, start_at == nullopt, over_at == nullopt)
    //    emits "code", "message", "start_ms": null, and "over_at_ms": null in both write_scenario_json
    //    (used by serve scenario_result events) and format_run_json (scenarios[]).
    {
        ScenarioRun run;
        run.file = "scenarios/dyn_prestart.yaml";
        run.name = "prestart drift";
        run.status = ScenarioStatus::Failed;
        run.start_at = std::nullopt;
        run.over_at = std::nullopt;
        run.code = "scenario-peer-step";
        run.message = "participant 'Body' reported step 20 ms, which differs from the checked step 10 ms";

        ScenarioStepRun st;
        st.index = 1;
        st.line = 3;
        st.kind = StepKind::Set;
        st.status = StepStatus::NotRun;
        st.text = "set Body.level = 7";
        run.steps.push_back(st);

        // Live serve scenario_result event serialization path
        vehicle_sil::json::JsonWriter w(true);
        w.begin_object();
        launch::detail::write_scenario_json(w, "scenario", run, /*include_start_ms=*/true);
        w.end_object();
        const ryml::Tree ev_tree = parse_json_tree(w.take());
        const ryml::ConstNodeRef ev_sc = ev_tree.rootref()["scenario"];
        CHECK(std::string(ev_sc["status"].val().str, ev_sc["status"].val().len) == "failed");
        CHECK(std::string(ev_sc["start_ms"].val().str, ev_sc["start_ms"].val().len) == "null");
        CHECK(std::string(ev_sc["over_at_ms"].val().str, ev_sc["over_at_ms"].val().len) == "null");
        CHECK(ev_sc.has_child("code"));
        CHECK(std::string(ev_sc["code"].val().str, ev_sc["code"].val().len) == "scenario-peer-step");
        CHECK(ev_sc.has_child("message"));
        CHECK(std::string(ev_sc["message"].val().str, ev_sc["message"].val().len) == run.message);

        // RunReport format_run_json path (scenarios[])
        DynamicScenarioResult dyn;
        dyn.scenario_id = 1;
        dyn.result = run;
        RunOutcome outcome;
        outcome.scenario.allow_scenarios = true;
        outcome.scenario.dynamic_results.push_back(std::move(dyn));
        const RunReport report = make_report_with_outcome(outcome);
        CHECK(report.result() == RunResult::Failed);
        const ryml::Tree run_tree = parse_json_tree(format_run_json(report));
        const ryml::ConstNodeRef sc_node = run_tree.rootref()["scenarios"][0]["scenario"];
        CHECK(std::string(sc_node["start_ms"].val().str, sc_node["start_ms"].val().len) == "null");
        CHECK(std::string(sc_node["over_at_ms"].val().str, sc_node["over_at_ms"].val().len) == "null");
        CHECK(std::string(sc_node["code"].val().str, sc_node["code"].val().len) == "scenario-peer-step");
        CHECK(std::string(sc_node["message"].val().str, sc_node["message"].val().len) == run.message);
    }

    // 2. Sequential step-failure JSON and passing JSON must NOT emit top-level scenario.code or scenario.message.
    {
        ScenarioRun step_fail;
        step_fail.file = "scenarios/step_fail.yaml";
        step_fail.status = ScenarioStatus::Failed;
        step_fail.start_at = ms(10);
        step_fail.over_at = ms(20);
        step_fail.code = "should-not-emit-when-step-failed";
        step_fail.message = "should-not-emit-when-step-failed";
        ScenarioStepRun fs;
        fs.index = 1;
        fs.line = 3;
        fs.kind = StepKind::Expect;
        fs.status = StepStatus::Failed;
        fs.text = "expect Body.level == 1";
        fs.code = "scenario-failed";
        fs.message = "was 0";
        step_fail.steps.push_back(fs);

        vehicle_sil::json::JsonWriter w(true);
        w.begin_object();
        launch::detail::write_scenario_json(w, "scenario", step_fail, /*include_start_ms=*/true);
        w.end_object();
        const ryml::Tree tree = parse_json_tree(w.take());
        const ryml::ConstNodeRef sc_node = tree.rootref()["scenario"];
        CHECK(!sc_node.has_child("code"));
        CHECK(!sc_node.has_child("message"));
        CHECK(std::string(sc_node["start_ms"].val().str, sc_node["start_ms"].val().len) == "10");
    }
    {
        ScenarioRun passed;
        passed.file = "scenarios/pass.yaml";
        passed.status = ScenarioStatus::Passed;
        passed.start_at = ms(10);
        passed.over_at = ms(20);
        ScenarioStepRun ps;
        ps.index = 1;
        ps.line = 3;
        ps.kind = StepKind::Set;
        ps.status = StepStatus::Passed;
        ps.text = "set Body.level = 1";
        passed.steps.push_back(ps);

        vehicle_sil::json::JsonWriter w(true);
        w.begin_object();
        launch::detail::write_scenario_json(w, "scenario", passed, /*include_start_ms=*/true);
        w.end_object();
        const ryml::Tree tree = parse_json_tree(w.take());
        const ryml::ConstNodeRef sc_node = tree.rootref()["scenario"];
        CHECK(!sc_node.has_child("code"));
        CHECK(!sc_node.has_child("message"));
    }
}
