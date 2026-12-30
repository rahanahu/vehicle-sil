// SPDX-License-Identifier: MIT
//
// Core scenario file reading, validation errors, engine execution, tick write batching,
// arrival-order invariance, stop boundaries, ramp, end_ms, step names, and provenance.
#include "scenario_test_support.hpp"
#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/control/range.hpp"
#include "vehicle_sil/scenario/detail/scenario_line.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <limits>
#include <map>
#include <numeric>
#include <optional>
#include <string>
#include <utility>
#include <variant>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::check_text;
using vehicle_sil::config::test::lines;
using namespace vehicle_sil::scenario::test;
using namespace vehicle_sil::scenario::test::scenario_model;

TEST_CASE(scenario_file_is_read_with_its_steps_and_what_each_does)
{
    const Scenario s = read("vehicle_sil_scenario: 2\n"
                            "name: all the steps\n"
                            "steps:\n"
                            "  - at_ms: 0\n"
                            "    set: { Body.level: 5, Body.gain: 3, Door.mode: auto, Door.lamp: true }\n"
                            "  - at_ms: 100\n"
                            "    ramp: { Body.ratio: { to: 0.5, over_ms: 40 }, Body.level: { from: 10, to: 20, over_ms: 100 } }\n"
                            "  - wait_until: { Body.body.speed: { ge: 150.5 }, Door.mode: auto }\n"
                            "    timeout_ms: 2000\n"
                            "  - after_ms: 20\n"
                            "    expect: { Body.level: 20, Door.mode: { ne: 0 }, Body.body.speed: { near: 200, tolerance: 0.5 } }\n"
                            "  - expect: { Door.lamp: true }\n"
                            "    within_ms: 50\n"
                            "  - expect: { Body.level: { gt: 1, lt: 30 } }\n"
                            "    hold_for_ms: 30\n");
    CHECK(s.name == "all the steps");
    CHECK_EQ(s.steps.size(), std::size_t{6});
    CHECK_EQ(s.participants.size(), std::size_t{2});
    CHECK(s.participants[0].name == "Body" && s.participants[1].name == "Door");
    std::string texts;
    for (const auto& step : s.steps)
    {
        texts += std::to_string(step.line) + ": " + step.text + "\n";
    }
    check_text(texts, "4: set Body.level = 5; Body.gain = 3; Door.mode = auto (2); Door.lamp = true\n"
                      "6: ramp Body.ratio to 0.5 over 40 ms; Body.level from 10 to 20 over 100 ms\n"
                      "8: wait_until Body.body.speed ge 150.5; Door.mode eq auto (2) (timeout 2000 ms)\n"
                      "10: expect Body.level eq 20; Door.mode ne off (0); Body.body.speed near 200 (tolerance 0.5)\n"
                      "12: expect Door.lamp eq true (within 50 ms)\n"
                      "14: expect Body.level gt 1, lt 30 (for 30 ms)\n");
    CHECK(s.steps[2].waits() && s.steps[4].waits() && !s.steps[5].waits());
    // JSON is read as well.
    const Scenario json = read(R"({"vehicle_sil_scenario": 1, "steps": [{"set": {"Body.level": 1}}]})");
    CHECK(json.steps.at(0).text == "set Body.level = 1");
}

TEST_CASE(scenario_file_errors_say_the_line_what_is_wrong_and_how_to_fix_it)
{
    const auto errors = [](const std::string& text) { return lines(read_scenario(text, catalog()).findings); };
    // The form.
    check_text(errors(""), "E 0 not-a-scenario: the file is empty: write vehicle_sil_scenario: 2 and steps (docs/scenario.md)\n");
    check_text(errors("vehicle_sil_scenario: 3\nsteps: []\n"),
               "E 1 format-version: vehicle_sil_scenario is 3, but this vehicle_sil_launch reads format 2 only: use the "
               "vehicle-sil that the file was written for\n");
    check_text(errors("steps:\n  - set: { Body.level: 1 }\nstep: 1\n"),
               "E 3 unknown-key: unknown key 'step': did you mean 'steps'? (the keys here: vehicle_sil_scenario, name, samples, only, params, cases, codecs, inputs, end_ms, faults, steps)\n"
               "E 0 missing-key: the file has no vehicle_sil_scenario (the format version): add vehicle_sil_scenario: 2\n");
    check_text(errors(kHead + "  - sets: { Body.level: 1 }\n"),
               "E 3 unknown-key: unknown key 'sets': did you mean 'set'? (the keys here: name, at_ms, after_ms, after_steps, if, set, ramp, wave, dither, "
               "wait_until, timeout_ms, expect, expect_can, within_ms, hold_for_ms, undersampled, template, params, parallel, repeat, steps, start, stop)\n"
               "E 3 value: the step does nothing: give it one of set, ramp, wave, dither, wait_until, expect, expect_can, template, parallel, repeat, start, stop\n");
    check_text(errors(kHead + "  - set: { Body.level: 1 }\n    expect: { Body.level: 1 }\n"),
               "E 3 value: the step has set, expect: a step does one thing; make a step of each\n");
    // The variables.
    check_text(errors(kHead + "  - set: { Bdy.level: 1 }\n"),
               "E 3 scenario-variable: 'Bdy.level': the configuration has no participant 'Bdy' (the name ends at the first "
               "'.'): did you mean 'Body.level'?\n");
    check_text(errors(kHead + "  - expect: { Body.body.sped: 1 }\n"),
               "E 3 scenario-variable: 'Body.body.sped': participant 'Body' has no variable 'body.sped': did you mean "
               "'Body.body.speed'? (vehicle_sil_launch check --json lists the variables)\n");
    check_text(errors(kHead + "  - expect: { Spare.level: 1 }\n"),
               "E 3 scenario-variable: 'Spare.level': participant 'Spare' is left out of this run (enabled: false, or --disable)\n");
    // What can be written, and when.
    check_text(errors(kHead + "  - set: { Body.pulse: true }\n"),
               "E 3 scenario-not-writable: Body.pulse is an output of its ECU: it can be read (expect, wait_until), not written; "
               "write one of the ECU's inputs instead\n");
    check_text(errors(kHead + "  - at_ms: 10\n    set: { Body.gain: 2 }\n"),
               "E 4 scenario-not-writable: Body.gain is a parameter: it can be written only before the first step, that is with "
               "set in a step at 0 (at_ms: 0, or the first steps without a time), not at 10 ms\n");
    // The values.
    check_text(errors(kHead + "  - set: { Body.level: 101 }\n"),
               "E 3 scenario-value: the value of Body.level (integer) is 101, outside its range (from 0 to 100)\n");
    check_text(errors(kHead + "  - set: { Body.level: 1.5, Door.lamp: 1, Door.mode: of }\n"),
               "E 3 scenario-value: the value of Body.level (integer) must be a whole number, not '1.5'\n"
               "E 3 scenario-value: the value of Door.lamp (bool) must be true or false, not '1'\n"
               "E 3 scenario-value: the value of Door.mode (enum) must be one of its items, by name or by value, not 'of': did "
               "you mean 'off'? the items are off (0), on (1), auto (2)\n");
    check_text(errors(kHead + "  - ramp: { Door.lamp: { to: 1, over_ms: 10 } }\n"),
               "E 3 scenario-value: ramp needs a number, and Door.lamp is a bool: use set\n");
    check_text(errors(kHead + "  - expect: { Door.mode: { ge: 1 }, Body.level: { near: 5 } }\n"),
               "E 3 scenario-value: ge compares numbers, and Door.mode is an enum: use eq or ne\n"
               "E 3 value: Body.level: near needs tolerance (how far from the value it may be): add tolerance: <number>\n");
    // The times.
    check_text(errors(kHead + "  - wait_until: { Body.level: 1 }\n"),
               "E 3 missing-key: wait_until needs timeout_ms: how long to wait at most, in milliseconds of virtual time (when it "
               "passes, the step fails)\n");
    check_text(errors(kHead + "  - at_ms: 100\n    set: { Body.level: 1 }\n  - at_ms: 50\n    set: { Body.level: 2 }\n"),
               "E 5 scenario-time: at_ms is 50, before the end of the step before it (100 ms): the steps run in the order of the "
               "file, and time does not go back; reorder the steps or raise at_ms\n");
    check_text(errors(kHead + "  - expect: { Body.level: 1 }\n    within_ms: 10\n  - at_ms: 500\n    set: { Body.level: 2 }\n"),
               "E 5 scenario-time: at_ms after a step that waits (line 3): when that step ends is not known before the run; give "
               "this step after_ms (from the end of the step before it) instead\n");
    check_text(errors(kHead + "  - at_ms: 5\n    after_ms: 5\n    set: { Body.level: 2 }\n    timeout_ms: 3\n"),
               "E 6 value: timeout_ms goes with wait_until, not with set: remove it\n"
               "E 4 value: the step has at_ms and after_ms: give it one time, at_ms (the virtual time) or after_ms (from the end "
               "of the step before it)\n");
    // A ramp ends where it says: the step after it may not be earlier.
    check_text(errors(kHead + "  - ramp: { Body.level: { to: 5, over_ms: 100 } }\n  - at_ms: 99\n    expect: { Body.level: 5 }\n"),
               "E 4 scenario-time: at_ms is 99, before the end of the step before it (100 ms): the steps run in the order of the "
               "file, and time does not go back; reorder the steps or raise at_ms\n");
    // The times added up stay within the longest time (said once).
    check_text(errors(kHead + "  - after_ms: 600000000000\n    set: { Body.level: 1 }\n"
                              "  - wait_until: { Body.level: 2 }\n    timeout_ms: 300000000000\n"
                              "  - after_ms: 200000000000\n    set: { Body.level: 3 }\n"
                              "  - after_ms: 200000000000\n    set: { Body.level: 4 }\n"),
               "E 7 scenario-time: the scenario can last 1100000000000 ms up to the end of this step, more than the longest time "
               "(1000000000000 ms): shorten the times (after_ms, over_ms, for_ms, hold_for_ms, the timeouts) of the steps up to here\n");
    // A syntax error has its line.
    const auto syntax = read_scenario("vehicle_sil_scenario: 2\nsteps: [\n", catalog()).findings;
    CHECK_EQ(syntax.size(), std::size_t{1});
    CHECK(syntax.at(0).code == "yaml-syntax");
}

TEST_CASE(scenario_writes_take_effect_in_the_step_of_their_time_however_the_steps_interleave)
{
    // Values for 0 (a parameter among them), for a time on the ECUs' grid, for a time between two
    // steps (the next step takes it), for a time that is no step of the controller, and right
    // after a wait. Door steps every 4 ms, the controller every 10 ms.
    const std::string file = kHead + "  - set: { Body.level: 5, Body.gain: 3, Door.level: 1 }\n"
                                     "  - at_ms: 130\n"
                                     "    set: { Body.level: 7 }\n"
                                     "  - at_ms: 135\n"
                                     "    set: { Body.level: 8, Door.level: 2 }\n"
                                     "  - at_ms: 150\n"
                                     "    set: { Body.level: 9 }\n"
                                     "  - at_ms: 150\n"
                                     "    set: { Body.level: 10 }\n"
                                     "  - wait_until: { Body.pulse: true }\n"
                                     "    timeout_ms: 100\n"
                                     "  - set: { Body.level: 11 }\n";
    const Scenario s = read(file, catalog(10ms, 4ms));
    const std::string expected = "Body.level=5 for 0 applied at 0\n"
                                 "Body.gain=3 for 0 applied at 0\n"
                                 "Door.level=1 for 0 applied at 0\n"
                                 "Body.level=7 for 130 applied at 130\n"
                                 "Door.level=2 for 135 applied at 136\n"
                                 "Body.level=8 for 135 applied at 140\n"
                                 "Body.level=9 for 150 applied at 150\n"
                                 "Body.level=10 for 150 applied at 150\n"
                                 // The pulse is in the sample of 200 ms: known at 210, the next step is at 220.
                                 "Body.level=11 for 220 applied at 220\n";
    for (const auto& [name, policy] : policies())
    {
        for (const bool reverse : {false, true})
        {
            World world;
            world.ecus[1].step = 4ms;
            world.policy = policy;
            world.reverse = reverse;
            const ScenarioRun run = world.run(s);
            if (run.status != ScenarioStatus::Passed)
            {
                throw unit::Failure(name + ": " + text_of(run) + joined(world.log));
            }
            // Per ECU the order is fixed; between the ECUs it is the order of the model's steps.
            std::vector<std::string> got = world.log;
            std::vector<std::string> want;
            for (std::size_t from = 0; from < expected.size();)
            {
                const auto to = expected.find('\n', from);
                want.push_back(expected.substr(from, to - from));
                from = to + 1;
            }
            const auto per_ecu = [](std::vector<std::string> all, const std::string& ecu) {
                all.erase(std::remove_if(all.begin(), all.end(), [&ecu](const std::string& l) { return l.rfind(ecu, 0) != 0; }), all.end());
                return joined(all);
            };
            check_text(per_ecu(got, "Body"), per_ecu(want, "Body"), name.c_str());
            check_text(per_ecu(got, "Door"), per_ecu(want, "Door"), name.c_str());
            CHECK_EQ(world.ecus[0].gain_at_0, std::int64_t{3});
        }
    }
}

TEST_CASE(scenario_writes_of_a_tick_all_go_out_before_the_engine_waits_once)
{
    // Three writes for 50 ms, two to Body and one to Door, go out at the controller's step 40 ms;
    // the engine waits once for all of them (the model tells nothing of the agents' answers
    // before). The two to Body take effect in the order of their steps.
    const std::string file = kHead + "  - set: { Body.level: 5, Door.level: 1 }\n"
                                     "  - at_ms: 50\n"
                                     "    set: { Body.level: 7 }\n"
                                     "  - set: { Door.level: 2 }\n"
                                     "  - set: { Body.level: 8 }\n"
                                     "  - at_ms: 60\n"
                                     "    expect: { Body.level: 8, Door.level: 2 }\n";
    World world;
    const ScenarioRun run = world.run(read(file));
    CHECK(run.status == ScenarioStatus::Passed);
    CHECK(world.settles == std::vector<std::size_t>({1, 3}));
    check_text(joined(world.log), "Body.level=5 for 0 applied at 0\n"
                                  "Door.level=1 for 0 applied at 0\n"
                                  "Body.level=7 for 50 applied at 50\n"
                                  "Body.level=8 for 50 applied at 50\n"
                                  "Door.level=2 for 50 applied at 50\n");
}

TEST_CASE(scenario_write_refused_at_once_fails_the_first_refused_in_the_order_sent)
{
    const std::string file = kHead + "  - set: { Body.level: 5, Door.level: 1 }\n"
                                     "  - at_ms: 50\n"
                                     "    set: { Body.level: 7 }\n"
                                     "  - set: { Door.level: 2 }\n"
                                     "  - set: { Body.level: 8 }\n"
                                     "  - at_ms: 60\n"
                                     "    expect: { Body.level: 8, Door.level: 2 }\n";
    const auto refusing = [](std::vector<std::string> peers) {
        return [peers](const std::string& peer, SimTime at) -> std::optional<control::TargetResult> {
            if (at == SimTime{} + 50ms && std::find(peers.begin(), peers.end(), peer) != peers.end())
            {
                return control::TargetResult{peer, control::TargetStatus::Busy, std::nullopt, false, "the peer has too many commands in flight"};
            }
            return std::nullopt;
        };
    };
    // Door refuses its write for 50 ms. The engine learns it once the three writes of the tick
    // have gone out, and fails Door's step as it would have failed had it waited for each write:
    // the step after it is not run, though its write went out to Body.
    {
        World world;
        world.refuse = refusing({"Door"});
        check_text(text_of(world.run(read(file))),
                   "failed over=40\n"
                   "3 passed start=0 at=0 end=0\n"
                   "4 unfinished start=50 at=- end=-\n"
                   "6 failed start=50 at=50 end=50 scenario-write: the write for 50 ms was not taken by participant 'Door': the "
                   "ECU's agent had too many commands waiting (the peer has too many commands in flight)\n"
                   "7 not_run start=- at=- end=-\n"
                   "8 not_run start=- at=- end=-\n");
        CHECK(world.settles == std::vector<std::size_t>({1, 3}));
        CHECK(std::any_of(world.ecus[0].queue.begin(), world.ecus[0].queue.end(), [](const ModelEcu::Command& c) {
            return c.at == SimTime{} + 50ms && c.writes.size() == 1 && c.writes[0].first == "level" &&
                   std::get<std::int64_t>(c.writes[0].second) == 8;
        }));
    }
    // The hub refuses Door's write itself (no room): that is known at once, the engine sends
    // nothing after it, and the step fails the same way.
    {
        World world;
        world.refuse = refusing({"Door"});
        world.refused_by_hub = true;
        check_text(text_of(world.run(read(file))),
                   "failed over=40\n"
                   "3 passed start=0 at=0 end=0\n"
                   "4 unfinished start=50 at=- end=-\n"
                   "6 failed start=50 at=50 end=50 scenario-write: the write for 50 ms was not taken by participant 'Door': the "
                   "ECU's agent had too many commands waiting (the peer has too many commands in flight)\n"
                   "7 not_run start=- at=- end=-\n"
                   "8 not_run start=- at=- end=-\n");
        CHECK(world.settles == std::vector<std::size_t>({1, 2}));
        CHECK(std::none_of(world.ecus[0].queue.begin(), world.ecus[0].queue.end(), [](const ModelEcu::Command& c) {
            return c.at == SimTime{} + 50ms && c.writes.size() == 1 && std::get<std::int64_t>(c.writes[0].second) == 8;
        }));
    }
    // The result of a write is not known any more when the engine looks (cannot happen with the
    // hub's memory): the step of the first such write fails, as when it is judged.
    {
        World world;
        world.forgets = SimTime{} + 50ms;
        check_text(text_of(world.run(read(file))),
                   "failed over=40\n"
                   "3 passed start=0 at=0 end=0\n"
                   "4 failed start=50 at=50 end=50 scenario-write: the result of the write for 50 ms is not known any more: this "
                   "is an error of vehicle_sil_launch\n"
                   "6 not_run start=- at=- end=-\n"
                   "7 not_run start=- at=- end=-\n"
                   "8 not_run start=- at=- end=-\n");
    }
    // Body refuses too: the first refused write in the order sent is Body's of the step before.
    {
        World world;
        world.refuse = refusing({"Body", "Door"});
        check_text(text_of(world.run(read(file))),
                   "failed over=40\n"
                   "3 passed start=0 at=0 end=0\n"
                   "4 failed start=50 at=50 end=50 scenario-write: the write for 50 ms was not taken by participant 'Body': the "
                   "ECU's agent had too many commands waiting (the peer has too many commands in flight)\n"
                   "6 not_run start=- at=- end=-\n"
                   "7 not_run start=- at=- end=-\n"
                   "8 not_run start=- at=- end=-\n");
    }
    // A ramp that finds no base fails at its first write; a write sent before it in the same
    // tick and refused at once comes first.
    {
        World world;
        world.refuse = [](const std::string& peer, SimTime) -> std::optional<control::TargetResult> {
            return peer == "Door" ? std::optional<control::TargetResult>(control::TargetResult{
                                        peer, control::TargetStatus::Invalid, std::nullopt, false, "level: the simulation has ended"})
                                  : std::nullopt;
        };
        check_text(text_of(world.run(read(kHead + "  - set: { Door.level: 1 }\n"
                                                  "  - ramp: { Body.level: { to: 10, over_ms: 100 } }\n"))),
                   "failed over=0\n"
                   "3 failed start=0 at=0 end=0 scenario-write: the write for 0 ms was not taken by participant 'Door': the ECU's "
                   "agent refused it (level: the simulation has ended)\n"
                   "4 not_run start=- at=- end=-\n");
        CHECK(world.settles == std::vector<std::size_t>({1}));
    }
}

TEST_CASE(scenario_result_is_the_same_whenever_the_samples_and_results_of_a_step_arrive)
{
    const std::string file = kHead + "  - set: { Body.level: 20, Door.mode: on }\n"                      // 3
                                     "  - wait_until: { Body.body.speed: { ge: 200 } }\n"                // 4
                                     "    timeout_ms: 500\n"
                                     "  - expect: { Body.body.speed: 200, Door.mode: on }\n"             // 6
                                     "    hold_for_ms: 40\n"
                                     "  - ramp: { Body.level: { to: 0, over_ms: 50 }, Door.ratio: { from: 1, to: 0, over_ms: 30 } }\n" // 8
                                     "  - expect: { Body.level: 0 }\n"                                   // 9
                                     "  - after_ms: 10\n"                                                // 10
                                     "    expect: { Body.body.speed: { le: 100 } }\n"
                                     "    within_ms: 300\n"
                                     "  - expect: { Door.ratio: { near: 0, tolerance: 0.001 }, Body.level_changed_at_ms: 140 }\n" // 13
                                     "  - after_ms: 5\n"                                                 // 14
                                     "    set: { Door.lamp: true }\n"
                                     "  - after_ms: 15\n"                                                // 16
                                     "    expect: { Door.lamp: true }\n";
    // speed: +50 per 10 ms step from the step at 0: 200 in the sample of 30 ms. Known at 40, so the
    // wait ends at 50; the hold is over [50, 90]; the ramp from 90 to 140 (level 0 written for 140).
    // The speed follows the level down at once (it is 0 in the sample of 140 ms), so the wait from
    // 150 is true at 150: known at 160, it ends at 170. The set for 175 is applied by the step at 180.
    const std::string expected = "passed over=200\n"
                                 "3 passed start=0 at=0 end=0\n"
                                 "4 passed start=0 at=30 end=50\n"
                                 "6 passed start=50 at=90 end=90\n"
                                 "8 passed start=90 at=140 end=140\n"
                                 "9 passed start=140 at=140 end=140\n"
                                 "10 passed start=150 at=150 end=170\n"
                                 "13 passed start=170 at=170 end=170\n"
                                 "14 passed start=175 at=180 end=175\n"
                                 "16 passed start=190 at=190 end=190\n";
    const Scenario s = read(file);
    for (const auto& [name, policy] : policies())
    {
        for (const bool reverse : {false, true})
        {
            World world;
            world.policy = policy;
            world.reverse = reverse;
            check_text(text_of(world.run(s)), expected, name.c_str());
            CHECK(std::none_of(world.log.begin(), world.log.end(), [](const std::string& l) { return l.find("LATE") != std::string::npos; }));
        }
    }
}

TEST_CASE(scenario_conditions_look_at_every_sample)
{
    // `pulse` is true in one sample only (200 ms). A wait sees it; a hold over it is broken by it,
    // at that sample; an expect at 205 ms sees the latest sample at or before it (the one of 200 ms).
    for (const auto& [name, policy] : policies())
    {
        World wait;
        wait.policy = policy;
        check_text(text_of(wait.run(read(kHead + "  - wait_until: { Body.pulse: true }\n    timeout_ms: 1000\n"
                                                 "  - expect: { Body.pulse: false }\n"))),
                   "passed over=230\n"
                   "3 passed start=0 at=200 end=220\n"
                   "5 passed start=220 at=220 end=220\n",
                   name.c_str());
        World hold;
        hold.policy = policy;
        check_text(text_of(hold.run(read(kHead + "  - at_ms: 150\n    expect: { Body.pulse: false }\n    hold_for_ms: 100\n"))),
                   "failed over=210\n"
                   "3 failed start=150 at=200 end=250 scenario-failed: not true for 100 ms (from 150 ms to 250 ms): at 200 ms Body.pulse eq "
                   "false, but it was true (its sample of 200 ms)\n",
                   name.c_str());
        World between;
        between.policy = policy;
        check_text(text_of(between.run(read(kHead + "  - at_ms: 205\n    expect: { Body.pulse: true }\n"
                                                    "  - at_ms: 210\n    expect: { Body.pulse: false }\n"))),
                   "passed over=220\n"
                   "3 passed start=205 at=205 end=205\n"
                   "5 passed start=210 at=210 end=210\n",
                   name.c_str());
    }
}

TEST_CASE(scenario_samples_of_one_tick_are_looked_at_in_the_order_of_their_times)
{
    // The controller steps every 20 ms, the ECUs sample every 10 ms: two samples of each ECU per
    // tick, and conditions that begin and end between them. Both ECUs have the pulse in their
    // sample of 200 ms only: a condition on both is true there, whichever sample came first.
    const Scenario s = read(kHead + "  - at_ms: 150\n"
                                    "    expect: { Body.pulse: false }\n"
                                    "    hold_for_ms: 40\n"
                                    "  - wait_until: { Body.pulse: true, Door.pulse: true }\n"
                                    "    timeout_ms: 15\n"
                                    "  - expect: { Door.pulse: false, Body.pulse: false }\n"
                                    "    within_ms: 100\n"
                                    "  - after_ms: 21\n"
                                    "    set: { Body.level: 2 }\n"
                                    "  - after_ms: 18\n"
                                    "    expect: { Body.level_changed_at_ms: 310, Body.level: 2 }\n",
                            catalog(10ms, 4ms));
    // The hold ends at 190; the wait from 190 is true at 200 (known at 220, it ends at 240); the
    // pulse is gone in the sample of 240 (known at 260, ends at 280).
    const std::string expected = "passed over=320\n"
                                 "3 passed start=150 at=190 end=190\n"
                                 "6 passed start=190 at=200 end=240\n"
                                 "8 passed start=240 at=240 end=280\n"
                                 "10 passed start=301 at=310 end=301\n"
                                 "12 passed start=319 at=319 end=319\n";
    for (const auto& [name, policy] : policies())
    {
        for (const bool reverse : {false, true})
        {
            World world;
            world.tick = 20ms;
            world.ecus[1].step = 4ms;
            world.policy = policy;
            world.reverse = reverse;
            check_text(text_of(world.run(s)), expected, name.c_str());
        }
    }
    // The same wait misses the pulse by one sample: it runs out at 195, between two samples of a tick.
    World late;
    late.tick = 20ms;
    check_text(text_of(late.run(read(kHead + "  - at_ms: 180\n    wait_until: { Body.pulse: true, Door.pulse: true }\n    timeout_ms: 15\n"))),
               "failed over=200\n"
               "3 failed start=180 at=195 end=- scenario-timeout: timed out at 195 ms (15 ms after 180 ms): Body.pulse eq true, but "
               "it was false (its sample of 190 ms); Door.pulse eq true, but it was false (its sample of 190 ms)\n");
}

TEST_CASE(scenario_failures_say_the_time_and_the_values)
{
    const auto run = [](const std::string& steps, const std::function<void(World&)>& change = {}) {
        World world;
        if (change)
        {
            change(world);
        }
        return text_of(world.run(read(kHead + steps)));
    };
    // A wait that runs out: when, and what the values were then.
    check_text(run("  - set: { Body.level: 20 }\n"
                   "  - wait_until: { Body.body.speed: { ge: 250 }, Body.level: 20 }\n    timeout_ms: 100\n"
                   "  - set: { Body.level: 0 }\n"),
               "failed over=110\n"
               "3 passed start=0 at=0 end=0\n"
               "4 failed start=0 at=100 end=- scenario-timeout: timed out at 100 ms (100 ms after 0 ms): Body.body.speed ge 250, "
               "but it was 200 (its sample of 100 ms)\n"
               "6 not_run start=- at=- end=-\n");
    // An expectation at one time, and one within a time.
    check_text(run("  - at_ms: 20\n    expect: { Body.level: 1, Body.body.speed: { lt: 10 } }\n"),
               "failed over=30\n"
               "3 failed start=20 at=20 end=20 scenario-failed: not true at 20 ms: Body.level eq 1, but it was 0 (its sample of 20 ms)\n");
    check_text(run("  - expect: { Door.mode: on }\n    within_ms: 25\n"),
               "failed over=30\n"
               "3 failed start=0 at=25 end=- scenario-failed: not true at any time within 25 ms (from 0 ms to 25 ms): at the end "
               "Door.mode eq on (1), but it was off (0) (its sample of 20 ms)\n");
    // Before the first sample there is no value.
    check_text(run("  - expect: { Body.level: 0 }\n    within_ms: 5\n", [](World& w) { w.ecus[0].step = 20ms; w.tick = 5ms; }),
               "passed over=5\n"
               "3 passed start=0 at=0 end=10\n");
    // A write the ECU rejects in its step: said at the controller's step after it, before the
    // expectations of that time are looked at.
    check_text(run("  - at_ms: 50\n    set: { Body.level: 13 }\n  - expect: { Body.level: 13 }\n"),
               "failed over=60\n"
               "3 failed start=50 at=50 end=50 scenario-write: the write for 50 ms was not applied by participant 'Body': the ECU "
               "rejected it (level: a setter threw: 13 is not a level)\n"
               "5 not_run start=- at=- end=-\n");
    // A participant without a link: the first step that uses it says so, before anything runs.
    check_text(run("  - at_ms: 50\n    set: { Body.level: 1 }\n  - expect: { Door.lamp: false }\n",
                   [](World& w) { w.ecus.pop_back(); }),
               "failed over=0\n"
               "3 not_run start=- at=- end=-\n"
               "5 failed start=50 at=50 end=- scenario-failed: Door.lamp cannot be read: participant 'Door' has no control link in "
               "this run: its agent did not connect before the simulation started (the run's control-link findings and its "
               "lines say why)\n");
    // The simulation stops by itself first: what could be decided is, the next step is out of time.
    check_text(run("  - at_ms: 80\n    set: { Body.level: 1 }\n  - at_ms: 90\n    expect: { Body.level: 1 }\n"
                   "  - at_ms: 100\n    expect: { Body.level: 1 }\n  - at_ms: 150\n    set: { Body.level: 2 }\n",
                   [](World& w) { w.stop_at = at(100ms); }),
               "incomplete over=100\n"
               "3 passed start=80 at=80 end=80\n"
               "5 passed start=90 at=90 end=90\n"
               "7 not_run start=- at=- end=-\n"
               "9 not_run start=- at=- end=-\n");
    // The stop arrives before the controller can start the write at 95 ms.
    check_text(run("  - at_ms: 95\n    set: { Body.level: 1 }\n", [](World& w) { w.stop_at = at(100ms); }),
               "incomplete over=100\n"
               "3 not_run start=- at=- end=-\n");
    // A participant failed and ended the run: a step that failed (of that) is not the result.
    {
        World world;
        world.ecus.pop_back();
        const Scenario s = read(kHead + "  - set: { Body.level: 1 }\n  - at_ms: 50\n    set: { Body.level: 13 }\n");
        ScenarioEngine engine(s, 10ms, world);
        engine.begin({EnginePeer{true, model_variables()}});
        // Body goes after the first tick: the result of the write for 0 never comes.
        CHECK(!engine.tick(at(0ms)));
        world.ecus.clear();
        for (SimTime p = at(10ms); !engine.tick(p); p += 10ms)
        {
        }
        CHECK(engine.run().status == ScenarioStatus::Failed);
        engine.superseded();
        CHECK(engine.over());
        check_text(text_of(engine.run()), "incomplete over=-\n"
                                          "3 unfinished start=0 at=- end=-\n"
                                          "4 not_run start=- at=- end=-\n");
    }
    // The simulation ends for another reason: incomplete, and how far it got.
    {
        World world;
        const Scenario s = read(kHead + "  - set: { Body.level: 1 }\n  - wait_until: { Body.level: 2 }\n    timeout_ms: 9000\n");
        check_text(text_of(world.run(s, 300ms)), "incomplete over=-\n"
                                                 "3 passed start=0 at=0 end=0\n"
                                                 "4 unfinished start=0 at=- end=-\n");
    }
}

TEST_CASE(scenario_stop_keeps_writes_that_apply_before_the_boundary)
{
    // One set spans two ECUs. Body can apply both values at 15 ms; Door's next step is the
    // exclusive end at 20 ms. Its write must not suppress Body's command or complete the set.
    const Scenario scenario = read(kHead + "  - at_ms: 15\n"
                                           "    set: { Body.level: 5, Body.lamp: true, Door.level: 9 }\n",
                                   catalog(5ms, 10ms));
    World world;
    world.tick = 5ms;
    world.ecus[0].step = 5ms;
    world.stop_at = at(20ms);
    const ScenarioRun run = world.run(scenario);
    CHECK(run.status == ScenarioStatus::Incomplete);
    CHECK(run.steps[0].status == StepStatus::Unfinished);
    CHECK_EQ(world.ecus[0].level, std::int64_t{5});
    CHECK(world.ecus[0].lamp);
    CHECK_EQ(world.ecus[1].level, std::int64_t{0});
    check_text(joined(world.log), "Body.level=5 for 15 applied at 15\n"
                                  "Body.lamp=true for 15 applied at 15\n");

    World refused;
    refused.tick = 5ms;
    refused.ecus[0].step = 5ms;
    refused.stop_at = at(20ms);
    refused.refuse = [](const std::string& peer, SimTime) -> std::optional<control::TargetResult> {
        if (peer != "Body") return std::nullopt;
        control::TargetResult result;
        result.peer = peer;
        result.status = control::TargetStatus::Invalid;
        result.reason = "refused";
        return result;
    };
    CHECK(refused.run(scenario).status == ScenarioStatus::Failed);
}

TEST_CASE(scenario_stop_does_not_issue_relative_steps_after_a_blocked_step)
{
    const Scenario scenario = read(kHead + "  - at_ms: 100\n"
                                           "    set: { Body.level: 5 }\n"
                                           "  - set: { Body.level: 9 }\n");
    World world;
    world.stop_at = at(100ms);
    const ScenarioRun run = world.run(scenario);
    CHECK(run.status == ScenarioStatus::Incomplete);
    CHECK(run.steps[0].status == StepStatus::NotRun);
    CHECK(run.steps[1].status == StepStatus::NotRun);
    CHECK(world.log.empty());
}

TEST_CASE(scenario_stop_places_only_motions_that_can_write_before_it)
{
    const Scenario scenario = read(kHead + "  - at_ms: 15\n"
                                           "    ramp: { Body.level: { from: 5, to: 10, over_ms: 10 }, "
                                           "Door.level: { from: 7, to: 12, over_ms: 10 } }\n",
                                   catalog(5ms, 10ms));
    TimelineRecord timeline(scenario);
    World world;
    world.record = &timeline;
    world.tick = 5ms;
    world.ecus[0].step = 5ms;
    world.stop_at = at(20ms);
    CHECK(world.run(scenario).status == ScenarioStatus::Incomplete);
    CHECK_EQ(world.ecus[0].level, std::int64_t{5});
    CHECK_EQ(world.ecus[1].level, std::int64_t{0});
    CHECK(timeline.recorded_to() == at(15ms));
    CHECK_EQ(timeline.lines().size(), std::size_t{1});
    CHECK(scenario.variables[timeline.lines()[0].variable].text == "Body.level");
    CHECK(timeline.lines()[0].from == at(15ms));
}

TEST_CASE(scenario_stop_places_only_dithers_that_can_write_before_it)
{
    const Scenario scenario = read(kHead + "  - set: { Body.level: 50, Door.level: 50 }\n"
                                           "  - at_ms: 15\n"
                                           "    dither: { Body.level: { square: { amplitude: 1, period_ms: 20 } }, "
                                           "Door.level: { square: { amplitude: 1, period_ms: 20 } } }\n",
                                   catalog(5ms, 10ms));
    TimelineRecord timeline(scenario);
    World world;
    world.record = &timeline;
    world.tick = 5ms;
    world.ecus[0].step = 5ms;
    world.stop_at = at(20ms);
    const ScenarioRun run = world.run(scenario);
    CHECK(run.status == ScenarioStatus::Incomplete);
    CHECK(run.steps[1].status == StepStatus::Unfinished);
    CHECK_EQ(world.ecus[0].level, std::int64_t{49});
    CHECK_EQ(world.ecus[1].level, std::int64_t{50});
    CHECK(timeline.recorded_to() == at(15ms));
    const auto body = std::count_if(timeline.lines().begin(), timeline.lines().end(), [&](const auto& line) {
        return line.dither && scenario.variables[line.variable].text == "Body.level";
    });
    const auto door = std::count_if(timeline.lines().begin(), timeline.lines().end(), [&](const auto& line) {
        return line.dither && scenario.variables[line.variable].text == "Door.level";
    });
    CHECK_EQ(body, 1);
    CHECK_EQ(door, 0);
}

TEST_CASE(scenario_stop_checks_only_writes_that_can_apply_before_it)
{
    const Scenario scenario = read(kHead + "  - at_ms: 15\n"
                                           "    set: { Body.level: 5, Door.level: 9 }\n",
                                   catalog(5ms, 10ms));
    World limited;
    limited.tick = 5ms;
    limited.ecus[0].step = 5ms;
    limited.ecus.pop_back(); // Door's control link is absent
    limited.stop_at = at(20ms);
    const ScenarioRun cut = limited.run(scenario);
    CHECK(cut.status == ScenarioStatus::Incomplete);
    CHECK_EQ(limited.ecus[0].level, std::int64_t{5});

    World unlimited;
    unlimited.tick = 5ms;
    unlimited.ecus[0].step = 5ms;
    unlimited.ecus.pop_back();
    CHECK(unlimited.run(scenario).status == ScenarioStatus::Failed);
    CHECK(unlimited.log.empty());

    // Read conditions are checked even if the participant has no step before the boundary.
    const Scenario watch = read(kHead + "  - at_ms: 15\n"
                                        "    expect: { Door.level: 0 }\n", catalog(5ms, 10ms));
    World no_link;
    no_link.tick = 5ms;
    no_link.ecus.pop_back();
    no_link.stop_at = at(20ms);
    CHECK(no_link.run(watch).status == ScenarioStatus::Failed);
}

TEST_CASE(scenario_ramp_writes_a_line_in_the_steps_of_its_ecu)
{
    // From what the scenario wrote last (1, in the step before it for the same time: no sample
    // has it yet) to 0 over 16 ms, in Door's 4 ms steps; and an integer from a given value,
    // rounded, whose end (125 ms) is between two steps of its ECU: the step at 130 ms takes it.
    const Scenario s = read(kHead + "  - set: { Door.ratio: 0.5 }\n"
                                    "  - at_ms: 100\n"
                                    "    set: { Door.ratio: 1 }\n"
                                    "  - at_ms: 100\n"
                                    "    ramp: { Door.ratio: { to: 0, over_ms: 16 }, Body.level: { from: 1, to: 4, over_ms: 25 } }\n"
                                    "  - after_ms: 5\n"
                                    "    expect: { Door.ratio: 0, Body.level: 4 }\n",
                            catalog(10ms, 4ms));
    World world;
    world.ecus[1].step = 4ms;
    const ScenarioRun run = world.run(s);
    check_text(text_of(run), "passed over=140\n"
                             "3 passed start=0 at=0 end=0\n"
                             "4 passed start=100 at=100 end=100\n"
                             "6 passed start=100 at=125 end=125\n"
                             "8 passed start=130 at=130 end=130\n");
    check_text(joined(world.log), "Door.ratio=0.5 for 0 applied at 0\n"
                                  "Body.level=1 for 100 applied at 100\n"
                                  "Door.ratio=1 for 100 applied at 100\n"
                                  "Door.ratio=1 for 100 applied at 100\n"
                                  "Door.ratio=0.75 for 104 applied at 104\n"
                                  "Door.ratio=0.5 for 108 applied at 108\n"
                                  "Body.level=2 for 110 applied at 110\n"
                                  "Door.ratio=0.25 for 112 applied at 112\n"
                                  "Door.ratio=0 for 116 applied at 116\n"
                                  "Body.level=3 for 120 applied at 120\n"
                                  "Body.level=4 for 125 applied at 130\n");
    // Without a value to start from, the ramp says so.
    World empty;
    check_text(text_of(empty.run(read(kHead + "  - ramp: { Body.level: { to: 4, over_ms: 20 } }\n"))),
               "failed over=0\n"
               "3 failed start=0 at=0 end=20 scenario-write: the ramp of Body.level has no value to start from: no sample of its "
               "ECU has arrived before 0 ms and the scenario has not written it; give the ramp from: <value>\n");
}

TEST_CASE(scenario_end_ms_validation_and_runtime_settlement)
{
    // 1. Reader validation: negative, above max, and < static_end_ms fail; valid end_ms succeeds.
    {
        const ScenarioRead neg = read_scenario(kHead + "  - set: { Body.level: 10 }\n", catalog());
        CHECK(neg.scenario.has_value());
        const ScenarioRead badNeg = read_scenario("vehicle_sil_scenario: 2\nend_ms: -1\nsteps:\n  - set: { Body.level: 10 }\n", catalog());
        CHECK(!badNeg.scenario.has_value());
        CHECK(!badNeg.findings.empty() && badNeg.findings[0].code == "value");

        const ScenarioRead badMax = read_scenario("vehicle_sil_scenario: 2\nend_ms: 1000000000001\nsteps:\n  - set: { Body.level: 10 }\n", catalog());
        CHECK(!badMax.scenario.has_value());
        CHECK(!badMax.findings.empty() && badMax.findings[0].code == "value");

        const ScenarioRead badEarly = read_scenario("vehicle_sil_scenario: 2\nend_ms: 40\nsteps:\n"
                                                    "  - at_ms: 50\n    set: { Body.level: 10 }\n",
                                                    catalog());
        CHECK(!badEarly.scenario.has_value());
        CHECK(!badEarly.findings.empty() && badEarly.findings[0].code == "scenario-time");

        // wait_until / within_ms have unknown static end, yet static lower bound min_end_ms_ still
        // rejects end_ms smaller than the earliest possible end across steps (including after_ms).
        const ScenarioRead waitTooEarly = read_scenario("vehicle_sil_scenario: 2\nend_ms: 5\nsteps:\n"
                                                        "  - at_ms: 100\n    set: { Body.level: 10 }\n"
                                                        "  - wait_until: { Body.body.speed: { ge: 10 } }\n    timeout_ms: 200\n",
                                                        catalog());
        CHECK(!waitTooEarly.scenario.has_value());
        CHECK(!waitTooEarly.findings.empty() && waitTooEarly.findings[0].code == "scenario-time");

        const ScenarioRead afterWaitTooEarly = read_scenario("vehicle_sil_scenario: 2\nend_ms: 40\nsteps:\n"
                                                             "  - at_ms: 10\n    set: { Body.level: 10 }\n"
                                                             "  - wait_until: { Body.body.speed: { ge: 10 } }\n    timeout_ms: 200\n"
                                                             "  - after_ms: 50\n    set: { Body.level: 20 }\n",
                                                             catalog());
        CHECK(!afterWaitTooEarly.scenario.has_value());
        CHECK(!afterWaitTooEarly.findings.empty() && afterWaitTooEarly.findings[0].code == "scenario-time");

        const ScenarioRead withinTooEarly = read_scenario("vehicle_sil_scenario: 2\nend_ms: 20\nsteps:\n"
                                                          "  - at_ms: 50\n    expect: { Body.level: 0 }\n    within_ms: 100\n",
                                                          catalog());
        CHECK(!withinTooEarly.scenario.has_value());
        CHECK(!withinTooEarly.findings.empty() && withinTooEarly.findings[0].code == "scenario-time");

        const ScenarioRead waitExact = read_scenario("vehicle_sil_scenario: 2\nend_ms: 10\nsteps:\n"
                                                     "  - at_ms: 10\n    set: { Body.level: 10 }\n"
                                                     "  - wait_until: { Body.body.speed: { ge: 10 } }\n    timeout_ms: 200\n",
                                                     catalog());
        CHECK(waitExact.scenario.has_value() && waitExact.scenario->end_ms == std::optional<std::int64_t>(10));

        const ScenarioRead withinExact = read_scenario("vehicle_sil_scenario: 2\nend_ms: 50\nsteps:\n"
                                                       "  - at_ms: 50\n    expect: { Body.level: 0 }\n    within_ms: 100\n",
                                                       catalog());
        CHECK(withinExact.scenario.has_value() && withinExact.scenario->end_ms == std::optional<std::int64_t>(50));

        const ScenarioRead waitOk = read_scenario("vehicle_sil_scenario: 2\nend_ms: 40\nsteps:\n"
                                                  "  - at_ms: 10\n    set: { Body.level: 10 }\n"
                                                  "  - wait_until: { Body.body.speed: { ge: 10 } }\n    timeout_ms: 200\n",
                                                  catalog());
        CHECK(waitOk.scenario.has_value() && waitOk.scenario->end_ms == std::optional<std::int64_t>(40));

        const ScenarioRead expectOnly = read_scenario("vehicle_sil_scenario: 2\nend_ms: 50\nsteps:\n"
                                                      "  - expect: { Body.level: 0 }\n",
                                                      catalog());
        CHECK(expectOnly.scenario.has_value() && expectOnly.scenario->end_ms == std::optional<std::int64_t>(50));
    }

    // 2. end_ms == last.at_ms settles without advancing an extra tick across all timing policies.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\nname: exact end\nend_ms: 50\nsteps:\n"
                                "  - at_ms: 50\n    set: { Body.level: 77 }\n");
        CHECK(s.end_ms == std::optional<std::int64_t>(50));
        for (const auto& [name, policy] : policies())
        {
            World world;
            world.tick = 10ms;
            world.policy = policy;
            const ScenarioRun run = world.run(s);
            CHECK(run.status == ScenarioStatus::Passed);
            CHECK(run.end_ms == std::optional<std::int64_t>(50));
            CHECK(run.over_at == std::optional<SimTime>(at(50ms)));
            check_text(applied(world, "Body.level"), "77@50 ", name.c_str());
        }
    }

    // 3. Misaligned ECU step > end_ms (write at 20 ms, Body step 15 ms -> applied at 30 ms):
    // can_settle_at waits until P >= applied_step (30 ms) so it never deadlocks.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\nend_ms: 20\nsteps:\n"
                                "  - at_ms: 20\n    set: { Body.level: 33 }\n",
                                catalog(15ms));
        World world;
        world.tick = 10ms;
        world.ecus[0].step = 15ms;
        const ScenarioRun run = world.run(s);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.over_at == std::optional<SimTime>(at(30ms)));
        check_text(applied(world, "Body.level"), "33@30 ");
    }

    // 4. end_ms > last.at_ms with dither and timeline: holds until end_ms, records samples up to
    // end_ms, and emits no unjudged dither grid writes at t >= end_ms.
    {
        const Scenario s = read(kDitherHead + "end_ms: 60\n"
                                              "inputs:\n"
                                              "  Body.level: { dither: { square: { amplitude: 1, period_ms: 20 } } }\n"
                                              "steps:\n"
                                              "  - at_ms: 0\n"
                                              "    set: { Body.level: 50 }\n"
                                              "  - at_ms: 20\n"
                                              "    expect: { Body.level: 51 }\n");
        World world;
        world.tick = 10ms;
        TimelineRecord record(s);
        world.record = &record;
        const ScenarioRun run = world.run(s);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.over_at == std::optional<SimTime>(at(60ms)));
        CHECK(record.recorded_to() == std::optional<SimTime>(at(60ms)));
        // Grid writes stop strictly before end_ms (last grid write is at 50 ms, NOT 60 ms).
        check_text(written_to(world, "Body.level", 80ms), "51@0>0 49@10>10 51@20>20 49@30>30 51@40>40 49@50>50 ");
    }

    // 5. Programmatic 0-step scenario with end_ms holds until end_ms; expect-only at 0ms with
    // end_ms holds until end_ms too.
    {
        Scenario zero;
        zero.end_ms = 40;
        World w0;
        w0.tick = 10ms;
        const ScenarioRun r0 = w0.run(zero);
        CHECK(r0.status == ScenarioStatus::Passed);
        CHECK(r0.over_at == std::optional<SimTime>(at(40ms)));

        const Scenario expOnly = read("vehicle_sil_scenario: 2\nend_ms: 40\nsteps:\n"
                                      "  - at_ms: 0\n    expect: { Body.level: 0 }\n");
        World w1;
        w1.tick = 10ms;
        const ScenarioRun r1 = w1.run(expOnly);
        CHECK(r1.status == ScenarioStatus::Passed);
        CHECK(r1.over_at == std::optional<SimTime>(at(40ms)));
    }

    // 6. stop_at_ms < end_ms ends incomplete even if all steps ran; stop_at_ms == end_ms passes if
    // all steps completed (with no suppressed write at stop_at_ms).
    {
        const Scenario s = read("vehicle_sil_scenario: 2\nend_ms: 60\nsteps:\n"
                                "  - at_ms: 10\n    expect: { Body.level: 0 }\n");
        World early;
        early.tick = 10ms;
        early.stop_at = at(40ms);
        const ScenarioRun rEarly = early.run(s);
        CHECK(rEarly.status == ScenarioStatus::Incomplete);

        World exact;
        exact.tick = 10ms;
        exact.stop_at = at(60ms);
        const ScenarioRun rExact = exact.run(s);
        CHECK(rExact.status == ScenarioStatus::Passed);
        CHECK(rExact.over_at == std::optional<SimTime>(at(60ms)));
    }

    // 7. Dither grid write failure after all steps have already Passed (in (last_step_at, end_ms]):
    // fails at scenario level without mutating any Passed step or emitting a contradictory step event.
    {
        // 7a. Known integer declared-range violation (97 +/- 5 -> 92 at 0 ms, 102 at 40 ms):
        // stopped BEFORE sending or recording the 40 ms write, failing at scenario level while
        // preserving earlier Passed steps.
        const Scenario s = read(kDitherHead + "end_ms: 80\n"
                                              "inputs:\n"
                                              "  Body.level: { dither: { square: { amplitude: 5, period_ms: 80, phase_deg: 180 } } }\n"
                                              "steps:\n"
                                              "  - at_ms: 0\n"
                                              "    set: { Body.level: 97 }\n"
                                              "  - at_ms: 0\n"
                                              "    expect: { Body.level: 92 }\n");
        World world;
        world.tick = 10ms;
        TimelineRecord record(s);
        world.record = &record;
        std::vector<std::pair<std::size_t, StepStatus>> events;
        world.on_step = [&](const ScenarioStepRun& step) { events.emplace_back(step.index, step.status); };
        const ScenarioRun run = world.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.code == "scenario-write");
        CHECK(run.message.find("Body.level (line 4) at 40 ms") != std::string::npos);
        CHECK(run.message.find("102") != std::string::npos);
        CHECK(run.message.find("command not sent") != std::string::npos);
        CHECK(run.failed_at == std::optional<SimTime>(at(40ms)));
        CHECK(run.failed_file.empty());
        CHECK_EQ(run.failed_line, std::size_t{4});
        CHECK(run.failed_name.empty());
        CHECK(run.failed_call_stack.empty());
        CHECK(run.over_at == std::optional<SimTime>(at(30ms)));
        CHECK_EQ(run.steps.size(), std::size_t{2});
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(run.steps[1].code.empty());
        CHECK(run.steps[1].message.empty());
        CHECK(!std::any_of(events.begin(), events.end(), [](const auto& ev) { return ev.second == StepStatus::Failed; }));
        CHECK(record.recorded_to() == std::optional<SimTime>(at(40ms)));
        CHECK(written_to(world, "Body.level", 80ms).find("@40>") == std::string::npos);
        const auto& series = record.series();
        const auto written_it = std::find_if(series.begin(), series.end(), [](const auto& sr) { return !sr.sampled; });
        CHECK(written_it != series.end());
        if (written_it != series.end())
        {
            CHECK(std::none_of(written_it->written.begin(), written_it->written.end(),
                               [](const auto& p) { return p.at >= at(40ms); }));
        }
    }
    {
        // 7b. Rejected in ECU step (judge): 12 +/- 1 -> 11 at 0 ms, 13 at 40 ms (setter throws).
        const Scenario s = read(kDitherHead + "end_ms: 80\n"
                                              "inputs:\n"
                                              "  Body.level: { dither: { square: { amplitude: 1, period_ms: 80, phase_deg: 180 } } }\n"
                                              "steps:\n"
                                              "  - at_ms: 0\n"
                                              "    set: { Body.level: 12 }\n"
                                              "  - at_ms: 0\n"
                                              "    expect: { Body.level: 11 }\n");
        World world;
        world.tick = 10ms;
        std::vector<std::pair<std::size_t, StepStatus>> events;
        world.on_step = [&](const ScenarioStepRun& step) { events.emplace_back(step.index, step.status); };
        const ScenarioRun run = world.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.code == "scenario-write");
        CHECK(run.message.find("wrote 13 at 40 ms") != std::string::npos);
        CHECK(run.failed_at == std::optional<SimTime>(at(40ms)));
        CHECK(run.over_at == std::optional<SimTime>(at(50ms)));
        CHECK(run.steps[0].status == StepStatus::Passed);
        CHECK(run.steps[1].status == StepStatus::Passed);
        CHECK(!std::any_of(events.begin(), events.end(), [](const auto& ev) { return ev.second == StepStatus::Failed; }));
    }
    {
        // 7c. Post-pass fail_grid from a named dither: step inside a template preserves failed_file,
        // failed_line, failed_name, and failed_call_stack.
        std::map<std::string, std::string> files;
        files["templates/dither_step.yaml"] =
            "vehicle_sil_scenario_template: 2\n"
            "parameters:\n"
            "  amp: { type: integer }\n"
            "steps:\n"
            "  - name: \"dither inject ${amp}\"\n"
            "    at_ms: 0\n"
            "    dither: { Body.level: { square: { amplitude: \"${amp}\", period_ms: 80, phase_deg: 180 } } }\n";
        const std::string rootText =
            kDitherHead +
            "end_ms: 80\n"
            "steps:\n"
            "  - name: call dither\n"
            "    template: templates/dither_step.yaml\n"
            "    params: { amp: 5 }\n"
            "  - at_ms: 0\n"
            "    set: { Body.level: 97 }\n"
            "  - at_ms: 0\n"
            "    expect: { Body.level: 92 }\n";
        ScenarioContext ctx;
        ctx.read_template = [&](const std::string& p, std::string& prob) -> std::optional<std::string> {
            const auto it = files.find(p);
            if (it != files.end()) return it->second;
            prob = "missing";
            return std::nullopt;
        };
        const ScenarioRead r = read_scenario(rootText, catalog(), ctx);
        CHECK(r.scenario.has_value());
        World world;
        world.tick = 10ms;
        const ScenarioRun run = world.run(*r.scenario);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.code == "scenario-write");
        CHECK(run.failed_at == std::optional<SimTime>(at(40ms)));
        CHECK(run.failed_file == "templates/dither_step.yaml");
        CHECK_EQ(run.failed_line, std::size_t{5});
        CHECK(run.failed_name == "dither inject 5");
        CHECK_EQ(run.failed_call_stack.size(), std::size_t{1});
        CHECK(run.failed_call_stack[0].file.empty());
        CHECK_EQ(run.failed_call_stack[0].line, std::size_t{4});
        CHECK(run.failed_call_stack[0].name == "call dither");
    }
}

TEST_CASE(scenario_step_names_work_on_every_step_kind_with_interpolation)
{
    ScenarioCatalog cat = catalog();
    cat[0].absent.push_back("absent");
    ScenarioContext ctx;
    ctx.params = {ParamValue{"load_pct", "50", false, ParamSource::CommandLine},
                  ParamValue{"phase", "定格", true, ParamSource::Configuration},
                  ParamValue{"unused_top", "ignored", true, ParamSource::Scenario}};
    const std::string yaml =
        "vehicle_sil_scenario: 2\n"
        "name: \"literal ${unused}\"\n"
        "params: { rpm: 1800, label: \"待機\", n: 5 }\n"
        "steps:\n"
        "  - name: \"電源ON ${load_pct}%\"\n"
        "    set: { Body.level: 50, Body.ratio: 0.2 }\n"
        "  - name: \"${phase}: ${rpm} rpm\"\n"
        "    ramp: { Body.ratio: { to: 0.5, over_ms: 40 } }\n"
        "    expect: { Body.level: 50 }\n"
        "  - name: \"1\"\n"
        "    wave: { Body.ratio: { sine: { amplitude: 0.1, period_ms: 100 }, around: 0.5, for_ms: 100 } }\n"
        "  - name: \"$${n} dither\"\n"
        "    dither: { Body.ratio: none }\n"
        "  - name: \"${label}\"\n"
        "    wait_until: { Body.body.speed: { ge: 0 } }\n"
        "    timeout_ms: 100\n"
        "  - name: \"確認\"\n"
        "    expect: { Body.level: 50 }\n"
        "    hold_for_ms: 10\n"
        "  - name: \"skipped step\"\n"
        "    set: { Body.absent: 1 }\n";
    ScenarioRead r = read_scenario(yaml, cat, ctx);
    CHECK(r.usage_errors.empty());
    CHECK(std::none_of(r.findings.begin(), r.findings.end(), [](const Finding& f) { return f.severity == Severity::Error; }));
    CHECK(r.scenario.has_value());
    const Scenario& s = *r.scenario;
    CHECK(s.name == "literal ${unused}");
    CHECK_EQ(s.steps.size(), std::size_t{7});
    CHECK(s.steps[0].name == "電源ON 50%");
    CHECK(s.steps[0].text == "set Body.level = 50; Body.ratio = 0.2");
    CHECK(s.steps[0].file.empty());
    CHECK(s.steps[0].call_stack.empty());
    CHECK(s.steps[1].name == "定格: 1800 rpm");
    CHECK(s.steps[2].name == "1");
    CHECK(s.steps[3].name == "$5 dither");
    CHECK(s.steps[4].name == "待機");
    CHECK(s.steps[5].name == "確認");
    CHECK(s.steps[6].name == "skipped step");
    CHECK(!s.steps[6].skipped.empty());
    // load_pct (CLI) was marked used even though only step name referenced it.
    CHECK(std::any_of(r.params.begin(), r.params.end(), [](const ParamValue& p) { return p.name == "load_pct"; }));

    // JSON input works identically.
    const Scenario json = read(R"({"vehicle_sil_scenario": 1, "steps": [{"name": "json step", "set": {"Body.level": 1}}]})");
    CHECK(json.steps.at(0).name == "json step");

    // scenario_not_run and World::run preserve step names including skipped steps and on_step events.
    const ScenarioRun notRun = scenario_not_run(s);
    CHECK_EQ(notRun.steps.size(), std::size_t{7});
    CHECK(notRun.steps[0].name == "電源ON 50%");
    CHECK(notRun.steps[6].name == "skipped step");

    World world;
    std::vector<std::string> seenNames;
    world.on_step = [&](const ScenarioStepRun& st) { seenNames.push_back(st.name); };
    const ScenarioRun run = world.run(s);
    CHECK(run.status == ScenarioStatus::Passed);
    CHECK(run.steps[0].name == "電源ON 50%");
    CHECK(run.steps[6].name == "skipped step");
    CHECK(std::find(seenNames.begin(), seenNames.end(), "電源ON 50%") != seenNames.end());
    CHECK(std::find(seenNames.begin(), seenNames.end(), "skipped step") != seenNames.end());
}

TEST_CASE(scenario_step_name_errors_reject_empty_whitespace_control_chars_and_bad_params)
{
    const auto errors = [](const std::string& text) { return lines(read_scenario(text, catalog()).findings); };
    CHECK(errors(kHead + "  - name:\n    set: { Body.level: 1 }\n").find("step name must be a non-empty text") != std::string::npos);
    CHECK(errors(kHead + "  - name: null\n    set: { Body.level: 1 }\n").find("step name must be a non-empty text") != std::string::npos);
    CHECK(errors(kHead + "  - name: [a]\n    set: { Body.level: 1 }\n").find("step name must be a non-empty text") != std::string::npos);
    CHECK(errors(kHead + "  - name: { a: 1 }\n    set: { Body.level: 1 }\n").find("step name must be a non-empty text") != std::string::npos);
    CHECK(errors(kHead + "  - name: \"\"\n    set: { Body.level: 1 }\n").find("must not be empty or whitespace-only") != std::string::npos);
    CHECK(errors(kHead + "  - name: \"   \"\n    set: { Body.level: 1 }\n").find("must not be empty or whitespace-only") != std::string::npos);
    CHECK(errors(kHead + "  - name: \"\u3000\"\n    set: { Body.level: 1 }\n").find("must not be empty or whitespace-only") != std::string::npos);
    CHECK(errors(kHead + "  - name: \"\u00a0\"\n    set: { Body.level: 1 }\n").find("must not be empty or whitespace-only") != std::string::npos);
    CHECK(errors("vehicle_sil_scenario: 2\nparams: { blank: \"  \" }\nsteps:\n  - name: \"${blank}\"\n    set: { Body.level: 1 }\n")
              .find("must not be empty or whitespace-only") != std::string::npos);
    CHECK(errors("vehicle_sil_scenario: 2\nparams: { u3000: \"\u3000\" }\nsteps:\n  - name: \"${u3000}\"\n    set: { Body.level: 1 }\n")
              .find("must not be empty or whitespace-only") != std::string::npos);
    const Scenario okUnicodeWs = read(kHead + "  - name: \"a\u3000b\"\n    set: { Body.level: 1 }\n");
    CHECK(okUnicodeWs.steps.at(0).name == "a\u3000b");
    CHECK(errors(kHead + "  - name: \"a\\nb\"\n    set: { Body.level: 1 }\n").find("control character") != std::string::npos);
    CHECK(errors(kHead + "  - name: \"a\\tb\"\n    set: { Body.level: 1 }\n").find("control character") != std::string::npos);
    CHECK(errors(kHead + "  - name: \"a\\x7fb\"\n    set: { Body.level: 1 }\n").find("control character") != std::string::npos);
    CHECK(errors(kHead + "  - name: \"bad\x80\"\n    set: { Body.level: 1 }\n").find("UTF-8") != std::string::npos);
    CHECK(errors(kHead + "  - name: a\n    name: b\n    set: { Body.level: 1 }\n").find("duplicate-key") != std::string::npos);
    for (const char* bad : {"\"${missing}\"", "\"$${missing}\"", "\"${a+1}\"", "\"${}\"", "\"${unclosed\"", "\"${a${b}}\""})
    {
        CHECK(errors(kHead + "  - name: " + bad + "\n    set: { Body.level: 1 }\n").find("scenario-param") != std::string::npos);
    }
}

TEST_CASE(scenario_step_and_dither_file_provenance_flows_through_runs)
{
    Scenario s = read(kHead + "  - name: direct\n    set: { Body.level: 10 }\n"
                              "  - at_ms: 10\n    expect: { Body.level: 10 }\n");
    s.steps[0].file = "scenarios/templates/init.yaml";
    s.steps[0].line = 7;
    s.steps[0].name = "通信確立";
    s.steps[0].call_stack = {SourceFrame{"scenarios/load.yaml", 20, "初期化",
                                         {SourceParam{"comms_timeout_ms", "50", false, ParamSource::TemplateCall}}}};
    const ScenarioRun notRun = scenario_not_run(s);
    CHECK(notRun.steps[0].file == "scenarios/templates/init.yaml");
    CHECK(notRun.steps[0].name == "通信確立");
    CHECK(notRun.steps[0].call_stack == s.steps[0].call_stack);
    CHECK(notRun.steps[1].file.empty());

    World world;
    std::vector<ScenarioStepRun> observed;
    world.on_step = [&](const ScenarioStepRun& st) { observed.push_back(st); };
    const ScenarioRun run = world.run(s);
    CHECK(run.steps[0].file == "scenarios/templates/init.yaml");
    CHECK(run.steps[0].name == "通信確立");
    CHECK(run.steps[0].call_stack == s.steps[0].call_stack);
    CHECK(!observed.empty());
    CHECK(observed[0].file == "scenarios/templates/init.yaml");
    CHECK(observed[0].call_stack == s.steps[0].call_stack);

    // Dither grid failure formats template file:line when ScenarioOverlay::file is non-empty.
    Scenario ditherFail = read(kDitherHead + "end_ms: 80\n"
                                             "inputs:\n"
                                             "  Body.level: { dither: { square: { amplitude: 5, period_ms: 80, phase_deg: 180 } } }\n"
                                             "steps:\n"
                                             "  - at_ms: 0\n    set: { Body.level: 97 }\n"
                                             "  - at_ms: 0\n    expect: { Body.level: 92 }\n");
    ditherFail.inputs[0].file = "scenarios/templates/dither.yaml";
    ditherFail.inputs[0].line = 5;
    World wFail;
    wFail.tick = 10ms;
    const ScenarioRun rFail = wFail.run(ditherFail);
    CHECK(rFail.status == ScenarioStatus::Failed);
    CHECK(rFail.message.find("(scenarios/templates/dither.yaml:5)") != std::string::npos);

    // ScenarioLineText::file and after_wait_file are populated for inputs and steps.
    ScenarioOverlay ov;
    ov.variable = 0;
    ov.file = "scenarios/templates/dither.yaml";
    ov.line = 12;
    ov.text = "Body.level triangle";
    Scenario lineScenario = read(kHead + "  - set: { Body.level: 10 }\n");
    lineScenario.inputs.push_back(ov);
    const std::vector<ScenarioLineText> inLines = scenario_inputs_text(lineScenario);
    CHECK_EQ(inLines.size(), std::size_t{1});
    CHECK(inLines[0].file == "scenarios/templates/dither.yaml");
    CHECK(inLines[0].line == 12);
}

TEST_CASE(scenario_yaml_unclosed_flow_mapping_shows_uncorrupted_snippet_and_hint)
{
    const std::string broken =
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - at_ms: 1000\n"
        "    set: { Body.level: 10\n"
        "  - at_ms: 2000\n"
        "    expect: { Body.level: 10 }\n";
    const ScenarioRead r = read_scenario(broken, catalog());
    CHECK(!r.scenario.has_value());
    CHECK_EQ(r.findings.size(), std::size_t{1});
    check_text(r.findings[0].code, "yaml-syntax");
    CHECK(r.findings[0].detail.find("- at_ms: 2000") != std::string::npos);
    CHECK(r.findings[0].detail.find("at_msms") == std::string::npos);
    CHECK(r.findings[0].message.find("check preceding lines for an unclosed '{', '[', quote, or mismatched indentation") !=
          std::string::npos);
}

TEST_CASE(dynamic_scenario_engine_anchors_at_t_base_seeds_ramps_shifts_dither_and_rejects_parameters)
{
    // 1. ScenarioContext::dynamic rejects Causality::Parameter writes at check time.
    {
        ScenarioContext ctx;
        ctx.dynamic = true;
        const ScenarioRead r = read_scenario(kHead + "  - set: { Body.gain: 5 }\n", catalog(), ctx);
        CHECK(!r.scenario.has_value());
        CHECK(!r.findings.empty());
        check_text(r.findings[0].code, "scenario-not-writable");
        CHECK(r.findings[0].message.find("parameter") != std::string::npos);
    }

    // 1b. ScenarioContext::dynamic rejects top-level faults (both non-empty and empty lists),
    //     while static scenarios continue to read faults normally.
    {
        const std::string with_fault =
            "vehicle_sil_scenario: 2\n"
            "faults:\n"
            "  - { network: J1939_CAN, participant: Body, direction: tx, from_ms: 0, until_ms: 100 }\n"
            "steps:\n"
            "  - set: { Body.level: 10 }\n";
        ScenarioContext dyn_ctx;
        dyn_ctx.dynamic = true;
        const ScenarioRead r_dyn = read_scenario(with_fault, catalog(), dyn_ctx);
        CHECK(!r_dyn.scenario.has_value());
        CHECK(std::any_of(r_dyn.findings.begin(), r_dyn.findings.end(), [](const config::Finding& f) {
            return f.severity == config::Severity::Error && f.code == "scenario-faults-dynamic" && f.line == 2;
        }));

        const std::string empty_faults =
            "vehicle_sil_scenario: 2\n"
            "faults: []\n"
            "steps:\n"
            "  - set: { Body.level: 10 }\n";
        const ScenarioRead r_empty = read_scenario(empty_faults, catalog(), dyn_ctx);
        CHECK(!r_empty.scenario.has_value());
        CHECK(std::any_of(r_empty.findings.begin(), r_empty.findings.end(), [](const config::Finding& f) {
            return f.severity == config::Severity::Error && f.code == "scenario-faults-dynamic" && f.line == 2;
        }));

        ScenarioContext static_ctx;
        const ScenarioRead r_static = read_scenario(with_fault, catalog(), static_ctx);
        CHECK(r_static.scenario.has_value());
        CHECK_EQ(r_static.scenario->faults.size(), std::size_t{1});
    }

    // 2. Dynamic anchor T_base = P + tick shifts at_ms, end_ms, and start_at; ramp without from:
    //    is seeded from < P snapshot (not 0).
    {
        const Scenario s = read("vehicle_sil_scenario: 2\n"
                                "name: dynamic ramp\n"
                                "end_ms: 60\n"
                                "steps:\n"
                                "  - ramp: { Body.level: { to: 80, over_ms: 30 } }\n"
                                "  - expect: { Body.level: 80 }\n");
        CHECK_EQ(scenario_max_nominal_ms(s), std::int64_t{60});

        World world;
        world.tick = 10ms;
        // Pre-seed Body.level = 20 during free-run before guard_p = 90 ms (origin T_base = 100 ms).
        world.ecus[0].level = 20;
        const ScenarioRun run = world.run_at(s, at(90ms));
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK(run.start_at == std::optional<SimTime>(at(100ms)));
        CHECK(run.over_at == std::optional<SimTime>(at(160ms)));
        // Ramp from 20 -> 80 over 30 ms anchored at 100 ms: 20@100, 40@110, 60@120, 80@130.
        check_text(applied(world, "Body.level"), "20@100 40@110 60@120 80@130 ");
    }

    // 3. Dither phase is shift-invariant relative to origin_ (t - origin_), including when ecu_step < tick.
    {
        const Scenario s = read(kDitherHead + "end_ms: 50\n"
                                              "inputs:\n"
                                              "  Body.level: { dither: { square: { amplitude: 2, period_ms: 20 } } }\n"
                                              "steps:\n"
                                              "  - at_ms: 0\n"
                                              "    set: { Body.level: 50 }\n"
                                              "  - at_ms: 20\n"
                                              "    expect: { Body.level: 52 }\n");
        World atZero;
        atZero.tick = 10ms;
        atZero.ecus[0].step = 5ms;
        const ScenarioRun r0 = atZero.run(s);
        CHECK(r0.status == ScenarioStatus::Passed);

        World atHundred;
        atHundred.tick = 10ms;
        atHundred.ecus[0].step = 5ms;
        // guard_p = 100 ms (valid 10 ms controller tick) -> origin = 110 ms (NOT a multiple of period_ms 20 ms!)
        const ScenarioRun r1 = atHundred.run_at(s, at(100ms));
        CHECK(r1.status == ScenarioStatus::Passed);
        CHECK(r1.start_at == std::optional<SimTime>(at(110ms)));
        CHECK(r1.over_at == std::optional<SimTime>(at(160ms)));
        // Exact shift-invariance: every applied value at t0 in r0 equals the value at t0 + 110 in r1
        // (and no grid write is emitted at < 110 ms even when ecu_step < tick).
        check_text(applied(atZero, "Body.level"), "52@0 48@10 52@20 48@30 52@40 ");
        check_text(applied(atHundred, "Body.level"), "52@110 48@120 52@130 48@140 52@150 ");
    }

    // 4. stopped_at / cut_short / superseded work cleanly at T_base > 0.
    {
        const Scenario s = read("vehicle_sil_scenario: 2\nend_ms: 60\nsteps:\n"
                                "  - at_ms: 10\n    expect: { Body.level: 0 }\n");
        World early;
        early.tick = 10ms;
        early.stop_at = at(140ms);
        const ScenarioRun rEarly = early.run_at(s, at(90ms));
        CHECK(rEarly.status == ScenarioStatus::Incomplete);
        CHECK(rEarly.start_at == std::optional<SimTime>(at(100ms)));

        World exact;
        exact.tick = 10ms;
        exact.stop_at = at(160ms);
        const ScenarioRun rExact = exact.run_at(s, at(90ms));
        CHECK(rExact.status == ScenarioStatus::Passed);
        CHECK(rExact.over_at == std::optional<SimTime>(at(160ms)));

        const Scenario failing = read("vehicle_sil_scenario: 2\nsteps:\n"
                                      "  - at_ms: 10\n    expect: { Body.level: 99 }\n");
        World sup;
        sup.tick = 10ms;
        sup.superseded = true;
        const ScenarioRun rSup = sup.run_at(failing, at(90ms));
        CHECK(rSup.status == ScenarioStatus::Incomplete);
    }

    // 5. Multi-rate origin alignment helpers & immediate-over begin_at over_at == start_at invariant.
    {
        const auto zero_peers = [](std::size_t count) {
            std::vector<EnginePeer> peers(count);
            for (EnginePeer& peer : peers)
            {
                peer.connected = true;
                peer.first_step = at(0ms);
            }
            return peers;
        };
        const auto make_active_period = [](SimDuration period) {
            Scenario s;
            s.participants.push_back(ScenarioParticipant{"P", period});
            ScenarioVariable v;
            v.participant = 0;
            v.name = "P.level";
            s.variables.push_back(v);
            ScenarioStep st;
            st.kind = StepKind::Set;
            st.line = 1;
            st.writes.push_back(ScenarioWrite{0, control::Value{std::int64_t{1}}, "P.level = 1"});
            s.steps.push_back(st);
            return s;
        };

        const Scenario empty;
        CHECK(scenario_aligned_origin(empty, 5ms, at(0ms), {}) == std::optional<SimTime>(at(0ms)));
        CHECK(scenario_aligned_origin(empty, 5ms, at(15ms), {}) == std::optional<SimTime>(at(15ms)));

        const Scenario align10 = make_active_period(10ms);
        const Scenario align30 = make_active_period(30ms);
        const std::vector<EnginePeer> oneZeroPeer = zero_peers(1);
        const SimTime maxOrigin = at(std::chrono::milliseconds(config::kMaxMillis));
        CHECK(scenario_aligned_origin(align10, 5ms, at(15ms), oneZeroPeer) == std::optional<SimTime>(at(20ms)));
        CHECK(scenario_aligned_origin(align10, 5ms, at(20ms), oneZeroPeer) == std::optional<SimTime>(at(20ms)));
        CHECK(scenario_aligned_origin(align10, 5ms, maxOrigin, oneZeroPeer) == std::optional<SimTime>(maxOrigin));
        CHECK(!scenario_aligned_origin(align30, 5ms, maxOrigin - 5ms, oneZeroPeer).has_value());
        CHECK(!scenario_aligned_origin(align10, 5ms, maxOrigin + 1ms, oneZeroPeer).has_value());

        World emptyWorld;
        emptyWorld.tick = 10ms;
        const ScenarioRun rEmpty = emptyWorld.run_at(empty, at(20ms));
        CHECK(rEmpty.status == ScenarioStatus::Passed);
        CHECK(rEmpty.start_at == std::optional<SimTime>(at(30ms)));
        CHECK(rEmpty.over_at == std::optional<SimTime>(at(30ms)));

        Scenario allSkipped;
        allSkipped.participants.push_back(ScenarioParticipant{"Body", 10ms});
        ScenarioStep skippedStep;
        skippedStep.kind = StepKind::Set;
        skippedStep.line = 3;
        skippedStep.text = "set Body.level = 5";
        skippedStep.skipped = "absent in variant";
        allSkipped.steps.push_back(skippedStep);
        CHECK(scenario_aligned_origin(allSkipped, 5ms, at(15ms), zero_peers(allSkipped.participants.size())) ==
              std::optional<SimTime>(at(15ms)));
        World skipWorld;
        skipWorld.tick = 10ms;
        const ScenarioRun rSkip = skipWorld.run_at(allSkipped, at(20ms));
        CHECK(rSkip.status == ScenarioStatus::Passed);
        CHECK(rSkip.start_at == std::optional<SimTime>(at(30ms)));
        CHECK(rSkip.over_at == std::optional<SimTime>(at(30ms)));

        // Paused all-skipped scenario with end_ms: 0 must be over immediately after begin_at() (no tick needed).
        Scenario allSkippedZero = allSkipped;
        allSkippedZero.end_ms = 0;
        World zeroWorld;
        ScenarioEngine zeroEngine(allSkippedZero, 10ms, zeroWorld, {}, nullptr, std::nullopt, 0ms, at(30ms));
        zeroEngine.begin_at(at(20ms), {}, {});
        CHECK(zeroEngine.over());
        const ScenarioRun rZero = zeroEngine.run();
        CHECK(rZero.status == ScenarioStatus::Passed);
        CHECK(rZero.start_at == std::optional<SimTime>(at(30ms)));
        CHECK(rZero.over_at == std::optional<SimTime>(at(30ms)));

        // Skipped step referencing coarse participant + active step on fine participant must NOT fold coarse step,
        // whereas top-level inputs dither on coarse participant DOES fold its step even if steps are all skipped.
        Scenario mixedAlign;
        mixedAlign.participants.push_back(ScenarioParticipant{"Fast", 5ms});
        mixedAlign.participants.push_back(ScenarioParticipant{"Slow", 100ms});
        ScenarioVariable vFast;
        vFast.participant = 0;
        vFast.name = "Fast.level";
        ScenarioVariable vSlow;
        vSlow.participant = 1;
        vSlow.name = "Slow.level";
        mixedAlign.variables.push_back(vFast);
        mixedAlign.variables.push_back(vSlow);
        mixedAlign.steps.push_back(skippedStep);
        ScenarioStep activeFast;
        activeFast.kind = StepKind::Set;
        activeFast.line = 4;
        activeFast.writes.push_back(ScenarioWrite{0, control::Value{std::int64_t{1}}, "Fast.level = 1"});
        mixedAlign.steps.push_back(activeFast);
        CHECK(scenario_aligned_origin(mixedAlign, 5ms, at(5ms), zero_peers(mixedAlign.participants.size())) ==
              std::optional<SimTime>(at(5ms)));

        Scenario inputDitherAlign;
        inputDitherAlign.participants.push_back(ScenarioParticipant{"Slow", 100ms});
        ScenarioVariable vSlowOnly;
        vSlowOnly.participant = 0;
        vSlowOnly.name = "Slow.level";
        inputDitherAlign.variables.push_back(vSlowOnly);
        ScenarioOverlay ov;
        ov.variable = 0;
        inputDitherAlign.inputs.push_back(ov);
        inputDitherAlign.steps.push_back(skippedStep);
        CHECK(scenario_aligned_origin(inputDitherAlign, 5ms, at(5ms),
                                      zero_peers(inputDitherAlign.participants.size())) ==
              std::optional<SimTime>(at(100ms)));

        // Non-skipped multi-rate participant step folds into lcm.
        const Scenario active = read("vehicle_sil_scenario: 2\nsteps:\n"
                                     "  - set: { Body.level: 5 }\n");
        CHECK(scenario_aligned_origin(active, 5ms, at(5ms), zero_peers(active.participants.size())) ==
              std::optional<SimTime>(at(10ms)));
    }
}

TEST_CASE(scenario_variable_did_you_mean_handles_missing_participant_prefix_and_real_candidates)
{
    ScenarioCatalog cat;
    {
        CatalogParticipant engine;
        engine.name = "Engine";
        engine.step = 10ms;
        engine.variables = {
            control::VariableInfo{"engine.throttle", control::ValueType::Real, control::Causality::Input, "%", 0.0, 100.0, {}, "", {}},
            control::VariableInfo{"engine.speed", control::ValueType::Real, control::Causality::Output, "rpm", 0.0, 6000.0, {}, "", {}},
            control::VariableInfo{"shared.flag", control::ValueType::Bool, control::Causality::Output, "", {}, {}, {}, "", {}},
        };
        cat.push_back(std::move(engine));
    }
    {
        CatalogParticipant dash;
        dash.name = "Dashboard";
        dash.step = 5ms;
        dash.variables = {
            control::VariableInfo{"dashboard.engine_speed", control::ValueType::Real, control::Causality::Output, "rpm", 0.0, 6000.0, {}, "", {}},
            control::VariableInfo{"shared.flag", control::ValueType::Bool, control::Causality::Output, "", {}, {}, {}, "", {}},
            control::VariableInfo{"flat_var", control::ValueType::Integer, control::Causality::Input, "", 0.0, 10.0, {}, "", {}},
        };
        cat.push_back(std::move(dash));
    }
    {
        CatalogParticipant powertrain;
        powertrain.name = "Powertrain";
        powertrain.step = 10ms;
        powertrain.variables = {
            control::VariableInfo{"motor.torque", control::ValueType::Real, control::Causality::Output, "Nm", {}, {}, {}, "", {}},
        };
        cat.push_back(std::move(powertrain));
    }
    const auto errors = [&cat](const std::string& text) { return lines(read_scenario(text, cat).findings); };

    // Omitted participant prefix where variable prefix matches participant name case-insensitively:
    // must suggest 'Engine.engine.throttle', NOT nonexistent 'Engine.throttle'.
    check_text(errors(kHead + "  - set: { engine.throttle: 50 }\n"),
               "E 3 scenario-variable: 'engine.throttle': the configuration has no participant 'engine' (the name ends at "
               "the first '.'): did you mean 'Engine.engine.throttle'?\n");

    // Omitted participant prefix + typo in variable name: suggests real 'Engine.engine.throttle'.
    check_text(errors(kHead + "  - set: { engine.throttel: 50 }\n"),
               "E 3 scenario-variable: 'engine.throttel': the configuration has no participant 'engine' (the name ends at "
               "the first '.'): did you mean 'Engine.engine.throttle'?\n");

    // Omitted participant prefix when participant name does not resemble the variable prefix at all.
    check_text(errors(kHead + "  - expect: { motor.torque: 10 }\n"),
               "E 3 scenario-variable: 'motor.torque': the configuration has no participant 'motor' (the name ends at "
               "the first '.'): did you mean 'Powertrain.motor.torque'?\n");

    // Omitted participant prefix matching multiple participants suggests all matching real candidates.
    check_text(errors(kHead + "  - expect: { shared.flag: true }\n"),
               "E 3 scenario-variable: 'shared.flag': the configuration has no participant 'shared' (the name ends at "
               "the first '.'): did you mean one of 'Engine.shared.flag' or 'Dashboard.shared.flag'?\n");

    // Case typo in participant name for a flat variable still suggests '<Participant>.<flat_var>'.
    check_text(errors(kHead + "  - set: { dashboard.flat_var: 1 }\n"),
               "E 3 scenario-variable: 'dashboard.flat_var': the configuration has no participant 'dashboard' (the name "
               "ends at the first '.'): did you mean 'Dashboard.flat_var'?\n");

    // Typo in participant name with a nonexistent variable must not fabricate 'Engine.totally_bogus'.
    check_text(errors(kHead + "  - set: { Engin.totally_bogus: 1 }\n"),
               "E 3 scenario-variable: 'Engin.totally_bogus': the configuration has no participant 'Engin' (the name ends "
               "at the first '.'): its participants are Engine, Dashboard, Powertrain\n");

    // Dotless reference matching a real flat variable suggests the qualified name.
    check_text(errors(kHead + "  - set: { flat_var: 1 }\n"),
               "E 3 scenario-variable: 'flat_var' is not a variable: write <participant>.<variable>: did you mean "
               "'Dashboard.flat_var'?\n");

    // not_in_variant participants have no described variables: never fabricate nonexistent suggestions for them.
    {
        ScenarioCatalog variantCat;
        variantCat.push_back(cat[0]); // Engine (active)
        variantCat[0].absent = {"ghost_var", "engine.ghost_dotted"};
        CatalogParticipant leftOut;
        leftOut.name = "Dashboard";
        leftOut.not_in_variant = true;
        variantCat.push_back(std::move(leftOut));
        const auto varErrors = [&variantCat](const std::string& text) { return lines(read_scenario(text, variantCat).findings); };

        // Omitted prefix or bogus name against a not_in_variant participant must never fabricate 'Dashboard.*'.
        const std::string omittedNotInVariant = varErrors(kHead + "  - expect: { dashboard.engine_speed: 1 }\n");
        CHECK(omittedNotInVariant.find("Dashboard.engine_speed") == std::string::npos);
        CHECK(omittedNotInVariant.find("Dashboard.") == std::string::npos);

        check_text(varErrors(kHead + "  - expect: { Dashboar.totally_bogus: 1 }\n"),
                   "E 3 scenario-variable: 'Dashboar.totally_bogus': the configuration has no participant 'Dashboar' "
                   "(the name ends at the first '.'): its participants are Engine, Dashboard\n");

        // Scenarios skip steps on declared absent variables of active participants, matching both name and full text.
        check_text(varErrors(kHead + "  - expect: { Engin.ghost_var: 1 }\n"),
                   "E 3 scenario-variable: 'Engin.ghost_var': the configuration has no participant 'Engin' (the name "
                   "ends at the first '.'): did you mean 'Engine.ghost_var'?\n");
        check_text(varErrors(kHead + "  - expect: { engine.ghost_dotted: 1 }\n"),
                   "E 3 scenario-variable: 'engine.ghost_dotted': the configuration has no participant 'engine' (the "
                   "name ends at the first '.'): did you mean 'Engine.engine.ghost_dotted'?\n");
    }
}

TEST_CASE(scenario_engine_populates_step_failure_without_timeline_and_clears_on_superseded)
{
    // Condition failure (multi-comparison + near + variable-to-variable) without a TimelineRecord.
    {
        const Scenario s = read(kHead +
                                "  - set: { Body.level: 10 }\n"
                                "  - at_ms: 20\n"
                                "    expect:\n"
                                "      Body.level: { ge: 50, le: 60 }\n"
                                "      Body.body.speed: { near: { variable: Door.level }, tolerance: 2 }\n"
                                "  - at_ms: 40\n"
                                "    expect: { Body.level: 10 }\n");
        World world;
        world.tick = 10ms;
        // No TimelineRecord passed: run() passes record = nullptr.
        const ScenarioRun run = world.run(s);
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps.size() == 3);
        CHECK(!run.steps[0].failure.has_value());
        CHECK(run.steps[1].status == StepStatus::Failed);
        CHECK(run.steps[1].failure.has_value());
        CHECK(!run.steps[2].failure.has_value());
        if (run.steps[1].failure)
        {
            const StepFailure& f = *run.steps[1].failure;
            CHECK(f.writes.empty());
            CHECK_EQ(f.conditions.size(), std::size_t{2});
            if (f.conditions.size() == 2)
            {
                const StepFailedCondition& c0 = f.conditions[0];
                CHECK(c0.variable == "Body.level");
                CHECK_EQ(c0.expected.size(), std::size_t{2});
                CHECK(c0.expected[0].op == Compare::Ge && c0.expected[0].value == std::optional<control::Value>(std::int64_t{50}));
                CHECK(c0.expected[1].op == Compare::Le && c0.expected[1].value == std::optional<control::Value>(std::int64_t{60}));
                CHECK(c0.actual == std::optional<control::Value>(std::int64_t{10}));
                CHECK(c0.sample == std::optional<SimTime>(SimTime{20ms}));
                CHECK(c0.compared.empty());

                const StepFailedCondition& c1 = f.conditions[1];
                CHECK(c1.variable == "Body.body.speed");
                CHECK_EQ(c1.expected.size(), std::size_t{1});
                CHECK(c1.expected[0].op == Compare::Near);
                CHECK(c1.expected[0].variable == "Door.level");
                CHECK(c1.expected[0].tolerance == std::optional<double>(2.0));
                CHECK(c1.actual == std::optional<control::Value>(100.0));
                CHECK_EQ(c1.compared.size(), std::size_t{1});
                CHECK(c1.compared[0].variable == "Door.level");
                CHECK(c1.compared[0].value == std::optional<control::Value>(std::int64_t{0}));
            }
        }
    }

    // Write failure (partial apply + rejection reason) without TimelineRecord, and superseded() clearing.
    {
        const Scenario s = read(kHead + "  - set: { Body.gain: 4, Body.level: 13 }\n");
        World world;
        world.tick = 10ms;
        const ScenarioRun r = world.run(s);
        CHECK(r.status == ScenarioStatus::Failed);
        CHECK(r.steps[0].status == StepStatus::Failed);
        CHECK(r.steps[0].failure.has_value());
        if (r.steps[0].failure)
        {
            const StepFailure& f = *r.steps[0].failure;
            CHECK(f.conditions.empty());
            CHECK_EQ(f.writes.size(), std::size_t{2});
            if (f.writes.size() == 2)
            {
                CHECK(f.writes[0].variable == "Body.gain");
                CHECK(f.writes[0].applied == std::optional<bool>(true));
                CHECK(f.writes[0].reason.empty());
                CHECK(f.writes[1].variable == "Body.level");
                CHECK(f.writes[1].applied == std::optional<bool>(false));
                CHECK(f.writes[1].reason.find("13 is not a level") != std::string::npos);
            }
        }
        World supersededWorld;
        supersededWorld.tick = 10ms;
        supersededWorld.superseded = true;
        const ScenarioRun sup = supersededWorld.run(s);
        CHECK(sup.status == ScenarioStatus::Incomplete);
        CHECK(sup.steps[0].status == StepStatus::Unfinished);
        CHECK(!sup.steps[0].failure.has_value());
    }
}

TEST_CASE(scenario_integer_and_enum_write_range_validation_matches_agent_and_preserves_absent)
{
    constexpr std::int64_t kTwo53 = 9007199254740992LL;
    constexpr std::int64_t kMaxI64 = std::numeric_limits<std::int64_t>::max();
    constexpr std::int64_t kMinI64 = std::numeric_limits<std::int64_t>::min();
    const double kBelowTwo63 = std::nextafter(control::kTwoPow63, 0.0);
    const double kInf = std::numeric_limits<double>::infinity();

    std::int64_t big = 0;
    std::int64_t neg = 0;
    std::int64_t both = 0;
    std::int64_t unbounded = 0;
    std::int64_t i64_hi = 0;
    std::int64_t i64_lo = 0;
    std::int64_t i64_cap = 0;
    std::int64_t frac_one = 0;
    std::int64_t frac_empty = 0;
    std::int64_t inf_ok = 0;
    std::int64_t gear = 1;
    std::int64_t other_x = 0;

    control::Agent ecu;
    ecu.input("big", &big, {.max = static_cast<double>(kTwo53)});
    ecu.input("neg", &neg, {.min = static_cast<double>(-kTwo53)});
    ecu.input("both", &both, {.min = static_cast<double>(-kTwo53), .max = static_cast<double>(kTwo53)});
    ecu.input("unbounded", &unbounded);
    ecu.input("i64_hi", &i64_hi, {.min = kBelowTwo63});
    ecu.input("i64_lo", &i64_lo, {.max = -control::kTwoPow63});
    ecu.input("i64_cap", &i64_cap, {.max = control::kTwoPow63});
    ecu.input("frac_one", &frac_one, {.min = 0.2, .max = 1.8});
    ecu.input("frac_empty", &frac_empty, {.min = 0.2, .max = 0.8});
    ecu.input("inf_ok", &inf_ok, {.min = -kInf, .max = kInf});
    ecu.input_enum("gear", &gear, {{"D", 1}, {"R", 2}}, {.max = 1.0});

    control::Agent other;
    other.input("x", &other_x);

    CatalogParticipant catE;
    catE.name = "E";
    catE.step = 10ms;
    catE.variables = ecu.schema();
    catE.absent = {"missing"};

    CatalogParticipant catOther;
    catOther.name = "Other";
    catOther.step = 10ms;
    catOther.variables = other.schema();

    const ScenarioCatalog catalog{catE, catOther};

    std::uint64_t seq = 0;
    const auto agent_accepts = [&](const std::string& var, std::int64_t v) {
        return ecu.submit(control::Command{++seq, {{var, control::Value{v}}}, std::nullopt}).status ==
               control::SubmitStatus::Queued;
    };

    const auto check_parity = [&](const std::string& var, const std::string& yaml_val, std::int64_t numeric_val,
                                  bool expected_ok, bool dynamic = false) {
        ScenarioContext ctx;
        ctx.dynamic = dynamic;
        const std::string yaml = "vehicle_sil_scenario: 2\nsteps:\n  - set: { E." + var + ": " + yaml_val + " }\n";
        const ScenarioRead r = read_scenario(yaml, catalog, ctx);
        const bool precheck_ok = r.scenario.has_value() && r.findings.empty();
        const bool runtime_ok = agent_accepts(var, numeric_val);
        CHECK_EQ(precheck_ok, expected_ok);
        CHECK_EQ(runtime_ok, expected_ok);
        CHECK_EQ(precheck_ok, runtime_ok);
        if (!expected_ok)
        {
            CHECK(!r.findings.empty());
            CHECK(r.findings[0].severity == Severity::Error);
            CHECK(r.findings[0].code == "scenario-value");
            CHECK(r.findings[0].message.find("outside its range") != std::string::npos);
        }
        return r;
    };

    // 1. max = 2^53 boundary: 2^53 - 1, 2^53, 2^53 + 1, 2^53 + 2 (static + dynamic + hex).
    check_parity("big", "9007199254740991", kTwo53 - 1, true);
    check_parity("big", "9007199254740992", kTwo53, true);
    {
        const ScenarioRead r = check_parity("big", "9007199254740993", kTwo53 + 1, false);
        check_text(lines(r.findings),
                   "E 3 scenario-value: the value of E.big (integer) is 9007199254740993, outside its range (up to 9007199254740992)\n");
    }
    check_parity("big", "9007199254740994", kTwo53 + 2, false);
    check_parity("big", "9007199254740993", kTwo53 + 1, false, /*dynamic=*/true);
    {
        const ScenarioRead r = check_parity("big", "0x20000000000001", kTwo53 + 1, false);
        check_text(lines(r.findings),
                   "E 3 scenario-value: the value of E.big (integer) is 0x20000000000001 (9007199254740993), outside its range (up to 9007199254740992)\n");
    }

    // 2. min = -2^53 boundary: -2^53 + 1, -2^53, -2^53 - 1, -2^53 - 2 (static + dynamic).
    check_parity("neg", "-9007199254740991", -kTwo53 + 1, true);
    check_parity("neg", "-9007199254740992", -kTwo53, true);
    {
        const ScenarioRead r = check_parity("neg", "-9007199254740993", -kTwo53 - 1, false);
        check_text(lines(r.findings),
                   "E 3 scenario-value: the value of E.neg (integer) is -9007199254740993, outside its range (from -9007199254740992)\n");
    }
    check_parity("neg", "-9007199254740994", -kTwo53 - 2, false);
    check_parity("neg", "-9007199254740993", -kTwo53 - 1, false, /*dynamic=*/true);

    // 3. Both bounds [-2^53, 2^53] and unbounded (neither min nor max).
    check_parity("both", "-9007199254740992", -kTwo53, true);
    check_parity("both", "9007199254740992", kTwo53, true);
    check_parity("both", "-9007199254740993", -kTwo53 - 1, false);
    check_parity("both", "9007199254740993", kTwo53 + 1, false);
    check_parity("unbounded", "-9223372036854775808", kMinI64, true);
    check_parity("unbounded", "9223372036854775807", kMaxI64, true);

    // 4. Near int64_t representable limits (±2^63, nextafter(2^63, 0), ±inf).
    const auto below_i64_hi = static_cast<std::int64_t>(kBelowTwo63);
    check_parity("i64_hi", std::to_string(below_i64_hi - 1), below_i64_hi - 1, false);
    check_parity("i64_hi", std::to_string(below_i64_hi), below_i64_hi, true);
    check_parity("i64_hi", "9223372036854775807", kMaxI64, true);
    check_parity("i64_lo", "-9223372036854775808", kMinI64, true);
    check_parity("i64_lo", "-9223372036854775807", kMinI64 + 1, false);
    check_parity("i64_cap", "9223372036854775807", kMaxI64, true);
    check_parity("i64_cap", "-9223372036854775808", kMinI64, true);
    check_parity("inf_ok", "-9223372036854775808", kMinI64, true);
    check_parity("inf_ok", "9223372036854775807", kMaxI64, true);

    // 5. Fractional bounds: [0.2, 1.8] accepts only 1; empty integer range [0.2, 0.8] rejects all integers.
    check_parity("frac_one", "0", 0, false);
    check_parity("frac_one", "1", 1, true);
    check_parity("frac_one", "2", 2, false);
    {
        const ScenarioRead r = check_parity("frac_empty", "0", 0, false);
        check_text(lines(r.findings),
                   "E 3 scenario-value: the value of E.frac_empty (integer) is 0, outside its range (from 0.2 to 0.8)\n");
    }
    check_parity("frac_empty", "1", 1, false);

    // 6. Enum range checks (both name-resolved and direct numeric forms, static and dynamic).
    check_parity("gear", "D", 1, true);
    check_parity("gear", "1", 1, true);
    check_parity("gear", "D", 1, true, /*dynamic=*/true);
    check_parity("gear", "1", 1, true, /*dynamic=*/true);
    {
        const ScenarioRead r = check_parity("gear", "R", 2, false);
        check_text(lines(r.findings),
                   "E 3 scenario-value: the value of E.gear (enum) is R (2), outside its range (up to 1)\n");
    }
    {
        const ScenarioRead r = check_parity("gear", "2", 2, false);
        check_text(lines(r.findings),
                   "E 3 scenario-value: the value of E.gear (enum) is R (2), outside its range (up to 1)\n");
    }
    check_parity("gear", "R", 2, false, /*dynamic=*/true);
    check_parity("gear", "2", 2, false, /*dynamic=*/true);
    {
        const ScenarioRead r = check_parity("gear", "0x2", 2, false);
        check_text(lines(r.findings),
                   "E 3 scenario-value: the value of E.gear (enum) is 0x2 (2), outside its range (up to 1)\n");
    }

    // 7. Read conditions (expect / wait_until, write == false) are NOT restricted by write range checks.
    {
        const std::string yaml =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - expect: { E.big: 9007199254740993, E.gear: R }\n"
            "  - wait_until: { E.gear: 2, E.neg: -9007199254740993 }\n"
            "    timeout_ms: 100\n";
        const ScenarioRead r = read_scenario(yaml, catalog, ScenarioContext{});
        CHECK(r.scenario.has_value());
        check_text(lines(r.findings), "");
    }

    // 8. Parameter substitution, ramp, wave, and CSV points enforce the same exact integer/enum checks.
    {
        const std::string yaml =
            "vehicle_sil_scenario: 2\n"
            "params:\n"
            "  over: 9007199254740993\n"
            "  rev: R\n"
            "steps:\n"
            "  - set: { E.big: \"${over}\", E.gear: \"${rev}\" }\n"
            "  - ramp: { E.big: { to: 9007199254740993, over_ms: 20 } }\n"
            "  - wave: { E.big: { pulse: { value: 9007199254740993, width_ms: 20 } }, E.gear: { points: [[0, D], [20, R]] } }\n";
        const ScenarioRead r = read_scenario(yaml, catalog, ScenarioContext{});
        CHECK(!r.scenario.has_value());
        check_text(lines(r.findings),
                   "E 6 scenario-value: the value of E.big (integer) is 9007199254740993, outside its range (up to 9007199254740992)\n"
                   "E 6 scenario-value: the value of E.gear (enum) is R (2), outside its range (up to 1)\n"
                   "E 7 scenario-value: to of the ramp of E.big is 9007199254740993, outside its range (up to 9007199254740992)\n"
                   "E 8 scenario-value: value of the pulse of E.big is 9007199254740993, outside its range (up to 9007199254740992)\n"
                   "E 8 scenario-value: the value of point 2 of the points of E.gear (enum) is R (2), outside its range (up to 1)\n");
    }
    {
        ScenarioContext ctx;
        ctx.read_file = [](const std::string&, std::string&) -> std::optional<std::string> {
            return std::string("ms,big,gear\n0,0,D\n10,9007199254740993,R\n");
        };
        const std::string yaml =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - wave:\n"
            "      E.big: { points: { file: p.csv, value: big } }\n"
            "      E.gear: { points: { file: p.csv, value: gear } }\n";
        const ScenarioRead r = read_scenario(yaml, catalog, ctx);
        CHECK(!r.scenario.has_value());
        CHECK(lines(r.findings).find("for E.big (integer) is 9007199254740993, outside its range (up to 9007199254740992)") !=
              std::string::npos);
        CHECK(lines(r.findings).find("for E.gear (enum) is R (2), outside its range (up to 1)") != std::string::npos);
    }

    // 9. Multi-ECU step with one invalid integer/enum write is rejected before any submission to Other.
    {
        const ScenarioRead r1 = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42, E.big: 9007199254740993 }\n",
            catalog, ScenarioContext{});
        CHECK(!r1.scenario.has_value());
        CHECK_EQ(r1.findings.size(), std::size_t{1});
        CHECK(r1.findings[0].code == "scenario-value");

        const ScenarioRead r2 = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42, E.gear: R }\n",
            catalog, ScenarioContext{});
        CHECK(!r2.scenario.has_value());
        CHECK_EQ(r2.findings.size(), std::size_t{1});
        CHECK(r2.findings[0].code == "scenario-value");
    }

    // 10. B1 absent classification and diagnostics remain preserved alongside range validation.
    {
        // All-absent step: still Note scenario-step-skipped.
        const ScenarioRead all_absent = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { E.missing: 99 }\n  - expect: { E.gear: D }\n",
            catalog, ScenarioContext{});
        CHECK(all_absent.scenario.has_value());
        CHECK_EQ(all_absent.findings.size(), std::size_t{1});
        CHECK(all_absent.findings[0].severity == Severity::Note);
        CHECK(all_absent.findings[0].code == "scenario-step-skipped");

        // Mixed present (valid) + absent: still Warning scenario-mixed-absent.
        const ScenarioRead mixed_valid = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { E.big: 9007199254740992, E.gear: D, E.missing: 1 }\n  - expect: { E.gear: D }\n",
            catalog, ScenarioContext{});
        CHECK(mixed_valid.scenario.has_value());
        CHECK_EQ(mixed_valid.findings.size(), std::size_t{1});
        CHECK(mixed_valid.findings[0].severity == Severity::Warning);
        CHECK(mixed_valid.findings[0].code == "scenario-mixed-absent");

        // Mixed present (out-of-range) + absent: emits Error scenario-value AND Warning scenario-mixed-absent.
        const ScenarioRead mixed_bad = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { E.big: 9007199254740993, E.gear: R, E.missing: 1 }\n",
            catalog, ScenarioContext{});
        CHECK(!mixed_bad.scenario.has_value());
        const std::string out = lines(mixed_bad.findings);
        CHECK(out.find("E 3 scenario-value: the value of E.big (integer) is 9007199254740993") != std::string::npos);
        CHECK(out.find("E 3 scenario-value: the value of E.gear (enum) is R (2)") != std::string::npos);
        CHECK(out.find("W 3 scenario-mixed-absent:") != std::string::npos);
    }
}

TEST_CASE(scenario_integer_motion_fractional_and_overflow_validation)
{
    constexpr std::int64_t kMaxI64 = std::numeric_limits<std::int64_t>::max();
    constexpr std::int64_t kMinI64 = std::numeric_limits<std::int64_t>::min();

    // Direct detail::value_of_type non-saturation guards: out-of-int64 and non-finite doubles
    // are returned as double (never saturated to INT64_MAX/INT64_MIN/0, never UB-cast) and
    // deterministically rejected by control::Agent::submit().
    {
        const double kInf = std::numeric_limits<double>::infinity();
        const double kNan = std::numeric_limits<double>::quiet_NaN();
        const double kBelowMinI64 = std::nextafter(-control::kTwoPow63, -kInf); // -2^63 - 2048

        std::int64_t guard_int = 0;
        std::int64_t guard_enum = kMaxI64;
        control::Agent guardEcu;
        guardEcu.input("gi", &guard_int);
        guardEcu.input_enum("ge", &guard_enum, {{"D", kMaxI64}, {"R", kMaxI64 - 1}});

        const auto check_rejected_double = [&](double raw, control::ValueType type, const char* var_name,
                                               bool expect_nan = false) {
            const control::Value v = scenario::detail::value_of_type(raw, type);
            CHECK(std::holds_alternative<double>(v));
            if (expect_nan)
            {
                CHECK(std::isnan(std::get<double>(v)));
            }
            control::Command cmd;
            cmd.seq = 1;
            cmd.at = SimTime{};
            cmd.writes.push_back(control::Write{var_name, v});
            const control::SubmitResult ack = guardEcu.submit(cmd);
            CHECK(ack.status == control::SubmitStatus::Invalid);
        };

        check_rejected_double(control::kTwoPow63, control::ValueType::Integer, "gi");
        check_rejected_double(control::kTwoPow63, control::ValueType::Enum, "ge");
        check_rejected_double(1e20, control::ValueType::Integer, "gi");
        check_rejected_double(kInf, control::ValueType::Integer, "gi");
        check_rejected_double(kBelowMinI64, control::ValueType::Integer, "gi");
        check_rejected_double(-1e20, control::ValueType::Integer, "gi");
        check_rejected_double(-kInf, control::ValueType::Integer, "gi");
        check_rejected_double(kNan, control::ValueType::Integer, "gi", true);
        check_rejected_double(kNan, control::ValueType::Enum, "ge", true);

        CHECK_EQ(std::get<std::int64_t>(scenario::detail::value_of_type(-control::kTwoPow63, control::ValueType::Integer)),
                 kMinI64);
        CHECK_EQ(std::get<std::int64_t>(scenario::detail::value_of_type(10.5, control::ValueType::Integer)), std::int64_t{11});
        CHECK_EQ(std::get<std::int64_t>(scenario::detail::value_of_type(10.4, control::ValueType::Integer)), std::int64_t{10});
        CHECK_EQ(std::get<std::int64_t>(scenario::detail::value_of_type(-10.5, control::ValueType::Integer)), std::int64_t{-11});
    }

    std::int64_t frac_hi = 0;
    std::int64_t frac_lo = 0;
    std::int64_t frac_empty = 0;
    std::int64_t frac_min_half = 0;
    std::int64_t frac_min_04 = 0;
    std::int64_t exact_int = 0;
    std::int64_t unbounded = 0;
    std::int64_t i64_cap_nonneg = 0;

    control::Agent ecu;
    ecu.input("frac_hi", &frac_hi, {.min = 0.0, .max = 10.6});
    ecu.input("frac_lo", &frac_lo, {.min = -10.6, .max = 0.0});
    ecu.input("frac_empty", &frac_empty, {.min = 0.2, .max = 0.8});
    ecu.input("frac_min_half", &frac_min_half, {.min = 0.5, .max = 10.0});
    ecu.input("frac_min_04", &frac_min_04, {.min = 0.4, .max = 10.0});
    ecu.input("exact_int", &exact_int, {.min = 0.0, .max = 10.0});
    ecu.input("unbounded", &unbounded);
    ecu.input("i64_cap_nonneg", &i64_cap_nonneg, {.min = 0.0, .max = control::kTwoPow63});

    CatalogParticipant catE;
    catE.name = "E";
    catE.step = 10ms;
    catE.variables = ecu.schema();
    const ScenarioCatalog catalog{catE};

    // 1. Fractional bounds in ramp / wave / CSV: reject values whose rounded integer leaves [ceil(min), floor(max)],
    //    and preserve raw [min, max] rejection (e.g. 10.4 on [0, 10]).
    {
        const std::vector<std::string> rejected_yamls = {
            "vehicle_sil_scenario: 2\nsteps:\n  - ramp: { E.frac_hi: { from: 0, to: 10.5, over_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - ramp: { E.frac_hi: { from: 0, to: 10.6, over_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - ramp: { E.frac_lo: { from: 0, to: -10.5, over_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - ramp: { E.frac_lo: { from: 0, to: -10.6, over_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - ramp: { E.frac_empty: { from: 0.5, to: 0.5, over_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - ramp: { E.frac_min_04: { from: 1, to: 0.4, over_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - ramp: { E.exact_int: { from: 0, to: 10.4, over_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.frac_hi: { pulse: { value: 10.6, width_ms: 20 } } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.frac_hi: { square: { low: 0, high: 10.5, period_ms: 20 }, for_ms: 40 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.frac_hi: { lag: { from: 0, to: 10.6, tau_ms: 10 }, for_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.frac_hi: { chatter: { from: 0, to: 10.6, bounces: 1, interval_ms: 10 } } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.frac_hi: { points: [[0, 0], [20, 10.6]] } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.frac_empty: { sine: { amplitude: 0.1, period_ms: 40 }, around: 0.5, for_ms: 40 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.exact_int: { pulse: { value: 10.4, width_ms: 20 } } }\n",
        };
        for (const std::string& yaml : rejected_yamls)
        {
            const ScenarioRead r = read_scenario(yaml, catalog, ScenarioContext{});
            CHECK(!r.scenario.has_value());
            const bool has_value_error =
                std::any_of(r.findings.begin(), r.findings.end(), [](const Finding& f) {
                    return f.severity == Severity::Error && f.code == "scenario-value";
                });
            CHECK(has_value_error);
        }
    }
    {
        ScenarioContext ctx;
        ctx.read_file = [](const std::string&, std::string&) -> std::optional<std::string> {
            return std::string("ms,hi,lo,empty,exact\n0,0,0,0.5,0\n10,10.6,-10.6,0.5,10.4\n");
        };
        const std::string yaml =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - wave:\n"
            "      E.frac_hi: { points: { file: p.csv, value: hi } }\n"
            "      E.frac_lo: { points: { file: p.csv, value: lo } }\n"
            "      E.frac_empty: { points: { file: p.csv, value: empty } }\n"
            "      E.exact_int: { points: { file: p.csv, value: exact } }\n";
        const ScenarioRead r = read_scenario(yaml, catalog, ctx);
        CHECK(!r.scenario.has_value());
        const std::string out = lines(r.findings);
        CHECK(out.find("for E.frac_hi (integer) is 10.6, outside its range (from 0 to 10)") != std::string::npos);
        CHECK(out.find("for E.frac_lo (integer) is -10.6, outside its range (from -10 to 0)") != std::string::npos);
        CHECK(out.find("for E.frac_empty (integer) is 0.5, outside its range (from 0.2 to 0.8)") != std::string::npos);
        CHECK(out.find("for E.exact_int (integer) is 10.4, outside its range (from 0 to 10)") != std::string::npos);
    }

    // 2. Overflowing integer literals (+2^63, 0x8000..., -2^63 - 1) and large floats (1e20, -1e20)
    //    are rejected across ramp, wave, CSV, and CLI --param on both unbounded and max = 2^63 integers.
    for (const std::string& var : {std::string("unbounded"), std::string("i64_cap_nonneg")})
    {
        for (const std::string& lit :
             {std::string("9223372036854775808"), std::string("0x8000000000000000"),
              std::string("-9223372036854775809"), std::string("1e20"), std::string("-1e20")})
        {
            const std::string rampYaml =
                "vehicle_sil_scenario: 2\nsteps:\n  - ramp: { E." + var + ": { from: 0, to: " + lit + ", over_ms: 20 } }\n";
            const ScenarioRead rRamp = read_scenario(rampYaml, catalog, ScenarioContext{});
            CHECK(!rRamp.scenario.has_value());
            CHECK(!rRamp.findings.empty());
            CHECK(rRamp.findings[0].code == "scenario-value");
            if (var == "unbounded" && lit == "1e20")
            {
                CHECK(rRamp.findings[0].message.find("from -9223372036854775808 to 9223372036854775807") !=
                      std::string::npos);
            }

            const std::string waveYaml =
                "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E." + var + ": { pulse: { value: " + lit + ", width_ms: 20 } } }\n";
            const ScenarioRead rWave = read_scenario(waveYaml, catalog, ScenarioContext{});
            CHECK(!rWave.scenario.has_value());
            CHECK(!rWave.findings.empty());
            CHECK(rWave.findings[0].code == "scenario-value");

            // CLI --param (ParamValueKind::Unresolved) must also reject overflowing integer literals.
            ScenarioContext cliCtx;
            cliCtx.params.push_back(param("v", lit, ParamSource::CommandLine));
            const std::string cliYaml =
                "vehicle_sil_scenario: 2\nsteps:\n  - ramp: { E." + var + ": { from: 0, to: \"${v}\", over_ms: 20 } }\n";
            const ScenarioRead rCli = read_scenario(cliYaml, catalog, cliCtx);
            CHECK(!rCli.scenario.has_value());
            CHECK(!rCli.findings.empty());
            CHECK(rCli.findings[0].code == "scenario-value");

            // CSV points must reject overflowing integer cells and large float cells too.
            ScenarioContext csvCtx;
            csvCtx.read_file = [&lit](const std::string&, std::string&) -> std::optional<std::string> {
                return std::string("ms,val\n0,0\n10," + lit + "\n");
            };
            const std::string csvYaml =
                "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E." + var + ": { points: { file: o.csv, value: val } } }\n";
            const ScenarioRead rCsv = read_scenario(csvYaml, catalog, csvCtx);
            CHECK(!rCsv.scenario.has_value());
            CHECK(!rCsv.findings.empty());
            CHECK(rCsv.findings[0].code == "scenario-value");
        }
    }

    // 3. End-to-end ScenarioEngine + control::Agent verification:
    //    - Valid fractional values (10.4 on [0.0, 10.6], -10.4 on [-10.6, 0.0], 0.5 on [0.5, 10.0]) pass cleanly.
    //    - INT64_MAX in ramp & CSV on unbounded and [0, 2^63] passes and writes INT64_MAX (never INT64_MIN).
    struct LocalAgentPort : ScenarioPort
    {
        control::Agent& agent;
        std::uint64_t next_ticket = 1;
        std::map<std::uint64_t, control::OperationResult> results{};
        std::vector<std::pair<std::string, std::int64_t>> applied_writes{};

        explicit LocalAgentPort(control::Agent& a) : agent(a) {}

        std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at) override
        {
            const std::uint64_t ticket = next_ticket++;
            control::OperationResult op;
            op.seq = ticket;
            op.request.writes = writes;
            op.request.at = at;
            control::Command cmd;
            cmd.seq = ticket;
            cmd.at = at;
            for (const auto& pw : writes)
            {
                if (pw.value)
                {
                    cmd.writes.push_back(control::Write{pw.name, *pw.value});
                }
            }
            const control::SubmitResult ack = agent.submit(cmd);
            control::TargetResult tr;
            tr.peer = writes.empty() ? std::string("E") : writes.front().peer;
            if (ack.status == control::SubmitStatus::Queued)
            {
                tr.status = control::TargetStatus::Applied;
                tr.applied_at = at;
                tr.applied_writes = static_cast<std::uint32_t>(cmd.writes.size());
                for (const auto& w : cmd.writes)
                {
                    if (const auto* iv = std::get_if<std::int64_t>(&w.value))
                    {
                        applied_writes.emplace_back(w.name, *iv);
                    }
                }
            }
            else
            {
                tr.status = control::TargetStatus::Rejected;
                tr.reason = ack.reason;
                tr.applied_writes = 0;
            }
            op.targets.push_back(std::move(tr));
            results.emplace(ticket, std::move(op));
            return ticket;
        }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t ticket) override
        {
            const auto it = results.find(ticket);
            return it == results.end() ? std::nullopt : std::optional<control::OperationResult>{it->second};
        }
        std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
    };

    const auto run_against_agent = [&](const std::string& yaml, ScenarioContext ctx = {}) {
        const ScenarioRead r = read_scenario(yaml, catalog, ctx);
        CHECK(r.scenario.has_value());
        control::Agent runEcu;
        runEcu.input("frac_hi", &frac_hi, {.min = 0.0, .max = 10.6});
        runEcu.input("frac_lo", &frac_lo, {.min = -10.6, .max = 0.0});
        runEcu.input("frac_empty", &frac_empty, {.min = 0.2, .max = 0.8});
        runEcu.input("frac_min_half", &frac_min_half, {.min = 0.5, .max = 10.0});
        runEcu.input("frac_min_04", &frac_min_04, {.min = 0.4, .max = 10.0});
        runEcu.input("exact_int", &exact_int, {.min = 0.0, .max = 10.0});
        runEcu.input("unbounded", &unbounded);
        runEcu.input("i64_cap_nonneg", &i64_cap_nonneg, {.min = 0.0, .max = control::kTwoPow63});
        LocalAgentPort port(runEcu);
        ScenarioEngine engine(*r.scenario, 10ms, port);
        engine.begin({EnginePeer{true, runEcu.schema()}});
        for (int t_ms = 0; t_ms <= 60; t_ms += 10)
        {
            const SimTime now = SimTime{} + std::chrono::milliseconds(t_ms);
            runEcu.on_step_begin(now);
            runEcu.on_step_end(now);
            if (engine.tick(now))
            {
                break;
            }
        }
        return std::pair{engine.run(), std::move(port.applied_writes)};
    };

    {
        const auto [run, writes] = run_against_agent(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - ramp: { E.frac_hi: { from: 0, to: 10.4, over_ms: 20 },"
            "            E.frac_lo: { from: 0, to: -10.4, over_ms: 20 },"
            "            E.frac_min_half: { from: 1, to: 0.5, over_ms: 20 } }\n");
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK_EQ(frac_hi, std::int64_t{10});
        CHECK_EQ(frac_lo, std::int64_t{-10});
        CHECK_EQ(frac_min_half, std::int64_t{1});
    }
    // Derived around ± amplitude on fractional integer bounds: valid phase control passes, while
    // actually exceeding the quantized integer bound fails cleanly BEFORE sending the invalid write.
    {
        const auto [okHi, _wHiOk] = run_against_agent(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - wave: { E.frac_hi: { sine: { amplitude: 0.6, period_ms: 40, phase_deg: 180 }, around: 10, for_ms: 20 } }\n");
        CHECK(okHi.status == ScenarioStatus::Passed);
        CHECK_EQ(frac_hi, std::int64_t{10});

        const auto [failHi, wHiFail] = run_against_agent(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - wave: { E.frac_hi: { sine: { amplitude: 0.6, period_ms: 40 }, around: 10, for_ms: 40 } }\n");
        CHECK(failHi.status == ScenarioStatus::Failed);
        CHECK(failHi.steps[0].code == "scenario-write");
        CHECK(failHi.steps[0].message.find("command not sent") != std::string::npos);
        for (const auto& [name, val] : wHiFail)
        {
            CHECK(val <= 10);
        }

        const auto [okLo, _wLoOk] = run_against_agent(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - wave: { E.frac_lo: { sine: { amplitude: 0.6, period_ms: 40 }, around: -10, for_ms: 20 } }\n");
        CHECK(okLo.status == ScenarioStatus::Passed);
        CHECK_EQ(frac_lo, std::int64_t{-10});

        const auto [failLo, wLoFail] = run_against_agent(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - wave: { E.frac_lo: { sine: { amplitude: 0.6, period_ms: 40, phase_deg: 180 }, around: -10, for_ms: 40 } }\n");
        CHECK(failLo.status == ScenarioStatus::Failed);
        CHECK(failLo.steps[0].code == "scenario-write");
        CHECK(failLo.steps[0].message.find("command not sent") != std::string::npos);
        for (const auto& [name, val] : wLoFail)
        {
            CHECK(val >= -10);
        }
    }
    {
        constexpr std::int64_t kMaxWave = scenario::detail::kMaxWaveformInt;
        const auto [run, writes] = run_against_agent(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - ramp: { E.unbounded: { from: 0, to: 2147483647, over_ms: 20 },"
            "            E.i64_cap_nonneg: { from: 0, to: 2147483647, over_ms: 20 } }\n");
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK_EQ(unbounded, kMaxWave);
        CHECK_EQ(i64_cap_nonneg, kMaxWave);
        for (const auto& [name, val] : writes)
        {
            CHECK(val != kMinI64);
        }
    }
    {
        constexpr std::int64_t kMaxWave = scenario::detail::kMaxWaveformInt;
        ScenarioContext csvCtx;
        csvCtx.read_file = [](const std::string&, std::string&) -> std::optional<std::string> {
            return std::string("ms,val\n0,0\n20,2147483647\n");
        };
        const auto [run, writes] = run_against_agent(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - wave: { E.i64_cap_nonneg: { points: { file: max.csv, value: val } } }\n",
            csvCtx);
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK_EQ(i64_cap_nonneg, kMaxWave);
    }
    {
        constexpr std::int64_t kMinWave = scenario::detail::kMinWaveformInt;
        const auto [run, writes] = run_against_agent(
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - ramp: { E.unbounded: { from: 0, to: -2147483648, over_ms: 20 } }\n");
        CHECK(run.status == ScenarioStatus::Passed);
        CHECK_EQ(unbounded, kMinWave);
    }
    {
        // set remains exact across full int64_t (INT64_MIN and INT64_MAX).
        const auto [runMax, _w1] = run_against_agent(
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { E.unbounded: 9223372036854775807, E.i64_cap_nonneg: 9223372036854775807 }\n");
        CHECK(runMax.status == ScenarioStatus::Passed);
        CHECK_EQ(unbounded, kMaxI64);
        CHECK_EQ(i64_cap_nonneg, kMaxI64);
        const auto [runMin, _w2] = run_against_agent(
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { E.unbounded: -9223372036854775808 }\n");
        CHECK(runMin.status == ScenarioStatus::Passed);
        CHECK_EQ(unbounded, kMinI64);
    }

    // 4. Scenario template (parameters: { p: { type: number } }) with CLI --param
    //    (ParamValueKind::Unresolved, from_cli=true): validate_param_value promotes overflowing
    //    negative integers (-2^63 - 1 .. -2^63 - 1024) to ParamValueKind::Real while preserving text.
    //    Integer variables must still reject them across ramp (to/from) and wave (pulse/sine),
    //    valid INT64_MIN/INT64_MAX must pass, and Real variables must accept them unmodified.
    {
        double real_var = 0.0;
        control::Agent tmplEcu;
        tmplEcu.input("unbounded", &unbounded);
        tmplEcu.input("real_var", &real_var);
        CatalogParticipant catT;
        catT.name = "E";
        catT.step = 10ms;
        catT.variables = tmplEcu.schema();
        const ScenarioCatalog tmplCatalog{catT};

        const auto make_cli_ctx = [](const std::string& val, std::string tmpl_yaml) {
            ScenarioContext ctx;
            config::ParamValue pv = param("v", val, ParamSource::CommandLine);
            pv.kind = config::ParamValueKind::Unresolved;
            pv.from_cli = true;
            ctx.params.push_back(std::move(pv));
            ctx.read_template = [t = std::move(tmpl_yaml)](const std::string&, std::string&) -> std::optional<std::string> {
                return t;
            };
            return ctx;
        };
        const std::string call_yaml =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - template: t.yaml\n"
            "    params: { p: \"${v}\" }\n";
        const std::vector<std::string> int_templates = {
            "vehicle_sil_scenario_template: 2\nparameters:\n  p: { type: number }\n"
            "steps:\n  - ramp: { E.unbounded: { from: 0, to: \"${p}\", over_ms: 20 } }\n",
            "vehicle_sil_scenario_template: 2\nparameters:\n  p: { type: number }\n"
            "steps:\n  - ramp: { E.unbounded: { from: \"${p}\", to: 0, over_ms: 20 } }\n",
            "vehicle_sil_scenario_template: 2\nparameters:\n  p: { type: number }\n"
            "steps:\n  - wave: { E.unbounded: { pulse: { value: \"${p}\", width_ms: 20 } } }\n",
            "vehicle_sil_scenario_template: 2\nparameters:\n  p: { type: number }\n"
            "steps:\n  - wave: { E.unbounded: { sine: { amplitude: 0, period_ms: 80 }, around: \"${p}\", for_ms: 80 } }\n",
        };
        const std::string expected_hint =
            "outside what a 64-bit integer holds (-9223372036854775808 to 9223372036854775807)";
        const auto has_overflow_error = [&expected_hint](const ScenarioRead& r) {
            return std::any_of(r.findings.begin(), r.findings.end(), [&expected_hint](const Finding& f) {
                return f.severity == Severity::Error && f.code == "scenario-value" &&
                       f.message.find(expected_hint) != std::string::npos;
            });
        };

        for (const std::string& lit :
             {std::string("-9223372036854775809"), std::string("-9223372036854776832"),
              std::string("9223372036854775808")})
        {
            for (const std::string& tmpl : int_templates)
            {
                const ScenarioRead r = read_scenario(call_yaml, tmplCatalog, make_cli_ctx(lit, tmpl));
                CHECK(!r.scenario.has_value());
                CHECK(has_overflow_error(r));
            }

            // set also reports the overflow hint rather than a generic type error.
            const std::string set_tmpl =
                "vehicle_sil_scenario_template: 2\nparameters:\n  p: { type: number }\n"
                "steps:\n  - set: { E.unbounded: \"${p}\" }\n";
            const ScenarioRead rSet = read_scenario(call_yaml, tmplCatalog, make_cli_ctx(lit, set_tmpl));
            CHECK(!rSet.scenario.has_value());
            CHECK(has_overflow_error(rSet));
        }

        // Valid int32_t bounds through the same template parameter are accepted cleanly across
        // ramp (to/from), pulse, and sine around with amplitude 0; INT64_MIN/INT64_MAX are
        // accepted for set and rejected for integer waveforms.
        for (const std::string& lit : {std::string("-2147483648"), std::string("2147483647")})
        {
            for (const std::string& tmpl : int_templates)
            {
                const ScenarioRead r = read_scenario(call_yaml, tmplCatalog, make_cli_ctx(lit, tmpl));
                CHECK(r.scenario.has_value());
                CHECK(r.findings.empty());
            }
        }
        for (const std::string& lit : {std::string("-9223372036854775808"), std::string("9223372036854775807")})
        {
            const std::string set_tmpl =
                "vehicle_sil_scenario_template: 2\nparameters:\n  p: { type: number }\n"
                "steps:\n  - set: { E.unbounded: \"${p}\" }\n";
            const ScenarioRead rSet = read_scenario(call_yaml, tmplCatalog, make_cli_ctx(lit, set_tmpl));
            CHECK(rSet.scenario.has_value());
            CHECK(rSet.findings.empty());
            for (const std::string& tmpl : int_templates)
            {
                const ScenarioRead r = read_scenario(call_yaml, tmplCatalog, make_cli_ctx(lit, tmpl));
                CHECK(!r.scenario.has_value());
                CHECK(std::any_of(r.findings.begin(), r.findings.end(), [](const Finding& f) {
                    return f.severity == Severity::Error && f.code == "scenario-value" &&
                           f.message.find("-2147483648 to 2147483647") != std::string::npos;
                }));
            }
        }

        // Real variables continue to accept -9223372036854775809, 1.5, and 1e20 via type: number.
        const std::vector<std::string> real_templates = {
            "vehicle_sil_scenario_template: 2\nparameters:\n  p: { type: number }\n"
            "steps:\n  - set: { E.real_var: \"${p}\" }\n",
            "vehicle_sil_scenario_template: 2\nparameters:\n  p: { type: number }\n"
            "steps:\n  - ramp: { E.real_var: { from: 0, to: \"${p}\", over_ms: 20 } }\n",
            "vehicle_sil_scenario_template: 2\nparameters:\n  p: { type: number }\n"
            "steps:\n  - wave: { E.real_var: { pulse: { value: \"${p}\", width_ms: 20 } } }\n",
        };
        for (const std::string& lit : {std::string("-9223372036854775809"), std::string("1.5"), std::string("1e20")})
        {
            for (const std::string& tmpl : real_templates)
            {
                const ScenarioRead r = read_scenario(call_yaml, tmplCatalog, make_cli_ctx(lit, tmpl));
                CHECK(r.scenario.has_value());
                CHECK(r.findings.empty());
            }
        }
    }
}

TEST_CASE(scenario_integer_waveform_bound_and_exact_enum_points)
{
    constexpr std::int64_t kMinI32 = scenario::detail::kMinWaveformInt; // -2147483648
    constexpr std::int64_t kMaxI32 = scenario::detail::kMaxWaveformInt; // 2147483647
    constexpr std::int64_t k2p53 = 9007199254740992LL;
    constexpr std::int64_t kMaxI64 = std::numeric_limits<std::int64_t>::max();
    constexpr std::int64_t kMinI64 = std::numeric_limits<std::int64_t>::min();

    struct RecordedWrite
    {
        std::int64_t at_ms = 0;
        std::string peer;
        std::string name;
        control::Value value{};
        control::TargetStatus status = control::TargetStatus::Applied;
    };

    struct MultiAgentPort : ScenarioPort
    {
        std::map<std::string, control::Agent*> agents;
        std::uint64_t next_ticket = 1;
        std::map<std::uint64_t, control::OperationResult> results{};
        std::vector<RecordedWrite> log{};

        std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at) override
        {
            const std::uint64_t ticket = next_ticket++;
            control::OperationResult op;
            op.seq = ticket;
            op.request.writes = writes;
            op.request.at = at;
            std::map<std::string, std::vector<control::Write>> by_peer;
            for (const auto& pw : writes)
            {
                if (pw.value)
                {
                    by_peer[pw.peer].push_back(control::Write{pw.name, *pw.value});
                }
            }
            const std::int64_t at_ms = std::chrono::duration_cast<std::chrono::milliseconds>(at - SimTime{}).count();
            for (auto& [peer, peer_writes] : by_peer)
            {
                control::Command cmd;
                cmd.seq = ticket;
                cmd.at = at;
                cmd.writes = peer_writes;
                const control::SubmitResult ack = agents.at(peer)->submit(cmd);
                control::TargetResult tr;
                tr.peer = peer;
                if (ack.status == control::SubmitStatus::Queued)
                {
                    tr.status = control::TargetStatus::Applied;
                    tr.applied_at = at;
                    tr.applied_writes = static_cast<std::uint32_t>(peer_writes.size());
                }
                else
                {
                    tr.status = control::TargetStatus::Rejected;
                    tr.reason = ack.reason;
                    tr.applied_writes = 0;
                }
                for (const auto& w : peer_writes)
                {
                    log.push_back(RecordedWrite{at_ms, peer, w.name, w.value, tr.status});
                }
                op.targets.push_back(std::move(tr));
            }
            results.emplace(ticket, std::move(op));
            return ticket;
        }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t ticket) override
        {
            const auto it = results.find(ticket);
            return it == results.end() ? std::nullopt : std::optional<control::OperationResult>{it->second};
        }
        std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
    };

    const std::vector<control::EnumItem> g_items = {{"D", k2p53}, {"R", k2p53 + 1}};
    const std::vector<control::EnumItem> z_items = {{"D", kMaxI64}, {"R", kMaxI64 - 1}};
    const std::vector<control::EnumItem> n_items = {{"L", kMinI64}, {"H", kMinI64 + 1}};
    const std::vector<control::EnumItem> gear_items = {{"D", 1}, {"R", 2}};

    struct Fixture
    {
        std::int64_t unbounded = 0;
        std::int64_t cap100 = 0;
        std::int64_t frac106 = 0;
        std::int64_t g = 0;
        std::int64_t z = 0;
        std::int64_t n = 0;
        std::int64_t gear = 1;
        double real_val = 0.0;
        std::int64_t other_x = 0;
        control::Agent ecuE;
        control::Agent ecuOther;
        ScenarioCatalog catalog;

        Fixture(const std::vector<control::EnumItem>& gi, const std::vector<control::EnumItem>& zi,
                const std::vector<control::EnumItem>& ni, const std::vector<control::EnumItem>& geari)
        {
            ecuE.input("unbounded", &unbounded);
            ecuE.input("cap100", &cap100, {.min = 0.0, .max = 100.0});
            ecuE.input("frac106", &frac106, {.min = -10.6, .max = 10.6});
            ecuE.input_enum("g", &g, gi);
            ecuE.input_enum("z", &z, zi);
            ecuE.input_enum("n", &n, ni);
            ecuE.input_enum("gear", &gear, geari, {.max = 1.0});
            ecuE.input("real_val", &real_val);
            ecuOther.input("x", &other_x);

            CatalogParticipant catE;
            catE.name = "E";
            catE.step = 10ms;
            catE.variables = ecuE.schema();

            CatalogParticipant catOther;
            catOther.name = "Other";
            catOther.step = 10ms;
            catOther.variables = ecuOther.schema();

            catalog = {catE, catOther};
        }
    };

    const auto run_scenario = [&](const std::string& yaml, ScenarioContext ctx = {}, int max_ms = 60,
                                  std::optional<std::pair<std::string, control::Value>> seed_sample = std::nullopt,
                                  bool record_timeline = false) {
        Fixture fx(g_items, z_items, n_items, gear_items);
        const ScenarioRead read = read_scenario(yaml, fx.catalog, ctx);
        struct Outcome
        {
            bool accepted = false;
            std::vector<Finding> findings{};
            ScenarioStatus status = ScenarioStatus::Failed;
            std::string run_code{};
            std::string run_message{};
            std::vector<RecordedWrite> log{};
            std::int64_t unbounded = 0;
            std::int64_t g = 0;
            std::int64_t z = 0;
            std::int64_t n = 0;
            double real_val = 0.0;
            std::int64_t other_x = 0;
            std::vector<TimelineRecord::Line> timeline_lines{};
        };
        Outcome out;
        out.accepted = read.scenario.has_value();
        out.findings = read.findings;
        if (!read.scenario)
        {
            return out;
        }
        MultiAgentPort port;
        port.agents["E"] = &fx.ecuE;
        port.agents["Other"] = &fx.ecuOther;
        std::optional<TimelineRecord> rec;
        if (record_timeline)
        {
            rec.emplace(*read.scenario);
        }
        ScenarioEngine engine(*read.scenario, 10ms, port, {}, rec ? &*rec : nullptr);
        std::vector<EnginePeer> peers;
        for (const auto& sp : read.scenario->participants)
        {
            peers.push_back(EnginePeer{true, sp.name == "E" ? fx.ecuE.schema() : fx.ecuOther.schema()});
        }
        engine.begin(std::move(peers));
        if (seed_sample)
        {
            const auto schema = fx.ecuE.schema();
            auto snap = std::make_shared<control::Snapshot>();
            snap->time = SimTime{};
            snap->sequence = 1;
            snap->values.resize(schema.size(), control::Value{std::int64_t{0}});
            for (std::size_t idx = 0; idx < schema.size(); ++idx)
            {
                if (schema[idx].name == seed_sample->first)
                {
                    snap->values[idx] = seed_sample->second;
                }
            }
            for (std::size_t p_idx = 0; p_idx < read.scenario->participants.size(); ++p_idx)
            {
                if (read.scenario->participants[p_idx].name == "E")
                {
                    engine.sample(p_idx, std::move(snap));
                    break;
                }
            }
        }
        for (int t_ms = 0; t_ms <= max_ms; t_ms += 10)
        {
            const SimTime now = SimTime{} + std::chrono::milliseconds(t_ms);
            fx.ecuE.on_step_begin(now);
            fx.ecuOther.on_step_begin(now);
            fx.ecuE.on_step_end(now);
            fx.ecuOther.on_step_end(now);
            if (engine.tick(now))
            {
                break;
            }
        }
        out.status = engine.run().status;
        out.run_code = engine.run().code;
        out.run_message = engine.run().message;
        if (out.run_code.empty())
        {
            for (const auto& st : engine.run().steps)
            {
                if (st.status == StepStatus::Failed)
                {
                    out.run_code = st.code;
                    out.run_message = st.message;
                    break;
                }
            }
        }
        out.log = std::move(port.log);
        out.unbounded = fx.unbounded;
        out.g = fx.g;
        out.z = fx.z;
        out.n = fx.n;
        out.real_val = fx.real_val;
        out.other_x = fx.other_x;
        if (rec)
        {
            out.timeline_lines = rec->lines();
        }
        return out;
    };

    // 1. Enum full 64-bit exact preservation across set and wave: points (YAML & CSV, name/decimal/hex,
    //    inherited set & sample bases, static & dynamic).
    {
        // E.g { D=2^53, R=2^53+1 } and E.z { D=INT64_MAX, R=INT64_MAX-1 } and E.n { L=INT64_MIN, H=INT64_MIN+1 }
        const auto oG = run_scenario("vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.g: { points: [[0, D], [20, R]] } }\n");
        CHECK(oG.accepted && oG.status == ScenarioStatus::Passed);
        CHECK_EQ(std::get<std::int64_t>(oG.log[0].value), k2p53);
        CHECK_EQ(std::get<std::int64_t>(oG.log[2].value), k2p53 + 1);
        CHECK_EQ(oG.g, k2p53 + 1);

        const auto oZ = run_scenario("vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.z: { points: [[0, D], [20, R]] } }\n");
        CHECK(oZ.accepted && oZ.status == ScenarioStatus::Passed);
        CHECK_EQ(std::get<std::int64_t>(oZ.log[0].value), kMaxI64);
        CHECK_EQ(std::get<std::int64_t>(oZ.log[2].value), kMaxI64 - 1);
        CHECK_EQ(oZ.z, kMaxI64 - 1);

        const auto oZHex = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.z: { points: [[0, 0x7FFFFFFFFFFFFFFF], [20, 0x7FFFFFFFFFFFFFFE]] } }\n");
        CHECK(oZHex.accepted && oZHex.status == ScenarioStatus::Passed);
        CHECK_EQ(oZHex.z, kMaxI64 - 1);

        const auto oN = run_scenario("vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.n: { points: [[0, L], [20, H]] } }\n");
        CHECK(oN.accepted && oN.status == ScenarioStatus::Passed);
        CHECK_EQ(std::get<std::int64_t>(oN.log[0].value), kMinI64);
        CHECK_EQ(oN.n, kMinI64 + 1);

        // Enum CSV points (name & numeric) + dynamic scenario
        ScenarioContext csvCtx;
        csvCtx.dynamic = true;
        csvCtx.read_file = [](const std::string&, std::string&) -> std::optional<std::string> {
            return std::string("ms,gn,zv\n0,D,9223372036854775807\n20,R,9223372036854775806\n");
        };
        const auto oCsv = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - wave:\n"
            "      E.g: { points: { file: p.csv, value: gn } }\n"
            "      E.z: { points: { file: p.csv, value: zv } }\n",
            csvCtx);
        CHECK(oCsv.accepted && oCsv.status == ScenarioStatus::Passed);
        CHECK_EQ(oCsv.g, k2p53 + 1);
        CHECK_EQ(oCsv.z, kMaxI64 - 1);

        // Enum inherited set base (set E.z = R -> points [[20, D]]) and inherited ECU sample base
        const auto oEnumSet = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - set: { E.z: R }\n"
            "  - at_ms: 10\n    wave: { E.z: { points: [[20, D]] } }\n",
            {}, 60, std::nullopt, true);
        CHECK(oEnumSet.accepted && oEnumSet.status == ScenarioStatus::Passed);
        CHECK_EQ(std::get<std::int64_t>(oEnumSet.log[1].value), kMaxI64 - 1);
        CHECK_EQ(std::get<std::int64_t>(oEnumSet.log[2].value), kMaxI64 - 1);
        CHECK_EQ(std::get<std::int64_t>(oEnumSet.log[3].value), kMaxI64);
        CHECK_EQ(std::get<std::int64_t>(*oEnumSet.timeline_lines[1].base), kMaxI64 - 1);

        const auto oEnumSample = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 20\n    wave: { E.g: { points: [[20, D]] } }\n",
            {}, 80, std::pair<std::string, control::Value>{"g", control::Value{k2p53 + 1}}, true);
        CHECK(oEnumSample.accepted && oEnumSample.status == ScenarioStatus::Passed);
        CHECK_EQ(std::get<std::int64_t>(oEnumSample.log[0].value), k2p53 + 1);
        CHECK_EQ(std::get<std::int64_t>(oEnumSample.log[1].value), k2p53 + 1);
        CHECK_EQ(std::get<std::int64_t>(oEnumSample.log[2].value), k2p53);
        CHECK_EQ(std::get<std::int64_t>(*oEnumSample.timeline_lines[0].base), k2p53 + 1);

        // Enum range validation still rejects out-of-range item in points
        const auto oGearRej = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.gear: { points: [[0, D], [20, R]] } }\n");
        CHECK(!oGearRej.accepted);
        CHECK(std::any_of(oGearRej.findings.begin(), oGearRej.findings.end(),
                          [](const Finding& f) { return f.code == "scenario-value"; }));
    }

    // 2. int32_t waveform interpolation accuracy (forward == reverse == exact rational, including
    //    long int32_t ramps/points) and asymmetric [INT32_MIN, INT32_MAX] boundary acceptance.
    {
        // (-424493989 <-> -1863205759) at 7/20 = -928043108.5 -> -928043109 (fwd & rev)
        const auto oRampA = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - ramp: { E.unbounded: { from: -424493989, to: -1863205759, over_ms: 200 } }\n",
            {}, 220);
        CHECK(oRampA.accepted && oRampA.status == ScenarioStatus::Passed);
        const auto at70A = std::find_if(oRampA.log.begin(), oRampA.log.end(),
                                        [](const RecordedWrite& rw) { return rw.at_ms == 70; });
        CHECK(at70A != oRampA.log.end());
        CHECK_EQ(std::get<std::int64_t>(at70A->value), std::int64_t{-928043109});

        const auto oRampARev = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - ramp: { E.unbounded: { from: -1863205759, to: -424493989, over_ms: 200 } }\n",
            {}, 220);
        CHECK(oRampARev.accepted && oRampARev.status == ScenarioStatus::Passed);
        const auto at130ARev = std::find_if(oRampARev.log.begin(), oRampARev.log.end(),
                                            [](const RecordedWrite& rw) { return rw.at_ms == 130; });
        CHECK(at130ARev != oRampARev.log.end());
        CHECK_EQ(std::get<std::int64_t>(at130ARev->value), std::int64_t{-928043109});

        // (155598469 <-> -521690861) at 7/20 = -81452796.5 -> -81452797 (fwd & rev)
        const auto oRampB = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - ramp: { E.unbounded: { from: 155598469, to: -521690861, over_ms: 200 } }\n",
            {}, 220);
        CHECK(oRampB.accepted && oRampB.status == ScenarioStatus::Passed);
        const auto at70B = std::find_if(oRampB.log.begin(), oRampB.log.end(),
                                        [](const RecordedWrite& rw) { return rw.at_ms == 70; });
        CHECK(at70B != oRampB.log.end());
        CHECK_EQ(std::get<std::int64_t>(at70B->value), std::int64_t{-81452797});

        // X4-03 long int32_t ramp and linear points through ScenarioEngine:
        // -2000000000 <-> 2002006003 over 4000006ms: fwd @ 4000003ms == rev @ 3ms == 2002003002.
        const auto run_long_at = [&](const std::string& yaml, std::int64_t sample_ms) -> std::int64_t {
            Fixture fx(g_items, z_items, n_items, gear_items);
            fx.catalog[0].step = std::chrono::milliseconds(sample_ms);
            const ScenarioRead sr = read_scenario(yaml, fx.catalog);
            CHECK(sr.scenario.has_value());
            MultiAgentPort port;
            port.agents["E"] = &fx.ecuE;
            port.agents["Other"] = &fx.ecuOther;
            ScenarioEngine engine(*sr.scenario, std::chrono::milliseconds(sample_ms), port);
            std::vector<EnginePeer> peers;
            for (const auto& sp : sr.scenario->participants)
            {
                peers.push_back(EnginePeer{true, sp.name == "E" ? fx.ecuE.schema() : fx.ecuOther.schema()});
            }
            engine.begin(std::move(peers));
            for (const std::int64_t t_ms : {std::int64_t{0}, sample_ms})
            {
                const SimTime now = SimTime{} + std::chrono::milliseconds(t_ms);
                fx.ecuE.on_step_begin(now);
                fx.ecuE.on_step_end(now);
                engine.tick(now);
            }
            const auto it = std::find_if(port.log.begin(), port.log.end(),
                                         [sample_ms](const RecordedWrite& rw) { return rw.at_ms == sample_ms; });
            CHECK(it != port.log.end());
            return std::get<std::int64_t>(it->value);
        };
        CHECK_EQ(run_long_at("vehicle_sil_scenario: 2\nsteps:\n"
                             "  - ramp: { E.unbounded: { from: -2000000000, to: 2002006003, over_ms: 4000006 } }\n",
                             4000003),
                 std::int64_t{2002003002});
        CHECK_EQ(run_long_at("vehicle_sil_scenario: 2\nsteps:\n"
                             "  - ramp: { E.unbounded: { from: 2002006003, to: -2000000000, over_ms: 4000006 } }\n",
                             3),
                 std::int64_t{2002003002});
        CHECK_EQ(run_long_at("vehicle_sil_scenario: 2\nsteps:\n"
                             "  - wave: { E.unbounded: { points: [[0, -2000000000], [4000006, 2002006003]] } }\n",
                             4000003),
                 std::int64_t{2002003002});
        CHECK_EQ(run_long_at("vehicle_sil_scenario: 2\nsteps:\n"
                             "  - wave: { E.unbounded: { points: [[0, 2002006003], [4000006, -2000000000]] } }\n",
                             3),
                 std::int64_t{2002003002});

        // INT32_MIN -> INT32_MAX ramp and linear points
        const auto oI32 = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - ramp: { E.unbounded: { from: -2147483648, to: 2147483647, over_ms: 20 } }\n");
        CHECK(oI32.accepted && oI32.status == ScenarioStatus::Passed);
        CHECK_EQ(std::get<std::int64_t>(oI32.log[0].value), kMinI32);
        CHECK_EQ(std::get<std::int64_t>(oI32.log[1].value), std::int64_t{-1}); // -0.5 rounds away from zero
        CHECK_EQ(std::get<std::int64_t>(oI32.log[2].value), kMaxI32);

        // Asymmetric INT32_MIN / INT32_MAX boundary acceptance across around ± amplitude and square levels
        const auto oAsymSine = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - wave: { E.unbounded: { sine: { amplitude: 2147483647, period_ms: 40 }, around: -1, for_ms: 40 } }\n");
        CHECK(oAsymSine.accepted && oAsymSine.status == ScenarioStatus::Passed);

        const auto oSymSquare = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - wave: { E.unbounded: { square: { amplitude: 2147483647, period_ms: 40 }, around: 0, for_ms: 40 } }\n");
        CHECK(oSymSquare.accepted && oSymSquare.status == ScenarioStatus::Passed);
        CHECK_EQ(std::get<std::int64_t>(oSymSquare.log[0].value), kMaxI32);
        CHECK_EQ(std::get<std::int64_t>(oSymSquare.log[2].value), -kMaxI32);

        const auto oLevelsI32 = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - wave: { E.unbounded: { square: { low: -2147483648, high: 2147483647, period_ms: 20 }, for_ms: 40 } }\n");
        CHECK(oLevelsI32.accepted && oLevelsI32.status == ScenarioStatus::Passed);
        CHECK_EQ(std::get<std::int64_t>(oLevelsI32.log[0].value), kMaxI32);
        CHECK_EQ(std::get<std::int64_t>(oLevelsI32.log[1].value), kMinI32);

        // sine(30°) around int32_t base (1000000000 + 0.5 -> 1000000001)
        const auto oSin = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - wave: { E.unbounded: { sine: { amplitude: 1, period_ms: 120 }, around: 1000000000, for_ms: 30 } }\n");
        CHECK(oSin.accepted && oSin.status == ScenarioStatus::Passed);
        CHECK_EQ(std::get<std::int64_t>(oSin.log[1].value), std::int64_t{1000000001LL});

        // Linear points on int32_t
        const auto oPts = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - wave: { E.unbounded: { points: [[0, -424493989], [200, -1863205759]] } }\n",
            {}, 220);
        CHECK(oPts.accepted && oPts.status == ScenarioStatus::Passed);
        const auto at70P = std::find_if(oPts.log.begin(), oPts.log.end(),
                                        [](const RecordedWrite& rw) { return rw.at_ms == 70; });
        CHECK(at70P != oPts.log.end());
        CHECK_EQ(std::get<std::int64_t>(at70P->value), std::int64_t{-928043109});

        // Dither at INT32_MAX - 1 (reaches INT32_MAX) and INT32_MIN + 1 (reaches INT32_MIN), then dither off -> INT64_MAX.
        const auto oDitherOk = run_scenario(
            "vehicle_sil_scenario: 2\n"
            "inputs:\n"
            "  E.unbounded: { dither: { square: { amplitude: 1, period_ms: 20 } } }\n"
            "steps:\n"
            "  - set: { E.unbounded: 2147483646 }\n"
            "  - at_ms: 10\n    set: { E.unbounded: -2147483647 }\n"
            "  - at_ms: 20\n    dither: { E.unbounded: none }\n"
            "  - at_ms: 30\n    set: { E.unbounded: 9223372036854775807 }\n");
        CHECK(oDitherOk.accepted && oDitherOk.status == ScenarioStatus::Passed);
        CHECK_EQ(std::get<std::int64_t>(oDitherOk.log[0].value), kMaxI32);
        CHECK_EQ(std::get<std::int64_t>(oDitherOk.log[1].value), kMinI32);
        CHECK_EQ(oDitherOk.unbounded, kMaxI64);

        // Real waveforms remain unaffected by the integer waveform bound and 2^-30 integer grid margin.
        const auto oReal = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - ramp: { E.real_val: { from: 0, to: 1e20, over_ms: 20 } }\n");
        CHECK(oReal.accepted && oReal.status == ScenarioStatus::Passed);
        CHECK_EQ(oReal.real_val, 1e20);

        const auto run_real_at = [&](const std::string& yaml, std::int64_t sample_ms) -> double {
            Fixture fx(g_items, z_items, n_items, gear_items);
            fx.catalog[0].step = std::chrono::milliseconds(sample_ms);
            const ScenarioRead sr = read_scenario(yaml, fx.catalog);
            CHECK(sr.scenario.has_value());
            MultiAgentPort port;
            port.agents["E"] = &fx.ecuE;
            port.agents["Other"] = &fx.ecuOther;
            ScenarioEngine engine(*sr.scenario, std::chrono::milliseconds(sample_ms), port);
            std::vector<EnginePeer> peers;
            for (const auto& sp : sr.scenario->participants)
            {
                peers.push_back(EnginePeer{true, sp.name == "E" ? fx.ecuE.schema() : fx.ecuOther.schema()});
            }
            engine.begin(std::move(peers));
            for (const std::int64_t t_ms : {std::int64_t{0}, sample_ms})
            {
                const SimTime now = SimTime{} + std::chrono::milliseconds(t_ms);
                fx.ecuE.on_step_begin(now);
                fx.ecuE.on_step_end(now);
                engine.tick(now);
            }
            const auto it = std::find_if(port.log.begin(), port.log.end(),
                                         [sample_ms](const RecordedWrite& rw) { return rw.at_ms == sample_ms; });
            CHECK(it != port.log.end());
            return std::get<double>(it->value);
        };
        const double realRamp500 = run_real_at(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - ramp: { E.real_val: { from: 0, to: 1000000, over_ms: 1000000001 } }\n",
            500);
        CHECK(std::fabs(realRamp500 - 0.4999999995) < 1e-14);
        const double realPts500 = run_real_at(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - wave: { E.real_val: { points: [[0, 0], [1000000001, 1000000]] } }\n",
            500);
        CHECK(std::fabs(realPts500 - 0.4999999995) < 1e-14);

        // Integer near-half 10 -> 11 over 10000001ms still snaps cleanly via integer_grid == true.
        CHECK_EQ(run_long_at("vehicle_sil_scenario: 2\nsteps:\n"
                             "  - ramp: { E.unbounded: { from: 10, to: 11, over_ms: 10000001 } }\n",
                             5000000),
                 std::int64_t{10});
        CHECK_EQ(run_long_at("vehicle_sil_scenario: 2\nsteps:\n"
                             "  - ramp: { E.unbounded: { from: 10, to: 11, over_ms: 10000001 } }\n",
                             5000001),
                 std::int64_t{11});
        CHECK_EQ(run_long_at("vehicle_sil_scenario: 2\nsteps:\n"
                             "  - wave: { E.unbounded: { points: [[0, 10], [10000001, 11]] } }\n",
                             5000000),
                 std::int64_t{10});
        CHECK_EQ(run_long_at("vehicle_sil_scenario: 2\nsteps:\n"
                             "  - wave: { E.unbounded: { points: [[0, 10], [10000001, 11]] } }\n",
                             5000001),
                 std::int64_t{11});

        const auto oRealGauss = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - wave: { E.real_val: { noise: { distribution: gaussian, amplitude: 1, hold_ms: 10, seed: 1 }, "
            "around: 1099511627776, for_ms: 20 } }\n");
        CHECK(oRealGauss.accepted && oRealGauss.status == ScenarioStatus::Passed);
        CHECK_EQ(oRealGauss.real_val, 1099511627776.0);
    }

    // 3. Plan D static Reader rejections vs derived runtime pre-send validation:
    //    3a. Explicit out-of-int32 literals and definite out-of-int32 `set` inheritance are
    //        rejected at Reader time (0 writes including sibling ECU, both static and dynamic).
    {
        const std::vector<std::string> rejected_yamls = {
            // X4-03 counterexamples: ramp and linear points (fwd & rev)
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - ramp: { E.unbounded: { from: -1000000000000, to: 999999992625, over_ms: 50020 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - ramp: { E.unbounded: { from: 999999992625, to: -1000000000000, over_ms: 50020 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - wave: { E.unbounded: { points: [[0, -1000000000000], [50020, 999999992625]] } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - wave: { E.unbounded: { points: [[0, 999999992625], [50020, -1000000000000]] } }\n",
            // ramp to / from outside [INT32_MIN, INT32_MAX] (exact boundary -2147483649 / 2147483648 and int64 extremes)
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - ramp: { E.unbounded: { from: 0, to: 2147483648, over_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - ramp: { E.unbounded: { from: -2147483649, to: 0, over_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - ramp: { E.unbounded: { from: 9007199254740992, to: 9007199254740993, over_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - ramp: { E.unbounded: { from: 0, to: 9223372036854775807, over_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - ramp: { E.unbounded: { from: 0, to: -9223372036854775808, over_ms: 20 } }\n",
            // explicit out-of-int32 wave levels and amplitude
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - wave: { E.unbounded: { points: [[0, 0], [20, 2147483648]] } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - wave: { E.unbounded: { points: [[0, 0], [20, -2147483649]] } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - wave: { E.unbounded: { pulse: { value: -2147483649, width_ms: 20 } } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - wave: { E.unbounded: { pulse: { value: 2147483648, width_ms: 20 } } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - wave: { E.unbounded: { square: { low: 0, high: 2147483648, period_ms: 20 }, for_ms: 40 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - wave: { E.unbounded: { square: { low: -2147483649, high: 0, period_ms: 20 }, for_ms: 40 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - wave: { E.unbounded: { square: { amplitude: 2147483648, period_ms: 20 }, around: 0, for_ms: 40 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - wave: { E.unbounded: { lag: { from: 0, to: 2147483648, tau_ms: 10 }, for_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - wave: { E.unbounded: { chatter: { from: 0, to: 2147483648, bounces: 1, interval_ms: 10 } } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - wave: { E.unbounded: { sine: { amplitude: 0, period_ms: 80 }, around: 2147483648, for_ms: 80 } }\n",
            // Plan D static wide-set inheritance check: prior out-of-int32 `set` into a base-using motion
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42, E.unbounded: 2147483648 }\n  - ramp: { E.unbounded: { to: 0, over_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42, E.unbounded: -2147483649 }\n  - ramp: { E.unbounded: { to: 0, over_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42, E.unbounded: 2147483648 }\n  - wave: { E.unbounded: { pulse: { value: 0, width_ms: 20 } } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42, E.unbounded: 2147483648 }\n  - wave: { E.unbounded: { points: [[20, 0]] } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42, E.unbounded: 2147483648 }\n  - wave: { E.unbounded: { lag: { to: 0, tau_ms: 10 }, for_ms: 20 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42, E.unbounded: 2147483648 }\n  - wave: { E.unbounded: { chatter: { to: 0, bounces: 1, interval_ms: 10 } } }\n",
        };
        for (const bool is_dynamic : {false, true})
        {
            for (const std::string& yaml : rejected_yamls)
            {
                ScenarioContext ctx;
                ctx.dynamic = is_dynamic;
                const auto rej = run_scenario(yaml, ctx);
                CHECK(!rej.accepted);
                CHECK(rej.log.empty());
                CHECK_EQ(rej.other_x, std::int64_t{0});
                CHECK(std::any_of(rej.findings.begin(), rej.findings.end(), [](const Finding& f) {
                    return f.severity == Severity::Error && f.code == "scenario-value" &&
                           f.message.find("-2147483648 to 2147483647") != std::string::npos;
                }));
            }
        }
        // CSV points outside int32_t on Integer rejected at pre-check (0 writes including sibling ECU)
        for (const std::string& badVal : {std::string("2147483648"), std::string("-2147483649")})
        {
            ScenarioContext csvCtx;
            csvCtx.read_file = [badVal](const std::string&, std::string&) -> std::optional<std::string> {
                return "ms,u\n0,0\n20," + badVal + "\n";
            };
            const auto rejCsv = run_scenario(
                "vehicle_sil_scenario: 2\nsteps:\n  - set: { Other.x: 42 }\n  - wave: { E.unbounded: { points: { file: p.csv, value: u } } }\n",
                csvCtx);
            CHECK(!rejCsv.accepted);
            CHECK(rejCsv.log.empty());
            CHECK_EQ(rejCsv.other_x, std::int64_t{0});
            CHECK(std::any_of(rejCsv.findings.begin(), rejCsv.findings.end(), [](const Finding& f) {
                return f.severity == Severity::Error && f.code == "scenario-value" &&
                       f.message.find("-2147483648 to 2147483647") != std::string::npos;
            }));
        }

        // 3b. Derived waveform/dither values: Reader accepts (emitting warning-only
        //     scenario-dither-range for dither risk) and runtime pre-send gate catches actual
        //     quantized int32_t or direct-set base violations BEFORE sending any invalid value.
        // Valid control: amplitude 0.4 around INT32_MAX quantizes to INT32_MAX and passes.
        const auto okAmp04 = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.unbounded: { square: { amplitude: 0.4, period_ms: 40 }, around: 2147483647, for_ms: 40 } }\n");
        CHECK(okAmp04.accepted && okAmp04.status == ScenarioStatus::Passed);
        CHECK_EQ(okAmp04.unbounded, kMaxI32);

        // Derived runtime violations (paired with valid controls where phase avoids overflow):
        const std::vector<std::string> runtime_fail_yamls = {
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.unbounded: { sine: { amplitude: 2147483647, period_ms: 40 }, around: -2, for_ms: 40 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.unbounded: { square: { amplitude: 1, period_ms: 40 }, around: 2147483647, for_ms: 40 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.unbounded: { square: { amplitude: 0.5, period_ms: 40 }, around: 2147483647, for_ms: 40 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.unbounded: { square: { amplitude: 1, period_ms: 40, phase_deg: 180 }, around: -2147483648, for_ms: 40 } }\n",
            "vehicle_sil_scenario: 2\ninputs:\n  E.unbounded: { dither: { square: { amplitude: 1, period_ms: 40 } } }\nsteps:\n  - set: { E.unbounded: 2147483648 }\n",
            "vehicle_sil_scenario: 2\ninputs:\n  E.unbounded: { dither: { square: { amplitude: 1, period_ms: 40 } } }\nsteps:\n  - set: { E.unbounded: 2147483647 }\n",
            "vehicle_sil_scenario: 2\ninputs:\n  E.unbounded: { dither: { square: { amplitude: 1, period_ms: 40, phase_deg: 180 } } }\nsteps:\n  - set: { E.unbounded: -2147483648 }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { E.unbounded: 9007199254740993 }\n  - dither: { E.unbounded: { square: { amplitude: 1, period_ms: 40 } } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { E.unbounded: -9223372036854775808 }\n  - dither: { E.unbounded: { square: { amplitude: 0.4, period_ms: 40 } } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { E.unbounded: 2147483647 }\n  - wave: { E.unbounded: { sine: { amplitude: 1, period_ms: 80 }, for_ms: 80 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { E.unbounded: -2147483648 }\n  - wave: { E.unbounded: { sine: { amplitude: 1, period_ms: 80 }, for_ms: 80 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.unbounded: { points: [[0, 10], [50, 2147483647]] } }\n  - dither: { E.unbounded: { square: { amplitude: 10, period_ms: 100, phase_deg: 180 } } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.unbounded: { square: { low: 2147483647, high: 0, period_ms: 20 }, for_ms: 40 } }\n  - wave: { E.unbounded: { sine: { amplitude: 10, period_ms: 100 }, for_ms: 100 } }\n",
            "vehicle_sil_scenario: 2\nsteps:\n  - set: { E.unbounded: 2147483647 }\n  - wave: { E.unbounded: { pulse: { value: 0, width_ms: 20 } } }\n  - wave: { E.unbounded: { sine: { amplitude: 10, period_ms: 100 }, for_ms: 100 } }\n",
        };
        for (const std::string& yaml : runtime_fail_yamls)
        {
            const auto rt = run_scenario(yaml, {}, 160);
            CHECK(rt.accepted);
            CHECK(rt.status == ScenarioStatus::Failed);
            CHECK(rt.run_code == "scenario-write");
            CHECK(rt.run_message.find("command not sent") != std::string::npos);
            for (const auto& rw : rt.log)
            {
                if (rw.peer == "E" && rw.name == "unbounded")
                {
                    const auto val = std::get<std::int64_t>(rw.value);
                    // Only legal int32 values or prior direct int64 sets before dither activation were ever sent.
                    CHECK(rw.status == control::TargetStatus::Applied);
                    CHECK(val != kMaxI32 + 1);
                    CHECK(val != kMinI32 - 1);
                }
            }
        }
        // Valid phase control at INT32_MAX: square phase 180 for 10 ms writes INT32_MAX - 1 then INT32_MAX.
        const auto okPhaseControl = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.unbounded: { square: { amplitude: 1, period_ms: 40, phase_deg: 180 }, around: 2147483647, for_ms: 10 } }\n");
        CHECK(okPhaseControl.accepted && okPhaseControl.status == ScenarioStatus::Passed);
        CHECK_EQ(okPhaseControl.unbounded, kMaxI32);
    }

    // 4. Runtime guard: inherited ECU sample outside int32_t or dither pushing integer outside int32_t
    //    fails cleanly with scenario-write BEFORE sending any write.
    {
        const auto rtRamp = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 20\n    ramp: { E.unbounded: { to: 0, over_ms: 20 } }\n",
            {}, 80, std::pair<std::string, control::Value>{"unbounded", control::Value{k2p53 + 1}});
        CHECK(rtRamp.accepted);
        CHECK(rtRamp.status == ScenarioStatus::Failed);
        CHECK(rtRamp.run_code == "scenario-write");
        CHECK(rtRamp.run_message.find("9007199254740993") != std::string::npos);
        CHECK(rtRamp.log.empty());

        const auto rtPulse = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 20\n    wave: { E.unbounded: { pulse: { value: 0, width_ms: 20 } } }\n",
            {}, 80, std::pair<std::string, control::Value>{"unbounded", control::Value{kMaxI32 + 1}});
        CHECK(rtPulse.accepted);
        CHECK(rtPulse.status == ScenarioStatus::Failed);
        CHECK(rtPulse.run_code == "scenario-write");
        CHECK(rtPulse.log.empty());

        const auto rtMinMinus1 = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 20\n    ramp: { E.unbounded: { to: 0, over_ms: 20 } }\n",
            {}, 80, std::pair<std::string, control::Value>{"unbounded", control::Value{kMinI32 - 1}});
        CHECK(rtMinMinus1.accepted);
        CHECK(rtMinMinus1.status == ScenarioStatus::Failed);
        CHECK(rtMinMinus1.run_code == "scenario-write");
        CHECK(rtMinMinus1.log.empty());

        const auto rtSwing = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 20\n    wave: { E.unbounded: { square: { amplitude: 1, period_ms: 20 }, for_ms: 20 } }\n",
            {}, 80, std::pair<std::string, control::Value>{"unbounded", control::Value{kMaxI32}});
        CHECK(rtSwing.accepted);
        CHECK(rtSwing.status == ScenarioStatus::Failed);
        CHECK(rtSwing.run_code == "scenario-write");
        CHECK(rtSwing.log.empty());

        // Dither turned on after an inherited ECU sample at INT32_MAX fails cleanly at the dither step with no bad write sent.
        const auto rtDither = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - at_ms: 10\n    wave: { E.unbounded: { sine: { amplitude: 0, period_ms: 20 }, for_ms: 10 } }\n"
            "  - at_ms: 20\n    dither: { E.unbounded: { square: { amplitude: 1, period_ms: 20 } } }\n",
            {}, 60, std::pair<std::string, control::Value>{"unbounded", control::Value{kMaxI32}});
        CHECK(rtDither.accepted);
        CHECK(rtDither.status == ScenarioStatus::Failed);
        CHECK(rtDither.run_code == "scenario-write");
        for (const auto& rw : rtDither.log)
        {
            CHECK(rw.status == control::TargetStatus::Applied);
            CHECK_EQ(std::get<std::int64_t>(rw.value), kMaxI32);
        }

        // Same with phase_deg: 180: t=20ms writes INT32_MAX - 1 cleanly, then t=30ms grid tick catches INT32_MAX + 1 before sending.
        const auto rtGrid = run_scenario(
            "vehicle_sil_scenario: 2\nend_ms: 50\nsteps:\n"
            "  - at_ms: 10\n    wave: { E.unbounded: { sine: { amplitude: 0, period_ms: 20 }, for_ms: 10 } }\n"
            "  - at_ms: 20\n    dither: { E.unbounded: { square: { amplitude: 1, period_ms: 20, phase_deg: 180 } } }\n",
            {}, 60, std::pair<std::string, control::Value>{"unbounded", control::Value{kMaxI32}});
        CHECK(rtGrid.accepted);
        CHECK(rtGrid.status == ScenarioStatus::Failed);
        CHECK(rtGrid.run_code == "scenario-write");
        for (const auto& rw : rtGrid.log)
        {
            CHECK(rw.status == control::TargetStatus::Applied);
            CHECK(std::get<std::int64_t>(rw.value) <= kMaxI32);
        }
    }

    // 5. Quantized bounds inside int32_t: sub-0.5 amplitude rounds back inside range; >= 0.5
    //    exceeding declared range fails cleanly BEFORE sending.
    {
        const auto okExact04 = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.cap100: { square: { amplitude: 0.4, period_ms: 40 }, around: 100, for_ms: 40 } }\n");
        CHECK(okExact04.accepted && okExact04.status == ScenarioStatus::Passed);
        const auto failExact05 = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.cap100: { square: { amplitude: 0.5, period_ms: 40 }, around: 100, for_ms: 40 } }\n");
        CHECK(failExact05.accepted && failExact05.status == ScenarioStatus::Failed && failExact05.log.empty());
        const auto failFrac06 = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.frac106: { square: { amplitude: 0.6, period_ms: 40 }, around: 10, for_ms: 40 } }\n");
        CHECK(failFrac06.accepted && failFrac06.status == ScenarioStatus::Failed && failFrac06.log.empty());
        const auto okFrac06Phase = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.frac106: { square: { amplitude: 0.6, period_ms: 40, phase_deg: 180 }, around: 10, for_ms: 10 } }\n");
        CHECK(okFrac06Phase.accepted && okFrac06Phase.status == ScenarioStatus::Passed);
        const auto accFrac = run_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n  - wave: { E.frac106: { square: { amplitude: 0.4, period_ms: 40 }, around: 10, for_ms: 40 } }\n");
        CHECK(accFrac.accepted && accFrac.status == ScenarioStatus::Passed);
    }
}

TEST_CASE(scenario_int32_precheck_flow_lag_and_inherited_dither)
{
    constexpr std::int64_t kMaxI32 = std::numeric_limits<std::int32_t>::max();
    constexpr std::int64_t k2p53 = 9007199254740992LL;
    constexpr std::int64_t kMaxI64 = std::numeric_limits<std::int64_t>::max();

    struct SentWrite
    {
        std::int64_t rel_ms = 0;
        std::string peer;
        std::string variable;
        control::Value value{};
    };

    // Real control::Agent port: submit() queues without marking Applied; results become final
    // only after agent.on_step_begin() + agent.drain_results() (no fake immediate-Applied port).
    struct RealAgentPort final : ScenarioPort
    {
        std::map<std::string, control::Agent*> agents;
        SimTime origin{};
        std::uint64_t next_ticket = 1;
        std::map<std::uint64_t, control::OperationResult> results{};
        std::vector<SentWrite> sent{};
        std::size_t applied_items = 0;

        std::uint64_t write(std::vector<control::PeerWrite> writes, SimTime at) override
        {
            const std::uint64_t ticket = next_ticket++;
            control::OperationResult op;
            op.seq = ticket;
            op.request.writes = writes;
            op.request.at = at;
            std::map<std::string, std::vector<control::Write>> by_peer;
            for (const auto& pw : writes)
            {
                if (pw.value)
                {
                    by_peer[pw.peer].push_back(control::Write{pw.name, *pw.value});
                }
            }
            const std::int64_t rel_ms = std::chrono::duration_cast<std::chrono::milliseconds>(at - origin).count();
            for (auto& [peer, peer_writes] : by_peer)
            {
                control::Command cmd;
                cmd.seq = ticket;
                cmd.at = at;
                cmd.writes = peer_writes;
                const control::SubmitResult ack = agents.at(peer)->submit(cmd);
                control::TargetResult tr;
                tr.peer = peer;
                switch (ack.status)
                {
                case control::SubmitStatus::Queued:
                    tr.status = control::TargetStatus::Queued;
                    break;
                case control::SubmitStatus::Invalid:
                    tr.status = control::TargetStatus::Invalid;
                    tr.reason = ack.reason;
                    tr.applied_writes = 0;
                    break;
                case control::SubmitStatus::Busy:
                    tr.status = control::TargetStatus::Busy;
                    tr.reason = ack.reason;
                    tr.applied_writes = 0;
                    break;
                }
                for (const auto& w : peer_writes)
                {
                    sent.push_back(SentWrite{rel_ms, peer, w.name, w.value});
                }
                op.targets.push_back(std::move(tr));
            }
            results.emplace(ticket, std::move(op));
            return ticket;
        }
        void drain_agent(const std::string& peer)
        {
            std::vector<control::CommandResult> drained;
            agents.at(peer)->drain_results(drained);
            for (const control::CommandResult& cr : drained)
            {
                auto it = results.find(cr.seq);
                if (it == results.end())
                {
                    continue;
                }
                for (control::TargetResult& tr : it->second.targets)
                {
                    if (tr.peer != peer)
                    {
                        continue;
                    }
                    tr.applied_at = cr.applied_at;
                    tr.applied_writes = cr.applied_writes;
                    tr.reason = cr.reason;
                    switch (cr.status)
                    {
                    case control::CommandStatus::Applied:
                        tr.status = control::TargetStatus::Applied;
                        applied_items += cr.applied_writes.value_or(0U);
                        break;
                    case control::CommandStatus::Rejected:
                        tr.status = control::TargetStatus::Rejected;
                        break;
                    case control::CommandStatus::Late:
                        tr.status = control::TargetStatus::Late;
                        break;
                    case control::CommandStatus::Cancelled:
                        tr.status = control::TargetStatus::Cancelled;
                        break;
                    }
                }
            }
        }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t ticket) override
        {
            const auto it = results.find(ticket);
            return it == results.end() ? std::nullopt : std::optional<control::OperationResult>{it->second};
        }
        std::optional<control::OperationResult> wait_done(std::uint64_t ticket) override { return result(ticket); }
    };

    struct RunOpts
    {
        bool dynamic = false;
        SimDuration step_e = 10ms;
        SimDuration step_other = 10ms;
        int max_rel_ms = 140;
        std::optional<std::pair<std::string, control::Value>> seed_e{};
        std::optional<SimTime> stop_at_rel{};
        bool extra_step_after_fail = false;
        bool disconnect_e_before = false;
    };

    struct Outcome
    {
        bool accepted = false;
        std::vector<Finding> findings{};
        ScenarioStatus status = ScenarioStatus::Failed;
        std::string code{};
        std::string message{};
        std::optional<std::int64_t> failed_rel_ms{};
        std::vector<SentWrite> sent{};
        std::size_t applied_items = 0;
        std::int64_t u = 0;
        std::int64_t cap = 0;
        std::int64_t g = k2p53;
        std::int64_t other_x = 0;
        std::vector<std::int64_t> u_applied_history{};
    };

    const std::vector<control::EnumItem> g_items = {{"D", k2p53}, {"R", k2p53 + 1}};

    const auto run_plan_d = [&](const std::string& yaml, RunOpts opts = {}, ScenarioContext extraCtx = {}) {
        control::Agent ecuE;
        control::Agent ecuOther;
        std::int64_t u = 0;
        std::int64_t cap = 0;
        std::int64_t g = k2p53;
        std::int64_t other_x = 0;
        std::vector<std::int64_t> u_applied_history;

        ecuE.input(
            "u", [&u] { return u; },
            [&u, &u_applied_history](std::int64_t v) {
                u = v;
                u_applied_history.push_back(v);
            });
        ecuE.input("cap", &cap, {.min = 0.0, .max = 100.0});
        ecuE.input_enum("g", &g, g_items);
        ecuOther.input("x", &other_x);

        CatalogParticipant catE{"E", {}, opts.step_e, ecuE.schema()};
        CatalogParticipant catOther{"Other", {}, opts.step_other, ecuOther.schema()};
        extraCtx.dynamic = opts.dynamic;
        const ScenarioRead read = read_scenario(yaml, {catE, catOther}, extraCtx);

        Outcome out;
        out.accepted = read.scenario.has_value();
        out.findings = read.findings;
        if (!read.scenario)
        {
            return out;
        }
        const SimDuration tick = std::gcd(opts.step_e.count(), opts.step_other.count()) > 0
                                     ? SimDuration{std::gcd(opts.step_e.count(), opts.step_other.count())}
                                     : 10ms;
        const SimTime origin = opts.dynamic ? SimTime{} + 100ms : SimTime{};
        const std::optional<SimTime> stop_at =
            opts.stop_at_rel ? std::optional<SimTime>{origin + (*opts.stop_at_rel - SimTime{})} : std::nullopt;

        RealAgentPort port;
        port.origin = origin;
        port.agents["E"] = &ecuE;
        port.agents["Other"] = &ecuOther;

        ScenarioEngine engine(*read.scenario, tick, port, {}, nullptr, stop_at, std::nullopt, origin);
        std::vector<EnginePeer> peers;
        std::optional<std::size_t> e_idx;
        for (std::size_t i = 0; i < read.scenario->participants.size(); ++i)
        {
            const bool isE = read.scenario->participants[i].name == "E";
            if (isE)
            {
                e_idx = i;
            }
            peers.push_back(EnginePeer{true, isE ? ecuE.schema() : ecuOther.schema()});
        }
        auto make_e_snap = [&](SimTime t) {
            const auto schema = ecuE.schema();
            auto snap = std::make_shared<control::Snapshot>();
            snap->time = t;
            snap->sequence = 1;
            snap->values.resize(schema.size(), control::Value{std::int64_t{0}});
            for (std::size_t idx = 0; idx < schema.size(); ++idx)
            {
                if (opts.seed_e && schema[idx].name == opts.seed_e->first)
                {
                    snap->values[idx] = opts.seed_e->second;
                }
            }
            return snap;
        };

        if (opts.dynamic)
        {
            std::vector<std::shared_ptr<const control::Snapshot>> seeds(read.scenario->participants.size());
            if (opts.seed_e && e_idx)
            {
                seeds[*e_idx] = make_e_snap(origin - tick - opts.step_e);
            }
            engine.begin_at(origin - tick, peers, seeds);
        }
        else
        {
            engine.begin(peers);
            if (opts.seed_e && e_idx)
            {
                engine.sample(*e_idx, make_e_snap(SimTime{}));
            }
        }
        if (opts.disconnect_e_before && e_idx)
        {
            engine.peer_disconnected(*e_idx, origin);
        }

        SimTime last_t = origin;
        const std::int64_t tick_ns = tick.count();
        const std::int64_t end_ns = to_ns(origin) + static_cast<std::int64_t>(opts.max_rel_ms) * 1'000'000LL;
        for (std::int64_t now_ns = to_ns(origin); now_ns <= end_ns; now_ns += tick_ns)
        {
            const SimTime now{SimDuration{now_ns}};
            last_t = now;
            if (now_ns % opts.step_e.count() == 0)
            {
                ecuE.on_step_begin(now);
                port.drain_agent("E");
                ecuE.on_step_end(now);
            }
            if (now_ns % opts.step_other.count() == 0)
            {
                ecuOther.on_step_begin(now);
                port.drain_agent("Other");
                ecuOther.on_step_end(now);
            }
            if (stop_at && now >= *stop_at)
            {
                engine.stopped_at(now);
                break;
            }
            if (engine.tick(now))
            {
                break;
            }
        }
        if (opts.extra_step_after_fail)
        {
            // Advance E and Other one full step AFTER failure to prove no invalid write was queued.
            const SimTime extra_e = last_t + opts.step_e;
            ecuE.on_step_begin(extra_e);
            port.drain_agent("E");
            ecuE.on_step_end(extra_e);
            const SimTime extra_o = last_t + opts.step_other;
            ecuOther.on_step_begin(extra_o);
            port.drain_agent("Other");
            ecuOther.on_step_end(extra_o);
        }

        out.status = engine.run().status;
        out.code = engine.run().code;
        out.message = engine.run().message;
        if (engine.run().failed_at)
        {
            out.failed_rel_ms =
                std::chrono::duration_cast<std::chrono::milliseconds>(*engine.run().failed_at - origin).count();
        }
        if (out.code.empty())
        {
            for (const auto& st : engine.run().steps)
            {
                if (st.status == StepStatus::Failed)
                {
                    out.code = st.code;
                    out.message = st.message;
                    if (st.at)
                    {
                        out.failed_rel_ms =
                            std::chrono::duration_cast<std::chrono::milliseconds>(*st.at - origin).count();
                    }
                    break;
                }
            }
        }
        out.sent = std::move(port.sent);
        out.applied_items = port.applied_items;
        out.u = u;
        out.cap = cap;
        out.g = g;
        out.other_x = other_x;
        out.u_applied_history = std::move(u_applied_history);
        return out;
    };

    for (const bool dyn : {false, true})
    {
        // 1. Lag settle=false vs settle=true + inherited sine (real Agent, static & dynamic).
        {
            // 0 -> INT32_MAX, tau 1000 ms, 20 ms, settle=false -> inherits 42523025 and passes.
            const auto oPass = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - wave: { E.u: { lag: { from: 0, to: 2147483647, tau_ms: 1000 }, for_ms: 20 } }\n"
                "  - wave: { E.u: { sine: { amplitude: 1, period_ms: 80 }, for_ms: 80 } }\n",
                {.dynamic = dyn});
            CHECK(oPass.accepted && oPass.findings.empty());
            CHECK(oPass.status == ScenarioStatus::Passed);
            CHECK_EQ(oPass.u, std::int64_t{42523025});

            // INT32_MAX -> INT32_MAX - 1, settle=false -> actual end rounds to INT32_MAX;
            // phase 90° sine fails at 20 ms BEFORE sending 2147483648.
            const auto oFail = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - wave: { E.u: { lag: { from: 2147483647, to: 2147483646, tau_ms: 1000 }, for_ms: 20 } }\n"
                "  - wave: { E.u: { sine: { amplitude: 1, period_ms: 80, phase_deg: 90 }, for_ms: 80 } }\n",
                {.dynamic = dyn, .extra_step_after_fail = true});
            CHECK(oFail.accepted && oFail.status == ScenarioStatus::Failed);
            CHECK(oFail.code == "scenario-write");
            CHECK(oFail.failed_rel_ms == std::optional<std::int64_t>{20});
            CHECK(oFail.message.find("command not sent") != std::string::npos);
            for (const auto& sw : oFail.sent)
            {
                CHECK(std::get<std::int64_t>(sw.value) <= kMaxI32);
            }
            for (const std::int64_t val : oFail.u_applied_history)
            {
                CHECK(val <= kMaxI32);
            }

            // settle=true controls: 0 -> INT32_MAX fails at 20 ms (phase 90°), while INT32_MAX -> INT32_MAX-1 passes.
            const auto oSettleFail = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - wave: { E.u: { lag: { from: 0, to: 2147483647, tau_ms: 1000, settle: true }, for_ms: 20 } }\n"
                "  - wave: { E.u: { sine: { amplitude: 1, period_ms: 80, phase_deg: 90 }, for_ms: 80 } }\n",
                {.dynamic = dyn, .extra_step_after_fail = true});
            CHECK(oSettleFail.accepted && oSettleFail.status == ScenarioStatus::Failed);
            CHECK(oSettleFail.failed_rel_ms == std::optional<std::int64_t>{20});

            const auto oSettlePass = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - wave: { E.u: { lag: { from: 2147483647, to: 2147483646, tau_ms: 1000, settle: true }, for_ms: 20 } }\n"
                "  - wave: { E.u: { sine: { amplitude: 1, period_ms: 80, phase_deg: 90 }, for_ms: 80 } }\n",
                {.dynamic = dyn});
            CHECK(oSettlePass.accepted && oSettlePass.status == ScenarioStatus::Passed);
            CHECK_EQ(oSettlePass.u, kMaxI32 - 1);
        }

        // 2. Square dither + square wave superposition (explicit vs omitted around, phase 0° vs 270°,
        //    10/10 ms = 13 items vs 10/5 ms = 12 items, plus normal 0..100 cap phase 270°).
        {
            const auto make_sq_yaml = [](bool explicit_around, int phase_deg) {
                return "vehicle_sil_scenario: 2\nsteps:\n"
                       "  - set: { Other.x: 42, E.u: 2147483646 }\n"
                       "  - at_ms: 10\n"
                       "    dither: { E.u: { square: { amplitude: 1, period_ms: 80 } } }\n"
                       "  - at_ms: 20\n"
                       "    wave: { E.u: { square: { amplitude: 1, period_ms: 80, phase_deg: " +
                       std::to_string(phase_deg) + " }" +
                       std::string(explicit_around ? ", around: 2147483646" : "") + ", for_ms: 80 } }\n";
            };
            // Phase 0°: both explicit and inherited fail at 20 ms before sending 2147483648; prior 3 items allowed.
            for (const bool exp : {true, false})
            {
                const auto o = run_plan_d(make_sq_yaml(exp, 0), {.dynamic = dyn, .extra_step_after_fail = true});
                CHECK(o.accepted && o.status == ScenarioStatus::Failed);
                CHECK(o.code == "scenario-write");
                CHECK(o.failed_rel_ms == std::optional<std::int64_t>{20});
                CHECK_EQ(o.sent.size(), std::size_t{3});
                CHECK_EQ(o.other_x, std::int64_t{42});
                for (const auto& sw : o.sent)
                {
                    CHECK(std::get<std::int64_t>(sw.value) <= kMaxI32);
                }
            }
            // Phase 270°: both explicit and inherited pass with identical send sequence (13 items on 10/10, 12 on 10/5).
            const auto oExp10 = run_plan_d(make_sq_yaml(true, 270), {.dynamic = dyn, .step_e = 10ms, .step_other = 10ms});
            const auto oInh10 = run_plan_d(make_sq_yaml(false, 270), {.dynamic = dyn, .step_e = 10ms, .step_other = 10ms});
            CHECK(oExp10.accepted && oExp10.status == ScenarioStatus::Passed);
            CHECK(oInh10.accepted && oInh10.status == ScenarioStatus::Passed);
            CHECK_EQ(oExp10.sent.size(), std::size_t{13});
            CHECK_EQ(oInh10.sent.size(), std::size_t{13});
            for (std::size_t i = 0; i < oExp10.sent.size(); ++i)
            {
                CHECK_EQ(oExp10.sent[i].rel_ms, oInh10.sent[i].rel_ms);
                CHECK(oExp10.sent[i].peer == oInh10.sent[i].peer);
                CHECK(oExp10.sent[i].variable == oInh10.sent[i].variable);
                CHECK(oExp10.sent[i].value == oInh10.sent[i].value);
            }
            const auto oInh5 = run_plan_d(make_sq_yaml(false, 270), {.dynamic = dyn, .step_e = 10ms, .step_other = 5ms});
            CHECK(oInh5.accepted && oInh5.status == ScenarioStatus::Passed);
            CHECK_EQ(oInh5.sent.size(), std::size_t{12});
            // 1/10 ms controller tick parity check
            const auto oInh1 = run_plan_d(make_sq_yaml(false, 270), {.dynamic = dyn, .step_e = 10ms, .step_other = 1ms});
            CHECK(oInh1.accepted && oInh1.status == ScenarioStatus::Passed);
            CHECK_EQ(oInh1.sent.size(), std::size_t{12});

            // Normal declared range 0..100, around=100 (explicit & inherited), phase 270°, 10 ms -> 99 -> 100 passes.
            for (const bool exp : {true, false})
            {
                const std::string capYaml =
                    "vehicle_sil_scenario: 2\nsteps:\n"
                    "  - set: { E.cap: 100 }\n"
                    "  - at_ms: 10\n"
                    "    wave: { E.cap: { square: { amplitude: 1, period_ms: 80, phase_deg: 270 }" +
                    std::string(exp ? ", around: 100" : "") + ", for_ms: 10 } }\n";
                const auto oCap = run_plan_d(capYaml, {.dynamic = dyn});
                CHECK(oCap.accepted && oCap.status == ScenarioStatus::Passed);
                CHECK_EQ(oCap.sent.size(), std::size_t{3});
                CHECK_EQ(std::get<std::int64_t>(oCap.sent[0].value), std::int64_t{100});
                CHECK_EQ(std::get<std::int64_t>(oCap.sent[1].value), std::int64_t{99});
                CHECK_EQ(std::get<std::int64_t>(oCap.sent[2].value), std::int64_t{100});
                CHECK_EQ(oCap.cap, std::int64_t{100});
            }
        }

        // 3. Both prompt counterexamples (same-time dither: none + inherited ramp / square from sample)
        //    with an extra post-failure ECU step proving 0 sends AND 0 applies; plus legal set INT64_MAX + none.
        {
            const std::string rampNoneYaml =
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - at_ms: 20\n    dither: { E.u: none }\n"
                "  - at_ms: 20\n    ramp: { E.u: { to: 0, over_ms: 20 } }\n";
            for (const std::int64_t sampleVal : {k2p53 + 1, -(k2p53 + 1)})
            {
                const auto o = run_plan_d(
                    rampNoneYaml,
                    {.dynamic = dyn,
                     .step_e = 10ms,
                     .step_other = 5ms,
                     .seed_e = std::pair<std::string, control::Value>{"u", control::Value{sampleVal}},
                     .extra_step_after_fail = true});
                CHECK(o.accepted && o.status == ScenarioStatus::Failed);
                CHECK(o.code == "scenario-write");
                CHECK(o.message.find(std::to_string(sampleVal)) != std::string::npos);
                CHECK(o.sent.empty());
                CHECK_EQ(o.applied_items, std::size_t{0});
                CHECK(o.u_applied_history.empty());
            }

            const std::string squareNoneYaml =
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - at_ms: 20\n    dither: { E.u: none }\n"
                "  - at_ms: 20\n    wave: { E.u: { square: { amplitude: 1, period_ms: 80 }, for_ms: 80 } }\n";
            const auto oSqNone = run_plan_d(
                squareNoneYaml,
                {.dynamic = dyn,
                 .step_e = 10ms,
                 .step_other = 5ms,
                 .seed_e = std::pair<std::string, control::Value>{"u", control::Value{kMaxI32}},
                 .extra_step_after_fail = true});
            CHECK(oSqNone.accepted && oSqNone.status == ScenarioStatus::Failed);
            CHECK(oSqNone.code == "scenario-write");
            CHECK(oSqNone.sent.empty());
            CHECK_EQ(oSqNone.applied_items, std::size_t{0});
            CHECK(oSqNone.u_applied_history.empty());

            // Legal control: set INT64_MAX followed by dither: none re-sends exact INT64_MAX.
            const auto oI64None = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - set: { E.u: 9223372036854775807 }\n"
                "  - at_ms: 20\n    dither: { E.u: none }\n",
                {.dynamic = dyn});
            CHECK(oI64None.accepted && oI64None.status == ScenarioStatus::Passed);
            CHECK_EQ(oI64None.sent.size(), std::size_t{2});
            CHECK_EQ(std::get<std::int64_t>(oI64None.sent[0].value), kMaxI64);
            CHECK_EQ(std::get<std::int64_t>(oI64None.sent[1].value), kMaxI64);
            CHECK_EQ(oI64None.u, kMaxI64);
        }

        // 4. Plan D static wide-set inheritance rules (including intervening ops, same-time ON->none,
        //    same-time wide set + reset + dither, waveform cancellation, and quantization boundary).
        {
            // Wide set -> reset via points(t0=0), explicit from, or legal set -> passes.
            const auto okPts0 = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - set: { E.u: 9007199254740993 }\n"
                "  - wave: { E.u: { points: [[0, 0], [20, 10]] } }\n"
                "  - ramp: { E.u: { to: 20, over_ms: 20 } }\n",
                {.dynamic = dyn});
            CHECK(okPts0.accepted && okPts0.status == ScenarioStatus::Passed);
            CHECK_EQ(okPts0.u, std::int64_t{20});

            const auto okExplicitFrom = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - set: { E.u: 9007199254740993 }\n"
                "  - ramp: { E.u: { from: 0, to: 10, over_ms: 20 } }\n"
                "  - ramp: { E.u: { to: 20, over_ms: 20 } }\n",
                {.dynamic = dyn});
            CHECK(okExplicitFrom.accepted && okExplicitFrom.status == ScenarioStatus::Passed);

            // Wide set + same-time dither ON -> same-time dither none -> passes!
            const auto okOnOff = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - at_ms: 0\n    set: { E.u: 9007199254740993 }\n"
                "  - at_ms: 0\n    dither: { E.u: { square: { amplitude: 1, period_ms: 80 } } }\n"
                "  - at_ms: 0\n    dither: { E.u: none }\n",
                {.dynamic = dyn});
            CHECK(okOnOff.accepted && okOnOff.status == ScenarioStatus::Passed);
            CHECK_EQ(okOnOff.u, k2p53 + 1);

            // Direct set 2147483648 + active dither -1 (combined would be 2147483647): rejected on BASE 2147483648.
            const auto failDirectBase = run_plan_d(
                "vehicle_sil_scenario: 2\n"
                "inputs:\n  E.u: { dither: { square: { amplitude: 1, period_ms: 80, phase_deg: 180 } } }\n"
                "steps:\n  - set: { E.u: 2147483648 }\n",
                {.dynamic = dyn, .extra_step_after_fail = true});
            CHECK(failDirectBase.accepted && failDirectBase.status == ScenarioStatus::Failed);
            CHECK(failDirectBase.message.find("base 2147483648") != std::string::npos);
            CHECK(failDirectBase.sent.empty() && failDirectBase.u_applied_history.empty());

            // Same-time wide set 9007199254740993 -> set 0 -> dither square: fails on exact 9007199254740993.
            const auto failSameTimeSet = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - at_ms: 0\n    set: { E.u: 9007199254740993 }\n"
                "  - at_ms: 0\n    set: { E.u: 0 }\n"
                "  - at_ms: 0\n    dither: { E.u: { square: { amplitude: 1, period_ms: 80 } } }\n",
                {.dynamic = dyn, .extra_step_after_fail = true});
            CHECK(failSameTimeSet.accepted && failSameTimeSet.status == ScenarioStatus::Failed);
            CHECK(failSameTimeSet.message.find("9007199254740993") != std::string::npos);
            CHECK(failSameTimeSet.sent.empty() && failSameTimeSet.u_applied_history.empty());

            // Waveform cancellation: around=INT32_MAX + square(+1) + anti-phase dither(-1) -> 2147483647, 2147483646 passes!
            const auto okCancel = run_plan_d(
                "vehicle_sil_scenario: 2\n"
                "inputs:\n  E.u: { dither: { square: { amplitude: 1, period_ms: 80, phase_deg: 180 } } }\n"
                "steps:\n  - wave: { E.u: { square: { amplitude: 1, period_ms: 80 }, around: 2147483647, for_ms: 10 } }\n",
                {.dynamic = dyn});
            CHECK(okCancel.accepted && okCancel.status == ScenarioStatus::Passed);
            CHECK_EQ(std::get<std::int64_t>(okCancel.sent[0].value), kMaxI32);
            CHECK_EQ(std::get<std::int64_t>(okCancel.sent[1].value), kMaxI32 - 1);

            // Quantization boundary: INT32_MAX + 0.25 passes; INT32_MAX + 0.5 fails before send.
            const auto okQ25 = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - wave: { E.u: { square: { amplitude: 0.25, period_ms: 80 }, around: 2147483647, for_ms: 10 } }\n",
                {.dynamic = dyn});
            CHECK(okQ25.accepted && okQ25.status == ScenarioStatus::Passed);
            CHECK_EQ(okQ25.u, kMaxI32);

            const auto failQ50 = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - wave: { E.u: { square: { amplitude: 0.5, period_ms: 80 }, around: 2147483647, for_ms: 10 } }\n",
                {.dynamic = dyn, .extra_step_after_fail = true});
            CHECK(failQ50.accepted && failQ50.status == ScenarioStatus::Failed);
            CHECK(failQ50.sent.empty() && failQ50.u_applied_history.empty());
        }

        // 5. Gaussian noise seeds (1583 overflows at runtime; 1587 passes — no 3*sigma Reader error).
        {
            const auto failG = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - wave: { E.u: { noise: { distribution: gaussian, amplitude: 1, hold_ms: 10, seed: 1583 }, "
                "around: 2147483644, for_ms: 10 } }\n",
                {.dynamic = dyn, .extra_step_after_fail = true});
            CHECK(failG.accepted && failG.findings.empty());
            CHECK(failG.status == ScenarioStatus::Failed && failG.code == "scenario-write");
            CHECK(failG.sent.empty() && failG.u_applied_history.empty());

            const auto okG = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n"
                "  - wave: { E.u: { noise: { distribution: gaussian, amplitude: 1, hold_ms: 10, seed: 1587 }, "
                "around: 2147483646, for_ms: 10 } }\n",
                {.dynamic = dyn});
            CHECK(okG.accepted && okG.findings.empty());
            CHECK(okG.status == ScenarioStatus::Passed);
            CHECK_EQ(okG.u, kMaxI32 - 1);
        }

        // 6. Enum invalid sample (7 not in items), type-mismatch sample (double 0.6), and disconnect diagnostics.
        {
            const auto badEnumSample = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 20\n    wave: { E.g: { points: [[20, D]] } }\n",
                {.dynamic = dyn,
                 .seed_e = std::pair<std::string, control::Value>{"g", control::Value{std::int64_t{7}}},
                 .extra_step_after_fail = true});
            CHECK(badEnumSample.accepted && badEnumSample.status == ScenarioStatus::Failed);
            CHECK(badEnumSample.code == "scenario-write");
            CHECK(badEnumSample.message.find("not a declared enum item") != std::string::npos);
            CHECK(badEnumSample.sent.empty() && badEnumSample.applied_items == 0);

            const auto badEnumType = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 20\n    wave: { E.g: { points: [[20, D]] } }\n",
                {.dynamic = dyn,
                 .seed_e = std::pair<std::string, control::Value>{"g", control::Value{0.6}},
                 .extra_step_after_fail = true});
            CHECK(badEnumType.accepted && badEnumType.status == ScenarioStatus::Failed);
            CHECK(badEnumType.code == "scenario-write");
            CHECK(badEnumType.message.find("wrong type for enum") != std::string::npos);
            CHECK(badEnumType.sent.empty());

            const auto badIntType = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 20\n    ramp: { E.u: { to: 0, over_ms: 20 } }\n",
                {.dynamic = dyn,
                 .seed_e = std::pair<std::string, control::Value>{"u", control::Value{0.6}},
                 .extra_step_after_fail = true});
            CHECK(badIntType.accepted && badIntType.status == ScenarioStatus::Failed);
            CHECK(badIntType.code == "scenario-write");
            CHECK(badIntType.message.find("wrong type for integer") != std::string::npos);
            CHECK(badIntType.sent.empty());

            const auto discErr = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 20\n    ramp: { E.u: { to: 0, over_ms: 20 } }\n",
                {.dynamic = dyn, .disconnect_e_before = true});
            CHECK(discErr.accepted && discErr.status == ScenarioStatus::Failed);
            CHECK(discErr.message.find("disconnected") != std::string::npos);
        }

        // 7. stop_at boundary: an out-of-range write scheduled at or after stop_at is filtered out
        //    before validation and does not fail the scenario.
        {
            const auto oStop = run_plan_d(
                "vehicle_sil_scenario: 2\n"
                "inputs:\n  E.cap: { dither: { square: { amplitude: 2, period_ms: 80, phase_deg: 180 } } }\n"
                "steps:\n  - set: { E.cap: 99 }\n  - at_ms: 60\n    expect: { E.cap: 97 }\n",
                {.dynamic = dyn, .stop_at_rel = SimTime{} + 40ms});
            CHECK(oStop.accepted);
            CHECK(oStop.status == ScenarioStatus::Incomplete);
            for (const auto& sw : oStop.sent)
            {
                CHECK(sw.rel_ms < 40);
                CHECK(std::get<std::int64_t>(sw.value) <= 100);
            }
        }

        // 8. Fractional ramp forward/reverse symmetry through ScenarioEngine (0.1 <-> 10000000 over 110 ms).
        {
            const auto oFwd = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n  - ramp: { E.u: { from: 0.1, to: 10000000, over_ms: 110 } }\n",
                {.dynamic = dyn});
            const auto oRev = run_plan_d(
                "vehicle_sil_scenario: 2\nsteps:\n  - ramp: { E.u: { from: 10000000, to: 0.1, over_ms: 110 } }\n",
                {.dynamic = dyn});
            CHECK(oFwd.accepted && oFwd.status == ScenarioStatus::Passed);
            CHECK(oRev.accepted && oRev.status == ScenarioStatus::Passed);
            const auto fwd60 = std::find_if(oFwd.sent.begin(), oFwd.sent.end(),
                                            [](const SentWrite& s) { return s.rel_ms == 60; });
            const auto rev50 = std::find_if(oRev.sent.begin(), oRev.sent.end(),
                                            [](const SentWrite& s) { return s.rel_ms == 50; });
            CHECK(fwd60 != oFwd.sent.end() && rev50 != oRev.sent.end());
            CHECK_EQ(std::get<std::int64_t>(fwd60->value), std::int64_t{5454546});
            CHECK_EQ(std::get<std::int64_t>(rev50->value), std::int64_t{5454546});
        }
    }

    // 9. Wide-set static check preserves skipped-step immunity and template call_stack provenance.
    {
        ScenarioCatalog cat = catalog();
        control::VariableInfo wide;
        wide.name = "wide";
        wide.type = control::ValueType::Integer;
        wide.causality = control::Causality::Input;
        cat[0].variables.push_back(wide);
        cat[0].absent.push_back("absent_v");

        // Skipped step between wide set and inherited ramp does not clear wide_set;
        // skipped step with wide set does not set wide_set.
        const ScenarioRead rSkipKeep = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - set: { Body.wide: 9007199254740993 }\n"
            "  - set: { Body.absent_v: 1, Body.wide: 0 }\n"
            "  - ramp: { Body.wide: { to: 10, over_ms: 20 } }\n",
            cat);
        CHECK(!rSkipKeep.scenario.has_value());
        CHECK(std::any_of(rSkipKeep.findings.begin(), rSkipKeep.findings.end(), [](const Finding& f) {
            return f.severity == Severity::Error && f.code == "scenario-value" &&
                   f.message.find("inherits a set outside") != std::string::npos;
        }));

        const ScenarioRead rSkipIgnore = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - set: { Body.wide: 0 }\n"
            "  - set: { Body.absent_v: 1, Body.wide: 9007199254740993 }\n"
            "  - ramp: { Body.wide: { to: 10, over_ms: 20 } }\n",
            cat);
        CHECK(rSkipIgnore.scenario.has_value());

        // Template call_stack provenance is preserved on wide-set inheritance error.
        ScenarioContext tmplCtx;
        tmplCtx.read_template = [](const std::string& p, std::string&) -> std::optional<std::string> {
            if (p == "t.yaml")
            {
                return std::string(
                    "vehicle_sil_scenario_template: 2\nsteps:\n"
                    "  - ramp: { Body.wide: { to: 0, over_ms: 20 } }\n");
            }
            return std::nullopt;
        };
        const ScenarioRead rTmpl = read_scenario(
            "vehicle_sil_scenario: 2\nsteps:\n"
            "  - set: { Body.wide: 9007199254740993 }\n"
            "  - template: t.yaml\n",
            cat, tmplCtx);
        CHECK(!rTmpl.scenario.has_value());
        const auto errIt = std::find_if(rTmpl.findings.begin(), rTmpl.findings.end(), [](const Finding& f) {
            return f.severity == Severity::Error && f.code == "scenario-value";
        });
        CHECK(errIt != rTmpl.findings.end());
        if (errIt != rTmpl.findings.end())
        {
            CHECK(errIt->file == "t.yaml");
            CHECK_EQ(errIt->call_stack.size(), std::size_t{1});
        }
    }
}

// Simulated TargetResult::Cancelled in ScenarioEngine::failed_write() / applied_text():
// explicit 0, known positive count, unknown (nullopt), and impossible (>= n) counts.
TEST_CASE(scenario_cancelled_write_preserves_known_and_unknown_applied_writes)
{
    const Scenario s = read(kHead + "  - set: { Body.gain: 4, Body.level: 10 }\n");

    // Explicit 0 -> neither write applied.
    {
        World world;
        world.refuse = [](const std::string& peer, SimTime) -> std::optional<control::TargetResult> {
            return control::TargetResult{peer, control::TargetStatus::Cancelled, std::nullopt, false, "the simulation ended", 0U};
        };
        const ScenarioRun r = world.run(s);
        CHECK(r.status == ScenarioStatus::Failed);
        CHECK(r.steps[0].message.find("none of the 2 writes of that command was applied") != std::string::npos);
        CHECK(r.steps[0].failure.has_value());
        if (r.steps[0].failure && r.steps[0].failure->writes.size() == 2)
        {
            CHECK(r.steps[0].failure->writes[0].applied == std::optional<bool>(false));
            CHECK(r.steps[0].failure->writes[1].applied == std::optional<bool>(false));
        }
    }

    // Known positive count (1 of 2) -> write 0 applied, write 1 not applied.
    {
        World world;
        world.refuse = [](const std::string& peer, SimTime) -> std::optional<control::TargetResult> {
            return control::TargetResult{peer, control::TargetStatus::Cancelled, std::nullopt, false, "the simulation ended", 1U};
        };
        const ScenarioRun r = world.run(s);
        CHECK(r.status == ScenarioStatus::Failed);
        CHECK(r.steps[0].message.find("the ECU had already applied the write before it in that command") != std::string::npos);
        CHECK(r.steps[0].failure.has_value());
        if (r.steps[0].failure && r.steps[0].failure->writes.size() == 2)
        {
            CHECK(r.steps[0].failure->writes[0].applied == std::optional<bool>(true));
            CHECK(r.steps[0].failure->writes[0].reason.empty());
            CHECK(r.steps[0].failure->writes[1].applied == std::optional<bool>(false));
            CHECK(r.steps[0].failure->writes[1].reason == "the simulation ended");
        }
    }

    // Missing / unknown (nullopt) -> applied stays unknown (nullopt), never coerced to false.
    {
        World world;
        world.refuse = [](const std::string& peer, SimTime) -> std::optional<control::TargetResult> {
            return control::TargetResult{peer, control::TargetStatus::Cancelled, std::nullopt, false, "the simulation ended",
                                         std::nullopt};
        };
        const ScenarioRun r = world.run(s);
        CHECK(r.status == ScenarioStatus::Failed);
        CHECK(r.steps[0].message.find("which of the 2 writes of that command the ECU applied is not known") != std::string::npos);
        CHECK(r.steps[0].failure.has_value());
        if (r.steps[0].failure && r.steps[0].failure->writes.size() == 2)
        {
            CHECK(!r.steps[0].failure->writes[0].applied.has_value());
            CHECK(!r.steps[0].failure->writes[1].applied.has_value());
        }
    }

    // Impossible count (>= n) -> treated as unknown (nullopt), never trusted.
    {
        World world;
        world.refuse = [](const std::string& peer, SimTime) -> std::optional<control::TargetResult> {
            return control::TargetResult{peer, control::TargetStatus::Cancelled, std::nullopt, false, "the simulation ended", 2U};
        };
        const ScenarioRun r = world.run(s);
        CHECK(r.status == ScenarioStatus::Failed);
        CHECK(r.steps[0].message.find("which of the 2 writes of that command the ECU applied is not known") != std::string::npos);
        CHECK(r.steps[0].failure.has_value());
        if (r.steps[0].failure && r.steps[0].failure->writes.size() == 2)
        {
            CHECK(!r.steps[0].failure->writes[0].applied.has_value());
            CHECK(!r.steps[0].failure->writes[1].applied.has_value());
        }
    }
}
