// SPDX-License-Identifier: MIT
//
// The samples a scenario judges with (its "samples" key): which participants' values a scenario
// reads, what the check says of an executable that cannot be asked for a sample in every step,
// which participants the plan starts with --sample-every-step, and the finding of a run that
// did not begin its scenario because an ECU sends its values less often than its step. No
// process, no thread.

#include "launch_test_util.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/launch/checked.hpp"
#include "vehicle_sil/runner/detail/run_detail.hpp"
#include "vehicle_sil/runner/run_outcome.hpp"
#include "vehicle_sil/runner/run_plan.hpp"
#include "vehicle_sil/scenario/scenario.hpp"
#include "vehicle_sil/scenario/scenario_check.hpp"
#include "vehicle_sil/scenario/scenario_result.hpp"

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <functional>
#include <string>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::launch;
using namespace vehicle_sil::config;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::runner;
using vehicle_sil::config::test::check_text;
using vehicle_sil::config::test::lines;

const std::string kHead = "vehicle_sil_scenario: 2\nsteps:\n";

std::vector<control::VariableInfo> variables()
{
    control::VariableInfo level;
    level.name = "level";
    level.type = control::ValueType::Integer;
    level.causality = control::Causality::Input;
    control::VariableInfo speed;
    speed.name = "speed";
    speed.type = control::ValueType::Real;
    speed.causality = control::Causality::Output;
    return {level, speed};
}

/// A check that passed of the ECUs Body (step 1 ms) and Door (step 10 ms), each described with
/// `features` (Door: `door_features`).
Checked checked(const std::vector<std::string>& features, const std::vector<std::string>& door_features)
{
    Checked check;
    check.file = "sim.yaml";
    check.config.emplace();
    const auto add = [&check](const std::string& name, SimDuration step, const std::vector<std::string>& takes) {
        ParticipantConfig p;
        p.name = name;
        p.command = {"bin/" + name};
        check.config->participants.push_back(p);
        ParticipantResult r;
        r.status = ParticipantStatus::Described;
        r.ecu.emplace();
        r.ecu->vehicle_sil_version = "0.1.0";
        r.ecu->description.name = name;
        r.ecu->description.step = step;
        r.ecu->description.variables = variables();
        r.ecu->description.control = ControlOffer{"silkit", 2, 1};
        r.ecu->description.features = takes;
        r.ecu->variables_reported = true;
        check.participants.push_back(std::move(r));
    };
    add("Body", 1ms, features);
    add("Door", 10ms, door_features);
    return check;
}

const std::vector<std::string> kTakes{"map-network", "j1939-node", "sample-every-step"};
const std::vector<std::string> kOld{"map-network", "j1939-node"};

Scenario read(const Checked& check, const std::string& text)
{
    ScenarioRead r = read_scenario(text, scenario_catalog(check));
    if (!r.scenario)
    {
        throw unit::Failure("the scenario has errors:\n" + lines(r.findings));
    }
    return *r.scenario;
}

std::string flags(const std::vector<bool>& list)
{
    std::string out;
    for (const bool flag : list)
    {
        out += flag ? '1' : '0';
    }
    return out;
}

/// Which of Body and Door the scenario reads a value of, by name.
std::string readers(const Scenario& s)
{
    const std::vector<bool> read = participants_read(s);
    std::string out;
    for (std::size_t i = 0; i < s.participants.size(); ++i)
    {
        if (read[i])
        {
            out += (out.empty() ? "" : ",") + s.participants[i].name;
        }
    }
    return out;
}

} // namespace

TEST_CASE(scenario_samples_is_every_step_unless_the_file_says_as_sent)
{
    const Checked check = checked(kTakes, kTakes);
    const std::string steps = "steps:\n  - set: { Body.level: 1 }\n";
    CHECK(read(check, "vehicle_sil_scenario: 2\n" + steps).samples == ScenarioSamples::EveryStep);
    CHECK(read(check, "vehicle_sil_scenario: 2\nsamples: every_step\n" + steps).samples == ScenarioSamples::EveryStep);
    CHECK(read(check, "vehicle_sil_scenario: 2\nsamples: as_sent\n" + steps).samples == ScenarioSamples::AsSent);
    CHECK(std::string(scenario_samples_name(ScenarioSamples::EveryStep)) == "every_step");
    CHECK(std::string(scenario_samples_name(ScenarioSamples::AsSent)) == "as_sent");
    // Another word, or no word, is an error that names the two.
    const std::string wrong = "samples must be every_step or as_sent, not ";
    const std::string how = ": every_step (the default) makes the ECUs whose values the scenario reads send them after every step of "
                            "theirs; as_sent takes the values as often as each ECU sends them\n";
    check_text(lines(read_scenario("vehicle_sil_scenario: 2\nsamples: often\n" + steps, scenario_catalog(check)).findings),
               "E 2 value: " + wrong + "'often'" + how);
    check_text(lines(read_scenario("vehicle_sil_scenario: 2\nsamples: [as_sent]\n" + steps, scenario_catalog(check)).findings),
               "E 2 value: " + wrong + "a list" + how);
}

TEST_CASE(scenario_reads_the_participants_of_its_conditions_and_of_the_bases_it_does_not_name)
{
    const Checked check = checked(kTakes, kTakes);
    // Writes alone read nothing.
    check_text(readers(read(check, kHead + "  - set: { Body.level: 1, Door.level: 2 }\n")), "");
    // A condition: expect (at a time, within, held), wait_until, the expect beside a ramp.
    check_text(readers(read(check, kHead + "  - set: { Body.level: 1 }\n  - expect: { Door.speed: 0 }\n")), "Door");
    check_text(readers(read(check, kHead + "  - expect: { Body.speed: 0 }\n    within_ms: 10\n")), "Body");
    check_text(readers(read(check, kHead + "  - expect: { Body.speed: 0 }\n    hold_for_ms: 10\n")), "Body");
    check_text(readers(read(check, kHead + "  - wait_until: { Door.speed: 0 }\n    timeout_ms: 10\n")), "Door");
    check_text(readers(read(check, kHead + "  - ramp: { Body.level: { from: 0, to: 5, over_ms: 50 } }\n    expect: { Door.speed: 0 }\n")),
               "Door");
    // A ramp without from and a wave without around begin at the value the ECU sent.
    check_text(readers(read(check, kHead + "  - ramp: { Door.level: { to: 5, over_ms: 50 } }\n")), "Door");
    check_text(readers(read(check, kHead + "  - ramp: { Door.level: { from: 1, to: 5, over_ms: 50 } }\n")), "");
    check_text(readers(read(check, kHead + "  - wave: { Body.level: { triangle: { amplitude: 5, period_ms: 100 }, for_ms: 300 } }\n")),
               "Body");
    check_text(readers(read(check, kHead + "  - wave: { Body.level: { triangle: { amplitude: 5, period_ms: 100 }, around: 50, for_ms: 300 } }\n")),
               "");
    check_text(readers(read(check, kHead + "  - expect: { Body.speed: 0, Door.speed: 0 }\n")), "Body,Door");
}

TEST_CASE(a_motion_that_starts_from_a_value_the_scenario_wrote_reads_no_sample)
{
    const Checked check = checked(kTakes, kTakes);
    const std::string ramp = "  - ramp: { Door.level: { to: 5, over_ms: 50 } }\n";
    // The variable was written before: a set, a ramp, a wave.
    check_text(readers(read(check, kHead + "  - set: { Door.level: 1 }\n" + ramp)), "");
    check_text(readers(read(check, kHead + "  - ramp: { Door.level: { from: 1, to: 5, over_ms: 50 } }\n" + ramp)), "");
    check_text(readers(read(check, kHead + "  - wave: { Door.level: { triangle: { amplitude: 5, period_ms: 100 }, around: 50, for_ms: 300 } }\n" + ramp)),
               "");
    // Not written yet: the first one reads, the next starts from what the first wrote.
    check_text(readers(read(check, kHead + ramp + ramp)), "Door");
    // Another variable, or the same step: the sample is read.
    check_text(readers(read(check, kHead + "  - set: { Body.level: 1 }\n" + ramp)), "Door");
    check_text(readers(read(check, kHead + "  - ramp: { Door.level: { to: 5, over_ms: 50 }, Body.level: { to: 5, over_ms: 50 } }\n")), "Door,Body");
    // A condition always reads, whatever was written.
    check_text(readers(read(check, kHead + "  - set: { Door.level: 1 }\n  - expect: { Door.level: 1 }\n")), "Door");
    // A step the run skips writes nothing: the ramp after it starts from the sample.
    ScenarioCatalog absent = scenario_catalog(check);
    for (auto& participant : absent)
    {
        if (participant.name == "Body")
        {
            participant.not_in_variant = true;
        }
    }
    ScenarioContext context;
    context.variant = "small";
    const ScenarioRead r = read_scenario(kHead + "  - set: { Body.level: 1, Door.level: 2 }\n" + ramp, absent, context);
    CHECK(r.scenario.has_value());
    CHECK(!r.scenario->steps[0].skipped.empty());
    check_text(readers(*r.scenario), "Door");
}

TEST_CASE(the_run_asks_the_ecus_a_scenario_reads_for_a_sample_in_every_step)
{
    const std::string reads_both = kHead + "  - set: { Body.level: 1 }\n  - expect: { Body.speed: 0, Door.speed: 0 }\n";
    {
        const Checked check = checked(kTakes, kTakes);
        CHECK(flags(sample_every_step_participants(check, read(check, reads_both))) == "11");
        // Only those it reads; a scenario that takes the samples as sent asks no one.
        CHECK(flags(sample_every_step_participants(check, read(check, kHead + "  - set: { Body.level: 1 }\n  - expect: { Door.speed: 0 }\n"))) == "01");
        CHECK(flags(sample_every_step_participants(check, read(check, kHead + "  - set: { Body.level: 1 }\n"))) == "00");
        CHECK(flags(sample_every_step_participants(check, read(check, "vehicle_sil_scenario: 2\nsamples: as_sent\nsteps:\n  - expect: { Body.speed: 0, Door.speed: 0 }\n"))) == "00");
        check_text(lines(scenario_samples_findings(check, read(check, reads_both), "0.2.0")), "");
    }
    // An executable that does not say that it takes the argument is not given it.
    const Checked old = checked(kOld, kTakes);
    const Scenario scenario = read(old, reads_both);
    CHECK(flags(sample_every_step_participants(old, scenario)) == "01");

    // The plan has it per participant, and the arguments end with it.
    Checked with = old;
    with.scenario.emplace();
    with.scenario->file = "s.yaml";
    with.scenario->scenario = scenario;
    const RunPlan plan = plan_run(with, launch::detail::scenario_of(with), "dir", RunChoices{});
    CHECK(!plan.members.at(0).sample_every_step);
    CHECK(plan.members.at(1).sample_every_step);
    CHECK(!plan_run(old, nullptr, "dir", RunChoices{}).members.at(1).sample_every_step); // no scenario: no one
    const SimulationConfig& config = plan.config();
    const std::vector<std::string> without = runner::detail::participant_arguments(config, config.participants[1], "silkit://127.0.0.1:8500", false, false);
    std::vector<std::string> asked = runner::detail::participant_arguments(config, config.participants[1], "silkit://127.0.0.1:8500", false, true);
    CHECK(std::find(without.begin(), without.end(), "--sample-every-step") == without.end());
    CHECK(!asked.empty() && asked.back() == "--sample-every-step");
    asked.pop_back();
    CHECK(asked == without);
    CHECK(ecu_executable::kSampleEveryStepArgument == "--sample-every-step");
    CHECK(ecu_executable::kFeatureSampleEveryStep == "sample-every-step");
}

TEST_CASE(the_check_warns_of_an_ecu_that_a_scenario_reads_and_that_cannot_be_asked_for_every_step)
{
    const std::string reads_body = kHead + "  - set: { Door.level: 1 }\n  - expect: { Body.speed: 0 }\n";
    const Checked old = checked(kOld, kOld);
    // Only the participant whose values are read; Door (written only) gets none.
    check_text(lines(scenario_samples_findings(old, read(old, reads_body), "0.2.0")),
               "W 0 scenario-samples-unsupported: participant 'Body': the scenario reads its values, and its executable does not say "
               "that it takes --sample-every-step (no \"sample-every-step\" in the features of its --describe; it was built with "
               "vehicle-sil 0.1.0), so the run cannot ask it to send its values after every step of its own. If it sends them less "
               "often than that, the run fails before the first step (scenario-not-observed). Build the executable again with "
               "vehicle-sil 0.2.0 or later, or write samples: as_sent at the top of the scenario to judge with the values as the "
               "ECU sends them\n");
    const std::vector<Finding> warned = scenario_samples_findings(old, read(old, reads_body), "0.2.0");
    CHECK(warned.size() == 1 && warned[0].participant == "Body");

    // Without what an executable described, nothing says what it takes: no warning (the run finds
    // out at its start), whatever the status of the participant is.
    Checked unknown = old;
    const Scenario scenario = read(old, reads_body);
    unknown.participants[0].ecu.reset();
    for (const ParticipantStatus status : {ParticipantStatus::Described, ParticipantStatus::NotChecked, ParticipantStatus::Failed})
    {
        unknown.participants[0].status = status;
        check_text(lines(scenario_samples_findings(unknown, scenario, "0.2.0")), "");
        CHECK(flags(sample_every_step_participants(unknown, scenario)) == "00");
    }

    // samples: as_sent: no warning, and a note that says what the scenario then does not see.
    const std::string as_sent = "vehicle_sil_scenario: 2\nsamples: as_sent\nsteps:\n";
    check_text(lines(scenario_samples_findings(old, read(old, as_sent + "  - set: { Door.level: 1 }\n  - expect: { Body.speed: 0 }\n"), "0.2.0")),
               "N 0 scenario-samples-as-sent: samples: as_sent: the scenario judges with the values as often as each ECU sends them "
               "(its sample_period), not after every step of the ECU. A condition does not see what a variable does between two "
               "samples: an expect reads a value up to one sample_period old, and hold_for_ms passes over a change that is shorter "
               "than that. Remove samples (or write samples: every_step) to judge with every step\n");
    // A scenario that reads nothing has nothing to say about samples.
    check_text(lines(scenario_samples_findings(old, read(old, as_sent + "  - set: { Door.level: 1 }\n"), "0.2.0")), "");
}

TEST_CASE(a_scenario_that_was_not_begun_for_its_samples_is_a_failure_with_its_own_code)
{
    const Checked check = checked(kOld, kTakes);
    const Scenario scenario = read(check, kHead + "  - expect: { Body.speed: 0, Door.speed: 0 }\n");
    RunOutcome outcome;
    outcome.scenario.result = scenario_not_run(scenario);
    outcome.scenario.result->file = "s.yaml";
    outcome.scenario.result->status = ScenarioStatus::Failed;
    outcome.scenario.not_observed = {ScenarioNotObserved{"Body", 10ms, 1ms, false}, ScenarioNotObserved{"Door", 50ms, 10ms, true}};
    std::vector<Finding> found;
    for (const Finding& f : assess_run(outcome))
    {
        CHECK(f.code != "scenario-incomplete" && f.code != "scenario-failed");
        if (f.code == "scenario-not-observed")
        {
            found.push_back(f);
        }
    }
    const std::string fix = ", or write samples: as_sent at the top of the scenario to judge with the values as the ECU sends them\n";
    check_text(lines(found),
               "E 0 scenario-not-observed: the scenario was not begun: it reads values of participant 'Body' and judges with every "
               "step of the ECU, and 'Body' sends its values every 10 ms (its sample_period) while its step is 1 ms, so a condition "
               "would not see what a variable does between two samples. Its executable does not take --sample-every-step (no "
               "\"sample-every-step\" in the features of its --describe), so the launcher could not ask for more. Build the executable "
               "again with this vehicle-sil" + fix +
               "E 0 scenario-not-observed: the scenario was not begun: it reads values of participant 'Door' and judges with every "
               "step of the ECU, and 'Door' sends its values every 50 ms (its sample_period) while its step is 10 ms, so a condition "
               "would not see what a variable does between two samples. It was started with --sample-every-step and did not follow "
               "it: an executable that makes its own control agent instead of using the one of ecu_main() must set "
               "AgentOptions::sample_period to 0 itself. Change the executable so" + fix);
    CHECK(found.size() == 2 && found[0].participant == "Body" && found[0].file == "s.yaml" && found[0].severity == Severity::Error);
    CHECK(std::string(scenario_status_name(outcome.scenario.result->status)) == "failed");
}

// A run cannot read or write the variables of an ECU that offers another version (or transport)
// of the control messages: a scenario that uses them is refused by the check, not at its first
// set in the run. One that does not use that ECU still reads.
TEST_CASE(a_scenario_cannot_use_an_ecu_that_offers_another_version_of_the_control_messages)
{
    Checked check = checked(kTakes, kTakes);
    check.participants[0].ecu->description.control = ControlOffer{"silkit", 1, 1};
    check.participants[1].ecu->description.control = ControlOffer{"other", 2, 1};
    const ScenarioRead r =
        read_scenario(kHead + "  - set: { Body.level: 1 }\n  - set: { Door.level: 2 }\n", scenario_catalog(check));
    CHECK(!r.scenario);
    const std::string found = lines(r.findings);
    CHECK(found.find("E 3 scenario-variable: 'Body.level': participant 'Body' offers its variables as silkit messages of "
                     "version 1, and this vehicle_sil_launch speaks version 2, so a run cannot read or write them: the "
                     "ECU is of an older vehicle-sil; build it again") != std::string::npos);
    CHECK(found.find("E 4 scenario-variable: 'Door.level': participant 'Door' offers its variables over the transport "
                     "other, and vehicle_sil_launch run reads and writes variables over silkit only") != std::string::npos);

    Checked door_only = checked(kTakes, kTakes);
    door_only.participants[0].ecu->description.control = ControlOffer{"silkit", 1, 1};
    static_cast<void>(read(door_only, kHead + "  - set: { Door.level: 2 }\n"));
}

TEST_CASE(rhs_variable_comparison_registers_participant_as_read_for_every_step_sampling)
{
    const Checked check = checked(kTakes, kTakes);
    // RHS `{ variable: Door.speed }` registers Door as read across expect, wait_until, and expect beside ramp.
    check_text(readers(read(check, kHead + "  - expect: { Body.speed: { variable: Door.speed } }\n")), "Body,Door");
    check_text(readers(read(check, kHead + "  - wait_until: { Body.speed: { near: { variable: Door.speed }, tolerance: 1 } }\n    timeout_ms: 10\n")),
               "Body,Door");
    check_text(readers(read(check, kHead + "  - ramp: { Body.level: { from: 0, to: 5, over_ms: 50 } }\n"
                                           "    expect: { Body.speed: { le: { variable: Door.speed } } }\n")),
               "Body,Door");
    CHECK(flags(sample_every_step_participants(check, read(check, kHead + "  - expect: { Body.speed: { variable: Door.speed } }\n"))) == "11");

    // If RHS participant lacks sample-every-step, check warns for that RHS participant!
    const Checked oldDoor = checked(kTakes, kOld);
    const std::vector<Finding> warned =
        scenario_samples_findings(oldDoor, read(oldDoor, kHead + "  - expect: { Body.speed: { variable: Door.speed } }\n"), "0.2.0");
    CHECK(warned.size() == 1 && warned[0].code == "scenario-samples-unsupported" && warned[0].participant == "Door");
}

TEST_CASE(check_recorded_variables_validates_every_case_and_deduplicates)
{
    Checked check = checked(kTakes, kTakes);
    // Add mapped variable and absent variable on Body via Checked's variable map (or catalog).
    const auto add_case = [&check](const std::string& name, const std::function<void(ParticipantConfig&, ParticipantResult&)>& fn) {
        ParticipantConfig p;
        p.name = name;
        p.command = {"bin/" + name};
        ParticipantResult r;
        r.status = ParticipantStatus::Described;
        r.ecu.emplace();
        r.ecu->vehicle_sil_version = "0.1.0";
        r.ecu->description.name = name;
        r.ecu->description.step = 10ms;
        r.ecu->description.variables = variables();
        r.ecu->description.control = ControlOffer{"silkit", 2, 1};
        r.ecu->description.features = kTakes;
        r.ecu->variables_reported = true;
        fn(p, r);
        check.config->participants.push_back(std::move(p));
        check.participants.push_back(std::move(r));
    };

    // Mapped variable & absent variable on Body, and built-in ecu.connected on Door.
    {
        control::VariableMapping mapped;
        mapped.name = "mapped.temp";
        mapped.from = "speed";
        check.config->participants[0].variables.push_back(mapped);
        control::VariableMapping absentVar;
        absentVar.name = "legacy.absent";
        absentVar.absent = true;
        check.config->participants[0].variables.push_back(absentVar);

        control::VariableInfo connected;
        connected.name = "ecu.connected";
        connected.type = control::ValueType::Bool;
        connected.causality = control::Causality::Output;
        check.participants[1].ecu->description.variables.push_back(connected);
    }

    add_case("Disabled", [](ParticipantConfig& p, ParticipantResult& r) {
        p.enabled = false;
        r.status = ParticipantStatus::Disabled;
    });
    add_case("OtherVariant", [](ParticipantConfig& p, ParticipantResult& r) {
        p.enabled = false;
        p.left_out_by_variant = true;
        r.status = ParticipantStatus::Disabled;
    });
    add_case("NoDescribe", [](ParticipantConfig& p, ParticipantResult& r) {
        p.describe = false;
        r.status = ParticipantStatus::NotChecked;
        r.ecu.reset();
    });
    add_case("FailedDescribe", [](ParticipantConfig&, ParticipantResult& r) {
        r.status = ParticipantStatus::Failed;
        r.ecu.reset();
    });
    add_case("NoControl", [](ParticipantConfig&, ParticipantResult& r) {
        r.ecu->description.control.reset();
    });
    add_case("OldWire", [](ParticipantConfig&, ParticipantResult& r) {
        r.ecu->description.control = ControlOffer{"silkit", 1, 1};
    });
    add_case("OtherTransport", [](ParticipantConfig&, ParticipantResult& r) {
        r.ecu->description.control = ControlOffer{"other", 2, 1};
    });
    add_case("Realtime", [](ParticipantConfig&, ParticipantResult& r) {
        r.ecu->description.step.reset();
    });

    const ScenarioCatalog cat = scenario_catalog(check);

    // Valid: regular, mapped, ecu.connected, and duplicates deduplicated preserving order.
    const std::vector<std::string> validInput = {
        "Body.mapped.temp",
        "Door.ecu.connected",
        "Body.level",
        "Body.mapped.temp",
        "Door.ecu.connected",
    };
    const RecordedVariablesCheck ok = check_recorded_variables(validInput, cat);
    CHECK(ok.findings.empty());
    CHECK(ok.variables.size() == 3);
    CHECK(ok.variables[0].participant == "Body" && ok.variables[0].name == "mapped.temp" && ok.variables[0].text == "Body.mapped.temp" &&
          ok.variables[0].type == control::ValueType::Real);
    CHECK(ok.variables[1].participant == "Door" && ok.variables[1].name == "ecu.connected" &&
          ok.variables[1].type == control::ValueType::Bool);
    CHECK(ok.variables[2].participant == "Body" && ok.variables[2].name == "level" &&
          ok.variables[2].type == control::ValueType::Integer);

    // Format errors.
    for (const std::string& bad : std::vector<std::string>{"", "Body", ".level", "Body."})
    {
        const RecordedVariablesCheck r = check_recorded_variables(std::vector<std::string>{bad}, cat);
        CHECK(r.variables.empty() && r.findings.size() == 1 && r.findings[0].code == "record-variable-format");
    }

    // Unknown participant with closest() suggestion.
    {
        const RecordedVariablesCheck r = check_recorded_variables(std::vector<std::string>{"Boby.level"}, cat);
        CHECK(r.variables.empty() && r.findings.size() == 1 && r.findings[0].code == "record-unknown-participant");
        CHECK(r.findings[0].message.find("did you mean 'Body.level'") != std::string::npos);
    }

    // Omitted participant prefix for dotted variable suggests the real '<Participant>.<variable>' name,
    // and unknown variable under a close participant name never fabricates a nonexistent candidate.
    {
        ScenarioCatalog dotted = cat;
        dotted[0].variables.push_back(
            control::VariableInfo{"body.throttle", control::ValueType::Real, control::Causality::Input, "%", 0.0, 100.0, {}, "", {}});
        const RecordedVariablesCheck missingPrefix = check_recorded_variables(std::vector<std::string>{"body.throttle"}, dotted);
        CHECK(missingPrefix.variables.empty() && missingPrefix.findings.size() == 1 &&
              missingPrefix.findings[0].code == "record-unknown-participant");
        CHECK(missingPrefix.findings[0].message.find("did you mean 'Body.body.throttle'?") != std::string::npos);

        const RecordedVariablesCheck bogus = check_recorded_variables(std::vector<std::string>{"Boby.totally_unknown"}, dotted);
        CHECK(bogus.variables.empty() && bogus.findings.size() == 1 &&
              bogus.findings[0].code == "record-unknown-participant");
        CHECK(bogus.findings[0].message.find("Body.totally_unknown") == std::string::npos);
        CHECK(bogus.findings[0].message.find("its participants are ") != std::string::npos);

        // not_in_variant participants must never fabricate nonexistent suggestions in --record.
        const RecordedVariablesCheck notInVarBogus =
            check_recorded_variables(std::vector<std::string>{"OtherVarian.totally_bogus"}, dotted);
        CHECK(notInVarBogus.variables.empty() && notInVarBogus.findings.size() == 1 &&
              notInVarBogus.findings[0].code == "record-unknown-participant");
        CHECK(notInVarBogus.findings[0].message.find("OtherVariant.totally_bogus") == std::string::npos);
        CHECK(notInVarBogus.findings[0].message.find("its participants are ") != std::string::npos);

        const RecordedVariablesCheck notInVarPrefix =
            check_recorded_variables(std::vector<std::string>{"othervariant.engine_speed"}, dotted);
        CHECK(notInVarPrefix.variables.empty() && notInVarPrefix.findings.size() == 1 &&
              notInVarPrefix.findings[0].code == "record-unknown-participant");
        CHECK(notInVarPrefix.findings[0].message.find("OtherVariant.") == std::string::npos);

        // --record rejects absent variables, so it must never suggest absent variables in did-you-mean.
        const RecordedVariablesCheck absentTypo =
            check_recorded_variables(std::vector<std::string>{"Boby.legacy.absent"}, dotted);
        CHECK(absentTypo.variables.empty() && absentTypo.findings.size() == 1 &&
              absentTypo.findings[0].code == "record-unknown-participant");
        CHECK(absentTypo.findings[0].message.find("Body.legacy.absent") == std::string::npos);

        const RecordedVariablesCheck absentPrefix =
            check_recorded_variables(std::vector<std::string>{"legacy.absent"}, dotted);
        CHECK(absentPrefix.variables.empty() && absentPrefix.findings.size() == 1 &&
              absentPrefix.findings[0].code == "record-unknown-participant");
        CHECK(absentPrefix.findings[0].message.find("Body.legacy.absent") == std::string::npos);
    }

    // Every unusable participant case.
    for (const std::string& pName : std::vector<std::string>{
             "Disabled", "OtherVariant", "NoDescribe", "FailedDescribe", "NoControl", "OldWire", "OtherTransport", "Realtime"})
    {
        const RecordedVariablesCheck r = check_recorded_variables(std::vector<std::string>{pName + ".level"}, cat);
        CHECK(r.variables.empty() && r.findings.size() == 1 && r.findings[0].code == "record-participant-unusable");
        CHECK(r.findings[0].participant == pName);
    }

    // Absent variable.
    {
        const RecordedVariablesCheck r = check_recorded_variables(std::vector<std::string>{"Body.legacy.absent"}, cat);
        CHECK(r.variables.empty() && r.findings.size() == 1 && r.findings[0].code == "record-variable-absent");
    }

    // Unknown variable with closest() suggestion (and unmapped raw name rejected when renamed).
    {
        const RecordedVariablesCheck r = check_recorded_variables(std::vector<std::string>{"Door.spead"}, cat);
        CHECK(r.variables.empty() && r.findings.size() == 1 && r.findings[0].code == "record-unknown-variable");
        CHECK(r.findings[0].message.find("did you mean 'Door.speed'") != std::string::npos);

        const RecordedVariablesCheck raw = check_recorded_variables(std::vector<std::string>{"Body.speed"}, cat);
        CHECK(raw.variables.empty() && raw.findings.size() == 1 && raw.findings[0].code == "record-unknown-variable");
    }
}

TEST_CASE(extra_recorded_participants_use_best_effort_sampling_without_triggering_scenario_warnings)
{
    // Scenario only reads Body; Door is recorded extra.
    const std::string bodyOnly = kHead + "  - set: { Body.level: 1 }\n  - expect: { Body.speed: 0 }\n";
    RecordedVariable doorExtra;
    doorExtra.participant = "Door";
    doorExtra.name = "speed";
    doorExtra.text = "Door.speed";
    const std::vector<RecordedVariable> extra{doorExtra};

    // When Door supports sample-every-step and scenario.samples == EveryStep, Door gets --sample-every-step too.
    {
        const Checked both = checked(kTakes, kTakes);
        const Scenario s = read(both, bodyOnly);
        check_text(readers(s), "Body"); // participants_read() is unchanged!
        CHECK(flags(sample_every_step_participants(both, s, extra)) == "11");
        // In plan_run(), extra-recorded participants only get --sample-every-step when --timeline is set.
        Checked withScenario = both;
        withScenario.scenario.emplace();
        withScenario.scenario->file = "s.yaml";
        withScenario.scenario->scenario = s;
        RunChoices noTimeline;
        noTimeline.recorded_variables = extra;
        const RunPlan planNoTl = plan_run(withScenario, launch::detail::scenario_of(withScenario), "dir", noTimeline);
        CHECK(planNoTl.members.at(0).sample_every_step);
        CHECK(!planNoTl.members.at(1).sample_every_step);
        RunChoices withTimeline = noTimeline;
        withTimeline.timeline = "out.json";
        const RunPlan planWithTl = plan_run(withScenario, launch::detail::scenario_of(withScenario), "dir", withTimeline);
        CHECK(planWithTl.members.at(0).sample_every_step);
        CHECK(planWithTl.members.at(1).sample_every_step);
        // Under samples: as_sent, Door does NOT get --sample-every-step.
        const Scenario asSent = read(both, "vehicle_sil_scenario: 2\nsamples: as_sent\nsteps:\n  - expect: { Body.speed: 0 }\n");
        CHECK(flags(sample_every_step_participants(both, asSent, extra)) == "00");
    }

    // When Door does NOT support sample-every-step, NO scenario-samples-unsupported warning is emitted!
    {
        const Checked oldDoor = checked(kTakes, kOld);
        const Scenario s = read(oldDoor, bodyOnly);
        CHECK(flags(sample_every_step_participants(oldDoor, s, extra)) == "10");
        check_text(lines(scenario_samples_findings(oldDoor, s, "0.2.0")), "");
    }
}

TEST_CASE(participant_arguments_deduplicates_sample_every_step_and_assess_run_warns_on_mismatch)
{
    // participant_arguments() avoids duplicating --sample-every-step if already present.
    SimulationConfig cfg;
    ParticipantConfig p;
    p.name = "Body";
    p.command = {"bin/body", "--sample-every-step"};
    p.describe = true;
    cfg.participants.push_back(p);
    const std::vector<std::string> args =
        runner::detail::participant_arguments(cfg, p, "silkit://127.0.0.1:8500", false, true, 30000, 10000, 10000);
    const auto count = std::count(args.begin(), args.end(), std::string(ecu_executable::kSampleEveryStepArgument));
    CHECK_EQ(count, std::ptrdiff_t{1});

    // assess_run() emits warning sample-every-step-mismatch when PeerInfo does not satisfy every-step sampling.
    RunOutcome outcome;
    outcome.end.simulation = SimulationEnd::ReachedStopAt;
    ParticipantRun pr;
    pr.name = "Hand";
    pr.manual = true;
    pr.line = 12;
    pr.sample_every_step_mismatch = SampleEveryStepMismatch{10ms, 1ms};
    outcome.participants.push_back(pr);
    const std::vector<Finding> findings = assess_run(outcome);
    CHECK_EQ(findings.size(), std::size_t{1});
    if (!findings.empty())
    {
        CHECK(findings[0].severity == Severity::Warning);
        CHECK(findings[0].code == "sample-every-step-mismatch");
        CHECK(findings[0].participant == "Hand");
        CHECK(findings[0].message.find("sample_period 10 ms") != std::string::npos);
        CHECK(findings[0].message.find("step 1 ms") != std::string::npos);
        CHECK(findings[0].message.find("--sample-every-step") != std::string::npos);
    }

    // If the same participant is already reported in scenario.not_observed, no duplicate warning is emitted.
    outcome.scenario.result.emplace();
    outcome.scenario.result->status = ScenarioStatus::Failed;
    outcome.scenario.not_observed.push_back(ScenarioNotObserved{"Hand", 10ms, 1ms, true});
    const std::vector<Finding> withNotObserved = assess_run(outcome);
    CHECK(std::none_of(withNotObserved.begin(), withNotObserved.end(),
                       [](const Finding& f) { return f.code == "sample-every-step-mismatch"; }));
}
