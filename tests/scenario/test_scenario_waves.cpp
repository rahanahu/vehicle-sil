// SPDX-License-Identifier: MIT
//
// Waveforms (wave), pulses, points, CSV points files, wave diagnostics/warnings,
// skipped waves, and motion base continuity.
#include "scenario_test_support.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <map>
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
using vehicle_sil::config::test::lines;
using namespace vehicle_sil::scenario::test;
using namespace vehicle_sil::scenario::test::scenario_model;

TEST_CASE(scenario_wave_is_read_with_its_shape_and_how_long_it_lasts)
{
    const Scenario s = read(
        kHead + "  - wave: { Body.ratio: { sine: { amplitude: 0.2, period_ms: 200 }, around: 0.5, for_ms: 1000 } }\n"
                "  - wave: { Body.level: { triangle: { amplitude: 5, frequency_hz: 2.5, phase_deg: 90 }, around: 50, for_ms: 300 },\n"
                "            Door.level: { sawtooth: { amplitude: 5, period_ms: 100, falling: true }, around: 50, for_ms: 250 } }\n"
                "  - wave: { Body.level: { square: { low: 10, high: 20, period_ms: 100, duty: 30 }, for_ms: 200 } }\n"
                "  - wave: { Body.level: { square: { amplitude: 3, period_ms: 100 }, around: 9, for_ms: 200 }, Door.lamp: { square: { period_ms: 40 }, for_ms: 80 } }\n"
                "  - wave: { Door.lamp: { pulse: { width_ms: 30 } }, Body.level: { pulse: { value: 7, width_ms: 50 } } }\n"
                "  - wave: { Body.ratio: { noise: { amplitude: 0.1, hold_ms: 20, seed: 7 }, around: 0.5, for_ms: 100 } }\n"
                "  - wave: { Body.ratio: { noise: { amplitude: 0.1, hold_ms: 20, seed: 7, distribution: gaussian }, for_ms: 100 } }\n"
                "  - wave: { Body.ratio: { chirp: { amplitude: 0.1, from_hz: 1, to_hz: 5, sweep: log }, around: 0.5, for_ms: 2000 } }\n"
                "  - wave: { Body.level: { lag: { from: 0, to: 80, tau_ms: 200, settle: true }, for_ms: 1000 } }\n"
                "  - wave: { Door.lamp: { chatter: { to: true, bounces: 3, interval_ms: 10 } }, Body.level: { chatter: { from: 0, to: 1, interval_ms: 20, seed: 4 }, for_ms: 100 } }\n"
                "  - wave: { Body.level: { points: [[0, 0], [100, 50], [400, 20]] }, Door.mode: { points: [[0, auto], [50, off], [80, 1]] },\n"
                "            Door.lamp: { points: [[10, true], [30, false]], interpolate: hold } }\n"
                "  - after_ms: 5\n"
                "    expect: { Body.level: 20 }\n");
    std::string texts;
    for (const auto& step : s.steps)
    {
        texts += std::to_string(step.line) + ": " + step.text + "\n";
    }
    check_text(texts,
               "3: wave Body.ratio sine amplitude 0.2 period 200 ms around 0.5 for 1000 ms\n"
               "4: wave Body.level triangle amplitude 5 frequency 2.5 Hz phase 90 deg around 50 for 300 ms; Door.level sawtooth "
               "amplitude 5 period 100 ms falling around 50 for 250 ms\n"
               "6: wave Body.level square low 10 high 20 period 100 ms duty 30 % for 200 ms\n"
               "7: wave Body.level square amplitude 3 period 100 ms around 9 for 200 ms; Door.lamp square period 40 ms for 80 ms\n"
               "8: wave Door.lamp pulse true width 30 ms; Body.level pulse 7 width 50 ms\n"
               "9: wave Body.ratio noise amplitude 0.1 hold 20 ms seed 7 around 0.5 for 100 ms\n"
               "10: wave Body.ratio noise amplitude 0.1 hold 20 ms seed 7 gaussian for 100 ms\n"
               "11: wave Body.ratio chirp amplitude 0.1 from 1 Hz to 5 Hz log around 0.5 for 2000 ms\n"
               "12: wave Body.level lag from 0 to 80 tau 200 ms settle for 1000 ms\n"
               "13: wave Door.lamp chatter to true 3 bounces interval 10 ms; Body.level chatter from 0 to 1 interval 20 ms seed 4 for 100 ms\n"
               "14: wave Body.level points (3, linear) over 400 ms; Door.mode points (3, hold) over 80 ms; Door.lamp points (2, hold) "
               "over 30 ms\n"
               "16: expect Body.level eq 20\n");
    CHECK(s.steps[0].kind == StepKind::Wave);
    CHECK(std::string(step_kind_name(StepKind::Wave)) == "wave");
    // Each step lasts as long as its longest wave: the last expect is 5 ms after the points end.
    World world;
    const ScenarioRun run = world.run(s, 10s);
    CHECK(run.status == ScenarioStatus::Passed);
    check_text(starts_of(run), "3:0 4:1000 6:1300 7:1500 8:1700 9:1750 10:1850 11:1950 12:3950 13:4950 14:5050 16:5455 ");
}

TEST_CASE(scenario_wave_writes_its_shape_in_the_steps_of_its_ecu_and_returns_to_the_middle)
{
    // A triangle of 80 ms around 10 for 100 ms (not a whole number of periods): a value per step
    // of Body from the time alone, rounded for the integer, and at the end the middle again.
    // Door's bool is high for a quarter of each 40 ms and low at the end.
    const Scenario s = read(kHead + "  - at_ms: 100\n"
                                    "    wave: { Body.level: { triangle: { amplitude: 4, period_ms: 80 }, around: 10, for_ms: 100 },\n"
                                    "            Door.lamp: { square: { period_ms: 40, duty: 25 }, for_ms: 80 } }\n"
                                    "  - expect: { Body.level: 10, Door.lamp: false }\n");
    World world;
    const ScenarioRun run = world.run(s);
    check_text(text_of(run), "passed over=210\n"
                             "3 passed start=100 at=200 end=200\n"
                             "6 passed start=200 at=200 end=200\n");
    check_text(applied(world, "Body.level"), "10@100 12@110 14@120 12@130 10@140 8@150 6@160 8@170 10@180 12@190 10@200 ");
    check_text(applied(world, "Door.lamp"), "true@100 false@110 false@120 false@130 true@140 false@150 false@160 false@170 false@180 ");
}

TEST_CASE(scenario_wave_without_around_swings_around_the_value_the_variable_has)
{
    // After a ramp to 80: around 80, and 80 again at the end. Then around what the wave left.
    const Scenario s = read(kHead + "  - set: { Body.level: 20 }\n"
                                    "  - ramp: { Body.level: { to: 80, over_ms: 20 } }\n"
                                    "  - wave: { Body.level: { sawtooth: { amplitude: 10, period_ms: 40 }, for_ms: 60 } }\n"
                                    "  - wave: { Body.level: { square: { amplitude: 5, period_ms: 20 }, for_ms: 30 } }\n");
    World world;
    const ScenarioRun run = world.run(s);
    check_text(text_of(run), "passed over=120\n"
                             "3 passed start=0 at=0 end=0\n"
                             "4 passed start=0 at=20 end=20\n"
                             "5 passed start=20 at=80 end=80\n"
                             "6 passed start=80 at=110 end=110\n");
    check_text(applied(world, "Body.level"), "20@0 20@0 50@10 80@20 "
                                             "70@20 75@30 80@40 85@50 70@60 75@70 80@80 "
                                             "85@80 75@90 85@100 80@110 ");
    // Without a value to swing around, the wave says so, and what to write.
    World empty;
    check_text(text_of(empty.run(read(kHead + "  - wave: { Body.level: { sine: { amplitude: 4, period_ms: 80 }, for_ms: 20 } }\n"))),
               "failed over=0\n"
               "3 failed start=0 at=0 end=20 scenario-write: the wave of Body.level has no value to start from: no sample of its "
               "ECU has arrived before 0 ms and the scenario has not written it; give the wave around: <value>\n");
    // A pulse returns to the value the variable has: without one, it says how to give it one.
    World bare;
    check_text(text_of(bare.run(read(kHead + "  - wave: { Body.level: { pulse: { value: 9, width_ms: 20 } } }\n"))),
               "failed over=0\n"
               "3 failed start=0 at=0 end=20 scenario-write: the wave of Body.level has no value to start from: no sample of its "
               "ECU has arrived before 0 ms and the scenario has not written it; set the variable in a step before the pulse (set: { "
               "Body.level: <value> })\n");
    // A shape that has its values itself needs none.
    World own;
    CHECK(own.run(read(kHead + "  - wave: { Body.level: { square: { low: 1, high: 2, period_ms: 20 }, for_ms: 20 }, Door.lamp: { pulse: { width_ms: 10 } },\n"
                               "            Door.level: { points: [[0, 3], [20, 5]] }, Body.lamp: { chatter: { to: true, bounces: 1, interval_ms: 10 } } }\n"))
              .status == ScenarioStatus::Passed);
    check_text(applied(own, "Body.level"), "2@0 1@10 1@20 ");
    check_text(applied(own, "Door.lamp"), "true@0 false@10 ");
    check_text(applied(own, "Door.level"), "3@0 4@10 5@20 ");
    check_text(applied(own, "Body.lamp"), "true@0 false@10 true@20 ");
}

TEST_CASE(scenario_ramp_and_wave_start_from_what_the_scenario_wrote_whatever_the_samples_since_say)
{
    // The ECU writes 60 to its own input at 30 ms, and its samples say so. The ramp without from
    // still starts from the 20 the scenario wrote, and the wave without around swings around the
    // 80 the ramp left.
    const Scenario s = read(kHead + "  - set: { Body.level: 20 }\n"
                                    "  - at_ms: 50\n"
                                    "    ramp: { Body.level: { to: 80, over_ms: 20 } }\n"
                                    "  - at_ms: 100\n"
                                    "    wave: { Body.level: { square: { amplitude: 5, period_ms: 20 }, for_ms: 20 } }\n");
    World world;
    world.ecus[0].own_level = std::pair{at(30ms), std::int64_t{60}};
    World later;
    later.ecus[0].own_level = std::pair{at(80ms), std::int64_t{60}};
    for (World* w : {&world, &later})
    {
        CHECK(w->run(s).status == ScenarioStatus::Passed);
        check_text(applied(*w, "Body.level"), "20@0 20@50 50@60 80@70 85@100 75@110 80@120 ");
    }
    // Before the scenario has written the variable, the sample is all there is: from the ECU's 60.
    World first;
    first.ecus[0].own_level = std::pair{at(30ms), std::int64_t{60}};
    CHECK(first.run(read(kHead + "  - at_ms: 50\n"
                                 "    ramp: { Body.level: { to: 80, over_ms: 20 } }\n"))
              .status == ScenarioStatus::Passed);
    check_text(applied(first, "Body.level"), "60@50 70@60 80@70 ");
}

TEST_CASE(scenario_wave_shapes_that_go_somewhere_stay_there)
{
    // A lag stays where it has come to (or at `to` with settle), a chatter at `to`, points at the
    // last of them; a pulse returns. (The third step lasts 30 ms, as its longest wave.)
    const Scenario s = read(kHead + "  - wave: { Body.level: { lag: { from: 0, to: 100, tau_ms: 20 }, for_ms: 40 },\n"
                                    "            Door.level: { lag: { from: 0, to: 100, tau_ms: 20, settle: true }, for_ms: 40 } }\n"
                                    "  - wave: { Body.level: { chatter: { to: 50, bounces: 2, interval_ms: 10 } } }\n"
                                    "  - wave: { Body.level: { pulse: { value: 9, width_ms: 20 } }, Door.mode: { points: [[0, on], [20, auto], [30, off]] } }\n"
                                    "  - wave: { Body.level: { points: [[20, 60], [40, 0]], interpolate: hold } }\n"
                                    "  - wave: { Body.level: { points: [[20, 60], [40, 10]] } }\n");
    World world;
    const ScenarioRun run = world.run(s);
    CHECK(run.status == ScenarioStatus::Passed);
    // 100 (1 - e^-0.5) = 39.3, (1 - e^-1) = 63.2, (1 - e^-1.5) = 77.7, (1 - e^-2) = 86.5.
    check_text(applied(world, "Body.level"), "0@0 39@10 63@20 78@30 86@40 "
                                             "50@40 86@50 50@60 86@70 50@80 "
                                             "9@80 9@90 50@100 "
                                             "50@110 50@120 60@130 60@140 0@150 "
                                             "0@150 30@160 60@170 35@180 10@190 ");
    check_text(applied(world, "Door.level"), "0@0 39@10 63@20 78@30 100@40 ");
    check_text(applied(world, "Door.mode"), "1@80 1@90 2@100 0@110 ");
}

TEST_CASE(scenario_wave_gives_the_same_value_at_the_same_time_whatever_the_steps_are)
{
    // The same noise and the same chatter to an ECU that steps every 10 ms and to the same ECU
    // stepping every 4 ms, with a controller of 10 ms and of 20 ms: at the times both step (every
    // 20 ms), the same values.
    const std::string text = kHead + "  - wave: { Body.ratio: { noise: { amplitude: 0.4, hold_ms: 20, seed: 11 }, around: 0.5, for_ms: 200 },\n"
                                     "            Body.level: { chatter: { from: 0, to: 9, interval_ms: 20, seed: 3 }, for_ms: 200 } }\n";
    const auto at_shared_times = [](const World& world, const std::string& variable) {
        std::string out;
        for (const std::string& entry : world.log)
        {
            const std::int64_t when = std::stoll(entry.substr(entry.rfind(' ') + 1));
            if (entry.rfind(variable + "=", 0) == 0 && when % 20 == 0)
            {
                out += entry.substr(entry.find('=') + 1) + "\n";
            }
        }
        return out;
    };
    std::string first;
    std::string firstLevel;
    for (const SimDuration step : {SimDuration{10ms}, SimDuration{4ms}})
    {
        for (const SimDuration tick : {SimDuration{10ms}, SimDuration{20ms}})
        {
            const Scenario s = read(text, catalog(step, 10ms));
            World world;
            world.tick = tick;
            world.ecus[0].step = step;
            CHECK(world.run(s).status == ScenarioStatus::Passed);
            const std::string ratio = at_shared_times(world, "Body.ratio");
            const std::string level = at_shared_times(world, "Body.level");
            // A value per stretch of hold_ms: 10 of them, and the middle at the end.
            CHECK_EQ(std::count(ratio.begin(), ratio.end(), '\n'), std::ptrdiff_t{11});
            CHECK(first.empty() || (first == ratio && firstLevel == level));
            first = ratio;
            firstLevel = level;
        }
    }
    // The values are those of the seed and of the variable's name, on every platform (whole
    // numbers alone make them): the first of them, and the middle at the end.
    check_text(first.substr(0, first.find('\n') + 1), "0.4353229041685524 for 0 applied at 0\n");
    CHECK(first.find("0.5 for 200 applied at 200\n") != std::string::npos);
    // Another seed gives other values. So does the same seed for another variable: two inputs
    // with one seed do not move together.
    const Scenario other = read(kHead + "  - wave: { Body.ratio: { noise: { amplitude: 0.4, hold_ms: 20, seed: 12 }, around: 0.5, for_ms: 200 },\n"
                                        "            Door.ratio: { noise: { amplitude: 0.4, hold_ms: 20, seed: 11 }, around: 0.5, for_ms: 200 },\n"
                                        "            Door.level: { chatter: { from: 0, to: 9, interval_ms: 20, seed: 3 }, for_ms: 200 } }\n");
    World world;
    CHECK(world.run(other).status == ScenarioStatus::Passed);
    CHECK(at_shared_times(world, "Body.ratio") != first);
    CHECK(at_shared_times(world, "Door.ratio") != first);
    CHECK(at_shared_times(world, "Door.ratio") != at_shared_times(world, "Body.ratio"));
    CHECK(at_shared_times(world, "Door.level") != firstLevel);
}

TEST_CASE(scenario_wave_rounds_a_half_for_an_integer_the_same_way_whatever_the_last_bits_are)
{
    // A sine of amplitude 1 and 120 ms is a half at 10 ms and at 50 ms, but for the last bits of
    // the sine: an integer gets 1 there (halves go away from zero), not 0 on one platform and 1
    // on another.
    World world;
    CHECK(world.run(read(kHead + "  - set: { Body.level: 0 }\n"
                                 "  - wave: { Body.level: { sine: { amplitude: 1, period_ms: 120 }, for_ms: 60 } }\n"))
              .status == ScenarioStatus::Passed);
    check_text(applied(world, "Body.level"), "0@0 0@0 1@10 1@20 1@30 1@40 1@50 0@60 ");
}

TEST_CASE(scenario_pulse_shorter_than_a_step_is_seen_if_a_step_of_the_ecu_is_in_it)
{
    // Body steps at 0, 10, 20, ... ms. A pulse of 5 ms from 107 ms: its value is applied in the
    // step at 110 ms and what follows it in the one at 120 ms, so the ECU has it for one step.
    // From 201 ms: both are applied in the step at 210 ms, where the later one wins. From 305 ms,
    // ending at a step: the same.
    const Scenario s = read(kHead + "  - set: { Body.level: 20 }\n"
                                    "  - at_ms: 107\n    wave: { Body.level: { pulse: { value: 50, width_ms: 5 } } }\n    undersampled: ok\n"
                                    "  - at_ms: 201\n    wave: { Body.level: { pulse: { value: 60, width_ms: 5 } } }\n    undersampled: ok\n"
                                    "  - at_ms: 305\n    wave: { Body.level: { pulse: { value: 70, width_ms: 5 } } }\n    undersampled: ok\n");
    World world;
    CHECK(world.run(s).status == ScenarioStatus::Passed);
    check_text(applied(world, "Body.level"), "20@0 50@110 20@120 60@210 20@210 70@310 20@310 ");
    // The check says which it is, where the time of the step is known before the run.
    check_text(wave_findings("  - set: { Body.level: 20 }\n"
                             "  - at_ms: 107\n    wave: { Body.level: { pulse: { value: 50, width_ms: 5 } } }\n"
                             "  - at_ms: 201\n    wave: { Body.level: { pulse: { value: 60, width_ms: 5 } } }\n"
                             "  - at_ms: 305\n    wave: { Body.level: { pulse: { value: 70, width_ms: 5 } } }\n"
                             "  - wait_until: { Body.level: 20 }\n    timeout_ms: 100\n"
                             "  - wave: { Body.level: { pulse: { value: 70, width_ms: 5 } } }\n"),
               "W 5 scenario-wave-undersampled: the pulse of Body.level is 5 ms wide, shorter than the step of participant 'Body' (10 ms): "
               "this step begins at 107 ms, so the ECU has the pulse's value for one whole step of 10 ms (the one at 110 ms), not for 5 "
               "ms. Make width_ms 10 or more; to run it as it is without this message, add undersampled: ok to the step\n"
               "W 7 scenario-wave-undersampled: the pulse of Body.level is 5 ms wide, shorter than the step of participant 'Body' (10 ms): "
               "this step begins at 201 ms, and none of the ECU's steps is from then until the pulse ends (206 ms), so the ECU never gets "
               "the pulse's value. Make width_ms 10 or more; to run it as it is without this message, add undersampled: ok to the step\n"
               "W 9 scenario-wave-undersampled: the pulse of Body.level is 5 ms wide, shorter than the step of participant 'Body' (10 ms): "
               "this step begins at 305 ms, and none of the ECU's steps is from then until the pulse ends (310 ms), so the ECU never gets "
               "the pulse's value. Make width_ms 10 or more; to run it as it is without this message, add undersampled: ok to the step\n"
               "W 12 scenario-wave-undersampled: the pulse of Body.level is 5 ms wide, shorter than the step of participant 'Body' (10 "
               "ms): the ECU has the pulse's value for one whole step if one of its steps is from the pulse's beginning until its end, "
               "and never otherwise; when this step begins is not known before the run. Make width_ms 10 or more; to run it as it is "
               "without this message, add undersampled: ok to the step\n");
}

TEST_CASE(scenario_points_that_are_kept_may_jump_and_a_point_the_ecu_never_gets_is_said)
{
    // interpolate: hold is how a value jumps: points 1 ms apart say nothing, as long as each is
    // written once (Body steps every 10 ms; the wave writes at 0, 10, 20, ... ms of the step).
    check_text(wave_findings("  - wave: { Body.level: { points: [[0, 0], [20, 5], [21, 60], [40, 0]], interpolate: hold } }\n"), "");
    World world;
    CHECK(world.run(read(kHead + "  - wave: { Body.level: { points: [[0, 0], [20, 60], [40, 0]], interpolate: hold } }\n")).status ==
          ScenarioStatus::Passed);
    check_text(applied(world, "Body.level"), "0@0 0@10 60@20 60@30 0@40 ");
    // A point that no write carries; a point before the end whose one write may meet the end's
    // in one step of the ECU: at a time that is known it does (101 ms) or does not (100 ms), and
    // after a wait that is not known.
    check_text(wave_findings("  - wave: { Body.level: { points: [[0, 0], [21, 5], [25, 6], [40, 0]], interpolate: hold } }\n"
                             "  - at_ms: 100\n    wave: { Body.level: { points: [[0, 0], [12, 5], [25, 6]], interpolate: hold } }\n"
                             "  - at_ms: 201\n    wave: { Body.level: { points: [[0, 0], [12, 5], [25, 6]], interpolate: hold } }\n"
                             "  - wait_until: { Body.level: 6 }\n    timeout_ms: 100\n"
                             "  - wave: { Body.level: { points: [[0, 0], [12, 5], [25, 6]], interpolate: hold } }\n"),
               "W 3 scenario-wave-undersampled: the points of Body.level keep point 2 from 21 ms to 25 ms, and participant 'Body' takes "
               "its inputs once per step of 10 ms: the wave writes a value every 10 ms from the step's beginning, and none of those "
               "times is in that span, so the value of point 2 is never applied. Put the points at multiples of 10 ms; to run it as it "
               "is without this message, add undersampled: ok to the step\n"
               "W 7 scenario-wave-undersampled: the points of Body.level keep point 2 from 12 ms to 25 ms, where they end, and participant "
               "'Body' takes its inputs once per step of 10 ms: this step begins at 201 ms, and none of the ECU's steps is from 221 ms "
               "(when the value of point 2 is written) until the points end (226 ms), so that value is never applied. Put the points at "
               "multiples of 10 ms; to run it as it is without this message, add undersampled: ok to the step\n"
               "W 10 scenario-wave-undersampled: the points of Body.level keep point 2 from 12 ms to 25 ms, where they end, and "
               "participant 'Body' takes its inputs once per step of 10 ms: the value of point 2 is applied only if one of the ECU's "
               "steps is from 20 ms to 25 ms after this step begins, and when it begins is not known before the run. Put the points at "
               "multiples of 10 ms; to run it as it is without this message, add undersampled: ok to the step\n");
    // The span of a point ends where the next begins: a write at that time carries the next.
    check_text(wave_findings("  - wave: { Body.level: { points: [[0, 0], [15, 5], [20, 6], [40, 0]], interpolate: hold } }\n"),
               "W 3 scenario-wave-undersampled: the points of Body.level keep point 2 from 15 ms to 20 ms, and participant 'Body' takes "
               "its inputs once per step of 10 ms: the wave writes a value every 10 ms from the step's beginning, and none of those "
               "times is in that span, so the value of point 2 is never applied. Put the points at multiples of 10 ms; to run it as it "
               "is without this message, add undersampled: ok to the step\n");
    // What the check says of 201 ms is what happens: 5 and 6 are both applied at 230 ms.
    World late;
    CHECK(late.run(read(kHead + "  - at_ms: 201\n    wave: { Body.level: { points: [[0, 0], [12, 5], [25, 6]], interpolate: hold } }\n"
                                "    undersampled: ok\n"))
              .status == ScenarioStatus::Passed);
    check_text(applied(late, "Body.level"), "0@210 0@220 5@230 6@230 ");
}

TEST_CASE(scenario_wave_takes_parameters_where_a_number_stands)
{
    ScenarioContext context;
    context.params = {param("amp", "3", ParamSource::CommandLine), param("period", "80", ParamSource::CommandLine),
                      param("top", "9", ParamSource::CommandLine)};
    const ScenarioRead r = read_scenario(
        kHead + "  - wave: { Body.level: { triangle: { amplitude: \"${amp}\", period_ms: \"${period}\" }, around: 20, for_ms: \"${period}\" } }\n"
                "  - wave: { Body.level: { points: [[0, 1], [20, \"${top}\"]] } }\n",
        catalog(), context);
    check_text(lines(r.findings), "");
    check_text(r.scenario->steps[0].text + "\n" + r.scenario->steps[1].text + "\n",
               "wave Body.level triangle amplitude 3 period 80 ms around 20 for 80 ms\n"
               "wave Body.level points (2, linear) over 20 ms\n");
    World world;
    CHECK(world.run(*r.scenario).status == ScenarioStatus::Passed);
    // (21.5 and 18.5 are rounded away from zero, as a ramp's values are.)
    check_text(applied(world, "Body.level"), "20@0 22@10 23@20 22@30 20@40 19@50 17@60 19@70 20@80 1@80 5@90 9@100 ");
    // A parameter that does not fit says where it comes from.
    context.params[0] = param("amp", "big", ParamSource::CommandLine);
    check_text(lines(read_scenario(kHead + "  - wave: { Body.level: { sine: { amplitude: \"${amp}\", period_ms: 80 }, for_ms: 80 } }\n",
                                   catalog(), context)
                         .findings),
               "E 3 value: amplitude of the sine of Body.level must be a number (how far the value goes above and below the middle), "
               "not 'big' (the parameter amp, from --param)\n");
}

TEST_CASE(scenario_wave_errors_say_what_is_wrong_and_what_to_write)
{
    // The form.
    check_text(wave_findings("  - wave: 5\n"),
               "E 3 value: wave must be a mapping of variables to a shape and how long it lasts ({ Body.level: { sine: { amplitude: 1, "
               "period_ms: 100 }, for_ms: 1000 } }), not '5'\n");
    check_text(wave_findings("  - wave: { Body.level: { for_ms: 100 } }\n"
                             "  - wave: { Body.level: { sine: { amplitude: 1, period_ms: 100 }, square: { period_ms: 100 }, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { sinus: { amplitude: 1, period_ms: 100 }, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { sine: { amplitude: 1, period_ms: 100 } } }\n"
                             "  - wave: { Body.level: { sine: 5, for_ms: 100 } }\n"),
               "E 3 value: wave of Body.level names no shape: give it one of sine, triangle, sawtooth, square, pulse, noise, chirp, lag, "
               "chatter, points\n"
               "E 4 value: wave of Body.level has sine, square: a variable takes one shape in a step; make a step of each\n"
               "E 5 unknown-key: wave of Body.level: unknown key 'sinus': did you mean 'sine'? (the keys here: sine, triangle, sawtooth, "
               "square, pulse, noise, chirp, lag, chatter, points, around, for_ms, interpolate)\n"
               "E 5 value: wave of Body.level names no shape: give it one of sine, triangle, sawtooth, square, pulse, noise, chirp, lag, "
               "chatter, points\n"
               "E 6 missing-key: wave of Body.level needs for_ms: how long the sine lasts, in milliseconds of virtual time\n"
               "E 7 value: the sine of Body.level must be a mapping of its values ({ amplitude: 1, period_ms: 100 }), not '5'\n");
    // What cannot run: a period or a width of 0, no seed, times that do not go up.
    check_text(wave_findings("  - wave: { Body.level: { sine: { amplitude: 1, period_ms: 0 }, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { sine: { amplitude: 1, frequency_hz: -2 }, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { sine: { amplitude: 1, frequency_hz: 5, period_ms: 200 }, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { sine: { amplitude: -1 }, for_ms: 0 } }\n"
                             "  - wave: { Body.level: { pulse: { value: 1, width_ms: 0 } } }\n"
                             "  - wave: { Body.ratio: { noise: { amplitude: 0.1, hold_ms: 10 }, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { points: [[0, 1], [50, 2], [50, 3], [40, 4]] } }\n"
                             "  - wave: { Body.level: { points: [[0, 1]] } }\n"
                             "  - wave: { Body.level: { points: [[0, 1, 2], 5] } }\n"
                             "  - wave: { Body.level: { square: { low: 1, high: 2, period_ms: 100, duty: 101 }, for_ms: 100 } }\n"),
               "E 3 value: period_ms is 0, but it must be from 1 to 1000000000000 (milliseconds of virtual time of one period)\n"
               "E 4 value: frequency_hz of the sine of Body.level is -2, but it must be from 1e-09 to 1e+09 (periods per second of virtual "
               "time)\n"
               "E 5 value: the sine of Body.level has period_ms and frequency_hz: give one of them (frequency_hz: 50 is period_ms: 20)\n"
               "E 6 value: amplitude of the sine of Body.level is -1, but it must be from 0 (how far the value goes above and below the "
               "middle)\n"
               "E 6 missing-key: the sine of Body.level needs period_ms or frequency_hz: how long one period is, or how many there are in "
               "a second\n"
               "E 6 value: for_ms is 0, but it must be from 1 to 1000000000000 (milliseconds of virtual time the wave takes)\n"
               "E 7 value: width_ms is 0, but it must be from 1 to 1000000000000 (milliseconds of virtual time the pulse lasts)\n"
               "E 8 missing-key: the noise of Body.ratio needs seed: a whole number that picks the values; the same seed gives the same "
               "values in every run, so that a failure can be run again\n"
               "E 9 value: the times of the points of Body.level must go up: point 3 is at 50 ms, not after point 2 (50 ms); for a "
               "value that jumps, write interpolate: hold beside the points (each value is then kept until the next point)\n"
               "E 9 value: the times of the points of Body.level must go up: point 4 is at 40 ms, not after point 3 (50 ms)\n"
               "E 10 value: the points of Body.level end at 0 ms: a wave takes time; give a later point, or use set for a value at one "
               "time\n"
               "E 11 value: point 1 of the points of Body.level must be [<milliseconds since the step began>, <value>], not a list\n"
               "E 11 value: point 2 of the points of Body.level must be [<milliseconds since the step began>, <value>], not '5'\n"
               "E 12 value: duty of the square of Body.level is 101, but it must be from 0 to 100 (the percent of each period for which it "
               "is high)\n");
    // A shape that does not fit the variable's type.
    check_text(wave_findings("  - wave: { Door.lamp: { sine: { amplitude: 1, period_ms: 100 }, for_ms: 100 } }\n"
                             "  - wave: { Door.mode: { square: { period_ms: 100 }, for_ms: 100 } }\n"
                             "  - wave: { Door.lamp: { square: { low: 0, high: 1, period_ms: 100 }, for_ms: 100 } }\n"
                             "  - wave: { Door.lamp: { points: [[0, true], [50, false]], interpolate: linear } }\n"
                             "  - wave: { Door.mode: { points: [[0, auto], [50, open]] } }\n"
                             "  - wave: { Door.lamp: { chatter: { to: 1, bounces: 2, interval_ms: 10 } } }\n"
                             "  - wave: { Body.level_changed_at_ms: { pulse: { value: 1, width_ms: 20 } } }\n"
                             "  - wave: { Body.gain: { pulse: { value: 1, width_ms: 20 } } }\n"),
               "E 3 scenario-value: sine needs a number, and Door.lamp is a bool: for a bool use square, pulse, chatter or points\n"
               "E 4 scenario-value: square needs a number, and Door.mode is an enum: for an enum use points, or set\n"
               "E 5 value: low does not go with the square of Door.lamp: the square of a bool is false and true; remove it\n"
               "E 5 value: high does not go with the square of Door.lamp: the square of a bool is false and true; remove it\n"
               "E 6 scenario-value: interpolate: linear needs a number, and Door.lamp is a bool: write interpolate: hold (each value is "
               "kept until the next point), or leave it out\n"
               "E 7 scenario-value: the value of point 2 of the points of Door.mode (enum) must be one of its items, by name or by value, "
               "not 'open': the items are off (0), on (1), auto (2)\n"
               "E 8 scenario-value: to of the chatter of Door.lamp (bool) must be true or false, not '1'\n"
               "E 9 scenario-not-writable: Body.level_changed_at_ms is an output of its ECU: it can be read (expect, wait_until), not "
               "written; write one of the ECU's inputs instead\n"
               "E 10 scenario-not-writable: Body.gain is a parameter: it can be written only before the first step, that is with set in a "
               "step at 0 (at_ms: 0, or the first steps without a time), not with wave\n");
    // Outside the range: Real preserves around ± amplitude pre-check; Integer rejects explicit
    // out-of-range literals at read time and checks derived around ± amplitude values before send.
    check_text(wave_findings("  - wave: { Body.ratio: { sine: { amplitude: 0.2, period_ms: 100 }, around: 0.9, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { square: { low: -1, high: 101, period_ms: 100 }, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { sine: { amplitude: 5, period_ms: 100 }, around: 120, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { points: [[0, 0], [100, 500]] } }\n"
                             "  - wave: { Body.level: { lag: { to: 101, tau_ms: 100 }, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { noise: { amplitude: 50, hold_ms: 10, seed: 1, distribution: gaussian }, around: 50, for_ms: 100 } }\n"),
               "E 3 scenario-value: the sine of Body.ratio goes from 0.7 to 1.1 (around 0.9, amplitude 0.2), outside its range (from 0 "
               "to 1): lower the amplitude, or move around\n"
               "E 4 scenario-value: low of the square of Body.level is -1, outside its range (from 0 to 100)\n"
               "E 4 scenario-value: high of the square of Body.level is 101, outside its range (from 0 to 100)\n"
               "E 5 scenario-value: around of the sine of Body.level is 120, outside its range (from 0 to 100)\n"
               "E 6 scenario-value: the value of point 2 of the points of Body.level is 500, outside its range (from 0 to 100)\n"
               "E 7 scenario-value: to of the lag of Body.level is 101, outside its range (from 0 to 100)\n");
    // Derived integer around ± amplitude: valid phase control (around=100, phase=270 -> 99..100)
    // passes cleanly; exceeding declared range (around=98, amp=5 -> 101 at 10 ms) fails before send.
    {
        const ScenarioRead okRead = read_scenario(
            kHead + "  - wave: { Body.level: { square: { amplitude: 1, period_ms: 80, phase_deg: 270 }, around: 100, for_ms: 10 } }\n",
            catalog());
        CHECK(okRead.scenario.has_value() && okRead.findings.empty());
        World okWorld;
        const ScenarioRun okRun = okWorld.run(*okRead.scenario);
        CHECK(okRun.status == ScenarioStatus::Passed);
        check_text(written_to(okWorld, "Body.level", 20ms), "99@0>0 100@10>10 ");

        const ScenarioRead badRead = read_scenario(
            kHead + "  - wave: { Body.level: { sine: { amplitude: 5, period_ms: 100 }, around: 98, for_ms: 100 } }\n",
            catalog());
        CHECK(badRead.scenario.has_value() && badRead.findings.empty());
        World badWorld;
        const ScenarioRun badRun = badWorld.run(*badRead.scenario);
        CHECK(badRun.status == ScenarioStatus::Failed);
        CHECK(badRun.steps[0].code == "scenario-write");
        CHECK(badRun.steps[0].at == std::optional<SimTime>(SimTime{} + 10ms));
        CHECK(badRun.steps[0].message.find("101") != std::string::npos);
        CHECK(badRun.steps[0].message.find("command not sent") != std::string::npos);
        check_text(written_to(badWorld, "Body.level", 100ms), "98@0>0 ");
    }
    // A chirp may begin or end at 0 Hz on a linear sweep, not on a log one, and it has to move.
    check_text(wave_findings("  - wave: { Body.ratio: { chirp: { amplitude: 0.1, from_hz: 0, to_hz: 5 }, around: 0.5, for_ms: 1000 } }\n"
                             "  - wave: { Body.ratio: { chirp: { amplitude: 0.1, from_hz: 0, to_hz: 5, sweep: log }, around: 0.5, for_ms: 1000 } }\n"
                             "  - wave: { Body.ratio: { chirp: { amplitude: 0.1, from_hz: 5, to_hz: 0, sweep: log }, around: 0.5, for_ms: 1000 } }\n"
                             "  - wave: { Body.ratio: { chirp: { amplitude: 0.1, from_hz: 0, to_hz: 0 }, around: 0.5, for_ms: 1000 } }\n"
                             "  - wave: { Body.ratio: { chirp: { amplitude: 0.1, from_hz: -1, to_hz: 5 }, around: 0.5, for_ms: 1000 } }\n"),
               "E 4 value: from_hz of the chirp of Body.ratio is 0, but a log sweep changes the frequency by the same factor every "
               "second, which neither begins nor ends at 0 Hz: give a frequency above 0, or write sweep: linear\n"
               "E 5 value: to_hz of the chirp of Body.ratio is 0, but a log sweep changes the frequency by the same factor every "
               "second, which neither begins nor ends at 0 Hz: give a frequency above 0, or write sweep: linear\n"
               "E 6 value: the chirp of Body.ratio goes from 0 Hz to 0 Hz, which does not move: give from_hz or to_hz a frequency above "
               "0\n"
               "E 7 value: from_hz of the chirp of Body.ratio is -1, but it must be from 0 to 1e+09 (the frequency at the beginning)\n");
    // Keys that do not go together.
    check_text(wave_findings("  - wave: { Body.level: { pulse: { value: 1, width_ms: 20 }, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { points: [[0, 1], [20, 2]], for_ms: 100, around: 5 } }\n"
                             "  - wave: { Body.level: { square: { low: 1, high: 2, amplitude: 1, period_ms: 100 }, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { square: { low: 1, high: 2, period_ms: 100 }, around: 5, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { lag: { to: 1, tau_ms: 100 }, around: 5, for_ms: 100, interpolate: hold } }\n"
                             "  - wave: { Body.level: { chatter: { to: 1, bounces: 2, interval_ms: 10 }, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { chatter: { to: 1, interval_ms: 10 } } }\n"
                             "  - set: { Body.level: 1 }\n"
                             "    undersampled: ok\n"
                             "  - wave: { Body.level: { pulse: { value: 1, width_ms: 20 } } }\n"
                             "    undersampled: yes\n"
                             "  - wave: { Body.level: { pulse: { value: 1, width_ms: 20 }, around: 5 } }\n"),
               "E 3 value: for_ms does not go with pulse: a pulse lasts its width_ms; remove it\n"
               "E 4 value: for_ms does not go with points: the points end at the last of them; remove it\n"
               "E 4 value: around does not go with the points of Body.level: the points are the values themselves (for where it begins, "
               "start with a point at 0: [0, <value>]); remove it\n"
               "E 5 value: the square of Body.level has amplitude and low: give low and high (its two values), or amplitude (so far above "
               "and below the middle)\n"
               "E 6 value: around does not go with the square of Body.level: low and high are the values themselves; remove it\n"
               "E 7 value: interpolate goes with points, not with lag: remove it\n"
               "E 7 value: around does not go with the lag of Body.level: the value it starts from is its from (lag: { from: <value>, ... "
               "}); remove it\n"
               "E 8 value: the chatter of Body.level has bounces and for_ms: give one of them (bounces: how often it falls back; for_ms: "
               "how long it bounces)\n"
               "E 9 missing-key: the chatter of Body.level needs bounces (how often it falls back before it rests) or for_ms (how long it "
               "bounces)\n"
               "E 11 value: undersampled goes with wave and dither, not with set: remove it\n"
               "E 13 value: undersampled must be ok (run the step's waves as they are, also where they change faster than their ECU "
               "steps), not 'yes': write undersampled: ok, or remove it\n"
               "E 14 value: around does not go with the pulse of Body.level: a pulse returns to the value the variable has when the "
               "pulse begins (for another value after it, write a set in the next step); remove it\n");
    // A wave ends where it says: the step after it may not be earlier.
    check_text(wave_findings("  - wave: { Body.level: { pulse: { value: 1, width_ms: 100 } } }\n  - at_ms: 99\n    expect: { Body.level: 5 }\n"),
               "E 4 scenario-time: at_ms is 99, before the end of the step before it (100 ms): the steps run in the order of the file, "
               "and time does not go back; reorder the steps or raise at_ms\n");
}

TEST_CASE(scenario_wave_that_its_ecu_cannot_see_gets_a_warning_that_says_what_the_ecu_sees)
{
    // Body steps every 10 ms. A period under two steps; a smooth shape with few steps a period.
    check_text(wave_findings("  - wave: { Body.ratio: { sine: { amplitude: 0.1, period_ms: 5 }, around: 0.5, for_ms: 100 } }\n"
                             "  - wave: { Body.ratio: { triangle: { amplitude: 0.1, frequency_hz: 40 }, around: 0.5, for_ms: 100 } }\n"
                             "  - wave: { Body.ratio: { sine: { amplitude: 0.1, period_ms: 80 }, around: 0.5, for_ms: 100 } }\n"),
               "W 3 scenario-wave-undersampled: the sine of Body.ratio has a period of 5 ms, but participant 'Body' takes its inputs once "
               "per step of 10 ms: with fewer than two values per period the ECU sees a slower shape or a constant, not this one. Make "
               "the period 80 ms or more (8 values per period); to run it as it is without this message, add undersampled: ok to the "
               "step\n"
               "N 4 scenario-wave-coarse: the triangle of Body.ratio has a period of 25 ms, and participant 'Body' takes its inputs once "
               "per step of 10 ms: the ECU sees 2.5 values per period, so it can miss the highest and the lowest. A period of 80 ms or "
               "more gives it 8; to run it as it is without this message, add undersampled: ok to the step\n");
    // A period of two steps: a sine and a triangle that begin at their middle are there at every
    // step of the ECU, which so sees a constant. Begun elsewhere they are two values (a note), and
    // a sawtooth is two values wherever it begins. When the scenario's step begins does not matter.
    check_text(wave_findings("  - wave: { Body.ratio: { sine: { amplitude: 0.1, period_ms: 20 }, around: 0.5, for_ms: 100 } }\n"
                             "  - at_ms: 203\n"
                             "    wave: { Body.ratio: { triangle: { amplitude: 0.1, frequency_hz: 50, phase_deg: 180 }, around: 0.5, for_ms: 100 } }\n"
                             "  - wave: { Body.ratio: { sine: { amplitude: 0.1, period_ms: 20, phase_deg: 90 }, around: 0.5, for_ms: 100 } }\n"
                             "  - wave: { Body.ratio: { sawtooth: { amplitude: 0.1, period_ms: 20 }, around: 0.5, for_ms: 100 } }\n"),
               "W 3 scenario-wave-undersampled: the sine of Body.ratio has a period of 20 ms, and participant 'Body' takes its inputs "
               "once per step of 10 ms: at each of those times the sine is at its middle, so the ECU sees a constant, not the sine. Make "
               "the period 80 ms or more (8 values per period); to run it as it is without this message, add undersampled: ok to the "
               "step\n"
               "W 5 scenario-wave-undersampled: the triangle of Body.ratio has a period of 20 ms, and participant 'Body' takes its inputs "
               "once per step of 10 ms: at each of those times the triangle is at its middle, so the ECU sees a constant, not the "
               "triangle. Make the period 80 ms or more (8 values per period); to run it as it is without this message, add "
               "undersampled: ok to the step\n"
               "N 6 scenario-wave-coarse: the sine of Body.ratio has a period of 20 ms, and participant 'Body' takes its inputs once per "
               "step of 10 ms: the ECU sees 2 values per period, so it can miss the highest and the lowest. A period of 80 ms or more "
               "gives it 8; to run it as it is without this message, add undersampled: ok to the step\n"
               "N 7 scenario-wave-coarse: the sawtooth of Body.ratio has a period of 20 ms, and participant 'Body' takes its inputs once "
               "per step of 10 ms: the ECU sees 2 values per period, so it can miss the highest and the lowest. A period of 80 ms or "
               "more gives it 8; to run it as it is without this message, add undersampled: ok to the step\n");
    // What the check says is what is written: the middle at every step of the ECU.
    {
        World constant;
        CHECK(constant.run(read(kHead + "  - at_ms: 203\n"
                                        "    wave: { Body.level: { sine: { amplitude: 9, period_ms: 20 }, around: 50, for_ms: 40 } }\n"
                                        "    undersampled: ok\n"))
                  .status == ScenarioStatus::Passed);
        check_text(applied(constant, "Body.level"), "50@210 50@220 50@230 50@240 50@250 ");
    }
    // A square whose high time is not a number of steps: the duty the ECU sees.
    check_text(wave_findings("  - wave: { Door.lamp: { square: { period_ms: 30, duty: 25 }, for_ms: 300 } }\n"
                             "  - wave: { Door.lamp: { square: { period_ms: 25 }, for_ms: 300 } }\n"
                             "  - wave: { Door.lamp: { square: { period_ms: 40, duty: 10 }, for_ms: 300 } }\n"
                             "  - wave: { Door.lamp: { square: { period_ms: 40, duty: 25 }, for_ms: 300 },\n"
                             "            Body.lamp: { square: { period_ms: 40, duty: 0 }, for_ms: 300 }, Body.level: { square: { low: 0, high: 1, period_ms: 20, duty: 100 }, for_ms: 300 } }\n"
                             // Begun 5 ms into its period, the 15 ms that are high hold one step of the ECU, not two.
                             "  - wave: { Door.lamp: { square: { period_ms: 40, duty: 37.5, phase_deg: 45 }, for_ms: 300 } }\n"
                             "  - wave: { Door.lamp: { square: { period_ms: 15 }, for_ms: 300 } }\n"),
               "W 3 scenario-wave-duty: the square of Door.lamp is high for 7.5 ms of each period of 30 ms (duty 25 %), but participant "
               "'Door' takes its inputs once per step of 10 ms: the ECU sees it high for 10 ms of each period (33.3 %). Make the high time "
               "(period x duty / 100) a multiple of 10 ms; to run it as it is without this message, add undersampled: ok to the step\n"
               "W 4 scenario-wave-duty: the square of Door.lamp has a period of 25 ms, which is not a multiple of the step of participant "
               "'Door' (10 ms): the ECU sees high and low times that change from period to period. Make the period a multiple of 10 ms; "
               "to run it as it is without this message, add undersampled: ok to the step\n"
               "W 5 scenario-wave-duty: the square of Door.lamp is high for 4 ms of each period of 40 ms (duty 10 %), but participant "
               "'Door' takes its inputs once per step of 10 ms: the ECU sees it high for 10 ms of each period (25 %). Make the high time "
               "(period x duty / 100) a multiple of 10 ms; to run it as it is without this message, add undersampled: ok to the step\n"
               "W 8 scenario-wave-duty: the square of Door.lamp is high for 15 ms of each period of 40 ms (duty 37.5 %), but participant "
               "'Door' takes its inputs once per step of 10 ms: the ECU sees it high for 10 ms of each period (25 %). Make the high time "
               "(period x duty / 100) a multiple of 10 ms; to run it as it is without this message, add undersampled: ok to the step\n"
               "W 9 scenario-wave-undersampled: the square of Door.lamp has a period of 15 ms, but participant 'Door' takes its inputs "
               "once per step of 10 ms: with fewer than two values per period the ECU sees a slower shape or a constant, not this one. "
               "Make the period 20 ms or more; to run it as it is without this message, add undersampled: ok to the step\n");
    // What is shorter than a step: a pulse, the hold of a noise, the gap of two points, the
    // interval of a chatter (half of it with a seed); and the top of a chirp.
    check_text(wave_findings("  - wave: { Door.lamp: { pulse: { width_ms: 3 } } }\n"
                             "  - wave: { Body.ratio: { noise: { amplitude: 0.1, hold_ms: 2, seed: 1 }, around: 0.5, for_ms: 100 } }\n"
                             "  - wave: { Body.level: { points: [[0, 0], [20, 5], [25, 6], [28, 7], [100, 0]] } }\n"
                             "  - wave: { Door.lamp: { chatter: { to: true, bounces: 3, interval_ms: 2 } } }\n"
                             "  - wave: { Door.lamp: { chatter: { to: true, bounces: 3, interval_ms: 15, seed: 1 } } }\n"
                             "  - wave: { Body.ratio: { chirp: { amplitude: 0.1, from_hz: 1, to_hz: 200 }, around: 0.5, for_ms: 1000 } }\n"
                             "  - wave: { Body.ratio: { chirp: { amplitude: 0.1, from_hz: 20, to_hz: 1 }, around: 0.5, for_ms: 1000 } }\n"),
               "W 3 scenario-wave-undersampled: the pulse of Door.lamp is 3 ms wide, shorter than the step of participant 'Door' (10 ms): "
               "this step begins at 0 ms, so the ECU has the pulse's value for one whole step of 10 ms (the one at 0 ms), not for 3 ms. "
               "Make width_ms 10 or more; to run it as it is without this message, add undersampled: ok to the step\n"
               "W 4 scenario-wave-undersampled: the noise of Body.ratio changes every 2 ms, faster than the step of participant 'Body' "
               "(10 ms): the ECU gets only the value at the time of each of its steps; the values between are never applied. Make "
               "hold_ms 10 or more; to run it as it is without this message, add undersampled: ok to the step\n"
               "W 5 scenario-wave-undersampled: the points of Body.level are as little as 3 ms apart (at 25 ms and 28 ms), closer "
               "than the step of participant 'Body' (10 ms): the ECU gets only the value at the time of each of its steps, so it does not see every "
               "point. Put the points 10 ms or more apart; to run it as it is without this message, add undersampled: ok to the step\n"
               "W 6 scenario-wave-undersampled: the chatter of Door.lamp changes every 2 ms, faster than the step of participant 'Door' "
               "(10 ms): the ECU gets only the value at the time of each of its steps, so it sees some of the bounces or none. Make "
               "interval_ms 10 or more; to run it as it is without this message, add undersampled: ok to the step\n"
               "W 7 scenario-wave-undersampled: the chatter of Door.lamp changes as little as 7.5 ms apart (interval_ms 15 with a seed: a "
               "half to one and a half intervals), closer than the step of participant 'Door' (10 ms): the ECU gets only the value at the "
               "time of each of its steps, so it sees some of the bounces or none. Make interval_ms 20 or more; to run it as it is "
               "without this message, add undersampled: ok to the step\n"
               "W 8 scenario-wave-undersampled: the chirp of Body.ratio goes up to 200 Hz (a period of 5 ms), but participant 'Body' takes "
               "its inputs once per step of 10 ms: above 50 Hz (two steps per period) the ECU sees a slower shape, not the sweep. Keep "
               "from_hz and to_hz at 50 or less; to run it as it is without this message, add undersampled: ok to the step\n"
               "N 9 scenario-wave-coarse: the chirp of Body.ratio goes up to 20 Hz (a period of 50 ms), and participant 'Body' takes its "
               "inputs once per step of 10 ms: at that frequency the ECU sees 5 values per period, so it can miss the highest and the "
               "lowest. Up to 12.5 Hz it gets 8 or more; to run it as it is without this message, add undersampled: ok to the step\n");
    // The step of the ECU decides: the same waves for an ECU of 1 ms say nothing.
    check_text(wave_findings("  - wave: { Body.ratio: { sine: { amplitude: 0.1, period_ms: 8 }, around: 0.5, for_ms: 100 }, Door.lamp: { pulse: { width_ms: 3 } } }\n",
                             1ms, 1ms),
               "");
    // undersampled: ok on the step: its waves run as they are, without a word; and they do run.
    const std::string quiet = "  - wave: { Body.ratio: { sine: { amplitude: 0.1, period_ms: 5 }, around: 0.5, for_ms: 20 }, Door.lamp: { square: { period_ms: 30, duty: 25 }, for_ms: 60 } }\n"
                              "    undersampled: ok\n";
    check_text(wave_findings(quiet), "");
    World world;
    CHECK(world.run(read(kHead + quiet)).status == ScenarioStatus::Passed);
    // A warning does not keep the scenario from running: it is read.
    CHECK(read_scenario(kHead + "  - wave: { Door.lamp: { pulse: { width_ms: 3 } } }\n", catalog()).scenario.has_value());
    // A participant whose step is not known: said, not guessed.
    ScenarioCatalog unknown = catalog();
    unknown[0].step = SimDuration{};
    check_text(lines(read_scenario(kHead + "  - wave: { Body.ratio: { sine: { amplitude: 0.1, period_ms: 5 }, around: 0.5, for_ms: 20 } }\n", unknown).findings),
               "N 3 scenario-wave-not-checked: whether participant 'Body' can see the sine of Body.ratio as it is written is not "
               "checked: the participant's step is not known\n");
}

TEST_CASE(scenario_times_are_the_same_whether_a_wave_is_skipped_or_not)
{
    // What a wave takes is in its text (for_ms, a pulse's width, the last point, the bounces): a
    // configuration without the variable gives the steps after it the same times.
    const std::string text = kHead + "  - set: { Body.level: 0 }\n"
                                     "  - wave: { Body.boost: { sine: { amplitude: 1, period_ms: 100 }, around: 5, for_ms: 100 }, Body.ratio: { pulse: { value: 1, width_ms: 40 } } }\n"
                                     "  - wave: { Body.boost: { pulse: { value: 1, width_ms: 30 } } }\n"
                                     "  - wave: { Body.boost: { points: [[0, 1], [20, 2], [70, 3]] } }\n"
                                     "  - wave: { Body.boost: { chatter: { to: 1, bounces: 3, interval_ms: 10 } } }\n"
                                     "  - set: { Body.lamp: true }\n";
    ScenarioCatalog with = catalog();
    auto& boost = with[0].variables.emplace_back();
    boost.name = "boost";
    boost.type = control::ValueType::Integer;
    boost.causality = control::Causality::Input;
    const ScenarioRead there = read_scenario(text, with);
    const ScenarioRead absent = read_scenario(text, catalog_without_boost());
    CHECK(there.scenario.has_value() && absent.scenario.has_value());
    CHECK_EQ(absent.skipped, std::size_t{4});
    CHECK_EQ(absent.scenario->steps[1].skipped_ms, std::int64_t{100});
    CHECK_EQ(absent.scenario->steps[2].skipped_ms, std::int64_t{30});
    CHECK_EQ(absent.scenario->steps[3].skipped_ms, std::int64_t{70});
    CHECK_EQ(absent.scenario->steps[4].skipped_ms, std::int64_t{60});
    check_text(absent.scenario->steps[1].text + "\n", "wave Body.boost; Body.ratio pulse 1 width 40 ms\n");
    World a;
    const ScenarioRun skipped = a.run(*absent.scenario);
    CHECK(skipped.status == ScenarioStatus::Passed);
    check_text(starts_of(skipped), "3:0 8:260 ");
    CHECK(skipped.steps[4].start == at(200ms) && skipped.steps[4].end == at(260ms) && !skipped.steps[4].at);
    // Nothing of a skipped step is written, also not the wave of the variable that is there.
    check_text(applied(a, "Body.ratio"), "");
}

TEST_CASE(scenario_points_from_a_file_write_what_the_same_points_in_the_text_write)
{
    // The same points in the text and in two files: a byte order mark, CRLF, a blank line, a name
    // in quotes, spaces around a cell, hexadecimal, an enum by name and by value, a bool as 0, the
    // times in seconds in a column that is not the first, one file for two variables.
    const std::string first = "  - set: { Body.ratio: 0, Door.lamp: false }\n";
    const std::string text =
        kHead + first +
        "  - wave: { Body.level: { points: [[0, 0], [50, 25.5], [80, 0x3C], [400, 20]] }, Door.mode: { points: [[0, auto], [50, off], [80, 1], [400, on]] },\n"
        "            Door.lamp: { points: [[10, true], [30, false]] },\n"
        "            Body.ratio: { points: [[10, 0.25], [30, 1]] } }\n"
        "  - expect: { Body.level: 20, Door.mode: on, Door.lamp: false, Body.ratio: 1 }\n";
    const std::string fromFiles =
        kHead + first +
        "  - wave: { Body.level: { points: { file: traces/drive.csv, value: level } }, Door.mode: { points: { file: traces/drive.csv, value: mode, time: time_ms } },\n"
        "            Door.lamp: { points: { file: lamp.csv, value: lamp, time: t, time_unit: s } },\n"
        "            Body.ratio: { points: { file: lamp.csv, value: ratio, time: t, time_unit: s } } }\n"
        "  - expect: { Body.level: 20, Door.mode: on, Door.lamp: false, Body.ratio: 1 }\n";
    const auto reads = std::make_shared<std::map<std::string, int>>();
    const ScenarioContext context = with_files({{"traces/drive.csv", "\xEF\xBB\xBF\"time_ms\", level ,mode\r\n0,0,auto\r\n\r\n50,25.5,off\r\n"
                                                                     "80,0x3C,1\r\n400,20,\"on\"\r\n"},
                                                {"lamp.csv", "lamp,t,ratio\ntrue,0.01,0.25\n0,0.03,1\n"}},
                                               reads);
    const ScenarioRead read = read_scenario(fromFiles, catalog(), context);
    check_text(lines(read.findings), "");
    CHECK(read.scenario.has_value());
    check_text(read.scenario->steps[1].text + "\n",
               "wave Body.level points from traces/drive.csv column level (4, linear) over 400 ms; Door.mode points from "
               "traces/drive.csv column mode (4, hold) over 400 ms; Door.lamp points from lamp.csv column lamp (2, hold) over 30 ms; "
               "Body.ratio points from lamp.csv column ratio (2, linear) over 30 ms\n");
    // Each file is read once.
    CHECK(*reads == (std::map<std::string, int>{{"lamp.csv", 1}, {"traces/drive.csv", 1}}));
    World inText;
    World inFiles;
    const ScenarioRun a = inText.run(read_scenario(text, catalog()).scenario.value());
    const ScenarioRun b = inFiles.run(*read.scenario);
    CHECK(a.status == ScenarioStatus::Passed && b.status == ScenarioStatus::Passed);
    check_text(text_of(b), text_of(a));
    for (const char* variable : {"Body.level", "Door.mode", "Door.lamp", "Body.ratio"})
    {
        check_text(applied(inFiles, variable), applied(inText, variable));
    }
    // 25.5 at 50 ms, 60 at 80 ms, then 1.25 less every 10 ms to 20 at 400 ms (rounded for the integer).
    check_text(applied(inFiles, "Body.level"), "0@0 5@10 10@20 15@30 20@40 26@50 37@60 49@70 60@80 59@90 58@100 56@110 55@120 "
                                               "54@130 53@140 51@150 50@160 49@170 48@180 46@190 45@200 44@210 43@220 41@230 40@240 "
                                               "39@250 38@260 36@270 35@280 34@290 33@300 31@310 30@320 29@330 28@340 26@350 25@360 "
                                               "24@370 23@380 21@390 20@400 ");
}

TEST_CASE(scenario_points_file_errors_say_the_file_the_line_and_the_column)
{
    std::string big = "time,level\n";
    for (int i = 0; i <= 100'000; ++i)
    {
        big += std::to_string(i) + ",1\n";
    }
    const ScenarioContext context =
        with_files({{"ok.csv", "time,level\n0,1\n50,2\n"},
                    {"twice.csv", "time,level,level\n0,1,2\n10,1,2\n"},
                    {"cells.csv", "time,level\n0,1\n10,this-is-not-a-number-at-all\n"},
                    {"times.csv", "time,level\n0,1\n12.5,2\n"},
                    {"seconds.csv", "time,level\n0,1\nsoon,2\n"},
                    {"negative.csv", "time,level\n-5,1\n10,2\n"},
                    {"order.csv", "time,level\n0,1\n50,2\n50,3\n"},
                    {"range.csv", "time,level\n0,1\n10,500\n"},
                    {"empty.csv", "\xEF\xBB\xBF\r\n  \r\n"},
                    {"header.csv", "time,level\r\n"},
                    {"ragged.csv", "time,level\n0,1\n10\n"},
                    {"quote.csv", "time,level\n0,\"1\n"},
                    {"utf16.csv", std::string("\xFF\xFEt\0", 4)},
                    {"door.csv", "time,lamp,mode\n0,yes,open\n10,1,1\n"},
                    {"big.csv", big}});
    const auto findings = [&](const std::string& steps, const ScenarioContext& c) { return lines(read_scenario(kHead + steps, catalog(), c).findings); };
    // The path: from the scenario's directory, below it, with '/'.
    check_text(findings("  - wave: { Body.level: { points: { file: /data/ok.csv, value: level } } }\n"
                        "  - wave: { Body.level: { points: { file: 'C:/data/ok.csv', value: level } } }\n"
                        "  - wave: { Body.level: { points: { file: traces/../../ok.csv, value: level } } }\n"
                        "  - wave: { Body.level: { points: { file: 'traces\\ok.csv', value: level } } }\n"
                        "  - wave: { Body.level: { points: { file: none.csv, value: level } } }\n",
                        context),
               "E 3 scenario-points-file: the points of Body.level: the file '/data/ok.csv' is an absolute path: give the path from the "
               "scenario file's directory (traces/drive.csv); a scenario reads only files in its own directory and below it\n"
               "E 4 scenario-points-file: the points of Body.level: the file 'C:/data/ok.csv' is an absolute path: give the path from the "
               "scenario file's directory (traces/drive.csv); a scenario reads only files in its own directory and below it\n"
               "E 5 scenario-points-file: the points of Body.level: the file 'traces/../../ok.csv' goes up a directory (..): a scenario "
               "reads only files in its own directory and below it; put the file there\n"
               "E 6 scenario-points-file: the points of Body.level: the file 'traces\\ok.csv' has '\\': write '/' between directories "
               "(traces/drive.csv), which every OS reads\n"
               "E 7 scenario-points-file: the points of Body.level: none.csv does not exist\n");
    // The keys.
    check_text(findings("  - wave: { Body.level: { points: { file: ok.csv } } }\n"
                        "  - wave: { Body.level: { points: { file: ok.csv, value: level, unit: s } } }\n"
                        "  - wave: { Body.level: { points: { file: ok.csv, value: level, time_unit: min } } }\n"
                        "  - wave: { Body.level: { points: { file: ok.csv, value: [level] } } }\n"
                        "  - wave: { Body.level: { points: 5 } }\n",
                        context),
               "E 3 missing-key: the points of Body.level from a file need value: the name of the column of the values (points: { file: "
               "traces/drive.csv, value: throttle })\n"
               "E 4 unknown-key: the points of Body.level: unknown key 'unit': remove it, or use one of the keys here (file, value, time, "
               "time_unit)\n"
               "E 5 value: time_unit of the points of Body.level must be ms or s, not 'min'\n"
               "E 6 value: value of the points of Body.level must be the name of the column of the values, not a list\n"
               "E 7 value: points of Body.level must be a list of [<milliseconds since the step began>, <value>] ([[0, 0], [100, 50]]), "
               "or a CSV file and its column (points: { file: traces/drive.csv, value: throttle }), not '5'\n");
    // The columns.
    check_text(findings("  - wave: { Body.level: { points: { file: ok.csv, value: levl } } }\n"
                        "  - wave: { Body.level: { points: { file: ok.csv, value: level, time: when } } }\n"
                        "  - wave: { Body.level: { points: { file: twice.csv, value: level } } }\n"
                        "  - wave: { Body.level: { points: { file: ok.csv, value: time } } }\n",
                        context),
               "E 3 scenario-points-file: the points of Body.level: ok.csv has no column 'levl' on its first line (line 1): did you mean "
               "'level'?; its columns are 'time', 'level'\n"
               "E 4 scenario-points-file: the points of Body.level: ok.csv has no column 'when' on its first line (line 1); its columns "
               "are 'time', 'level'\n"
               "E 5 scenario-points-file: the points of Body.level: twice.csv has 2 columns named 'level' (columns 2 and 3): give its "
               "columns different names on its first line\n"
               "E 6 scenario-points-file: the points of Body.level: value names the column of the times ('time', the first column): name "
               "the column of the values, or the column of the times with time\n");
    // The cells: the first wrong one, cut short.
    check_text(findings("  - wave: { Body.level: { points: { file: cells.csv, value: level } } }\n"
                        "  - wave: { Body.level: { points: { file: times.csv, value: level } } }\n"
                        "  - wave: { Body.level: { points: { file: seconds.csv, value: level, time_unit: s } } }\n"
                        "  - wave: { Body.level: { points: { file: negative.csv, value: level } } }\n"
                        "  - wave: { Body.level: { points: { file: order.csv, value: level } } }\n"
                        "  - wave: { Body.level: { points: { file: range.csv, value: level } } }\n"
                        "  - wave: { Door.lamp: { points: { file: door.csv, value: lamp } } }\n"
                        "  - wave: { Door.mode: { points: { file: door.csv, value: mode } } }\n",
                        context),
               "E 3 scenario-value: the value on line 3 of cells.csv (column 'level') for Body.level (integer) must be a number, not "
               "'this-is-not-a-number...'\n"
               "E 4 value: the time on line 3 of times.csv (column 'time') is 12.5 ms: the times of points are whole milliseconds; round "
               "them in the file\n"
               "E 5 value: the time on line 3 of seconds.csv (column 'time') must be a number of seconds since the step began, not 'soon'\n"
               "E 6 value: the time on line 2 of negative.csv (column 'time') is -5 ms, but it must be from 0 to 1000000000000 "
               "(milliseconds of virtual time since the step began)\n"
               "E 7 value: the times of the points of Body.level must go up: line 4 of order.csv is at 50 ms, not after line 3 (50 ms); "
               "for a value that jumps, write interpolate: hold beside the points (each value is then kept until the next point)\n"
               "E 8 scenario-value: the value on line 3 of range.csv (column 'level') for Body.level (integer) is 500, outside its range "
               "(from 0 to 100)\n"
               "E 9 scenario-value: the value on line 2 of door.csv (column 'lamp') for Door.lamp (bool) must be true, false, 1 or 0, "
               "not 'yes'\n"
               "E 10 scenario-value: the value on line 2 of door.csv (column 'mode') for Door.mode (enum) must be one of its items, by "
               "name or by value, not 'open': the items are off (0), on (1), auto (2)\n");
    // The file as a whole.
    check_text(findings("  - wave: { Body.level: { points: { file: empty.csv, value: level } } }\n"
                        "  - wave: { Body.level: { points: { file: header.csv, value: level } } }\n"
                        "  - wave: { Body.level: { points: { file: ragged.csv, value: level } } }\n"
                        "  - wave: { Body.level: { points: { file: quote.csv, value: level } } }\n"
                        "  - wave: { Body.level: { points: { file: utf16.csv, value: level } } }\n"
                        "  - wave: { Body.level: { points: { file: big.csv, value: level } } }\n",
                        context),
               "E 3 scenario-points-file: the points of Body.level: empty.csv is empty: its first line names the columns (time,throttle), "
               "and each line below it gives a time and the values\n"
               "E 4 scenario-points-file: the points of Body.level: header.csv has no lines of values below the names of its columns "
               "(line 1): give one line for each point (0,50)\n"
               "E 5 scenario-points-file: the points of Body.level: ragged.csv has 1 cell on line 3, and its first line names 2 columns: "
               "give every line one cell for each column\n"
               "E 6 scenario-points-file: the points of Body.level: quote.csv has a cell in quotes on line 2 whose closing quote is not on "
               "the line: end a cell in quotes with a quote before the next ',' (write \"\" for a quote in it)\n"
               "E 7 scenario-points-file: the points of Body.level: utf16.csv is not UTF-8 text (it looks like UTF-16, or has bytes that "
               "are not UTF-8): save it as CSV in UTF-8\n"
               "E 8 scenario-points-file: the points of Body.level: big.csv has more than 100000 lines of values (one point each): keep "
               "fewer points, or split it into steps of their own\n");
    // Without a way to read files (read_scenario() without ScenarioContext::read_file).
    check_text(findings("  - wave: { Body.level: { points: { file: ok.csv, value: level } } }\n", ScenarioContext{}),
               "E 3 scenario-points-file: the points of Body.level: ok.csv is not read here: points from a file are read with the "
               "scenario file (check --scenario, run --scenario)\n");
    // A parameter may name the file and the column.
    check_text(findings("  - wave: { Body.level: { points: { file: \"${trace}\", value: \"${column}\" } } }\n"
                        "params: { trace: ok.csv, column: level }\n",
                        context),
               "");
}

TEST_CASE(scenario_points_file_of_a_skipped_wave_gives_its_length)
{
    // A skipped step lasts until the time on the last line of its file, as it would if it ran.
    const std::string text = kHead + "  - wave: { Body.boost: { points: { file: boost.csv, value: b, time: t } } }\n"
                                     "  - wave: { Body.boost: { points: { file: boost.csv, value: b, time: s, time_unit: s } } }\n"
                                     "  - wave: { Body.boost: { points: { file: none.csv, value: b } } }\n";
    const ScenarioRead absent =
        read_scenario(text, catalog_without_boost(), with_files({{"boost.csv", "b,t,s\n1,0,0\n2,70,0.25\n"}}));
    CHECK(absent.scenario.has_value());
    CHECK_EQ(absent.skipped, std::size_t{3});
    CHECK_EQ(absent.scenario->steps[0].skipped_ms, std::int64_t{70});
    CHECK_EQ(absent.scenario->steps[1].skipped_ms, std::int64_t{250});
    CHECK_EQ(absent.scenario->steps[2].skipped_ms, std::int64_t{0});
}

TEST_CASE(scenario_motion_starts_from_where_the_one_before_it_left_the_variable)
{
    // An integer. The lag ends at 77.7, which the ECU gets as 78; the ramp after it starts from
    // that 78, not from 77.7: halfway to 77 it writes 77.5, which is 78 (from 77.7 it would be 77).
    const Scenario rounded = read(kHead + "  - wave: { Body.level: { lag: { from: 0, to: 100, tau_ms: 20 }, for_ms: 30 } }\n"
                                          "  - ramp: { Body.level: { to: 77, over_ms: 20 } }\n");
    World world;
    CHECK(world.run(rounded).status == ScenarioStatus::Passed);
    check_text(applied(world, "Body.level"), "0@0 39@10 63@20 78@30 78@30 78@40 77@50 ");
    // A ramp that ends between two steps of its ECU (25 ms, steps of 10 ms): the one after it
    // starts from its end value (80), not from the last value on a step (68).
    const Scenario between = read(kHead + "  - set: { Body.level: 20 }\n"
                                          "  - ramp: { Body.level: { to: 80, over_ms: 25 } }\n"
                                          "  - ramp: { Body.level: { to: 0, over_ms: 20 } }\n");
    World off;
    CHECK(off.run(between).status == ScenarioStatus::Passed);
    check_text(applied(off, "Body.level"), "20@0 20@0 44@10 68@20 80@30 80@30 40@40 0@50 ");
}

TEST_CASE(scenario_first_motion_without_a_base_takes_the_sample_the_controllers_step_has_let_it_see)
{
    // A ramp at 25 ms that does not say where it starts, of a variable the scenario has not
    // written: its base is a sample. With a controller that steps every 10 or 20 ms the samples
    // of 0 and 10 ms were looked at before the writes for 25 ms went out. With one that steps
    // every 30 ms those writes go out at 0 ms, before any sample: the same scenario fails. (The
    // message says the way out: give it from.)
    const Scenario s = read(kHead + "  - at_ms: 25\n"
                                    "    ramp: { Body.level: { to: 80, over_ms: 20 } }\n");
    for (const SimDuration tick : {SimDuration{10ms}, SimDuration{20ms}})
    {
        World world;
        world.tick = tick;
        CHECK(world.run(s).status == ScenarioStatus::Passed);
        check_text(applied(world, "Body.level"), "0@30 40@40 80@50 ");
    }
    World coarse;
    coarse.tick = 30ms;
    check_text(text_of(coarse.run(s)),
               "failed over=0\n"
               "3 failed start=25 at=25 end=45 scenario-write: the ramp of Body.level has no value to start from: no sample of its "
               "ECU has arrived before 25 ms and the scenario has not written it; give the ramp from: <value>\n");
    // Where it turns: the writes for the times up to the controller's first step (30 ms, that
    // time too) go out at 0 ms. A ramp at 30 ms fails as well; one at 40 ms goes out at 30 ms, with
    // the samples of 0 to 20 ms looked at.
    World edge;
    edge.tick = 30ms;
    check_text(text_of(edge.run(read(kHead + "  - at_ms: 30\n"
                                             "    ramp: { Body.level: { to: 80, over_ms: 20 } }\n"))),
               "failed over=0\n"
               "3 failed start=30 at=30 end=50 scenario-write: the ramp of Body.level has no value to start from: no sample of its "
               "ECU has arrived before 30 ms and the scenario has not written it; give the ramp from: <value>\n");
    World after;
    after.tick = 30ms;
    CHECK(after.run(read(kHead + "  - at_ms: 40\n"
                                 "    ramp: { Body.level: { to: 80, over_ms: 20 } }\n"))
              .status == ScenarioStatus::Passed);
    check_text(applied(after, "Body.level"), "0@40 40@50 80@60 ");
}
