// SPDX-License-Identifier: MIT
//
// The plan of a run (vehicle_sil::runner::plan_run()) and the outcome a run begins with
// (vehicle_sil::runner::planned_outcome()): values made from a check, what the caller chose (RunChoices) and the
// limits. No process, no thread.

#include "test_harness.hpp"

#include "vehicle_sil/can_log/can_log.hpp"
#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/scenario/scenario_check.hpp"
#include "vehicle_sil/runner/run_plan.hpp"

#include <chrono>
#include <cstdint>
#include <memory>
#include <limits>
#include <optional>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

using namespace vehicle_sil::runner;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::config;
using Speed = std::optional<double>;

/// The check of a run as plan_run() takes it: the configuration's check, and the scenario that was
/// read with it (--scenario), if any.
struct Given
{
    CheckReport report;
    std::optional<ScenarioCheck> scenario;

    [[nodiscard]] const ScenarioCheck* scenario_check() const { return scenario ? &*scenario : nullptr; }
};

/// A check that passed, of ECUs that described themselves with these steps (microseconds).
Given checked(const std::vector<std::int64_t>& steps_us)
{
    Given check;
    check.report.file = "sim.yaml";
    check.report.config.emplace();
    for (std::size_t i = 0; i < steps_us.size(); ++i)
    {
        ParticipantConfig p;
        p.name = "Ecu" + std::to_string(i);
        p.line = 10 + i;
        check.report.config->participants.push_back(p);
        ParticipantResult r;
        r.status = ParticipantStatus::Described;
        r.ecu.emplace();
        r.ecu->description.name = p.name;
        r.ecu->description.step = std::chrono::microseconds(steps_us[i]);
        check.report.participants.push_back(std::move(r));
    }
    return check;
}

Given with_scenario(Given check)
{
    check.scenario.emplace();
    check.scenario->file = "drive.yaml";
    check.scenario->scenario.emplace();
    return check;
}

struct Timed
{
    std::int64_t step_ms;
    Speed speed;
    friend bool operator==(const Timed&, const Timed&) = default;
};

Timed timed(const Given& check, const RunChoices& choices)
{
    const RunPlan plan = plan_run(check.report, check.scenario_check(), "dir", choices);
    return Timed{plan.timing.time_step_ms, plan.timing.speed};
}

RunChoices at_speed(std::optional<Speed> speed)
{
    RunChoices choices;
    choices.speed = speed;
    return choices;
}

} // namespace

TEST_CASE(the_plan_has_the_speed_the_run_starts_at_and_the_step_that_goes_with_it)
{
    const Speed max{};
    Given check = checked({1000, 10000});
    CHECK(timed(check, RunChoices{}) == (Timed{1, max}));
    CHECK(timed(check, at_speed(Speed(1.0))) == (Timed{1, 1.0}));
    CHECK(timed(check, at_speed(Speed(2.0))) == (Timed{1, 2.0}));
    check.report.time_lock.locked = true;
    CHECK(timed(check, RunChoices{}) == (Timed{1, 1.0}));
    CHECK(timed(check, at_speed(max)) == (Timed{1, max}));
    CHECK(timed(check, at_speed(Speed(4.0))) == (Timed{1, 4.0}));
}

TEST_CASE(with_a_scenario_the_planned_step_is_the_same_at_every_speed)
{
    const Given check = with_scenario(checked({1000, 10000}));
    const Speed max{};
    // The speed stays what was asked for; the step is that of a run with a speed.
    CHECK(timed(check, at_speed(max)) == (Timed{1, max}));
    CHECK(timed(check, at_speed(Speed(1.0))) == (Timed{1, 1.0}));
    CHECK(timed(check, at_speed(Speed(8.0))) == (Timed{1, 8.0}));
    CHECK(timed(checked({1000, 10000}), at_speed(max)) == (Timed{1, max}));
    const RunPlan plan = plan_run(check.report, check.scenario_check(), "dir", RunChoices{});
    CHECK(plan.scenario() == &*plan.scenario_check->scenario);
    CHECK(plan_run(checked({1000}).report, nullptr, "dir", RunChoices{}).scenario() == nullptr);
}

TEST_CASE(only_the_run_with_a_stop_time_uses_it_to_resolve_the_step)
{
    Given check = checked({5000, 10000});
    RunChoices limited;
    limited.stop_at_ms = 1003;
    const RunPlan run = plan_run(check.report, nullptr, "dir", limited);
    const RunPlan free = plan_run(check.report, nullptr, "dir", RunChoices{});
    CHECK(planned_outcome(run).end.stop_at_ms == 1003);
    CHECK(!planned_outcome(free).end.stop_at_ms);
    CHECK(run.timing.time_step_ms == 1);
    CHECK(free.timing.time_step_ms == 5);
}

TEST_CASE(a_plan_refuses_invalid_or_stale_timing)
{
    Given check = checked({5000, 10000});
    const auto refused = [&check](const RunChoices& choices) {
        try
        {
            static_cast<void>(plan_run(check.report, nullptr, "dir", choices));
            return false;
        }
        catch (const std::invalid_argument&)
        {
            return true;
        }
    };
    RunChoices choices;
    choices.stop_at_ms = std::numeric_limits<std::int64_t>::min();
    CHECK(refused(choices));
    choices.stop_at_ms = 0;
    CHECK(refused(choices));
    choices.stop_at_ms.reset();
    for (const auto value : {std::chrono::milliseconds{0}, std::chrono::milliseconds{-1},
                             std::chrono::milliseconds{kMaxMillis + 1}, std::chrono::milliseconds::max()})
    {
        choices.timeout = value;
        CHECK(refused(choices));
    }
    for (const auto value : {std::chrono::milliseconds{1}, std::chrono::milliseconds{kMaxMillis}})
    {
        choices.timeout = value;
        CHECK(!refused(choices));
    }
    choices.timeout.reset();
    CHECK(!refused(choices));
    choices.stop_at_ms = 1003;
    check.report.config->time_step_ms = 5;
    CHECK(refused(choices)); // A raw report must not produce a plan that stops at 1005.
    check.report.config->time_step_ms.reset();

    choices.stop_at_ms = 1000;
    check.report.run_timing = vehicle_sil::config::detail::plan_time_step(*check.report.config, check.report, 1000);
    check.report.run_timing->late_tolerance_ms = kDefaultLateToleranceMs;
    check.report.stop_at_ms = 1000;
    check.report.start_timeout_ms = 30000;
    check.report.stop_timeout_ms = 10000;
    CHECK(!refused(choices));
    choices.stop_at_ms = 1003;
    CHECK(refused(choices));
    choices.stop_at_ms = 1000;
    choices.speed = Speed(2.0);
    CHECK(refused(choices));
    check.report.time_lock = TimeLock{true, {"CAN1"}, {}};
    check.report.checked_speed = choices.speed;
    check.report.run_timing->speed = 1.0;
    CHECK(refused(choices));
    choices.speed_is_default = true;
    CHECK(!refused(choices));
    check.report.time_lock.locked = false;
    CHECK(refused(choices));
    check.report.run_timing->speed = 2.0;
    CHECK(!refused(choices));

    choices.speed_is_default = false;
    choices.speed.reset();
    check.report.checked_speed.reset();
    check.report.run_timing->speed.reset();
    CHECK(!refused(choices));
    choices.late_tolerance_ms = 1;
    CHECK(refused(choices));
    choices.late_tolerance_ms = kDefaultLateToleranceMs;
    choices.start_paused = true;
    CHECK(refused(choices));
}

TEST_CASE(the_plan_holds_before_the_start_only_for_a_paused_start_with_a_control_server)
{
    const Given check = checked({10000});
    RunChoices choices;
    CHECK(!plan_run(check.report, check.scenario_check(), "dir", choices).holds_before_start);
    choices.start_paused = true;
    CHECK(!plan_run(check.report, check.scenario_check(), "dir", choices).holds_before_start);
    CHECK(plan_run(check.report, check.scenario_check(), "dir", choices, {}, true).holds_before_start);
    choices.start_paused = false;
    CHECK(!plan_run(check.report, check.scenario_check(), "dir", choices, {}, true).holds_before_start);
}

TEST_CASE(the_bridges_are_the_last_participants_of_the_plan_and_do_not_count_for_the_step)
{
    Given check = checked({5000});
    check.report.config->networks.emplace_back();
    check.report.config->networks.back().name = "CAN1";
    const RunChoices options = at_speed(Speed(1.0));
    const Timed without = timed(check, options);
    CHECK(without == (Timed{5, 1.0}));
    check.report.outside = {NetworkOutside{"CAN1", "vehicle_sil_vector_xl_bridge", "/t/xl", "virtual:1", "bridge.CAN1", std::nullopt}};
    const RunPlan plan = plan_run(check.report, check.scenario_check(), "dir", options);
    // A bridge has no description, and still the step is that of the ECUs.
    CHECK((Timed{plan.timing.time_step_ms, plan.timing.speed}) == without);
    CHECK(plan.config().participants.size() == 2 && plan.check.participants.size() == 2);
    if (plan.config().participants.size() != 2)
    {
        return;
    }
    CHECK(plan.config().participants[0].name == "Ecu0" && plan.config().participants[1].name == "bridge.CAN1");
    // The mark of the bridge, with what it connects: one member for each participant.
    CHECK_EQ(plan.members.size(), std::size_t{2});
    if (plan.members.size() != 2)
    {
        return;
    }
    CHECK(!plan.members[0].outside);
    CHECK(plan.members[1].outside && *plan.members[1].outside == check.report.outside[0]);
    // The check that was given is left as it was.
    CHECK_EQ(check.report.config->participants.size(), std::size_t{1});
    // The outcome begins with the same participants in the same order, and the network outside.
    const RunOutcome outcome = planned_outcome(plan);
    CHECK(outcome.participants.size() == 2 && outcome.outside.size() == 1);
    if (outcome.participants.size() != 2 || outcome.outside.size() != 1)
    {
        return;
    }
    CHECK(outcome.participants[0].name == "Ecu0" && outcome.participants[0].line == 10 && outcome.participants[0].required);
    CHECK(outcome.participants[1].name == "bridge.CAN1" && outcome.participants[1].for_network == "CAN1" &&
          !outcome.participants[1].required);
    CHECK(outcome.outside[0].network == "CAN1" && outcome.outside[0].target == "virtual:1" &&
          outcome.outside[0].participant == "bridge.CAN1" && outcome.outside[0].tool == "vehicle_sil_vector_xl_bridge");
}

TEST_CASE(a_bridge_of_the_file_counts_for_the_step_as_any_participant_with_a_step)
{
    // role: bridge in the file, not a bridge that --connect adds (the plan does not mark it): the
    // step divides its step too, 5 ms and 2 ms meet every 1 ms. Left out, the step would be 5 ms.
    Given check = checked({5000, 2000});
    check.report.config->participants[1].role = ParticipantRole::Bridge;
    const RunPlan plan = plan_run(check.report, check.scenario_check(), "dir", at_speed(Speed(1.0)));
    CHECK(plan.members.size() == 2 && !plan.members[1].outside);
    CHECK((Timed{plan.timing.time_step_ms, plan.timing.speed}) == (Timed{1, 1.0}));
}

TEST_CASE(a_check_without_a_configuration_has_no_plan)
{
    Given check;
    check.report.file = "sim.yaml";
    bool thrown = false;
    try
    {
        static_cast<void>(plan_run(check.report, check.scenario_check(), "dir", RunChoices{}));
    }
    catch (const std::invalid_argument& e)
    {
        thrown = std::string(e.what()) == "plan_run: the check has no configuration (CheckReport::config is empty); call it "
                                          "only with a check that passed (CheckReport::passed())";
    }
    CHECK(thrown);
}

TEST_CASE(a_failed_check_reports_that_it_did_not_pass)
{
    Given check = checked({10000});
    check.report.findings.push_back({vehicle_sil::config::Severity::Error, "test", "invalid", 0, "", ""});
    bool thrown = false;
    try
    {
        static_cast<void>(plan_run(check.report, nullptr, "dir", RunChoices{}));
    }
    catch (const std::invalid_argument& e)
    {
        thrown = std::string(e.what()) == "plan_run: the check did not pass; call it only with a passing CheckReport";
    }
    CHECK(thrown);
}

TEST_CASE(the_plan_takes_the_limits_and_the_files_as_given_and_the_outcome_begins_with_them)
{
    using namespace std::chrono_literals;
    Given check = with_scenario(checked({10000}));
    RunChoices choices;
    RunLimits limits;
    {
        // What the caller did not set: the defaults of RunLimits.
        const RunPlan plan = plan_run(check.report, check.scenario_check(), "dir", choices);
        CHECK(plan.poll == limits.poll && plan.outside_lost_after == kOutsideLostAfter && !plan.timeout &&
              plan.control_hello_timeout == limits.control_hello_timeout && !plan.strict && plan.log_dir.empty() &&
              plan.timeline.empty() && plan.timeline_shown.empty() && !plan.timing.coarse_step_checked);
        CHECK(!planned_outcome(plan).end.timeout_ms);
    }
    choices.stop_at_ms = 500;
    choices.start_timeout_ms = 1234;
    choices.stop_timeout_ms = 2345;
    choices.late_tolerance_ms = 77;
    choices.strict = true;
    choices.log_dir = "logs";
    choices.timeline = "out/timeline.json";
    limits.poll = 7ms;
    limits.outside_lost_after = 8ms;
    choices.timeout = 9000ms;
    limits.control_hello_timeout = 10ms;
    Finding coarse;
    coarse.severity = Severity::Warning;
    coarse.code = "coarse-time-step";
    check.report.findings.push_back(coarse);
    const RunPlan plan = plan_run(check.report, check.scenario_check(), "base", choices, limits);
    CHECK(plan.base == "base" && plan.strict && plan.log_dir == "logs" && plan.timeline == "out/timeline.json" &&
          plan.timeline_shown == "out/timeline.json");
    CHECK(plan.poll == 7ms && plan.outside_lost_after == 8ms && plan.timeout == std::optional(9000ms) &&
          plan.control_hello_timeout == 10ms);
    CHECK(plan.timing.coarse_step_checked && plan.timing.late_tolerance_ms == 77);
    const RunOutcome outcome = planned_outcome(plan);
    CHECK(outcome.start.timeout_ms == 1234 && outcome.end.stop_timeout_ms == 2345 && outcome.start.control_hello_timeout_ms == 10 &&
          outcome.end.stop_at_ms == std::optional<std::int64_t>(500) && outcome.end.timeout_ms == std::optional<std::int64_t>(9000));
    CHECK(outcome.timing.time_step_ms == plan.timing.time_step_ms && outcome.timing.speed == plan.timing.speed &&
          outcome.timing.coarse_step_checked && outcome.timing.late_tolerance_ms == 77 && outcome.timing.sim_ms == 0);
    // The scenario as not run, with its file; nothing of what a run finds.
    CHECK(outcome.scenario.result.has_value() && outcome.scenario.result->file == "drive.yaml");
    CHECK(outcome.end.simulation == SimulationEnd::NotStarted && outcome.setup.error.empty() && outcome.setup.registry_uri.empty());
    // Without a scenario: none in the outcome.
    CHECK(!planned_outcome(plan_run(checked({10000}).report, nullptr, "dir", choices, limits)).scenario.result);
}

TEST_CASE(plan_run_validates_after_scenario_pause_contract)
{
    Given no_scenario = checked({10000});
    RunChoices pause;
    pause.after_scenario = AfterScenario::Pause;
    {
        bool thrown = false;
        try
        {
            static_cast<void>(plan_run(no_scenario.report, nullptr, "dir", pause));
        }
        catch (const std::invalid_argument&)
        {
            thrown = true;
        }
        CHECK(thrown);
    }

    Given with = with_scenario(checked({10000}));
    pause.stop_at_ms = 500;
    {
        bool thrown = false;
        try
        {
            static_cast<void>(plan_run(with.report, with.scenario_check(), "dir", pause));
        }
        catch (const std::invalid_argument&)
        {
            thrown = true;
        }
        CHECK(thrown);
    }

    pause.stop_at_ms.reset();
    const RunPlan ok = plan_run(with.report, with.scenario_check(), "dir", pause);
    CHECK(ok.after_scenario == AfterScenario::Pause);

    Given locked = with_scenario(checked({10000}));
    locked.report.time_lock.locked = true;
    {
        bool thrown = false;
        try
        {
            static_cast<void>(plan_run(locked.report, locked.scenario_check(), "dir", pause));
        }
        catch (const std::invalid_argument&)
        {
            thrown = true;
        }
        CHECK(thrown);
    }
}

TEST_CASE(plan_run_validates_external_registry_uri_and_conflict_with_config_registry_uri)
{
    Given base = checked({10000});
    RunChoices choices;
    choices.external_registry_uri = "silkit://127.0.0.1:18500";
    const RunPlan ok = plan_run(base.report, nullptr, "dir", choices);
    CHECK(ok.external_registry_uri == "silkit://127.0.0.1:18500");

    for (const char* bad : {"silkit://127.0.0.1:0", "silkit://0.0.0.0:18500", "silkit://127.0.0.1:18500/sim"})
    {
        choices.external_registry_uri = bad;
        bool thrown = false;
        try
        {
            static_cast<void>(plan_run(base.report, nullptr, "dir", choices));
        }
        catch (const std::invalid_argument&)
        {
            thrown = true;
        }
        CHECK(thrown);
    }

    Given fixed = checked({10000});
    fixed.report.config->registry_uri = "silkit://127.0.0.1:8500";
    choices.external_registry_uri = "silkit://127.0.0.1:18500";
    bool conflict_thrown = false;
    try
    {
        static_cast<void>(plan_run(fixed.report, nullptr, "dir", choices));
    }
    catch (const std::invalid_argument&)
    {
        conflict_thrown = true;
    }
    CHECK(conflict_thrown);
}

TEST_CASE(plan_run_enables_best_effort_sample_every_step_for_manual_timeline_recording)
{
    Given check = checked({10000, 10000, 10000});
    check.report.participants[0].ecu->description.features = {"sample-every-step"};
    // Ecu1 lacks sample-every-step (best-effort: stays false, no error).
    check.report.participants[2].ecu->description.features = {"sample-every-step"};

    RecordedVariable rv0;
    rv0.participant = "Ecu0";
    rv0.name = "speed";
    rv0.text = "Ecu0.speed";
    RecordedVariable rv1;
    rv1.participant = "Ecu1";
    rv1.name = "speed";
    rv1.text = "Ecu1.speed";

    RunChoices choices;
    choices.recorded_variables = {rv0, rv1};
    // Without --timeline, sample_every_step stays false.
    const RunPlan noTimeline = plan_run(check.report, nullptr, "dir", choices);
    CHECK(!noTimeline.members[0].sample_every_step && !noTimeline.members[1].sample_every_step &&
          !noTimeline.members[2].sample_every_step);

    // With --timeline, only recorded participants advertising sample-every-step enable it.
    choices.timeline = "manual.json";
    const RunPlan manual = plan_run(check.report, nullptr, "dir", choices);
    CHECK(manual.members[0].sample_every_step);
    CHECK(!manual.members[1].sample_every_step);
    CHECK(!manual.members[2].sample_every_step);
}

TEST_CASE(plan_run_allow_scenarios_enables_sample_every_step_without_altering_time_step)
{
    Given check = checked({10000, 10000, 10000});
    check.report.participants[0].ecu->description.features = {"sample-every-step"};
    // Ecu1 lacks sample-every-step; Ecu2 has it.
    check.report.participants[2].ecu->description.features = {"sample-every-step"};

    const RunPlan baseline = plan_run(check.report, nullptr, "dir", RunChoices{});
    CHECK(!baseline.allow_scenarios);
    CHECK(!baseline.members[0].sample_every_step && !baseline.members[2].sample_every_step);

    RunChoices dyn;
    dyn.allow_scenarios = true;
    const RunPlan plan = plan_run(check.report, nullptr, "dir", dyn);
    CHECK(plan.allow_scenarios);
    CHECK(plan.members[0].sample_every_step);
    CHECK(!plan.members[1].sample_every_step);
    CHECK(plan.members[2].sample_every_step);
    // B2: time_step_ms must remain identical to baseline.
    CHECK_EQ(plan.timing.time_step_ms, baseline.timing.time_step_ms);
    CHECK(planned_outcome(plan).scenario.allow_scenarios);

    // Combining allow_scenarios with a static scenario is rejected.
    Given with = with_scenario(checked({10000}));
    bool thrown = false;
    try
    {
        static_cast<void>(plan_run(with.report, with.scenario_check(), "dir", dyn));
    }
    catch (const std::invalid_argument&)
    {
        thrown = true;
    }
    CHECK(thrown);
}

TEST_CASE(plan_run_samples_selection_union_and_validation)
{
    // Ecu0: enabled, required, supports sample-every-step + silkit control (step 1ms)
    // Ecu1: enabled, required, lacks sample-every-step (step 10ms)
    // Ecu2: enabled, OPTIONAL (required=false), supports sample-every-step + silkit control (step 10ms)
    // Ecu3: disabled, supports sample-every-step
    // Ecu4: enabled, describe=false
    // Ecu5: enabled, real-time (no step), supports sample-every-step
    // Ecu6: enabled, supports sample-every-step, NO control offer (--no-control)
    // Ecu7: enabled, supports sample-every-step, old control wire version (1)
    // Ecu8: enabled, supports sample-every-step, non-silkit control transport ("other")
    Given check = checked({1000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000});
    const vehicle_sil::ControlOffer good_control{"silkit", static_cast<int>(vehicle_sil::control::wire::kVersion),
                                                 static_cast<int>(vehicle_sil::control::wire::kRevision)};
    check.report.participants[0].ecu->description.features = {"sample-every-step"};
    check.report.participants[0].ecu->description.control = good_control;
    // Ecu1 intentionally lacks "sample-every-step".
    check.report.participants[1].ecu->description.control = good_control;
    check.report.config->participants[2].required = false;
    check.report.participants[2].ecu->description.features = {"sample-every-step"};
    check.report.participants[2].ecu->description.control = good_control;
    check.report.config->participants[3].enabled = false;
    check.report.participants[3].status = ParticipantStatus::Disabled;
    check.report.participants[3].ecu.reset();
    check.report.config->participants[4].describe = false;
    check.report.participants[4].status = ParticipantStatus::NotChecked;
    check.report.participants[4].ecu.reset();
    check.report.participants[5].ecu->description.step.reset();
    check.report.participants[5].ecu->description.features = {"sample-every-step"};
    check.report.participants[5].ecu->description.control = good_control;
    check.report.participants[6].ecu->description.features = {"sample-every-step"};
    // Ecu6 intentionally leaves control unset (--no-control).
    check.report.participants[7].ecu->description.features = {"sample-every-step"};
    check.report.participants[7].ecu->description.control = vehicle_sil::ControlOffer{"silkit", 1, 0};
    check.report.participants[8].ecu->description.features = {"sample-every-step"};
    check.report.participants[8].ecu->description.control =
        vehicle_sil::ControlOffer{"other", static_cast<int>(vehicle_sil::control::wire::kVersion),
                                  static_cast<int>(vehicle_sil::control::wire::kRevision)};

    const RunPlan baseline = plan_run(check.report, nullptr, "dir", RunChoices{});
    for (const RunMember& m : baseline.members)
    {
        CHECK(!m.sample_every_step);
    }

    // 1. Explicit list selects ONLY named participants without changing time_step_ms or required.
    {
        RunChoices picked;
        picked.samples.mode = SamplesSelection::Mode::Participants;
        picked.samples.participants = {"Ecu2"};
        const RunPlan plan = plan_run(check.report, nullptr, "dir", picked);
        CHECK(!plan.members[0].sample_every_step);
        CHECK(!plan.members[1].sample_every_step);
        CHECK(plan.members[2].sample_every_step);
        CHECK(!plan.members[3].sample_every_step);
        CHECK(!plan.members[4].sample_every_step);
        CHECK(!plan.members[5].sample_every_step);
        CHECK_EQ(plan.timing.time_step_ms, baseline.timing.time_step_ms);
        CHECK(!plan.config().participants[2].required); // No required promotion!
    }

    // 2. "every_step" selects all enabled, described, supporting virtual-time ECUs without promoting optional ECUs.
    {
        RunChoices all;
        all.samples.mode = SamplesSelection::Mode::EveryStep;
        const RunPlan plan = plan_run(check.report, nullptr, "dir", all);
        CHECK(plan.members[0].sample_every_step);
        CHECK(!plan.members[1].sample_every_step);
        CHECK(plan.members[2].sample_every_step);
        CHECK(!plan.members[3].sample_every_step);
        CHECK(!plan.members[4].sample_every_step);
        CHECK(!plan.members[5].sample_every_step);
        CHECK_EQ(plan.timing.time_step_ms, baseline.timing.time_step_ms);
        CHECK(!plan.config().participants[2].required);
    }

    // 3. Union (OR) with --record + --timeline: record selects Ecu0, samples selects Ecu2 -> both get it.
    {
        RecordedVariable rv0;
        rv0.participant = "Ecu0";
        rv0.name = "speed";
        rv0.text = "Ecu0.speed";
        RunChoices unionRec;
        unionRec.timeline = "out.json";
        unionRec.recorded_variables = {rv0};
        unionRec.samples.mode = SamplesSelection::Mode::Participants;
        unionRec.samples.participants = {"Ecu2"};
        const RunPlan plan = plan_run(check.report, nullptr, "dir", unionRec);
        CHECK(plan.members[0].sample_every_step);
        CHECK(!plan.members[1].sample_every_step);
        CHECK(plan.members[2].sample_every_step);
        CHECK_EQ(plan.timing.time_step_ms, baseline.timing.time_step_ms);
    }

    // 4. Union (OR) with allow_scenarios: allow_scenarios selects Ecu0 & Ecu2 even when samples names only Ecu0.
    {
        RunChoices unionDyn;
        unionDyn.allow_scenarios = true;
        unionDyn.samples.mode = SamplesSelection::Mode::Participants;
        unionDyn.samples.participants = {"Ecu0"};
        const RunPlan plan = plan_run(check.report, nullptr, "dir", unionDyn);
        CHECK(plan.members[0].sample_every_step);
        CHECK(!plan.members[1].sample_every_step);
        CHECK(plan.members[2].sample_every_step);
    }

    // 5. Defensive rejections in plan_run(): static scenario conflict, empty list, unknown/disabled/unsupported.
    const auto refused = [](const Given& g, const RunChoices& c) {
        try
        {
            static_cast<void>(plan_run(g.report, g.scenario_check(), "dir", c));
            return false;
        }
        catch (const std::invalid_argument&)
        {
            return true;
        }
    };
    {
        Given withSc = with_scenario(check);
        RunChoices every;
        every.samples.mode = SamplesSelection::Mode::EveryStep;
        CHECK(refused(withSc, every));
        RunChoices listOne;
        listOne.samples.mode = SamplesSelection::Mode::Participants;
        listOne.samples.participants = {"Ecu0"};
        CHECK(refused(withSc, listOne));
    }
    for (const std::vector<std::string>& bad : std::vector<std::vector<std::string>>{
             {}, {""}, {"NoSuchEcu"}, {"Ecu1"}, {"Ecu3"}, {"Ecu4"}, {"Ecu5"}, {"Ecu6"}, {"Ecu7"}, {"Ecu8"}})
    {
        RunChoices c;
        c.samples.mode = SamplesSelection::Mode::Participants;
        c.samples.participants = bad;
        CHECK(refused(check, c));
    }
}

TEST_CASE(plan_run_selects_autonomous_batch_start_once_for_pure_sil_standard_ecus)
{
    auto make_standard = []() {
        Given g = checked({5, 10});
        for (auto& rep : g.report.participants)
        {
            if (rep.ecu)
            {
                rep.ecu->description.features.push_back(
                    std::string(vehicle_sil::ecu_executable::kFeatureAutonomousBatchStart));
            }
        }
        return g;
    };

    // Pure SIL standard virtual ECUs without static scenario: enabled regardless of stop_at_ms,
    // allow_scenarios, timeout, start_paused, or control_server (2-A).
    {
        const Given g = make_standard();
        RunChoices unbounded;
        CHECK(plan_run(g.report, nullptr, "dir", unbounded, {}, false).autonomous_batch_start);
        CHECK(plan_run(g.report, nullptr, "dir", unbounded, {}, true).autonomous_batch_start);

        RunChoices bounded;
        bounded.stop_at_ms = 600000;
        bounded.timeout = std::chrono::milliseconds(5000);
        bounded.start_paused = true;
        bounded.allow_scenarios = true;
        CHECK(plan_run(g.report, nullptr, "dir", bounded, {}, true).autonomous_batch_start);
    }

    // Static scenario stays coordinated.
    {
        const Given g = with_scenario(make_standard());
        CHECK(!plan_run(g.report, g.scenario_check(), "dir", RunChoices{}).autonomous_batch_start);
    }

    // Older ECU without "autonomous-batch-start" feature stays coordinated.
    {
        const Given g = checked({5, 10});
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }

    // External registry, manual participant, bridge/outside, faults, real-time ECU, describe=false,
    // and non-ECU role all stay coordinated.
    {
        const Given g = make_standard();
        RunChoices ext;
        ext.external_registry_uri = "silkit://127.0.0.1:8500";
        CHECK(!plan_run(g.report, nullptr, "dir", ext).autonomous_batch_start);
    }
    {
        Given g = make_standard();
        g.report.config->participants[0].manual = true;
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }
    {
        Given g = make_standard();
        g.report.outside.push_back({"CAN", "vcan0", "bridge.CAN", "can", {}});
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }
    {
        Given g = make_standard();
        g.report.config->participants[0].role = vehicle_sil::config::ParticipantRole::Test;
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }
    {
        Given g = make_standard();
        g.report.config->participants[0].describe = false;
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }
    {
        Given g = make_standard();
        g.report.participants[0].ecu->description.step.reset();
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }
    {
        Given g = make_standard();
        RunChoices withFaults;
        withFaults.faults.push_back(vehicle_sil::config::CanFaultConfig{});
        CHECK(!plan_run(g.report, nullptr, "dir", withFaults).autonomous_batch_start);
    }
}

TEST_CASE(plan_individual_initial_run_preserves_fixed_configuration_and_projects_single_peer)
{
    const vehicle_sil::ControlOffer good_control{"silkit", static_cast<int>(vehicle_sil::control::wire::kVersion),
                                                 static_cast<int>(vehicle_sil::control::wire::kRevision)};

    auto make_fixed_vehicle = []() {
        SimulationConfig cfg;
        NetworkConfig can1;
        can1.name = "CAN_PT";
        can1.kind = vehicle_sil::NetworkKind::Can;
        cfg.networks.push_back(can1);
        NetworkConfig can2;
        can2.name = "CAN_BODY";
        can2.kind = vehicle_sil::NetworkKind::Can;
        cfg.networks.push_back(can2);

        ParticipantConfig engine;
        engine.name = "Engine";
        engine.enabled = true;
        engine.required = true;
        engine.line = 12;
        cfg.participants.push_back(engine);

        ParticipantConfig diag;
        diag.name = "Diag";
        diag.enabled = false;
        diag.required = false;
        diag.line = 25;
        cfg.participants.push_back(diag);

        ParticipantConfig brake;
        brake.name = "Brake";
        brake.enabled = true;
        brake.required = true;
        brake.line = 38;
        cfg.participants.push_back(brake);
        return cfg;
    };

    auto make_described_result = [&](std::string name, std::int64_t step_us = 10000, bool with_samples = true) {
        ParticipantResult res;
        res.status = ParticipantStatus::Described;
        res.executable = "/opt/ecus/" + name;
        res.ecu.emplace();
        res.ecu->description.name = std::move(name);
        res.ecu->description.step = std::chrono::microseconds(step_us);
        res.ecu->description.control = good_control;
        res.ecu->description.features.push_back(
            std::string(vehicle_sil::ecu_executable::kFeatureAutonomousBatchStart));
        if (with_samples)
        {
            res.ecu->description.features.push_back(
                std::string(vehicle_sil::ecu_executable::kFeatureSampleEveryStep));
        }
        return res;
    };

    // 1. Multi-ECU vehicle configuration: fixed_config retains all participants (including
    //    disabled Diag) and all buses, while the initial execution view places active Diag at
    //    index 0 and keeps the other defined participants (Engine, Brake) as unprobed disabled
    //    standby slots.
    {
        IndividualInitialStartInput in;
        in.file = "vehicle.yaml";
        in.participant_base = "/repo/peers/diag";
        in.working_directory = "/repo/peers/diag";
        in.fixed_config = make_fixed_vehicle();
        in.effective_participant = in.fixed_config.participants[1];
        in.effective_participant.enabled = true; // Effective launch definition without mutating fixed_config
        in.result = make_described_result("Diag", 10000);
        in.initial_timing.time_step_ms = 10;
        in.initial_inputs.push_back(vehicle_sil::control::Write{"mode", std::int64_t{3}});

        RunChoices choices;
        choices.allow_scenarios = true;
        choices.record_can = true;
        const RunPlan plan = plan_individual_initial_run(in, choices, {}, /*control_server=*/true);

        CHECK(plan.individual_initial_start);
        CHECK(plan.autonomous_batch_start);
        CHECK_EQ(plan.run_fixed_config().participants.size(), std::size_t{3});
        CHECK(!plan.run_fixed_config().participants[1].enabled);
        CHECK_EQ(plan.run_fixed_config().networks.size(), std::size_t{2});
        CHECK(plan.can_networks == (std::vector<std::string>{"CAN_PT", "CAN_BODY"}));

        CHECK_EQ(plan.config().participants.size(), std::size_t{3});
        CHECK_EQ(plan.check.participants.size(), std::size_t{3});
        CHECK_EQ(plan.members.size(), std::size_t{3});
        CHECK(plan.config().participants[0].name == "Diag");
        CHECK(plan.config().participants[0].enabled);
        CHECK(!plan.config().participants[0].required);
        CHECK(plan.check.participants[0].status == ParticipantStatus::Described);
        CHECK(plan.members[0].sample_every_step);
        CHECK(plan.config().participants[1].name == "Engine");
        CHECK(!plan.config().participants[1].enabled);
        CHECK(plan.check.participants[1].status == ParticipantStatus::Disabled);
        CHECK(!plan.check.participants[1].ecu.has_value());
        CHECK(!plan.members[1].sample_every_step);
        CHECK(plan.config().participants[2].name == "Brake");
        CHECK(!plan.config().participants[2].enabled);
        CHECK(plan.check.participants[2].status == ParticipantStatus::Disabled);
        CHECK(!plan.check.participants[2].ecu.has_value());
        CHECK(!plan.members[2].sample_every_step);
        CHECK_EQ(plan.initial_inputs.size(), std::size_t{1});

        const RunOutcome outcome = planned_outcome(plan);
        CHECK_EQ(outcome.participants.size(), std::size_t{3});
        CHECK(outcome.participants[0].name == "Diag");
        CHECK(outcome.participants[0].enabled);
        CHECK(!outcome.participants[0].required);
        CHECK(outcome.participants[0].working_directory == "/repo/peers/diag");
        CHECK(outcome.participants[0].step == std::optional<vehicle_sil::SimDuration>(std::chrono::milliseconds(10)));
        CHECK(outcome.participants[0].effective_participant.has_value());
        CHECK(outcome.participants[0].effective_participant->enabled);
        CHECK(outcome.participants[1].name == "Engine");
        CHECK(!outcome.participants[1].enabled);
        CHECK(!outcome.participants[1].effective_participant.has_value());
        CHECK(!outcome.participants[1].step.has_value());
        CHECK(outcome.participants[2].name == "Brake");
        CHECK(!outcome.participants[2].enabled);
        CHECK(!outcome.participants[2].effective_participant.has_value());
        CHECK(!outcome.participants[2].step.has_value());
    }

    // 2. Standalone portless peer without a vehicle configuration (0 networks).
    {
        IndividualInitialStartInput in;
        in.file = "standalone_peer.yaml";
        in.participant_base = "/repo/standalone";
        in.working_directory = "/repo/standalone";
        in.effective_participant.name = "StandaloneEcu";
        in.effective_participant.enabled = true;
        in.effective_participant.required = true;
        in.result = make_described_result("StandaloneEcu", 5000);
        in.initial_timing.time_step_ms = 5;

        const RunPlan plan = plan_individual_initial_run(in, RunChoices{});
        CHECK(plan.individual_initial_start);
        CHECK(plan.can_networks.empty());
        CHECK_EQ(plan.timing.time_step_ms, 5);
        CHECK_EQ(plan.config().participants.size(), std::size_t{1});
    }

    // 3. Rejects unsupported targets or incompatible options without weakening batch checks.
    const auto rejected = [](IndividualInitialStartInput candidate, const RunChoices& c = {}) {
        try
        {
            static_cast<void>(plan_individual_initial_run(std::move(candidate), c));
            return false;
        }
        catch (const std::invalid_argument&)
        {
            return true;
        }
    };

    IndividualInitialStartInput base_in;
    base_in.file = "vehicle.yaml";
    base_in.participant_base = "dir";
    base_in.fixed_config = make_fixed_vehicle();
    base_in.effective_participant = base_in.fixed_config.participants[0];
    base_in.result = make_described_result("Engine", 10000);
    base_in.initial_timing.time_step_ms = 10;
    CHECK(!rejected(base_in));

    {
        auto bad = base_in;
        bad.effective_participant.manual = true;
        CHECK(rejected(bad));
    }
    {
        auto bad = base_in;
        bad.effective_participant.describe = false;
        CHECK(rejected(bad));
    }
    {
        auto bad = base_in;
        bad.effective_participant.role = ParticipantRole::Test;
        CHECK(rejected(bad));
    }
    {
        auto bad = base_in;
        bad.result.ecu->description.features.clear();
        CHECK(rejected(bad));
    }
    {
        auto bad = base_in;
        bad.result.ecu->description.step.reset();
        CHECK(rejected(bad));
    }
    {
        RunChoices badChoices;
        badChoices.external_registry_uri = "silkit://127.0.0.1:18500";
        CHECK(rejected(base_in, badChoices));
    }
    {
        RunChoices badChoices;
        badChoices.samples.mode = SamplesSelection::Mode::Participants;
        badChoices.samples.participants = {"Brake"};
        CHECK(rejected(base_in, badChoices));
    }
    {
        RunChoices badChoices;
        badChoices.stop_at_ms = 15;
        CHECK(rejected(base_in, badChoices));
    }
}

TEST_CASE(plan_run_autonomous_batch_start_external_can_matrix)
{
    auto make_can_run = [](std::vector<std::string> can_buses, std::vector<std::string> outside_buses,
                           bool add_standby = true) {
        Given g = checked({10000});
        g.report.participants[0].ecu->description.features.push_back(
            std::string(vehicle_sil::ecu_executable::kFeatureAutonomousBatchStart));
        if (add_standby)
        {
            ParticipantConfig standby;
            standby.name = "Standby";
            standby.enabled = false;
            standby.required = true;
            standby.line = 20;
            g.report.config->participants.push_back(std::move(standby));
            ParticipantResult disabled_res;
            disabled_res.status = ParticipantStatus::Disabled;
            g.report.participants.push_back(std::move(disabled_res));
        }
        std::size_t line = 1;
        for (const std::string& name : can_buses)
        {
            NetworkConfig net;
            net.name = name;
            net.kind = vehicle_sil::NetworkKind::Can;
            net.line = line++;
            net.valid = true;
            g.report.config->networks.push_back(std::move(net));
        }
        for (std::size_t idx = 0; idx < outside_buses.size(); ++idx)
        {
            NetworkOutside out;
            out.network = outside_buses[idx];
            out.tool = "vehicle_sil_socketcan_bridge";
            out.tool_path = "/opt/sil/vehicle_sil_socketcan_bridge";
            out.target = "vcan" + std::to_string(idx);
            out.participant = "bridge." + outside_buses[idx];
            out.arguments = std::vector<std::string>{"--network", outside_buses[idx], "--interface", out.target};
            g.report.outside.push_back(std::move(out));
        }
        g.report.time_lock.locked = true;
        g.report.time_lock.connected = outside_buses;
        return g;
    };

    // 1. Single external CAN + real-time lock: enabled; fixed_config preserves pre-bridge participants.
    {
        const Given g = make_can_run({"CAN1"}, {"CAN1"});
        const RunPlan plan = plan_run(g.report, nullptr, "dir", RunChoices{});
        CHECK(plan.autonomous_batch_start);
        CHECK_EQ(plan.run_fixed_config().participants.size(), std::size_t{2});
        CHECK_EQ(plan.config().participants.size(), std::size_t{3});
        CHECK(plan.members[2].outside.has_value());
        CHECK(plan.members[2].outside->network == "CAN1");
    }

    // 2. Multiple external CAN buses (2 and 3) mixed with virtual CAN: enabled.
    {
        const Given g2 = make_can_run({"CAN1", "CAN2", "VirtCAN"}, {"CAN1", "CAN2"});
        CHECK(plan_run(g2.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);

        const Given g3 = make_can_run({"CAN1", "CAN2", "CAN3", "VirtCAN"}, {"CAN1", "CAN2", "CAN3"});
        const RunPlan plan3 = plan_run(g3.report, nullptr, "dir", RunChoices{});
        CHECK(plan3.autonomous_batch_start);
        CHECK_EQ(plan3.run_fixed_config().participants.size(), std::size_t{2});
        CHECK_EQ(plan3.config().participants.size(), std::size_t{5});
    }

    // 3. External CAN with --time-policy free (time_lock.locked == false): rejected.
    {
        Given g = make_can_run({"CAN1", "CAN2"}, {"CAN1", "CAN2"});
        g.report.time_lock.locked = false;
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }

    // 4. External CAN with detailed_can: rejected (even when NetSim departure is supported).
    {
        const Given g = make_can_run({"CAN1"}, {"CAN1"});
        RunChoices detailed;
        detailed.detailed_can = true;
        try
        {
            const RunPlan plan = plan_run(g.report, nullptr, "dir", detailed);
            CHECK(!plan.autonomous_batch_start);
        }
        catch (const std::invalid_argument&)
        {
            // When built without NetSim departure support, plan_run rejects detailed_can outright.
        }
    }

    // 5. External LIN or Ethernet (alone or mixed with CAN) under time_lock.locked == true: rejected.
    for (const auto bad_kind : {vehicle_sil::NetworkKind::Lin, vehicle_sil::NetworkKind::Ethernet})
    {
        Given g = make_can_run({"CAN1"}, {"CAN1"});
        NetworkConfig extra;
        extra.name = bad_kind == vehicle_sil::NetworkKind::Lin ? "LIN1" : "ETH1";
        extra.kind = bad_kind;
        extra.line = 9;
        extra.valid = true;
        g.report.config->networks.push_back(extra);

        NetworkOutside ext;
        ext.network = extra.name;
        ext.tool = bad_kind == vehicle_sil::NetworkKind::Lin ? "vehicle_sil_lin_bridge" : "vehicle_sil_ethernet_bridge";
        ext.tool_path = "/opt/sil/" + ext.tool;
        ext.target = "eth0";
        ext.participant = "bridge." + extra.name;
        g.report.outside.push_back(ext);
        g.report.time_lock.connected.push_back(extra.name);
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);

        // Non-CAN alone is also rejected.
        g.report.outside = {ext};
        g.report.time_lock.connected = {extra.name};
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }

    // 6. External CAN with static scenario, external registry, network registry_uri, faults,
    //    manual/non-ECU/undescribed/no-feature enabled participant: all rejected.
    {
        const Given g = with_scenario(make_can_run({"CAN1"}, {"CAN1"}));
        CHECK(!plan_run(g.report, g.scenario_check(), "dir", RunChoices{}).autonomous_batch_start);
    }
    {
        const Given g = make_can_run({"CAN1"}, {"CAN1"});
        RunChoices ext_reg;
        ext_reg.external_registry_uri = "silkit://127.0.0.1:18500";
        CHECK(!plan_run(g.report, nullptr, "dir", ext_reg).autonomous_batch_start);
    }
    {
        Given g = make_can_run({"CAN1"}, {"CAN1"});
        g.report.config->registry_uri = "silkit://0.0.0.0:8500";
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }
    {
        Given g = make_can_run({"CAN1"}, {"CAN1"});
        g.report.config->registry_uri = "silkit://127.0.0.1:18500";
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
        g.report.config->registry_uri = "silkit://127.0.0.1:0";
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }
    {
        // Enabled required: false participant in an external CAN run must stay on coordinated start.
        Given g = make_can_run({"CAN1"}, {"CAN1"});
        ParticipantConfig opt = g.report.config->participants[0];
        opt.name = "OptEcu";
        opt.required = false;
        g.report.config->participants.push_back(opt);
        ParticipantResult opt_res = g.report.participants[0];
        opt_res.ecu->description.name = "OptEcu";
        g.report.participants.push_back(std::move(opt_res));
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }
    {
        // Synthetic non-CAN bridge tool on a CAN bus must not enable autonomous batch start.
        Given g = make_can_run({"CAN1"}, {"CAN1"});
        g.report.outside[0].tool = "vehicle_sil_ethernet_bridge";
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }
    {
        const Given g = make_can_run({"CAN1"}, {"CAN1"});
        RunChoices with_faults;
        with_faults.faults.push_back(vehicle_sil::config::CanFaultConfig{});
        CHECK(!plan_run(g.report, nullptr, "dir", with_faults).autonomous_batch_start);
    }
    {
        Given g = make_can_run({"CAN1"}, {"CAN1"});
        g.report.config->participants[0].manual = true;
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }
    {
        Given g = make_can_run({"CAN1"}, {"CAN1"});
        g.report.config->participants[0].role = ParticipantRole::Bridge;
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }
    {
        Given g = make_can_run({"CAN1"}, {"CAN1"});
        g.report.participants[0].ecu->description.features.clear();
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }
    // 7. Pure SIL (no outside networks) with time_lock.locked == true remains rejected.
    {
        Given g = make_can_run({"CAN1"}, {});
        g.report.time_lock.locked = true;
        CHECK(!plan_run(g.report, nullptr, "dir", RunChoices{}).autonomous_batch_start);
    }
}

TEST_CASE(plan_run_accepts_scenario_peer_actions_and_selects_autonomous_batch_start)
{
    Given g = with_scenario(checked({1000, 10000}));
    for (auto& pr : g.report.participants)
    {
        pr.ecu->description.features.push_back(std::string(vehicle_sil::ecu_executable::kFeatureAutonomousBatchStart));
    }
    g.scenario->scenario->has_peer_actions = true;
    const RunPlan lifecycle = plan_run(g.report, g.scenario_check(), "dir", RunChoices{});
    CHECK(lifecycle.scenario() != nullptr && lifecycle.scenario()->has_peer_actions);
    CHECK(lifecycle.autonomous_batch_start);

    // --after-scenario pause disables autonomous batch start even for peer-action scenarios.
    RunChoices pause_choices;
    pause_choices.after_scenario = AfterScenario::Pause;
    CHECK(!plan_run(g.report, g.scenario_check(), "dir", pause_choices).autonomous_batch_start);

    // Ordinary scenarios without peer actions stay on coordinated start.
    g.scenario->scenario->has_peer_actions = false;
    const RunPlan plain = plan_run(g.report, g.scenario_check(), "dir", RunChoices{});
    CHECK(plain.scenario() != nullptr && !plain.scenario()->has_peer_actions);
    CHECK(!plain.autonomous_batch_start);
}

TEST_CASE(plan_common_recording_can_output_and_limit_fields_parity)
{
    using namespace std::chrono_literals;

    const vehicle_sil::ControlOffer good_control{"silkit", static_cast<int>(vehicle_sil::control::wire::kVersion),
                                                 static_cast<int>(vehicle_sil::control::wire::kRevision)};
    const std::vector<std::string> expected_cans{"CAN_Z", "CAN_A", "CAN_M"};

    auto make_mixed_networks = []() {
        std::vector<NetworkConfig> nets;
        auto add = [&](std::string name, vehicle_sil::NetworkKind kind, bool valid) {
            NetworkConfig net;
            net.name = std::move(name);
            net.kind = kind;
            net.valid = valid;
            nets.push_back(std::move(net));
        };
        add("CAN_Z", vehicle_sil::NetworkKind::Can, true);
        add("ETH_1", vehicle_sil::NetworkKind::Ethernet, true);
        add("CAN_BAD", vehicle_sil::NetworkKind::Can, false);
        add("LIN_1", vehicle_sil::NetworkKind::Lin, true);
        add("CAN_A", vehicle_sil::NetworkKind::Can, true);
        add("LIN_BAD", vehicle_sil::NetworkKind::Lin, false);
        add("CAN_M", vehicle_sil::NetworkKind::Can, true);
        return nets;
    };

    auto make_normal = [&]() {
        Given g = checked({10000, 10000});
        g.report.config->networks = make_mixed_networks();
        for (auto& res : g.report.participants)
        {
            res.ecu->description.control = good_control;
            res.ecu->description.features.push_back(
                std::string(vehicle_sil::ecu_executable::kFeatureAutonomousBatchStart));
            res.ecu->description.features.push_back(
                std::string(vehicle_sil::ecu_executable::kFeatureSampleEveryStep));
        }
        return g;
    };

    auto make_individual = [&]() {
        IndividualInitialStartInput in;
        in.file = "vehicle.yaml";
        in.participant_base = "base";
        in.working_directory = "base";
        in.fixed_config.networks = make_mixed_networks();

        ParticipantConfig active;
        active.name = "Ecu0";
        active.enabled = true;
        active.required = true;
        in.fixed_config.participants.push_back(active);

        ParticipantConfig standby;
        standby.name = "Ecu1";
        standby.enabled = true;
        standby.required = false;
        in.fixed_config.participants.push_back(standby);

        in.effective_participant = active;
        in.result.status = ParticipantStatus::Described;
        in.result.ecu.emplace();
        in.result.ecu->description.name = "Ecu0";
        in.result.ecu->description.step = 10ms;
        in.result.ecu->description.control = good_control;
        in.result.ecu->description.features.push_back(
            std::string(vehicle_sil::ecu_executable::kFeatureAutonomousBatchStart));
        in.result.ecu->description.features.push_back(
            std::string(vehicle_sil::ecu_executable::kFeatureSampleEveryStep));
        in.initial_timing.time_step_ms = 10;
        return in;
    };

    // 1. Default can_max_bytes (0 -> kDefaultCanMaxBytes), mixed network filtering/order,
    //    empty paths, default limits, and all recording/sample flags off on both entry points.
    {
        const RunChoices defaults;
        const RunLimits default_limits;
        const RunPlan normal = plan_run(make_normal().report, nullptr, "base", defaults, default_limits, false);
        const RunPlan individual = plan_individual_initial_run(make_individual(), defaults, default_limits, false);

        for (const RunPlan* plan : {&normal, &individual})
        {
            CHECK_EQ(plan->can_max_bytes, vehicle_sil::can_log::kDefaultCanMaxBytes);
            CHECK(plan->can_networks == expected_cans);
            CHECK(plan->recorded_variables.empty());
            CHECK(!plan->record_after_fail.has_value());
            CHECK(!plan->record_events);
            CHECK(!plan->record_can);
            CHECK(!plan->allow_scenarios);
            CHECK(!plan->sample_every_step_all);
            CHECK(!plan->live_can);
            CHECK(plan->log_dir.empty());
            CHECK(plan->timeline.empty());
            CHECK(plan->timeline_shown.empty());
            CHECK(plan->poll == default_limits.poll);
            CHECK(plan->outside_lost_after == default_limits.outside_lost_after);
            CHECK(!plan->timeout.has_value());
            CHECK(plan->control_hello_timeout == default_limits.control_hello_timeout);
            CHECK(plan->ecu_start_margin == default_limits.ecu_start_margin);
        }
    }

    // 2. Non-default can_max_bytes, recording/live flags, EveryStep sample mode, non-ASCII UTF-8
    //    output paths, and distinct non-default RunLimits + timeout on both entry points.
    {
        RecordedVariable rv;
        rv.participant = "Ecu0";
        rv.name = "rpm";
        rv.text = "Ecu0.rpm";

        const std::string utf8_log_dir = "\xE3\x83\xAD\xE3\x82\xB0/\xE5\x87\xBA\xE5\x8A\x9B_dir";
        const std::string utf8_timeline =
            "\xE3\x82\xBF\xE3\x82\xA4\xE3\x83\xA0\xE3\x83\xA9\xE3\x82\xA4\xE3\x83\xB3/"
            "\xE8\xA8\x98\xE9\x8C\xB2_\xE6\x97\xA5\xE6\x9C\xAC\xE8\xAA\x9E.json";

        RunChoices choices;
        choices.recorded_variables = {rv};
        choices.record_events = true;
        choices.record_can = true;
        choices.can_max_bytes = 131072;
        choices.allow_scenarios = true;
        choices.samples.mode = SamplesSelection::Mode::EveryStep;
        choices.live_can = true;
        choices.log_dir = vehicle_sil::process::path_from_utf8(utf8_log_dir);
        choices.timeline = utf8_timeline;
        choices.timeout = 4321ms;

        RunLimits limits;
        limits.poll = 13ms;
        limits.outside_lost_after = 777ms;
        limits.control_hello_timeout = 888ms;
        limits.ecu_start_margin = 999ms;

        const RunPlan normal = plan_run(make_normal().report, nullptr, "base", choices, limits, true);
        const RunPlan individual = plan_individual_initial_run(make_individual(), choices, limits, true);

        for (const RunPlan* plan : {&normal, &individual})
        {
            CHECK_EQ(plan->can_max_bytes, std::uint64_t{131072});
            CHECK(plan->can_networks == expected_cans);
            CHECK_EQ(plan->recorded_variables.size(), std::size_t{1});
            if (plan->recorded_variables.size() == 1)
            {
                CHECK(plan->recorded_variables[0].participant == "Ecu0");
                CHECK(plan->recorded_variables[0].name == "rpm");
                CHECK(plan->recorded_variables[0].text == "Ecu0.rpm");
            }
            CHECK(!plan->record_after_fail.has_value());
            CHECK(plan->record_events);
            CHECK(plan->record_can);
            CHECK(plan->allow_scenarios);
            CHECK(plan->sample_every_step_all);
            CHECK(plan->live_can);
            CHECK(plan->log_dir == choices.log_dir);
            CHECK(vehicle_sil::process::utf8_from_path(plan->log_dir) == utf8_log_dir);
            CHECK(plan->timeline == vehicle_sil::process::path_from_utf8(utf8_timeline));
            CHECK(plan->timeline_shown == utf8_timeline);
            CHECK(plan->poll == 13ms);
            CHECK(plan->outside_lost_after == 777ms);
            CHECK(plan->timeout == std::optional<std::chrono::milliseconds>(4321ms));
            CHECK(plan->control_hello_timeout == 888ms);
            CHECK(plan->ecu_start_margin == 999ms);
        }

        // Explicit Participants mode must leave sample_every_step_all false on both entry points.
        choices.samples.mode = SamplesSelection::Mode::Participants;
        choices.samples.participants = {"Ecu0"};
        CHECK(!plan_run(make_normal().report, nullptr, "base", choices, limits, true).sample_every_step_all);
        CHECK(!plan_individual_initial_run(make_individual(), choices, limits, true).sample_every_step_all);
    }

    // 3. record_after_fail is copied by plan_run() (with scenario) and rejected by plan_individual_initial_run().
    {
        RunChoices with_tail;
        with_tail.record_after_fail = 250ms;

        const Given with_sc = with_scenario(make_normal());
        const RunPlan normal = plan_run(with_sc.report, with_sc.scenario_check(), "base", with_tail);
        CHECK(normal.record_after_fail == std::optional<std::chrono::milliseconds>(250ms));

        bool rejected = false;
        std::string what;
        try
        {
            static_cast<void>(plan_individual_initial_run(make_individual(), with_tail));
        }
        catch (const std::invalid_argument& e)
        {
            rejected = true;
            what = e.what();
        }
        CHECK(rejected);
        CHECK(what == "plan_individual_initial_run: static scenario options are not supported");
    }
}

TEST_CASE(plan_run_records_peer_control_disabled_reason_and_initial_run_registry_message)
{
    const auto make_autonomous_given = []() {
        Given g = checked({10000});
        for (auto& pr : g.report.participants)
        {
            pr.ecu->description.features.push_back(
                std::string(vehicle_sil::ecu_executable::kFeatureAutonomousBatchStart));
        }
        return g;
    };

    // 1. Eligible autonomous run leaves peer_control_disabled_reason empty.
    {
        const Given g = make_autonomous_given();
        const RunPlan plan = plan_run(g.report, nullptr, "dir", RunChoices{});
        CHECK(plan.autonomous_batch_start);
        CHECK(plan.peer_control_disabled_reason.empty());
    }

    // 2. Fixed loopback registry_uri records concrete reason.
    for (const std::string& uri : {std::string("silkit://127.0.0.1:18500"), std::string("silkit://127.0.0.1:0")})
    {
        Given g = make_autonomous_given();
        g.report.config->registry_uri = uri;
        const RunPlan plan = plan_run(g.report, nullptr, "dir", RunChoices{});
        CHECK(!plan.autonomous_batch_start);
        CHECK(plan.peer_control_disabled_reason == "fixed registry_uri is configured");
    }

    // 3. Network registry_uri records concrete reason.
    {
        Given g = make_autonomous_given();
        g.report.config->registry_uri = "silkit://0.0.0.0:8500";
        const RunPlan plan = plan_run(g.report, nullptr, "dir", RunChoices{});
        CHECK(!plan.autonomous_batch_start);
        CHECK(plan.peer_control_disabled_reason == "fixed network registry_uri is configured");
    }

    // 4. --external-registry records concrete reason.
    {
        const Given g = make_autonomous_given();
        RunChoices choices;
        choices.external_registry_uri = "silkit://127.0.0.1:18500";
        const RunPlan plan = plan_run(g.report, nullptr, "dir", choices);
        CHECK(!plan.autonomous_batch_start);
        CHECK(plan.peer_control_disabled_reason == "--external-registry is set");
    }

    // 5. CAN faults, fixed scenario, handover, time lock, and combined causes.
    {
        const Given g = make_autonomous_given();
        RunChoices with_faults;
        with_faults.faults.push_back(vehicle_sil::config::CanFaultConfig{});
        const RunPlan plan = plan_run(g.report, nullptr, "dir", with_faults);
        CHECK(!plan.autonomous_batch_start);
        CHECK(plan.peer_control_disabled_reason == "CAN faults are configured");
    }
    {
        const Given g = with_scenario(make_autonomous_given());
        const RunPlan plan = plan_run(g.report, g.scenario_check(), "dir", RunChoices{});
        CHECK(!plan.autonomous_batch_start);
        CHECK(plan.peer_control_disabled_reason == "fixed scenario run");
    }
    {
        Given g = with_scenario(make_autonomous_given());
        g.scenario->scenario->has_peer_actions = true;
        RunChoices pause_choices;
        pause_choices.after_scenario = AfterScenario::Pause;
        const RunPlan plan = plan_run(g.report, g.scenario_check(), "dir", pause_choices);
        CHECK(!plan.autonomous_batch_start);
        CHECK(plan.peer_control_disabled_reason == "--after-scenario pause (handover)");
    }
    {
        Given g = make_autonomous_given();
        g.report.time_lock.locked = true;
        const RunPlan plan = plan_run(g.report, nullptr, "dir", RunChoices{});
        CHECK(!plan.autonomous_batch_start);
        CHECK(plan.peer_control_disabled_reason == "real-time lock is active");
    }
    {
        Given g = make_autonomous_given();
        g.report.config->participants[0].manual = true;
        g.report.config->registry_uri = "silkit://127.0.0.1:18500";
        const RunPlan plan = plan_run(g.report, nullptr, "dir", RunChoices{});
        CHECK(!plan.autonomous_batch_start);
        CHECK(plan.peer_control_disabled_reason ==
              "fixed registry_uri is configured; enabled participant 'Ecu0' is manual");
    }

    // 6. plan_individual_initial_run explicitly names fixed registry_uri, --external-registry, or network registry.
    {
        const auto make_initial_input = []() {
            IndividualInitialStartInput in;
            in.file = "vehicle.yaml";
            in.participant_base = "dir";
            in.working_directory = "dir";
            ParticipantConfig p;
            p.name = "Engine";
            p.enabled = true;
            p.required = true;
            p.describe = true;
            p.role = ParticipantRole::Ecu;
            in.fixed_config.participants.push_back(p);
            in.effective_participant = p;
            ParticipantResult pr;
            pr.status = ParticipantStatus::Described;
            pr.ecu.emplace();
            pr.ecu->description.name = "Engine";
            pr.ecu->description.step = std::chrono::milliseconds(10);
            pr.ecu->description.features.push_back(
                std::string(vehicle_sil::ecu_executable::kFeatureAutonomousBatchStart));
            in.result = std::move(pr);
            in.initial_timing.time_step_ms = 10;
            return in;
        };

        const auto expect_registry_rejection = [](IndividualInitialStartInput in, const RunChoices& choices) {
            bool caught = false;
            std::string what;
            try
            {
                static_cast<void>(plan_individual_initial_run(std::move(in), choices));
            }
            catch (const std::invalid_argument& e)
            {
                caught = true;
                what = e.what();
            }
            CHECK(caught);
            CHECK(what ==
                  "plan_individual_initial_run: fixed registry_uri, --external-registry, or network registry is not "
                  "supported");
        };

        {
            IndividualInitialStartInput loopback = make_initial_input();
            loopback.fixed_config.registry_uri = "silkit://127.0.0.1:18500";
            expect_registry_rejection(std::move(loopback), RunChoices{});
        }
        {
            IndividualInitialStartInput net = make_initial_input();
            net.fixed_config.registry_uri = "silkit://0.0.0.0:8500";
            expect_registry_rejection(std::move(net), RunChoices{});
        }
        {
            RunChoices ext;
            ext.external_registry_uri = "silkit://127.0.0.1:18500";
            expect_registry_rejection(make_initial_input(), ext);
        }
    }
}
