// SPDX-License-Identifier: MIT
//
// Dither overlays on inputs (inputs: and dither: steps): parsing, overlay arithmetic,
// rounding, first-value waiting, write refusals, errors, skips, and warnings.
#include "scenario_test_support.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::check_text;
using vehicle_sil::config::test::lines;
using namespace vehicle_sil::scenario::test;
using namespace vehicle_sil::scenario::test::scenario_model;

TEST_CASE(scenario_dither_is_read_from_the_inputs_and_from_its_step)
{
    const ScenarioRead r = read_scenario(kDitherHead + "inputs:\n"
                                                       "  Body.ratio: { dither: { noise: { amplitude: 0.05, hold_ms: 10, seed: 7 } } }\n"
                                                       "  Door.level:\n"
                                                       "    dither: { triangle: { amplitude: 2, period_ms: 80 } }\n"
                                                       "steps:\n"
                                                       "  - set: { Body.ratio: 0.5, Door.level: 5 }\n"
                                                       "  - after_ms: 100\n"
                                                       "    dither: { Body.ratio: none, Door.level: { square: { amplitude: 1, frequency_hz: 25, duty: 25 } } }\n",
                                         catalog());
    check_text(lines(r.findings), "");
    if (!r.scenario)
    {
        throw unit::Failure("no scenario");
    }
    const Scenario& s = *r.scenario;
    // The inputs come first among the variables, wherever a step uses them.
    CHECK(s.inputs.size() == 2 && s.variables.size() == 2);
    if (s.inputs.size() != 2 || s.steps.size() != 2 || s.steps[1].overlays.size() != 2)
    {
        throw unit::Failure("the scenario was not read as written");
    }
    CHECK(s.variables[0].text == "Body.ratio" && s.variables[1].text == "Door.level");
    CHECK(s.inputs[0].variable == 0 && s.inputs[0].line == 3 && s.inputs[0].shape != nullptr);
    CHECK(s.inputs[0].text == "Body.ratio noise amplitude 0.05 hold 10 ms seed 7");
    CHECK(s.inputs[1].variable == 1 && s.inputs[1].line == 4); // (the entry's line, not the line of its dither)
    CHECK(s.inputs[1].text == "Door.level triangle amplitude 2 period 80 ms");
    CHECK(s.inputs[1].described.type == "triangle" && s.inputs[1].described.values.size() == 2);
    CHECK(s.steps[1].kind == StepKind::Dither && std::string(step_kind_name(s.steps[1].kind)) == "dither");
    check_text(s.steps[1].text, "dither Body.ratio none; Door.level square amplitude 1 frequency 25 Hz duty 25 %");
    CHECK(s.steps[1].overlays[0].shape == nullptr && s.steps[1].overlays[0].described.type.empty());
    CHECK(s.steps[1].overlays[1].shape != nullptr && s.steps[1].overlays[1].described.type == "square");
    // A dither step takes no time: the next step counts from its time.
    const Scenario timed = read(kHead + "  - at_ms: 50\n    dither: { Body.level: none }\n  - after_ms: 10\n    set: { Body.level: 1 }\n");
    World world;
    check_text(text_of(world.run(timed)), "passed over=70\n"
                                          "3 passed start=50 at=50 end=50\n"
                                          "5 passed start=60 at=60 end=60\n");
    // A number of the shape may be a parameter, as in a wave.
    const Scenario withParam = read(kDitherHead + "params: { swing: 3 }\ninputs:\n  Body.level: { dither: { triangle: { amplitude: \"${swing}\", period_ms: 40 } } }\n"
                                                  "steps:\n  - set: { Body.level: 50 }\n");
    CHECK(withParam.inputs.size() == 1 && withParam.inputs[0].text == "Body.level triangle amplitude 3 period 40 ms");
}

TEST_CASE(scenario_dither_adds_to_whatever_the_scenario_puts_on_the_input)
{
    // A triangle of 2 every 40 ms on Body.level: 0, +2, 0, -2 at the steps of Body. It is on the
    // value of the set, on the ramp (which starts from the 50 the set left, not from a dithered
    // value) and on the ramp's end value; none takes it off with one write of the value alone;
    // a dither put later is at the place of its period that the time says (250 ms: the top).
    const Scenario s = read(kDitherHead + "inputs:\n"
                                          "  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 40 } } }\n"
                                          "steps:\n"
                                          "  - set: { Body.level: 50 }\n"
                                          "  - at_ms: 100\n"
                                          "    ramp: { Body.level: { to: 80, over_ms: 60 } }\n"
                                          "  - at_ms: 200\n"
                                          "    dither: { Body.level: none }\n"
                                          "  - at_ms: 250\n"
                                          "    dither: { Body.level: { triangle: { amplitude: 2, period_ms: 40 } } }\n"
                                          "  - at_ms: 280\n"
                                          "    expect: { Body.level: 80 }\n");
    for (const auto& [name, policy] : policies())
    {
        for (const SimDuration tick : {5ms, 10ms, 30ms})
        {
            World world;
            world.tick = tick;
            world.policy = policy;
            const ScenarioRun run = world.run(s);
            const std::string where = name + ", tick " + std::to_string(tick.count());
            check_text(written_to(world, "Body.level", 280ms),
                       "50@0>0 52@10>10 50@20>20 48@30>30 50@40>40 52@50>50 50@60>60 48@70>70 50@80>80 52@90>90 "
                       "50@100>100 53@110>110 60@120>120 67@130>130 70@140>140 73@150>150 80@160>160 "
                       "82@170>170 80@180>180 78@190>190 80@200>200 "
                       "82@250>250 80@260>260 78@270>270 80@280>280 ",
                       where.c_str());
            check_text(text_of(run).substr(text_of(run).find('\n') + 1), "5 passed start=0 at=0 end=0\n"
                                                                          "6 passed start=100 at=160 end=160\n"
                                                                          "8 passed start=200 at=200 end=200\n"
                                                                          "10 passed start=250 at=250 end=250\n"
                                                                          "12 passed start=280 at=280 end=280\n",
                       where.c_str());
        }
    }
}

TEST_CASE(scenario_dither_writes_once_per_step_of_its_ecu_where_no_step_writes_and_no_motion_runs)
{
    // The values and the times of the writes do not depend on the controller's step or on when
    // the samples arrive, also in a stretch after a step that waits: the dither is a function
    // of the virtual time. Body.level: a ramp that begins and ends between two steps of Body
    // (107 ms to 193 ms). Body.ratio: set once, with a noise. Door.level has no dither.
    const std::string steps = "steps:\n"
                              "  - set: { Body.level: 20, Body.ratio: 0.5, Door.level: 7 }\n"
                              "  - at_ms: 107\n"
                              "    ramp: { Body.level: { to: 60, over_ms: 86 }, Door.level: { to: 9, over_ms: 86 } }\n"
                              "  - wait_until: { Body.body.speed: { ge: 615 } }\n"
                              "    timeout_ms: 2000\n"
                              "  - expect: { Body.level: { ge: 50 } }\n"
                              "    hold_for_ms: 100\n";
    const Scenario s = read(kDitherHead + "inputs:\n"
                                          "  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 40 } } }\n"
                                          "  Body.ratio: { dither: { noise: { amplitude: 0.05, hold_ms: 10, seed: 7 } } }\n" +
                            steps);
    const Scenario plain = read(kDitherHead + steps);
    std::string first;
    std::string firstRatio;
    std::string door;
    for (const auto& [name, policy] : policies())
    {
        for (const SimDuration tick : {5ms, 10ms, 30ms})
        {
            const std::string where = name + ", tick " + std::to_string(tick.count());
            World world;
            world.tick = tick;
            world.policy = policy;
            const ScenarioRun run = world.run(s);
            check_text(scenario_status_name(run.status), "passed", where.c_str());
            // The wait became true at a sample, whose time is the same in every run; the stretch
            // after it is 100 ms of the dither alone.
            const SimDuration waited = *run.steps[2].at - SimTime{};
            check_text(std::to_string(waited.count() / 1000000), "210", where.c_str()); // (the speed follows the level: 620 with the 62 of 210 ms)
            const std::string level = written_to(world, "Body.level", waited + 100ms);
            const std::string ratio = written_to(world, "Body.ratio", waited + 100ms);
            if (first.empty())
            {
                first = level;
                firstRatio = ratio;
            }
            check_text(level, first, where.c_str());
            check_text(ratio, firstRatio, where.c_str());
            // One write per step of the ECU, at the step's own time, but for: the ramp's writes,
            // which keep their own times (107, 117, ...: each is applied by the next step), and
            // its end value at 193 ms, which the step at 200 ms applies before the dither's write
            // of 200 ms.
            check_text(steps_without_one_write(world, "Body.level", 0ms, waited + 100ms, 10ms), "200:2 ", where.c_str());
            check_text(steps_without_one_write(world, "Body.ratio", 0ms, waited + 100ms, 10ms), "", where.c_str());
            // An input without a dither is written as in a scenario without any: the same writes.
            World other;
            other.tick = tick;
            other.policy = policy;
            other.run(plain); // (its wait runs out: without the dither the speed stays below 615)
            check_text(written_to(world, "Door.level", 5s), written_to(other, "Door.level", 5s), where.c_str());
            if (door.empty())
            {
                door = written_to(world, "Door.level", 5s);
            }
            check_text(written_to(world, "Door.level", 5s), door, where.c_str());
            // The ramp writes at the same times with and without the dither.
            const auto times = [](const std::string& writes) {
                std::string out;
                for (std::size_t at = writes.find('@'); at != std::string::npos; at = writes.find('@', at + 1))
                {
                    out += writes.substr(at, writes.find(' ', at) - at) + " ";
                }
                return out;
            };
            const std::string ramp = times(written_to(other, "Body.level", 193ms));
            check_text(ramp, "@0>0 @107>110 @117>120 @127>130 @137>140 @147>150 @157>160 @167>170 @177>180 @187>190 @193>200 ", where.c_str());
            CHECK(times(level).find(" @100>100 " + ramp.substr(ramp.find("@107")) + "@200>200 ") != std::string::npos);
        }
    }
    check_text(first.substr(0, first.find("@200>200")),
               "20@0>0 22@10>10 20@20>20 18@30>30 20@40>40 22@50>50 20@60>60 18@70>70 20@80>80 22@90>90 20@100>100 "
               "19@107>110 24@117>120 31@127>130 35@137>140 37@147>150 43@157>160 49@167>170 53@177>180 56@187>190 59@193>200 60");
    check_text(door, "7@0>0 7@107>110 7@117>120 7@127>130 8@137>140 8@147>150 8@157>160 8@167>170 9@177>180 9@187>190 9@193>200 ");
}

TEST_CASE(scenario_dither_is_added_before_an_integer_is_rounded)
{
    // Body.level goes from 10 to 11 in 100 ms. At 40 ms the ramp is at 10.4, which is written as
    // 10; the triangle of 0.2 is at its top there (a quarter of 160 ms), and 10.6 is written as
    // 11. Added to the rounded 10 it would stay 10.
    const std::string ramp = "steps:\n  - ramp: { Body.level: { from: 10, to: 11, over_ms: 100 } }\n";
    World plain;
    plain.run(read(kDitherHead + ramp));
    check_text(written_to(plain, "Body.level", 100ms), "10@0>0 10@10>10 10@20>20 10@30>30 10@40>40 11@50>50 11@60>60 11@70>70 11@80>80 11@90>90 11@100>100 ");
    World world;
    world.run(read(kDitherHead + "inputs:\n  Body.level: { dither: { triangle: { amplitude: 0.2, period_ms: 160 } } }\n" + ramp));
    check_text(written_to(world, "Body.level", 100ms), "10@0>0 10@10>10 10@20>20 10@30>30 11@40>40 11@50>50 11@60>60 11@70>70 11@80>80 11@90>90 11@100>100 ");
    // A real input gets the sum as it is: the same bits as a wave around the same value from 0.
    World real;
    real.run(read(kDitherHead + "inputs:\n  Body.ratio: { dither: { triangle: { amplitude: 0.07, period_ms: 40, phase_deg: 30 } } }\n"
                                "steps:\n  - set: { Body.ratio: 0.3 }\n  - at_ms: 100\n    expect: { Body.ratio: { ge: 0 } }\n"));
    World wave;
    wave.run(read(kDitherHead + "steps:\n  - wave: { Body.ratio: { triangle: { amplitude: 0.07, period_ms: 40, phase_deg: 30 }, around: 0.3, for_ms: 200 } }\n"));
    check_text(written_to(real, "Body.ratio", 100ms), written_to(wave, "Body.ratio", 100ms));
    CHECK(written_to(real, "Body.ratio", 100ms).find("@100>100") != std::string::npos);
}

TEST_CASE(scenario_dither_waits_for_the_first_value_and_a_dither_step_writes_once)
{
    // A declared dither rides from the first thing the scenario puts on the input: nothing is
    // written before the set at 30 ms.
    {
        World world;
        const ScenarioRun run = world.run(read(kDitherHead + "inputs:\n  Body.level: { dither: { square: { amplitude: 1, period_ms: 20 } } }\n"
                                                             "steps:\n  - at_ms: 30\n    set: { Body.level: 50 }\n"
                                                             "  - at_ms: 60\n    expect: { Body.level: 51 }\n"));
        check_text(written_to(world, "Body.level", 60ms), "49@30>30 51@40>40 49@50>50 51@60>60 ");
        check_text(scenario_status_name(run.status), "passed");
    }
    // A dither step on an input without a value writes nothing and passes at its time, whatever
    // the controller's step is; the dither is there when the set comes. A set and a dither step
    // at one time: both write, each the set's value with the dither that is put at that time
    // (the square is low at 50 ms). none writes the value alone, once.
    const Scenario s = read(kHead + "  - at_ms: 20\n"
                                    "    dither: { Body.level: { square: { amplitude: 1, period_ms: 20 } }, Door.level: none }\n"
                                    "  - at_ms: 30\n"
                                    "    set: { Body.level: 50 }\n"
                                    "  - at_ms: 50\n"
                                    "    set: { Body.level: 70 }\n"
                                    "  - at_ms: 50\n"
                                    "    dither: { Body.level: { square: { amplitude: 5, period_ms: 20 } } }\n"
                                    "  - at_ms: 80\n"
                                    "    dither: { Body.level: none }\n"
                                    "  - at_ms: 120\n"
                                    "    expect: { Body.level: 70 }\n");
    for (const SimDuration tick : {5ms, 10ms, 30ms})
    {
        World world;
        world.tick = tick;
        const ScenarioRun run = world.run(s);
        const std::string where = "tick " + std::to_string(tick.count());
        check_text(text_of(run).substr(text_of(run).find('\n') + 1), "3 passed start=20 at=20 end=20\n"
                                                                      "5 passed start=30 at=30 end=30\n"
                                                                      "7 passed start=50 at=50 end=50\n"
                                                                      "9 passed start=50 at=50 end=50\n"
                                                                      "11 passed start=80 at=80 end=80\n"
                                                                      "13 passed start=120 at=120 end=120\n",
                   where.c_str());
        check_text(written_to(world, "Body.level", 120ms), "49@30>30 51@40>40 65@50>50 65@50>50 75@60>60 65@70>70 70@80>80 ", where.c_str());
        check_text(written_to(world, "Door.level", 120ms), "", where.c_str());
    }
}

TEST_CASE(scenario_dither_write_that_is_refused_says_the_input_only_if_it_is_known_and_its_range_only_if_that_is_the_reason)
{
    const std::string head = kDitherHead + "inputs:\n"
                                           "  Body.level: { dither: { square: { amplitude: 2, period_ms: 100, phase_deg: 180 } } }\n";
    const std::string legalSteps = "steps:\n"
                                   "  - set: { Body.level: 90, Body.ratio: 0.5 }\n"
                                   "  - at_ms: 100\n"
                                   "    expect: { Body.level: 88 }\n";
    const std::string overflowSteps = "steps:\n"
                                      "  - set: { Body.level: 99, Body.ratio: 0.5 }\n"
                                      "  - at_ms: 100\n"
                                      "    expect: { Body.level: 97 }\n";
    const auto failure = [](const ScenarioRun& run) {
        // (Of the step that failed, whichever it is: the first that was not decided.)
        for (const ScenarioStepRun& step : run.steps)
        {
            if (step.status == StepStatus::Failed)
            {
                return step.code + ": " + step.message + "\n";
            }
        }
        return std::string("no step failed\n");
    };
    // 1. A legal write (92 at 50 ms) that reaches the agent, which has no room (Busy):
    //    reports the Busy status/reason, not range (lowering amplitude would not help).
    {
        World world;
        world.refuse = [](const std::string& peer, SimTime at) -> std::optional<control::TargetResult> {
            if (peer == "Body" && at == SimTime{} + 50ms)
            {
                return control::TargetResult{peer, control::TargetStatus::Busy, std::nullopt, false, "the peer has too many commands in flight"};
            }
            return std::nullopt;
        };
        check_text(failure(world.run(read(head + legalSteps))),
                   "scenario-write: the dither of Body.level (line 3) wrote 92 at 50 ms, and participant 'Body' did not take the write: "
                   "the ECU's agent had too many commands waiting (the peer has too many commands in flight)\n");
    }
    // 2. A value within the range that the agent refuses for a reason of its own: status and reason.
    {
        World world;
        world.refuse = [](const std::string& peer, SimTime at) -> std::optional<control::TargetResult> {
            if (peer == "Body" && at == SimTime{} + 10ms)
            {
                return control::TargetResult{peer, control::TargetStatus::Invalid, std::nullopt, false, "level: the simulation has ended"};
            }
            return std::nullopt;
        };
        check_text(failure(world.run(read(head + overflowSteps))),
                   "scenario-write: the dither of Body.level (line 3) wrote 97 at 10 ms, and participant 'Body' did not take the write: "
                   "the ECU's agent refused it (level: the simulation has ended)\n");
    }
    // 3. Known integer declared-range violation (Body.level = 101 at 50 ms) in a 2-write grid
    //    command: stopped BEFORE sending or recording ANY item of that command.
    {
        const Scenario s = read(head + "  Body.ratio: { dither: { square: { amplitude: 0.1, period_ms: 20 } } }\n" + overflowSteps);
        World world;
        TimelineRecord record(s);
        world.record = &record;
        const ScenarioRun run = world.run(s);
        check_text(failure(run),
                   "scenario-write: the dither of Body.level (line 3) at 50 ms: combined value 101 is above its range 0 to 100; "
                   "command not sent (none of the 2 writes in this command was sent)\n");
        // Neither Body.level nor Body.ratio was sent at 50 ms, and neither was recorded at 50 ms.
        CHECK(written_to(world, "Body.level", 60ms).find("@50>") == std::string::npos);
        CHECK(written_to(world, "Body.ratio", 60ms).find("@50>") == std::string::npos);
        for (const auto& sr : record.series())
        {
            for (const auto& pt : sr.written)
            {
                CHECK(pt.at < SimTime{} + 50ms);
            }
        }
    }
    // 4. Two dithered inputs of Body in one command reaching the agent (Real Body.ratio out of
    //    range at 50 ms while Integer Body.level is legal), and the agent points at Body.ratio:
    //    names Body.ratio, its range, the sibling input, and that none of the 2 writes was applied.
    {
        const std::string realHead =
            kDitherHead + "inputs:\n"
                          "  Body.level: { dither: { square: { amplitude: 2, period_ms: 20 } } }\n"
                          "  Body.ratio: { dither: { square: { amplitude: 0.1, period_ms: 100, phase_deg: 180 } } }\n"
                          "steps:\n"
                          "  - set: { Body.level: 50, Body.ratio: 0.95 }\n"
                          "  - at_ms: 100\n"
                          "    expect: { Body.level: 52 }\n";
        World world;
        const ScenarioRun run = world.run(read(realHead));
        check_text(failure(run),
                   "scenario-write: the dither of Body.ratio (line 4) wrote 1.05 at 50 ms, above its range 0 to 1 (ratio: out of "
                   "range): lower its amplitude, or keep the value further from the end of the range; the dither of 1 other "
                   "input of that participant was in the same command; none of the 2 writes of that command was applied\n");
    }
}

TEST_CASE(scenario_dither_errors_say_what_is_wrong_and_what_to_write)
{
    const auto errors = [](const std::string& text) { return lines(read_scenario(kDitherHead + text, catalog()).findings); };
    const std::string steps = "steps:\n  - set: { Body.level: 1 }\n";
    // What a wave has and a dither cannot have.
    check_text(errors("inputs:\n"
                      "  Body.level: { dither: { triangle: { amplitude: 1, period_ms: 100 }, for_ms: 500 } }\n"
                      "  Body.ratio: { dither: { sine: { amplitude: 0.1, period_ms: 100 }, around: 0.5 } }\n"
                      "  Door.level: { dither: { pulse: { value: 1, width_ms: 50 } } }\n"
                      "  Door.ratio: { dither: { square: { low: 0, high: 1, period_ms: 100 } } }\n" +
                      steps),
               "E 3 value: the dither of Body.level has for_ms: a dither has no end, it stays until a dither step changes it; remove "
               "for_ms (dither: { Body.level: none } takes it off)\n"
               "E 4 value: the dither of Body.ratio has around: a dither swings around the value the scenario puts on the input (set, "
               "ramp, wave); remove around\n"
               "E 5 value: pulse cannot be a dither (it has a length): use sine, triangle, sawtooth, square with amplitude or noise, or "
               "write it as a wave step\n"
               "E 6 value: the dither of Door.ratio is a square with low: a dither swings around the value of the input, it has no "
               "values of its own; give the square amplitude instead (square: { amplitude: 1, period_ms: 100 })\n");
    // The variable: a number, an input, one the configuration has.
    check_text(errors("inputs:\n"
                      "  Body.lamp: { dither: { square: { period_ms: 100 } } }\n"
                      "  Body.mode: { dither: { triangle: { amplitude: 1, period_ms: 100 } } }\n"
                      "  Body.gain: { dither: { triangle: { amplitude: 1, period_ms: 100 } } }\n"
                      "  Body.pulse: { dither: { triangle: { amplitude: 1, period_ms: 100 } } }\n"
                      "  Body.levle: { dither: { triangle: { amplitude: 1, period_ms: 100 } } }\n" +
                      steps),
               "E 3 scenario-value: Body.lamp is a bool: a dither needs a number (an integer or a real input); remove it\n"
               "E 4 scenario-value: Body.mode is an enum: a dither needs a number (an integer or a real input); remove it\n"
               "E 5 scenario-not-writable: Body.gain is a parameter: it can be written only before the first step, that is with set in "
               "a step at 0 (at_ms: 0, or the first steps without a time), not with a dither\n"
               "E 6 scenario-not-writable: Body.pulse is an output of its ECU: it can be read (expect, wait_until), not written; write "
               "one of the ECU's inputs instead\n"
               "E 7 scenario-variable: 'Body.levle': participant 'Body' has no variable 'levle': did you mean 'Body.level'? "
               "(vehicle_sil_launch check --json lists the variables)\n");
    // The form of inputs, and of an entry (which has a dither; any other key is unknown).
    check_text(errors("inputs: [Body.level]\n" + steps),
               "E 2 value: inputs must be a mapping of inputs to what is on top of them ({ Body.level: { dither: { triangle: { "
               "amplitude: 1, period_ms: 100 } } } }), not a list\n");
    check_text(errors("inputs:\n"
                      "  Body.level: { dither: { triangle: { amplitude: 1, period_ms: 100 } }, clip: true }\n"
                      "  Body.ratio: { undersampled: ok }\n"
                      "  Door.level: { dither: none }\n"
                      "  Door.ratio: { dither: { triangle: { amplitude: 0.1, period_ms: 100 } }, undersampled: yes }\n"
                      "  Door.level: { dither: { noise: { amplitude: 1, hold_ms: 10, seed: 1 } } }\n" +
                      steps),
               "E 3 unknown-key: inputs: Body.level: unknown key 'clip': remove it, or use one of the keys here (dither, undersampled)\n"
               "E 4 missing-key: inputs: Body.ratio has no dither: say what is on top of the input (dither: { triangle: { amplitude: "
               "1, period_ms: 100 } }), or remove the entry\n"
               "E 5 value: the dither of Door.level in inputs is none: an input without a dither needs no entry; remove it\n"
               "E 6 value: undersampled must be ok (run the input's dither as it is, also where it changes faster than its ECU steps), "
               "not 'yes': write undersampled: ok, or remove it\n"
               // (Door.ratio's dither is read, and nothing puts a value on Door.ratio.)
               "W 6 scenario-dither-unused: the dither of Door.ratio is never written: no step that runs puts a value on Door.ratio "
               "(set, ramp or wave), and a dither is added to what the steps put; add a set of Door.ratio, or remove the entry\n"
               "E 7 yaml-duplicate-key: inputs.Door.level: duplicate key 'Door.level' (first at line 5, column 3)\n");
    // The step: none or a shape, one shape, the shape's own keys.
    check_text(errors("steps:\n"
                      "  - dither: { Body.level: off }\n"
                      "  - dither: { Body.level: false, Body.ratio: \"none\" }\n" // (none in quotes is none: JSON has no other way)
                      "  - dither: Body.level\n"
                      "  - dither: { Body.level: { } }\n"
                      "  - dither: { Body.level: { sine: { amplitude: 1, period_ms: 100 }, noise: { amplitude: 1, hold_ms: 10, seed: 1 } } }\n"
                      "  - dither: { Body.level: { triangle: { amplitude: 1 } } }\n"
                      "  - dither: { Body.level: { triangle: { amplitude: 1, period_ms: 100, duty: 10 } } }\n"
                      "  - dither: { Body.level: { wobble: { amplitude: 1 } } }\n"
                      "  - dither: { Body.level: none }\n"
                      "    hold_for_ms: 10\n"),
               "E 3 value: the dither of Body.level must be none (which takes the dither off) or a shape ({ triangle: { amplitude: 1, "
               "period_ms: 100 } }), not 'off': write none, or a shape\n"
               "E 4 value: the dither of Body.level must be none (which takes the dither off) or a shape ({ triangle: { amplitude: 1, "
               "period_ms: 100 } }), not 'false': write none, or a shape\n"
               "E 5 value: dither must be a mapping of inputs to a shape or none ({ Body.level: { triangle: { amplitude: 1, period_ms: "
               "100 } } }, or { Body.level: none } to take a dither off), not 'Body.level'\n"
               "E 6 value: the dither of Body.level names no shape: give it one of sine, triangle, sawtooth, square, noise\n"
               "E 7 value: the dither of Body.level has sine, noise: an input has one dither; keep one of them\n"
               "E 8 missing-key: the triangle dither of Body.level needs period_ms or frequency_hz: how long one period is, or how many "
               "there are in a second\n"
               "E 9 unknown-key: the triangle dither of Body.level: unknown key 'duty': remove it, or use one of the keys here "
               "(amplitude, period_ms, frequency_hz, phase_deg)\n"
               "E 10 unknown-key: dither of Body.level: unknown key 'wobble': remove it, or use one of the keys here (sine, triangle, "
               "sawtooth, square, noise)\n"
               "E 12 value: hold_for_ms goes with expect, not with dither: remove it\n");
    // A parameter cannot stand for none or for the shape.
    check_text(errors("params: { what: none }\nsteps:\n  - dither: { Body.level: \"${what}\" }\n"),
               "E 4 value: the dither of Body.level is the parameter what: a parameter cannot stand for none or for a shape; write none "
               "or the shape here (its numbers can be parameters)\n");
}

TEST_CASE(scenario_dither_of_a_variable_the_configuration_does_not_have_is_skipped)
{
    // A dither step that uses an absent variable is skipped whole, as a set is; a declared
    // dither of one is left out, and a note says so. The other inputs keep theirs.
    ScenarioContext context;
    context.variant = "small";
    const ScenarioRead r = read_scenario(kDitherHead + "inputs:\n"
                                                       "  Body.boost: { dither: { triangle: { amplitude: 1, period_ms: 40 } } }\n"
                                                       "  Body.level: { dither: { square: { amplitude: 1, period_ms: 20 } } }\n"
                                                       "steps:\n"
                                                       "  - set: { Body.level: 5 }\n"
                                                       "  - at_ms: 20\n"
                                                       "    dither: { Body.boost: none, Body.level: none }\n"
                                                       "  - at_ms: 40\n"
                                                       "    expect: { Body.level: 6 }\n",
                                         catalog_without_boost(), context);
    check_text(lines(r.findings),
               "N 3 scenario-input-skipped: the dither of Body.boost is not used: Body.boost is absent: participant 'Body' does not "
               "have it in the variant small (absent: true in its variables); the steps that write Body.boost are skipped too\n"
               "W 7 scenario-mixed-absent: the step is skipped (dither Body.boost; Body.level none): Body.boost is absent: participant "
               "'Body' does not have it in the variant small (absent: true in its variables); the other steps run, also those that "
               "would need what this one does\n");
    if (!r.scenario)
    {
        throw unit::Failure("no scenario");
    }
    CHECK(r.scenario->inputs.size() == 1 && r.skipped == 1);
    World world;
    const ScenarioRun run = world.run(*r.scenario);
    check_text(text_of(run), "passed over=50\n"
                             "6 passed start=0 at=0 end=0\n"
                             "7 skipped start=20 at=- end=20 scenario-skipped: Body.boost is absent: participant 'Body' does not have it in "
                             "the variant small (absent: true in its variables)\n"
                             "9 passed start=40 at=40 end=40\n");
    // The skipped step took nothing off: the dither goes on.
    check_text(written_to(world, "Body.level", 40ms), "6@0>0 4@10>10 6@20>20 4@30>30 6@40>40 ");
}

TEST_CASE(scenario_dither_that_can_leave_the_range_or_is_never_written_gets_a_warning)
{
    const auto findings = [](const std::string& text, const ScenarioCatalog& c = catalog()) {
        return lines(read_scenario(kDitherHead + text, c).findings);
    };
    const auto estimate = [](const std::string& variable) {
        return ". This is an estimate from the text (the dither that is on when the step comes, not the times): if it is right, the run "
               "fails at the write that is outside. Lower the amplitude, keep the values of " + variable +
               " further from the ends of its range, or take the dither off before them (dither: { " + variable + ": none })\n";
    };
    // The values the text puts on the input while the dither is on it, with the dither's
    // amplitude on both sides: a set's value, the ends of a ramp, where a wave around a value
    // goes. One finding per dither. A value that is only known in the run is not looked at.
    check_text(findings("inputs:\n"
                        "  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                        "  Body.ratio: { dither: { noise: { amplitude: 0.1, hold_ms: 10, seed: 1, distribution: gaussian } } }\n"
                        "  Door.level: { dither: { square: { amplitude: 3, period_ms: 80 } } }\n"
                        "steps:\n"
                        "  - set: { Body.level: 50, Body.ratio: 0.8, Door.level: 50 }\n"
                        "  - ramp: { Body.level: { to: 99, over_ms: 100 } }\n"
                        "  - wave: { Door.level: { sine: { amplitude: 5, period_ms: 80 }, around: 7, for_ms: 80 } }\n"
                        "  - dither: { Door.level: { triangle: { amplitude: 1, period_ms: 80 } } }\n"),
               "W 3 scenario-dither-range: the dither of Body.level may take it out of its range (from 0 to 100): on the 99 of line 8, "
               "the values written go from 97 to 101" + estimate("Body.level") +
               "W 4 scenario-dither-range: the dither of Body.ratio may take it out of its range (from 0 to 1): on the 0.8 of line 7, "
               "the values written go about from 0.5 to 1.1 (three times the amplitude of a gaussian noise, which is its standard "
               "deviation)" + estimate("Body.ratio") +
               "W 5 scenario-dither-range: the dither of Door.level may take it out of its range (from 0 to 100): on the 2 of line 9, "
               "the values written go from -1 to 5" + estimate("Door.level"));
    // Which dither is on which value, by the order of the steps: a dither that was taken off is
    // not on the value that comes after, and one that a step puts is on the value the input was
    // left at, not on those before. Nothing here leaves the range, and nothing is said.
    check_text(findings("inputs:\n"
                        "  Body.level: { dither: { triangle: { amplitude: 5, period_ms: 80 } } }\n"
                        "steps:\n"
                        "  - set: { Body.level: 50 }\n"
                        "  - at_ms: 200\n"
                        "    dither: { Body.level: none }\n"
                        "  - at_ms: 300\n"
                        "    set: { Body.level: 100 }\n"
                        "  - at_ms: 400\n"
                        "    set: { Body.level: 60 }\n"
                        "  - at_ms: 400\n"
                        "    dither: { Body.level: { triangle: { amplitude: 3, period_ms: 80 } } }\n"),
               "");
    // A dither that a step puts while the input stands near an end; and every value a dither may
    // leave the range on is in its one finding (the first with its numbers, the others counted).
    check_text(findings("inputs:\n"
                        "  Body.ratio: { dither: { triangle: { amplitude: 0.1, period_ms: 80 } } }\n"
                        "steps:\n"
                        "  - set: { Body.level: 98, Body.ratio: 0.95 }\n"
                        "  - dither: { Body.level: { triangle: { amplitude: 5, period_ms: 80 } } }\n"
                        "  - ramp: { Body.ratio: { from: 0.05, to: 0.5, over_ms: 100 } }\n"
                        "  - set: { Body.ratio: 1 }\n"),
               "W 3 scenario-dither-range: the dither of Body.ratio may take it out of its range (from 0 to 1): on the 0.95 of line 5, "
               "the values written go from 0.85 to 1.05; so on 2 other values (lines 7, 8)" + estimate("Body.ratio") +
               "W 6 scenario-dither-range: the dither of Body.level may take it out of its range (from 0 to 100): on the 98 of line 5, "
               "the values written go from 93 to 103" + estimate("Body.level"));
    // An integer is rounded as the run rounds it. 100 with a dither of 0.4 is written as 100:
    // nothing about the range, and the finding about the amplitude does not say "0.5 or more",
    // which would leave the range there. With 0.5 it is written as 101, and that is said.
    check_text(findings("inputs:\n  Body.level: { dither: { triangle: { amplitude: 0.4, period_ms: 80 } } }\n"
                        "steps:\n  - set: { Body.level: 100 }\n"),
               "W 3 scenario-wave-undersampled: the triangle dither of Body.level has an amplitude of 0.4, but Body.level is an integer: "
               "on a whole value every sum is rounded back to that value, so the ECU sees no dither there (only where a ramp or a wave "
               "is between two whole values). An amplitude of 0.5 or more would show, but on the 100 of line 5 it would leave the range "
               "(from 0 to 100): keep that value further from the end of the range first, or remove the dither; to run it as it is "
               "without this message, add undersampled: ok to the input's entry in inputs\n");
    check_text(findings("inputs:\n  Body.level: { dither: { triangle: { amplitude: 0.5, period_ms: 80 } } }\n"
                        "steps:\n  - set: { Body.level: 100 }\n"),
               "W 3 scenario-dither-range: the dither of Body.level may take it out of its range (from 0 to 100): on the 100 of line 5, "
               "the values written go from 100 to 101" + estimate("Body.level"));
    // What stays a false alarm (and fails check --strict): the estimate puts the ends of the
    // dither on the ends of a wave under it, whenever they are. Here the triangle is at its
    // bottom when the sine is at its top: no write is above 0.98, and the run passes.
    const std::string opposite = "inputs:\n  Body.ratio: { dither: { triangle: { amplitude: 0.02, period_ms: 80, phase_deg: 180 } } }\n"
                                 "steps:\n  - wave: { Body.ratio: { sine: { amplitude: 0.03, period_ms: 80 }, around: 0.96, for_ms: 80 } }\n"
                                 "  - expect: { Body.ratio: { ge: 0.9 } }\n";
    check_text(findings(opposite),
               "W 3 scenario-dither-range: the dither of Body.ratio may take it out of its range (from 0 to 1): on the 0.99 of line 5, "
               "the values written go from 0.97 to 1.01" + estimate("Body.ratio"));
    World passes;
    check_text(scenario_status_name(passes.run(read(kDitherHead + opposite)).status), "passed");
    // Within the range: nothing. The run refuses what is outside all the same (another test).
    check_text(findings("inputs:\n  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                        "steps:\n  - set: { Body.level: 98 }\n  - ramp: { Body.level: { to: 2, over_ms: 100 } }\n"),
               "");
    // A declared dither of an input that no step puts a value on is never written. A dither step
    // is no value, and a step that this configuration skips does not count.
    ScenarioContext context;
    context.variant = "small";
    check_text(lines(read_scenario(kDitherHead + "inputs:\n"
                                                 "  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                                                 "  Door.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                                                 "steps:\n"
                                                 "  - set: { Body.boost: 1, Door.level: 5 }\n"
                                                 "  - dither: { Body.level: none }\n"
                                                 "  - expect: { Body.level: 0 }\n",
                                   catalog_without_boost(), context)
                         .findings),
               "W 3 scenario-dither-unused: the dither of Body.level is never written: no step that runs puts a value on Body.level "
               "(set, ramp or wave), and a dither is added to what the steps put; add a set of Body.level, or remove the entry\n"
               "W 4 scenario-dither-unused: the dither of Door.level is never written: no step that runs puts a value on Door.level "
               "(set, ramp or wave), and a dither is added to what the steps put; add a set of Door.level, or remove the entry\n"
               "W 6 scenario-mixed-absent: the step is skipped (set Body.boost; Door.level = 5): Body.boost is absent: participant "
               "'Body' does not have it in the variant small (absent: true in its variables); the other steps run, also those that "
               "would need what this one does\n");
    // What the ECU's step makes of a dither is said as for a wave, and how to run it as it is
    // says where to write that: the input's entry, or the step. An integer rounds a dither of
    // less than a half away on a whole value.
    check_text(findings("inputs:\n"
                        "  Body.ratio: { dither: { sine: { amplitude: 0.1, period_ms: 15 } } }\n"
                        "  Body.level: { dither: { triangle: { amplitude: 0.2, period_ms: 80 } } }\n"
                        "steps:\n"
                        "  - set: { Body.ratio: 0.5, Body.level: 50 }\n"
                        "  - dither: { Body.ratio: { noise: { amplitude: 0.1, hold_ms: 5, seed: 1 } } }\n"),
               "W 3 scenario-wave-undersampled: the sine dither of Body.ratio has a period of 15 ms, but participant 'Body' takes its "
               "inputs once per step of 10 ms: with fewer than two values per period the ECU sees a slower shape or a constant, not this "
               "one. Make the period 80 ms or more (8 values per period); to run it as it is without this message, add undersampled: ok "
               "to the input's entry in inputs\n"
               "W 4 scenario-wave-undersampled: the triangle dither of Body.level has an amplitude of 0.2, but Body.level is an integer: "
               "on a whole value every sum is rounded back to that value, so the ECU sees no dither there (only where a ramp or a wave "
               "is between two whole values). Make the amplitude 0.5 or more; to run it as it is without this message, add "
               "undersampled: ok to the input's entry in inputs\n"
               "W 7 scenario-wave-undersampled: the noise dither of Body.ratio changes every 5 ms, faster than the step of participant "
               "'Body' (10 ms): the ECU gets only the value at the time of each of its steps; the values between are never applied. Make "
               "hold_ms 10 or more; to run it as it is without this message, add undersampled: ok to the step\n");
    check_text(findings("inputs:\n"
                        "  Body.ratio: { dither: { sine: { amplitude: 0.1, period_ms: 15 } }, undersampled: ok }\n"
                        "  Body.level: { dither: { triangle: { amplitude: 0.2, period_ms: 80 } }, undersampled: ok }\n"
                        "steps:\n"
                        "  - set: { Body.ratio: 0.5, Body.level: 50 }\n"
                        "  - dither: { Body.ratio: { noise: { amplitude: 0.1, hold_ms: 5, seed: 1 } } }\n"
                        "    undersampled: ok\n"),
               "");
}

TEST_CASE(scenario_with_a_dither_lists_what_its_text_puts_on_the_inputs)
{
    const auto listed = [](const Scenario& s) {
        std::string out;
        for (const ScenarioLineText& line : s.lines)
        {
            out += line.variable + " " + line.kind + " step " + (line.step ? std::to_string(*line.step) : "-") + " " +
                   (line.from_ms ? std::to_string(*line.from_ms) : "?") + "-" + (line.to_ms ? std::to_string(*line.to_ms) : "?") + " " +
                   line_time_source_name(line.time_source) + " line " + std::to_string(line.line) +
                   (line.after_wait > 0 ? " after " + std::to_string(line.after_wait) : "") + (line.shape ? " [" + line.shape->type + "]" : "") +
                   ": " + line.text + "\n";
        }
        return out;
    };
    // The declared dithers first (no step; they begin with the first write of their input, which
    // the text does not say), then what each step that runs puts on an input that has a dither
    // at some time, in the order of the file. A time after a step that waits is not known before
    // the run. Door.lamp has no dither: its set is not in the list.
    ScenarioContext context;
    context.variant = "small";
    const ScenarioRead r = read_scenario(kDitherHead + "inputs:\n"
                                                       "  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                                                       "  Body.boost: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                                                       "steps:\n"
                                                       "  - set: { Body.level: 50, Door.lamp: true }\n"
                                                       "  - at_ms: 100\n"
                                                       "    ramp: { Body.level: { to: 80, over_ms: 60 } }\n"
                                                       "  - set: { Body.boost: 1 }\n"
                                                       "  - wait_until: { Body.level: { ge: 0 } }\n"
                                                       "    timeout_ms: 100\n"
                                                       "  - dither: { Body.level: none }\n"
                                                       "  - after_ms: 10\n"
                                                       "    wave: { Body.level: { pulse: { value: 10, width_ms: 20 } } }\n",
                                         catalog_without_boost(), context);
    if (!r.scenario)
    {
        throw unit::Failure("the scenario has errors:\n" + lines(r.findings));
    }
    CHECK(r.scenario->has_dither);
    // (The texts are those of a timeline file's lines: with the variable.)
    check_text(listed(*r.scenario), "Body.level dither step - ?-? first_write line 3 [triangle]: Body.level triangle amplitude 2 period 80 ms\n"
                                    "Body.level set step 1 0-0 text line 6: Body.level = 50\n"
                                    "Body.level ramp step 2 100-160 text line 7 [ramp]: Body.level to 80 over 60 ms\n"
                                    "Body.level dither step 5 ?-? after_wait line 12 after 10: Body.level none\n"
                                    "Body.level wave step 6 ?-? after_wait line 13 after 10 [pulse]: Body.level pulse 10 width 20 ms\n");
    // The run's result has the same, and what "inputs" declares (of the variables there are).
    const ScenarioRun before = scenario_not_run(*r.scenario);
    CHECK(before.has_dither && before.lines.size() == 5 && before.inputs.size() == 1);
    CHECK(before.inputs[0].variable == "Body.level" && before.inputs[0].line == 3 &&
          before.inputs[0].text == "Body.level triangle amplitude 2 period 80 ms" && before.inputs[0].shape.has_value());
    // A scenario without a dither has no list: its outputs are as they were. A dither step alone is one.
    const Scenario plain = read(kHead + "  - set: { Body.level: 50 }\n");
    CHECK(!plain.has_dither && plain.lines.empty() && !scenario_not_run(plain).has_dither);
    const Scenario stepOnly = read(kHead + "  - dither: { Body.level: none }\n");
    CHECK(stepOnly.has_dither && stepOnly.lines.size() == 1 && stepOnly.inputs.empty());
}

TEST_CASE(scenario_dither_writes_of_no_step_do_not_decide_a_step)
{
    // One step moves two inputs: Body.level for 20 ms, Door.level for 200 ms. From 30 ms the
    // dither alone writes Body.level, while the step is still under way: those writes are no
    // step's, and the step passes when its own last write is applied, at 200 ms.
    const Scenario s = read(kDitherHead + "inputs:\n"
                                          "  Body.level: { dither: { square: { amplitude: 1, period_ms: 20 } } }\n"
                                          "steps:\n"
                                          "  - ramp: { Body.level: { from: 10, to: 50, over_ms: 20 }, Door.level: { from: 20, to: 40, over_ms: 200 } }\n");
    for (const SimDuration tick : {10ms, 30ms})
    {
        World world;
        world.tick = tick;
        const ScenarioRun run = world.run(s);
        check_text(text_of(run), "passed over=210\n5 passed start=0 at=200 end=200\n", ("tick " + std::to_string(tick.count())).c_str());
        check_text(written_to(world, "Body.level", 60ms), "11@0>0 29@10>10 51@20>20 49@30>30 51@40>40 49@50>50 51@60>60 ");
    }
}

TEST_CASE(scenario_dither_range_warning_matches_inherited_around_and_lag_end_value)
{
    // Plan D: check_dithers() is warning-only (scenario-dither-range, estimate from text), emits
    // at most one range warning per dither, and does not simulate lag/motion end values in Reader.
    // Lag settle: false (ends ~87.8, inside 0..100 with amp 2) warns from text on to=100 yet
    // passes at runtime; settle: true (ends at 100 -> 102) fails at runtime before sending 102.
    {
        const ScenarioRead rFalse = read_scenario(
            kDitherHead + "inputs:\n  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 80 } } }\n"
                          "steps:\n  - wave: { Body.level: { lag: { from: 10, to: 100, tau_ms: 20 }, for_ms: 40 } }\n",
            catalog());
        CHECK(rFalse.scenario.has_value());
        CHECK_EQ(rFalse.findings.size(), std::size_t{1});
        CHECK(rFalse.findings[0].severity == Severity::Warning && rFalse.findings[0].code == "scenario-dither-range");
        CHECK(rFalse.findings[0].message.find("This is an estimate from the text") != std::string::npos);
        World wFalse;
        CHECK(wFalse.run(*rFalse.scenario).status == ScenarioStatus::Passed);

        const ScenarioRead rTrue = read_scenario(
            kDitherHead + "inputs:\n  Body.level: { dither: { triangle: { amplitude: 2, period_ms: 80, phase_deg: 90 } } }\n"
                          "steps:\n  - wave: { Body.level: { lag: { from: 10, to: 100, tau_ms: 20, settle: true }, for_ms: 80 } }\n",
            catalog());
        CHECK(rTrue.scenario.has_value());
        CHECK_EQ(rTrue.findings.size(), std::size_t{1});
        CHECK(rTrue.findings[0].severity == Severity::Warning && rTrue.findings[0].code == "scenario-dither-range");
        World wTrue;
        const ScenarioRun runTrue = wTrue.run(*rTrue.scenario);
        CHECK(runTrue.status == ScenarioStatus::Failed);
        CHECK(runTrue.steps[0].code == "scenario-write");
        CHECK(runTrue.steps[0].message.find("command not sent") != std::string::npos);
        CHECK(written_to(wTrue, "Body.level", 100ms).find("@80>") == std::string::npos);
    }
    // Integer waveform int32_t dither risk is warning-only (scenario-dither-range, stating it is
    // an estimate) and deduplicated to one warning per dither even when declared range is also hit.
    {
        ScenarioCatalog cat = catalog();
        control::VariableInfo wide;
        wide.name = "wide";
        wide.type = control::ValueType::Integer;
        wide.causality = control::Causality::Input;
        wide.min = 0.0;
        cat[0].variables.push_back(wide);

        const ScenarioRead r = read_scenario(
            kDitherHead + "inputs:\n  Body.wide: { dither: { square: { amplitude: 1, period_ms: 80 } } }\n"
                          "steps:\n  - set: { Body.wide: 0 }\n"
                          "  - set: { Body.wide: 2147483647 }\n"
                          "  - set: { Body.wide: 9007199254740993 }\n",
            cat);
        CHECK(r.scenario.has_value());
        std::size_t rangeWarnings = 0;
        for (const Finding& f : r.findings)
        {
            CHECK(f.severity != Severity::Error);
            if (f.code == "scenario-dither-range")
            {
                ++rangeWarnings;
                CHECK(f.message.find("This is an estimate from the text") != std::string::npos);
                CHECK(f.message.find("-2147483648 to 2147483647") != std::string::npos);
            }
        }
        CHECK_EQ(rangeWarnings, std::size_t{1});
    }
}
