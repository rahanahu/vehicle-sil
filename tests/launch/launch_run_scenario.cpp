// SPDX-License-Identifier: MIT
//
// The launch_run scenarios about run --scenario: the example scenarios, the steps (wave, dither,
// expect), the timing of the writes, a scenario that fails:
//
//   scenario     run --scenario with the example of examples/ecu_main and its output in
//                docs/scenario.md (text, byte for byte); the scenario in the JSON and in the events;
//                the examples of scenario.md with mistakes (check) and that fails (text, the
//                scenario of the JSON)
//   live         examples/ecu_main/simulation.live.yaml (speed 1, no stop_at_ms): the check, a run past
//                1000 ms and a stop command
//   scenario_wave  the steps "wave": what the ECU saw of each shape, the same at a speed and with
//                  another controller step, the warning of the check and "undersampled: ok", and
//                  the failure of a wave that leaves the variable's range; the example with waves
//   scenario_dither  a dither on an input (the scenario's "inputs" and the step "dither"): what the
//                  ECU saw, the same with another controller step and at a speed; the failure of a
//                  dither that leaves the variable's range; the example with a dither and its timeline
//   scenario_expect_beside  an expect beside a ramp: it holds, the sample that breaks it, and the
//                note, the line and expect_skipped where its variable is absent
//   scenario_same  one scenario, run as fast as possible, at a speed, with a slow ECU and with a
//                pause in between: the same result each time; every write takes effect in the step
//                of its time (the ECU says in which step it saw each value)
//   scenario_disconnect  the example scenario that takes the engine off the bus (ecu.connected):
//                the dashboard sees the speed stop and come back, at the same times at any speed
//   scenario_each_write  the same value written by two steps of a scenario, at one time and at two
//                times: the ECU's setter is called once for each step; 200 writes for one time to
//                one ECU: all taken, and applied in the order of the steps
//   ethernet     the example of examples/ethernet: two ECU executables on an Ethernet network; the
//                check shows their MAC addresses, and the example scenario passes with the same
//                result at any speed (frames, acknowledgements, ecu.connected)
//   scenario_failures  a wait that times out, a simulation that stops before the scenario is over, an
//                ECU that fails in the middle, a scenario with errors (nothing is started), the
//                command line
#include "launch_run_support.hpp"

void scenario(const Options& o)
{
    const fs::path docs = o.docs / "scenario.md";
    const fs::path dir = o.example_dir;
    const std::vector<std::string> args{"run", "simulation.yaml", "--stop-at-ms", "1000", "--scenario", "scenarios/throttle_step.yaml"};
    const Captured text = launch(o, args, dir);
    expect_code(text, 0, "run simulation.yaml --scenario scenarios/throttle_step.yaml");
    expect_text(text.standard_output,
                block_after(docs, "<!-- vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml -->"),
                "run simulation.yaml --scenario scenarios/throttle_step.yaml");
    const std::string err = lf(text.standard_error);
    require(contains(err, "\n[vehicle_sil_launch] scenario: line 10: wait_until Engine.engine.speed ge 1700 (timeout 500 ms): ok at "
                          "330 ms\n") &&
                contains(err, "\n[vehicle_sil_launch] the scenario is over: the simulation was stopped\n"),
            "each step's line on stderr:\n" + err);

    // The JSON: the scenario with every step, and nothing else changes (no finding, passed).
    std::vector<std::string> json_args = args;
    json_args.push_back("--json");
    const Captured json = launch(o, json_args, dir);
    expect_code(json, 0, "run --scenario --json");
    const std::string out = lf(json.standard_output);
    const std::string scenario = scenario_json(out);
    require(contains(scenario, "  \"scenario\": {\n    \"file\": \"scenarios/throttle_step.yaml\",\n    \"name\": \"throttle step\",\n"
                               "    \"status\": \"passed\",\n    \"over_at_ms\": 705,\n    \"end_ms\": null,\n    \"steps\": [\n") &&
                contains(scenario, "      {\n        \"index\": 2,\n        \"line\": 10,\n        \"kind\": \"wait_until\",\n"
                                   "        \"text\": \"wait_until Engine.engine.speed ge 1700 (timeout 500 ms)\",\n"
                                   "        \"status\": \"passed\",\n        \"start_ms\": 0,\n        \"at_ms\": 330,\n"
                                   "        \"end_ms\": 340,\n        \"code\": null,\n        \"message\": null\n      },\n"),
            "the scenario in the JSON:\n" + scenario);
    require(contains(out, "\"result\": \"passed\"") && contains(out, "\"simulation\": \"ended\"") &&
                contains(out, "\"sim_ms\": 705,") && contains(out, "\"time_step_ms\": 5,"),
            "the run ends with the scenario, at its last step:\n" + out);

    // The events: each step begins and is decided, in the order of the virtual time.
    std::vector<std::string> event_args = args;
    event_args[0] = "serve";
    event_args.insert(event_args.begin() + 1, "--once");
    const Captured events = launch(o, event_args, dir);
    expect_code(events, 0, "serve --once --scenario");
    std::vector<std::string> steps;
    std::istringstream in(lf(events.standard_output));
    for (std::string line; std::getline(in, line);)
    {
        if (contains(line, "\"event\":\"scenario_step\""))
        {
            steps.push_back("line " + value_of(line, "line") + " " + value_of(line, "status") + " " + value_of(line, "at_ms"));
        }
    }
    std::string all;
    for (const auto& step : steps)
    {
        all += step + "\n";
    }
    expect_text(all,
                "line 8 running null\nline 8 passed 0\nline 10 running null\nline 10 passed 330\nline 12 running null\n"
                "line 12 passed 490\nline 15 running null\nline 15 passed 490\nline 17 running null\nline 17 passed 700\n"
                "line 18 running null\nline 18 passed 700\n",
                "the scenario_step events");
    require(contains(events.standard_output, "\"scenario\":{\"file\":\"scenarios/throttle_step.yaml\",\"name\":\"throttle step\","
                                             "\"status\":\"passed\",\"over_at_ms\":705,"),
            "the result event has the scenario:\n" + events.standard_output);

    // check --scenario: the scenario is checked with the configuration, nothing runs.
    const Captured checked = launch(o, {"check", "simulation.yaml", "--scenario", "scenarios/throttle_step.yaml"}, dir);
    expect_code(checked, 0, "check --scenario");
    require(contains(lf(checked.standard_output), "\nscenario scenarios/throttle_step.yaml (throttle step): 6 steps\n\npassed: 0 errors"),
            checked.standard_output);

    // The examples in scenario.md of a scenario with mistakes and of one that fails: the files are
    // the blocks there, and so is what the launcher writes.
    // They go to a copy of the example, not next to the example that works.
    const fs::path copy = example_copy(o);
    write_file(copy / "throttle_mistakes.yaml", block_after(docs, "<!-- throttle_mistakes.yaml -->"));
    const Captured mistakes = launch(o, {"check", "simulation.yaml", "--scenario", "throttle_mistakes.yaml"}, copy);
    expect_code(mistakes, 1, "check --scenario throttle_mistakes.yaml");
    expect_text(mistakes.standard_output,
                block_after(docs, "<!-- vehicle_sil_launch check simulation.yaml --scenario throttle_mistakes.yaml -->"),
                "check simulation.yaml --scenario throttle_mistakes.yaml");
    write_file(copy / "throttle_response.yaml", block_after(docs, "<!-- throttle_response.yaml -->"));
    const Captured failed = launch(o, {"run", "simulation.yaml", "--stop-at-ms", "1000", "--scenario", "throttle_response.yaml"}, copy);
    expect_code(failed, 1, "run --scenario throttle_response.yaml");
    expect_text(failed.standard_output,
                block_after(docs, "<!-- vehicle_sil_launch run simulation.yaml --scenario throttle_response.yaml -->"),
                "run simulation.yaml --scenario throttle_response.yaml");
    const Captured failed_json = launch(o, {"run", "simulation.yaml", "--stop-at-ms", "1000", "--scenario", "throttle_response.yaml", "--json"}, copy);
    expect_code(failed_json, 1, "run --scenario throttle_response.yaml --json");
    expect_text(scenario_json(lf(failed_json.standard_output)),
                block_after(docs, "<!-- vehicle_sil_launch run simulation.yaml --scenario throttle_response.yaml --json: the scenario -->"),
                "the scenario of run simulation.yaml --scenario throttle_response.yaml --json");
}

void scenario_same(const Options& o)
{
    // Every write is checked by what the ECU saw: the step in which its level changed.
    const std::string file = "vehicle_sil_scenario: 2\n"
                             "name: write times\n"
                             "steps:\n"
                             "  - set: { Body.level: 5, Body.gain: 3, Door.mode: auto }\n"
                             "  - expect: { Body.gain_at_0: 3, Body.level_changed_at_ms: 0, Door.mode_now: auto }\n"
                             "  - at_ms: 30\n"
                             "    set: { Body.level: 6 }\n"
                             "  - expect: { Body.level_changed_at_ms: 30 }\n"
                             "  - at_ms: 70\n"
                             "    set: { Door.level: 9 }\n"
                             "  - at_ms: 70\n"
                             "    expect: { Door.level_changed_at_ms: 70, Body.level_changed_at_ms: 30 }\n"
                             "  - wait_until: { Body.pulse: true }\n"
                             "    timeout_ms: 500\n"
                             "  - set: { Body.level: 7 }\n"
                             "  - expect: { Body.level_changed_at_ms: 220 }\n"
                             "  - ramp: { Door.level: { to: 0, over_ms: 30 } }\n"
                             "  - expect: { Door.level_changed_at_ms: 250, Door.level: 0, Body.ticks: 26 }\n";
    const auto run = [&](const fs::path& dir, std::vector<std::string> more, const std::string& what) {
        std::vector<std::string> args{"run", "sim.yaml", "--scenario", "s.yaml", "--json"};
        args.insert(args.end(), more.begin(), more.end());
        const Captured r = launch(o, args, dir);
        expect_code(r, 0, what);
        const std::string out = lf(r.standard_output);
        require(contains(out, "\"late_messages\": 0") && !contains(out, "control-link-late-values"), what + ": no late message:\n" + out);
        return scenario_json(out);
    };
    const fs::path dir = scenario_ecus(o, "", file);
    const std::string fastest = run(dir, {}, "as fast as possible");
    require(contains(fastest, "\"status\": \"passed\"") && contains(fastest, "\"over_at_ms\": 260,"),
            "the scenario passes, and is over at 260 ms:\n" + fastest);
    // The pulse is in the sample of 200 ms; the launcher knows at 210, the next step is at 220.
    require(contains(fastest, "\"start_ms\": 70,\n        \"at_ms\": 200,\n        \"end_ms\": 220,"), "the wait:\n" + fastest);
    expect_text(run(dir, {}, "as fast as possible again"), fastest, "the same run again");
    expect_text(run(dir, {"--speed", "4"}, "at four times real time"), fastest, "at a speed");
    expect_text(run(dir, {"--speed", "0.5"}, "at half of real time"), fastest, "at half of real time");
    // An ECU whose every step takes 3 ms of real time, and a stop_at_ms beyond the scenario.
    const fs::path slow = scenario_ecus(o, "# run-option --stop-at-ms 2000\n", file, "slow-ms 3");
    expect_text(run(slow, {}, "with a slow ECU"), fastest, "with a slow ECU");
    expect_text(run(slow, {"--speed", "8"}, "with a slow ECU at a speed"), fastest, "with a slow ECU at a speed");

    // With the time commands: paused in the middle and stepped on, the result is the same. (Slow
    // enough that the pause comes long before the end: 260 ms take 2.6 s.)
    {
        const double scale = static_cast<double>(scaled_timeout(1000ms).count()) / 1000.0;
        Live live(o, dir, {"serve", "--once", "--stdin-commands", "--scenario", "s.yaml", "--speed",
                           std::to_string(0.1 / scale), "sim.yaml"});
        live.wait_for({"\"event\":\"scenario_step\"", "\"line\":6,", "\"status\":\"passed\""});
        live.write("{\"command\":\"pause\"}\n");
        live.wait_paused();
        live.write("{\"command\":\"step\",\"ms\":30}\n");
        const std::string stepped = live.wait_for({"\"command\":\"step\"", "\"accepted\":true"});
        // The step's event says where it stands still: wait until it does, then go on.
        live.wait_standing(std::stoll(value_of(stepped, "at_ms")));
        live.write("{\"command\":\"speed\",\"value\":\"max\"}\n{\"command\":\"resume\"}\n");
        const auto [status, lines] = live.finish();
        require(status && status->code == 0, "the paused run passes");
        const std::string& result = lines.back();
        require(contains(result, "\"scenario\":{\"file\":\"s.yaml\",\"name\":\"write times\",\"status\":\"passed\",\"over_at_ms\":260,") &&
                    contains(result, "\"start_ms\":70,\"at_ms\":200,\"end_ms\":220,"),
                "the same result with a pause and a step in between:\n" + result);
        log("CHECK a pause and a step in a scenario -> ok");
    }
}

void scenario_each_write(const Options& o)
{
    // "request" always reads false, and its setter counts each write: a write of the value the
    // variable has already is not dropped on the way.
    const std::string file = "vehicle_sil_scenario: 2\n"
                             "name: a write each time\n"
                             "steps:\n"
                             "  - set: { Body.request: true }\n"
                             "  - set: { Body.request: true }\n"
                             "  - expect: { Body.requests: 2, Body.request: false }\n"
                             "  - at_ms: 30\n"
                             "    set: { Body.request: true }\n"
                             "  - expect: { Body.requests: 3 }\n"
                             "  - at_ms: 50\n"
                             "    set: { Body.request: true }\n"
                             "  - expect: { Body.requests: 4, Body.request: false }\n"
                             "  - expect: { Body.requests: 4 }\n"
                             "    hold_for_ms: 30\n";
    const fs::path dir = scenario_ecus(o, "", file, "request");
    const Captured r = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--json"}, dir);
    expect_code(r, 0, "a scenario that writes the same value four times");
    const std::string scenario = scenario_json(lf(r.standard_output));
    require(contains(scenario, "\"status\": \"passed\"") && !contains(scenario, "\"status\": \"failed\""),
            "each set reaches the setter once:\n" + scenario);
    log("CHECK the same value written by four steps: four setter calls -> ok");

    // 200 writes to one ECU for one time: the launcher sends them without waiting for each and
    // then waits once. Each is taken (fewer than the agent's 256 commands in flight), each reaches
    // the setter, and they take effect in the order of the steps: the last level stays.
    std::string many = "vehicle_sil_scenario: 2\nname: many writes at once\nsteps:\n";
    for (int i = 1; i <= 200; ++i)
    {
        many += "  - set: { Body.request: true, Body.level: " + std::to_string(20 + i % 70) + " }\n";
    }
    many += "  - at_ms: 20\n    expect: { Body.requests: 200, Body.level: 80 }\n";
    const fs::path at_once = scenario_ecus(o, "", many, "request");
    const Captured all = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--json"}, at_once);
    expect_code(all, 0, "a scenario with 200 writes for one time");
    const std::string result = scenario_json(lf(all.standard_output));
    require(contains(result, "\"status\": \"passed\"") && !contains(result, "\"status\": \"failed\""),
            "200 writes for one time, all taken and applied in order:\n" + result);
    log("CHECK 200 writes for one time to one ECU: all taken, in the order of the steps -> ok");
}

void scenario_wave(const Options& o)
{
    // What the ECU saw of each wave: the step in which its level changed last, and the level.
    const std::string head = "vehicle_sil_scenario: 2\n"
                             "name: waves\n"
                             "steps:\n"
                             "  - set: { Body.level: 20, Door.mode: off }\n"
                             // 30 at 100 and 110, 20 at 120 and 130, ... and 20 (low) at the end, 200.
                             "  - at_ms: 100\n"
                             "    wave: { Body.level: { square: { low: 20, high: 30, period_ms: 40 }, for_ms: 100 },\n"
                             "            Door.mode: { points: [[0, on], [30, auto], [50, off]] } }\n"
                             "  - expect: { Body.level_changed_at_ms: 200, Body.level: 20, Door.mode_now: off }\n"
                             // Around the 20 it has: 25, 30, 25, 20, 15, and 20 again at the end, 260.
                             "  - wave: { Body.level: { triangle: { amplitude: 10, period_ms: 80 }, for_ms: 60 } }\n"
                             "  - expect: { Body.level_changed_at_ms: 260, Body.level: 20 }\n"
                             // Shorter than the ECU's step, begun at one of its steps: seen for that one step.
                             "  - after_ms: 10\n"
                             "    wave: { Body.level: { pulse: { value: 50, width_ms: 5 } } }\n";
    const std::string tail = "  - after_ms: 5\n"
                             "    expect: { Body.level_changed_at_ms: 280, Body.level: 20, Body.ticks: 29 }\n";
    const auto run = [&](const fs::path& dir, std::vector<std::string> more, const std::string& what) {
        std::vector<std::string> args{"run", "sim.yaml", "--scenario", "s.yaml", "--json"};
        args.insert(args.end(), more.begin(), more.end());
        const Captured r = launch(o, args, dir);
        expect_code(r, 0, what);
        const std::string out = lf(r.standard_output);
        require(contains(out, "\"late_messages\": 0") && !contains(out, "control-link-late-values"), what + ": no late message:\n" + out);
        return scenario_json(out);
    };
    const fs::path dir = scenario_ecus(o, "", head + "    undersampled: ok\n" + tail);
    const std::string fastest = run(dir, {}, "as fast as possible");
    require(contains(fastest, "\"status\": \"passed\"") && contains(fastest, "\"over_at_ms\": 290,"),
            "the scenario passes, and is over at 290 ms:\n" + fastest);
    // A wave in the result: its kind, its text, and the times of a step that lasts.
    require(contains(fastest, "        \"kind\": \"wave\",\n"
                              "        \"text\": \"wave Body.level triangle amplitude 10 period 80 ms for 60 ms\",\n"
                              "        \"status\": \"passed\",\n        \"start_ms\": 200,\n        \"at_ms\": 260,\n"
                              "        \"end_ms\": 260,"),
            "the triangle in the JSON:\n" + fastest);
    // The values depend on the virtual time alone: the same at a speed, and with a controller
    // that steps half and twice as often as the ECUs.
    expect_text(run(dir, {"--speed", "4"}, "at four times real time"), fastest, "at a speed");
    // (Before the next scenario_ecus(): each writes the same directory anew.)
    expect_code(launch(o, {"check", "--strict", "sim.yaml", "--scenario", "s.yaml"}, dir), 0, "check --strict with undersampled: ok");
    for (const char* step : {"5", "20"})
    {
        const fs::path other = scenario_ecus(o, std::string("time_step_ms: ") + step + "\n", head + "    undersampled: ok\n" + tail);
        const std::string result = run(other, {}, std::string("with a controller step of ") + step + " ms");
        require(contains(result, "\"status\": \"passed\""), std::string("with a controller step of ") + step + " ms:\n" + result);
    }

    // Without "undersampled: ok" the check warns, and says what the ECU sees; the run is the same.
    const fs::path warned = scenario_ecus(o, "", head + tail);
    const Captured checked = launch(o, {"check", "sim.yaml", "--scenario", "s.yaml"}, warned);
    expect_code(checked, 0, "check of a wave that is finer than the ECU's step");
    require(contains(lf(checked.standard_output),
                     "\nwarning: s.yaml:12: the pulse of Body.level is 5 ms wide, shorter than the step of "
                     "participant 'Body' (10 ms): this step begins at 270 ms, so the ECU has the pulse's value for one whole step of 10 "
                     "ms (the one at 270 ms), not for 5 ms. Make width_ms 10 or more; to run it as it is without this message, add "
                     "undersampled: ok to the step [scenario-wave-undersampled]\n"),
            "the warning of the check:\n" + lf(checked.standard_output));
    expect_code(launch(o, {"check", "--strict", "sim.yaml", "--scenario", "s.yaml"}, warned), 1, "check --strict of the same");
    const std::string same = run(warned, {}, "with the warning");
    require(contains(same, "\"status\": \"passed\"") && contains(same, "\"over_at_ms\": 290,"), "the run with the warning:\n" + same);

    // A pulse shorter than the ECU's step that begins between two steps: the ECU has it for one
    // step if a step is in it (107 ms to 112 ms: the one at 110 ms), and never gets it otherwise
    // (201 ms to 206 ms: the level stays as it changed last, at 120 ms).
    const fs::path between = scenario_ecus(o, "",
                                           "vehicle_sil_scenario: 2\nsteps:\n"
                                           "  - set: { Body.level: 20 }\n"
                                           "  - at_ms: 107\n    wave: { Body.level: { pulse: { value: 50, width_ms: 5 } } }\n    undersampled: ok\n"
                                           "  - at_ms: 115\n    expect: { Body.level: 50, Body.level_changed_at_ms: 110 }\n"
                                           "  - at_ms: 125\n    expect: { Body.level: 20, Body.level_changed_at_ms: 120 }\n"
                                           "  - at_ms: 201\n    wave: { Body.level: { pulse: { value: 60, width_ms: 5 } } }\n    undersampled: ok\n"
                                           "  - at_ms: 225\n    expect: { Body.level: 20, Body.level_changed_at_ms: 120 }\n");
    const std::string seen = run(between, {}, "pulses that begin between two steps of the ECU");
    require(contains(seen, "\"status\": \"passed\""), "pulses that begin between two steps of the ECU:\n" + seen);

    // A wave that leaves the variable's range fails at the write that does, and says the value's time.
    const fs::path outside = scenario_ecus(o, "",
                                           "vehicle_sil_scenario: 2\nsteps:\n"
                                           "  - set: { Body.level: 95 }\n"
                                           "  - wave: { Body.level: { sawtooth: { amplitude: 10, period_ms: 80 }, for_ms: 80 } }\n");
    const Captured failed = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--json"}, outside);
    expect_code(failed, 1, "a wave that leaves the range");
    const std::string why = scenario_json(lf(failed.standard_output));
    // 85 at 0, then 2.5 more per step: 100 at 60 ms, 102.5 (written as 103) at 70 ms.
    // Integer waveform writes outside the declared range stop before sending.
    require(contains(why, "\"line\": 3,\n        \"kind\": \"set\",\n        \"text\": \"set Body.level = 95\",\n        \"status\": \"passed\",") &&
                contains(why, "\"line\": 4,\n        \"kind\": \"wave\",") && contains(why, "\"status\": \"failed\",") &&
                contains(why, "\"at_ms\": 70,") && contains(why, "\"code\": \"scenario-write\"") &&
                contains(why, "Body.level at 70 ms: waveform value 103 is above its range 0 to 100; command not sent") &&
                contains(why, "\"value\": 103,\n              \"applied\": false,"),
            "the failure of the wave:\n" + why);

    // The example with waves (examples/ecu_main/scenarios/throttle_wave.yaml) passes, without a finding.
    const Captured example = launch(o, {"run", "--strict", "simulation.yaml", "--stop-at-ms", "1000", "--scenario", "scenarios/throttle_wave.yaml"}, o.example_dir);
    expect_code(example, 0, "run --strict simulation.yaml --scenario scenarios/throttle_wave.yaml");
    require(contains(lf(example.standard_output), "\nscenario scenarios/throttle_wave.yaml (throttle wave): passed, 7 of 7 steps passed\n") &&
                contains(lf(example.standard_output), "\npassed: 0 errors, 0 warnings, 0 notes"),
            "the example with waves:\n" + lf(example.standard_output));

    // The example with points from a CSV file (examples/ecu_main/scenarios/throttle_trace.yaml and .csv) passes, without a finding.
    const Captured trace = launch(o, {"run", "--strict", "simulation.yaml", "--stop-at-ms", "1000", "--scenario", "scenarios/throttle_trace.yaml"}, o.example_dir);
    expect_code(trace, 0, "run --strict simulation.yaml --scenario scenarios/throttle_trace.yaml");
    require(contains(lf(trace.standard_output), "\nscenario scenarios/throttle_trace.yaml (throttle trace): passed, 4 of 4 steps passed\n") &&
                contains(lf(trace.standard_output), "\npassed: 0 errors, 0 warnings, 0 notes"),
            "the example with points from a file:\n" + lf(trace.standard_output));
}

void scenario_dither(const Options& o)
{
    // A square of 5 on Body.level, high for the first 20 ms of every 40 ms. What the ECU saw: the
    // level, and the step in which it changed last.
    const std::string text = "vehicle_sil_scenario: 2\n"
                             "name: dither\n"
                             "inputs:\n"
                             "  Body.level: { dither: { square: { amplitude: 5, period_ms: 40 } } }\n"
                             "steps:\n"
                             // 25 at 0 and 10, 15 at 20 and 30, ...: low again from 100.
                             "  - set: { Body.level: 20 }\n"
                             "  - at_ms: 100\n"
                             "    expect: { Body.level: 15, Body.level_changed_at_ms: 100 }\n"
                             // A ramp between two steps of the ECU; its end value (60, low: 55) is for
                             // 193 ms, and the step at 200 ms gets it and then the dither's 65.
                             "  - at_ms: 107\n"
                             "    ramp: { Body.level: { to: 60, over_ms: 86 } }\n"
                             "  - at_ms: 215\n"
                             "    expect: { Body.level: 65, Body.level_changed_at_ms: 200 }\n"
                             // Taken off at 240 ms (the level was 55 from 220 ms): one write of 60, and no more.
                             "  - at_ms: 240\n"
                             "    dither: { Body.level: none }\n"
                             "  - at_ms: 300\n"
                             "    expect: { Body.level: 60, Body.level_changed_at_ms: 240 }\n";
    const auto run = [&](const fs::path& dir, std::vector<std::string> more, const std::string& what) {
        std::vector<std::string> args{"run", "sim.yaml", "--scenario", "s.yaml", "--json"};
        args.insert(args.end(), more.begin(), more.end());
        const Captured r = launch(o, args, dir);
        expect_code(r, 0, what);
        const std::string out = lf(r.standard_output);
        require(contains(out, "\"late_messages\": 0") && !contains(out, "control-link-late-values"), what + ": no late message:\n" + out);
        return scenario_json(out);
    };
    const fs::path dir = scenario_ecus(o, "", text);
    const std::string fastest = run(dir, {}, "as fast as possible");
    require(contains(fastest, "\"status\": \"passed\"") && contains(fastest, "\"over_at_ms\": 310,"),
            "the scenario passes, and is over at 310 ms:\n" + fastest);
    require(contains(fastest, "        \"kind\": \"dither\",\n        \"text\": \"dither Body.level none\",\n        \"status\": \"passed\",\n"
                              "        \"start_ms\": 240,\n        \"at_ms\": 240,\n        \"end_ms\": 240,\n"),
            "the dither step in the result:\n" + fastest);
    // The same with a coarser step of the controller, and at a speed.
    const std::string coarse = run(scenario_ecus(o, "time_step_ms: 30\n", text), {}, "with a controller step of 30 ms");
    require(contains(coarse, "\"status\": \"passed\""), "with a controller step of 30 ms:\n" + coarse);
    const std::string paced = run(dir, {"--speed", "4"}, "at four times the speed of a clock");
    require(contains(paced, "\"status\": \"passed\""), "at a speed:\n" + paced);

    // A dither that takes an integer value out of the variable's range stops before sending the
    // write. It is no step's write, so the step that fails is the first that is not decided, and
    // the message says which dither produced what value and that the command was not sent.
    const fs::path outside = scenario_ecus(o, "",
                                           "vehicle_sil_scenario: 2\n"
                                           "inputs:\n"
                                           "  Body.level: { dither: { square: { amplitude: 5, period_ms: 40, phase_deg: 180 } } }\n"
                                           "steps:\n"
                                           "  - set: { Body.level: 97 }\n"
                                           "  - at_ms: 100\n"
                                           "    expect: { Body.level: 92 }\n");
    const Captured failed = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--json"}, outside);
    expect_code(failed, 1, "a dither that leaves the range");
    const std::string why = scenario_json(lf(failed.standard_output));
    require(contains(why, "\"code\": \"scenario-write\"") &&
                contains(why, "the dither of Body.level (line 3) at 20 ms: combined value 102 is above its range 0 to 100; command not sent") &&
                contains(why, "\"value\": 102,\n              \"applied\": false,") &&
                contains(why, "        \"line\": 5,\n        \"kind\": \"set\",\n        \"text\": \"set Body.level = 97\",\n        \"status\": \"passed\","),
            "the failure of the dither:\n" + why);

    // The example with a dither (examples/ecu_main/scenarios/throttle_dither.yaml) passes, without
    // a finding; its timeline has the dither as a line of no step, and the base of every point.
    const fs::path timeline = dir / "throttle_dither.timeline.json";
    const Captured example = launch(o, {"run", "--strict", "simulation.yaml", "--stop-at-ms", "1000", "--scenario", "scenarios/throttle_dither.yaml", "--timeline",
                                        timeline.string()},
                                    o.example_dir);
    expect_code(example, 0, "run --strict simulation.yaml --scenario scenarios/throttle_dither.yaml");
    require(contains(lf(example.standard_output), "\nscenario scenarios/throttle_dither.yaml (throttle dither): passed, 8 of 8 steps passed\n") &&
                contains(lf(example.standard_output), "\npassed: 0 errors, 0 warnings, 0 notes"),
            "the example with a dither:\n" + lf(example.standard_output));
    const std::string file = lf(read_text(timeline));
    require(contains(file, "      \"variable\": \"Engine.engine.throttle\",\n      \"kind\": \"dither\",\n      \"line\": 10,\n"
                           "      \"step\": null,\n      \"from_ms\": 0,\n      \"to_ms\": null,\n      \"base\": null,\n"
                           "      \"base_source\": null,\n      \"shape\": {\n        \"type\": \"triangle\",\n        \"amplitude\": 2,\n"
                           "        \"period_ms\": 80\n      },\n") &&
                contains(file, "      \"columns\": [\"at_ms\", \"value\", \"base\"],\n      \"samples\": null,\n      \"first_ms\": null,\n"
                               "      \"last_ms\": null,\n      \"not_applied_from\": null,\n      \"points\": [\n        [0, 50, 50],\n"
                               "        [10, 51, 50],\n        [20, 52, 50],\n") &&
                contains(file, "      \"shape\": null,\n      \"text\": \"Engine.engine.throttle none\"\n"),
            "the timeline of the example with a dither:\n" + file);

    // The check lists what the text puts on the inputs (the block of docs/scenario.md), and so do
    // the JSON of the check and of the run; a scenario without a dither has no such list.
    const Captured checked = launch(o, {"check", "simulation.yaml", "--scenario", "scenarios/throttle_dither.yaml"}, o.example_dir);
    expect_code(checked, 0, "check simulation.yaml --scenario scenarios/throttle_dither.yaml");
    const std::string shown = lf(checked.standard_output);
    const std::string head = "\nscenario scenarios/throttle_dither.yaml (throttle dither): 8 steps\n\n";
    const auto listAt = shown.find(head);
    require(listAt != std::string::npos, "the check of the example with a dither:\n" + shown);
    const auto listEnd = shown.find("\n\n", listAt + head.size());
    expect_text(shown.substr(listAt + head.size(), listEnd + 1 - listAt - head.size()),
                block_after(o.docs / "scenario.md",
                            "<!-- vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_dither.yaml: the lines -->"),
                "the lines of check --scenario scenarios/throttle_dither.yaml");
    const std::string shape = "\"shape\": {\n          \"type\": \"triangle\",\n          \"amplitude\": 2,\n          \"period_ms\": 80\n"
                              "        },\n";
    // (What a line of the timeline file has too is written as there: the text with the variable,
    // the shape, the step; what the text does not say is null, and time_source says why.)
    const std::string lists = "    \"inputs\": [\n      {\n        \"variable\": \"Engine.engine.throttle\",\n        \"line\": 10,\n"
                              "        \"dither\": {\n          \"shape\": {\n            \"type\": \"triangle\",\n            \"amplitude\": 2,\n"
                              "            \"period_ms\": 80\n          },\n"
                              "          \"text\": \"Engine.engine.throttle triangle amplitude 2 period 80 ms\"\n        }\n      }\n    ],\n"
                              "    \"lines\": [\n      {\n        \"variable\": \"Engine.engine.throttle\",\n        \"kind\": \"dither\",\n"
                              "        \"line\": 10,\n        \"step\": null,\n        \"from_ms\": null,\n        \"to_ms\": null,\n"
                              "        \"time_source\": \"first_write\",\n        \"after_line\": null,\n        " + shape +
                              "        \"text\": \"Engine.engine.throttle triangle amplitude 2 period 80 ms\"\n      },\n";
    const Captured checkedJson = launch(o, {"check", "--json", "simulation.yaml", "--scenario", "scenarios/throttle_dither.yaml"}, o.example_dir);
    expect_code(checkedJson, 0, "check --json --scenario scenarios/throttle_dither.yaml");
    require(contains(lf(checkedJson.standard_output), "    \"steps\": 8,\n" + lists) &&
                contains(lf(checkedJson.standard_output),
                         "        \"kind\": \"ramp\",\n        \"line\": 21,\n        \"step\": 4,\n        \"from_ms\": null,\n"
                         "        \"to_ms\": null,\n        \"time_source\": \"after_wait\",\n        \"after_line\": 16,\n        \"shape\": {\n"
                         "          \"type\": \"ramp\",\n          \"to\": 80,\n          \"over_ms\": 300\n        },\n"
                         "        \"text\": \"Engine.engine.throttle to 80 over 300 ms\"\n") &&
                contains(lf(checkedJson.standard_output),
                         "        \"kind\": \"set\",\n        \"line\": 14,\n        \"step\": 1,\n        \"from_ms\": 0,\n        \"to_ms\": 0,\n"
                         "        \"time_source\": \"text\",\n        \"after_line\": null,\n        \"shape\": null,\n"
                         "        \"text\": \"Engine.engine.throttle = 50\"\n"),
            "the inputs and the lines in check --json:\n" + lf(checkedJson.standard_output));
    const Captured ranJson = launch(o, {"run", "--json", "simulation.yaml", "--stop-at-ms", "1000", "--scenario", "scenarios/throttle_dither.yaml"}, o.example_dir);
    expect_code(ranJson, 0, "run --json --scenario scenarios/throttle_dither.yaml");
    const std::string ranScenario = scenario_json(lf(ranJson.standard_output));
    require(!contains(ranScenario, "\"inputs\"") && !contains(ranScenario, "\"lines\""),
            "result.scenario does not duplicate static inputs/lines from check:\n" + ranScenario);
    require(contains(lf(ranJson.standard_output), "\"inputs\": ["),
            "check.scenario inside run --json still carries inputs and lines:\n" + lf(ranJson.standard_output));
    // The run's output for people begins with the check's part, and has the same list there.
    const Captured ran = launch(o, {"run", "simulation.yaml", "--stop-at-ms", "1000", "--scenario", "scenarios/throttle_dither.yaml"}, o.example_dir);
    expect_code(ran, 0, "run --scenario scenarios/throttle_dither.yaml");
    require(contains(lf(ran.standard_output),
                     head + block_after(o.docs / "scenario.md",
                                        "<!-- vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_dither.yaml: the lines -->") +
                         "\n"),
            "the lines in the output of run --scenario scenarios/throttle_dither.yaml:\n" + lf(ran.standard_output));
    // A scenario without a dither has none of it: empty lists in check.scenario (and not duplicated in
    // result.scenario), and no list in the output for people (whose text the test "scenario"
    // compares with docs/scenario.md).
    const std::vector<std::vector<std::string>> without = {
        {"check", "--json", "simulation.yaml", "--scenario", "scenarios/throttle_step.yaml"},
        {"run", "--json", "simulation.yaml", "--stop-at-ms", "1000", "--scenario", "scenarios/throttle_step.yaml"},
        {"serve", "--once", "simulation.yaml", "--stop-at-ms", "1000", "--scenario", "scenarios/throttle_step.yaml"},
    };
    for (const auto& args : without)
    {
        const Captured plain = launch(o, args, o.example_dir);
        expect_code(plain, 0, args[0] + " " + args[1] + " of a scenario without a dither");
        const std::string out = lf(plain.standard_output);
        // (Keys that only the lists have: other parts of the result have "inputs" and "timing" of their own.)
        require(!contains(out, "\"after_line\"") && !contains(out, "\"dither\"") && !contains(out, "first_write") && !contains(out, "\ninput "),
                "a scenario without a dither has no inputs and no lines (" + args[0] + " " + args[1] + "):\n" + out);
        if (args[0] == "check" && args[1] == "--json")
        {
            require(contains(out, "\n    \"inputs\": [],\n    \"lines\": []"),
                    "the lists are there, empty (check --json):\n" + out);
        }
        else if (args[0] == "run" && args[1] == "--json")
        {
            require(contains(out, "\n      \"inputs\": [],\n      \"lines\": []"),
                    "check.scenario lists are empty in run --json:\n" + out);
            const std::string sc = scenario_json(out);
            require(!contains(sc, "\"inputs\"") && !contains(sc, "\"lines\""),
                    "result.scenario omits inputs and lines in run --json:\n" + sc);
        }
        else if (args[0] == "serve")
        {
            require(contains(out, "\"inputs\":[],\"lines\":[]"),
                    "the lists are in the check event, empty:\n" + out);
        }
    }
    // A scenario that cannot be read has no lists to give: both are null.
    const fs::path copy = example_copy(o);
    write_file(copy / "unreadable.yaml", "vehicle_sil_scenario: 2\nsteps: [\n");
    const Captured unreadable = launch(o, {"check", "--json", "simulation.yaml", "--scenario", "unreadable.yaml"}, copy);
    expect_code(unreadable, 1, "check --json --scenario unreadable.yaml");
    require(contains(lf(unreadable.standard_output), "\n    \"inputs\": null,\n    \"lines\": null"),
            "a scenario that cannot be read has null for its inputs and lines:\n" + lf(unreadable.standard_output));
}

/// examples/ecu_main/simulation.live.yaml: the example's two ECUs at the speed of a clock, with no
/// stop_at_ms. It passes the check, runs past the 1000 ms at which simulation.yaml ends, never
/// ahead of the clock, and a stop command ends it as a stopped run (0), both ECUs with 0.
void live(const Options& o)
{
    const fs::path dir = o.example_dir;
    // The same simulation as simulation.yaml but for the end and the speed (comments aside).
    const auto settings = [&](const std::string& name) {
        std::istringstream in(lf(read_text(dir / name)));
        std::string all;
        for (std::string line; std::getline(in, line);)
        {
            all += line.rfind('#', 0) == 0 ? "" : line + "\n";
        }
        return all;
    };
    const std::string base = settings("simulation.yaml");
    require(!contains(base, "stop_at_ms:"), "workbench examples keep the stop time in the run");
    require(!contains(settings("simulation.live.yaml"), "speed:"), "live example keeps the speed in the run");
    require(lf(read_text(dir / "simulation.live.dashboard.yaml")) == lf(read_text(dir / "simulation.dashboard.yaml")),
            "simulation.live.dashboard.yaml in the build tree is the copy of simulation.dashboard.yaml");

    const Captured checked = launch(o, {"check", "simulation.live.yaml"}, dir);
    expect_code(checked, 0, "check simulation.live.yaml");
    require(contains(lf(checked.standard_output), "\npassed: 0 errors, 0 warnings, 0 notes\n"),
            "the check of simulation.live.yaml has no finding:\n" + checked.standard_output);

    const auto began = std::chrono::steady_clock::now();
    Live run(o, dir, {"serve", "--once", "--stdin-commands", "--speed", "1", "simulation.live.yaml"});
    run.wait_for({"\"phase\":\"running\""});
    // Past the end of simulation.yaml. (Events of the time come at most every 100 ms.)
    std::int64_t reached = 0;
    for (std::size_t n = 1; reached <= 1000; ++n)
    {
        run.wait_for_count({"\"event\":\"time\""}, n);
        reached = std::stoll(value_of(events_with(run.lines(), {"\"event\":\"time\""})[n - 1], "sim_ms"));
    }
    // Speed 1 is a bound on one side: the virtual time is never ahead of the clock.
    const auto waited = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - began).count();
    require(reached <= waited, "at speed 1, " + std::to_string(reached) + " ms of virtual time took only " +
                                   std::to_string(waited) + " ms");
    run.write("{\"command\":\"stop\"}\n");
    const auto [status, lines] = run.finish();
    require(status.has_value() && status->code == 0 && !status->signal,
            "the launcher ends with 0 when stopped, not " + code_text(status));
    const std::string& result = lines.back();
    require(contains(result, "\"result\":\"stopped\",\"end\":\"stopped\",\"ok\":true,") && contains(result, "\"interrupted_by\":\"stop command\""),
            "the result of the stopped run:\n" + result);
    for (const std::string name : {"Engine", "Dashboard"})
    {
        require(contains(result, "{\"name\":\"" + name + "\",\"required\":true,\"enabled\":true,\"manual\":false,\"for_network\":null,\"ended\":\"exited\","
                                                          "\"exit_code\":0,"),
                name + " ended by itself with 0:\n" + result);
    }
}

void scenario_disconnect(const Options& o)
{
    // Engine off its bus at 300 ms: its last speed is the one of 200 ms, so the dashboard says it is
    // lost after 500 ms (the sample of 510 ms). Back at 520 ms: the speed of 600 ms arrives.
    const auto run = [&](std::vector<std::string> more, const std::string& what) {
        std::vector<std::string> args{"run", "simulation.yaml", "--stop-at-ms", "1000", "--scenario", "scenarios/engine_disconnect.yaml", "--json"};
        args.insert(args.end(), more.begin(), more.end());
        const Captured r = launch(o, args, o.example_dir);
        expect_code(r, 0, what);
        return scenario_json(lf(r.standard_output));
    };
    const std::string fastest = run({}, "as fast as possible");
    require(contains(fastest, "\"status\": \"passed\"") && contains(fastest, "\"over_at_ms\": 610,"),
            "the scenario passes, and is over at 610 ms:\n" + fastest);
    for (const auto& [line, at] : std::vector<std::pair<int, int>>{{9, 300}, {11, 505}, {13, 520}, {14, 605}})
    {
        const std::string expected = "\"at_ms\": " + std::to_string(at) + ",";
        const auto step = fastest.find("\"line\": " + std::to_string(line) + ",");
        const auto decided = step == std::string::npos ? step : fastest.find("\"at_ms\": ", step);
        require(decided != std::string::npos && fastest.compare(decided, expected.size(), expected) == 0,
                "line " + std::to_string(line) + " is decided at " + std::to_string(at) + " ms:\n" + fastest);
    }
    expect_text(run({"--speed", "4"}, "at four times real time"), fastest, "at a speed");
}

void ethernet(const Options& o)
{
    // examples/ethernet is next to examples/ecu_main in the build tree.
    const fs::path dir = o.example_dir / ".." / "ethernet";
    const Captured checked = launch(o, {"check", "simulation.yaml"}, dir);
    expect_code(checked, 0, "check of the Ethernet example");
    expect_text(lf(checked.standard_output),
                "simulation.yaml: 2 participants, 1 network\n"
                "\n"
                "participant  step   networks\n"
                "Sensor       10 ms  ETH (ethernet 02:00:00:00:00:01)\n"
                "Display      5 ms   ETH (ethernet 02:00:00:00:00:02)\n"
                "\n"
                "network  kind      participants\n"
                "ETH      ethernet  Sensor, Display\n"
                "\n"
                "passed: 0 errors, 0 warnings, 0 notes\n",
                "check of the Ethernet example");
    const auto run = [&](std::vector<std::string> more, const std::string& what) {
        std::vector<std::string> args{"run", "simulation.yaml", "--stop-at-ms", "1000", "--scenario", "scenarios/exchange.yaml", "--json"};
        args.insert(args.end(), more.begin(), more.end());
        const Captured r = launch(o, args, dir);
        expect_code(r, 0, what);
        return scenario_json(lf(r.standard_output));
    };
    const std::string fastest = run({}, "as fast as possible");
    require(contains(fastest, "\"status\": \"passed\""), "the scenario passes:\n" + fastest);
    expect_text(run({"--speed", "4"}, "at four times real time"), fastest, "at a speed");
}

/// An expect beside a ramp in a real run: true all through the ramp, the time and the value of the
/// sample that breaks it, and an expect that is not checked where its variable is absent while the
/// ramp runs.
void scenario_expect_beside(const Options& o)
{
    // Body.level goes 20, 21, ... from 100 ms, one more each 10 ms, and is 30 at the end, 200 ms.
    const auto steps = [](const std::string& expect) {
        return "vehicle_sil_scenario: 2\nsteps:\n"
               "  - set: { Body.level: 20 }\n"
               "  - at_ms: 100\n"
               "    ramp: { Body.level: { to: 30, over_ms: 100 } }\n"
               "    expect: { Body.level: " + expect + " }\n"
               "  - expect: { Body.level: 30, Body.level_changed_at_ms: 200 }\n";
    };
    const fs::path dir = scenario_ecus(o, "", steps("{ ge: 20, le: 30 }"));
    const Captured passed = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--json"}, dir);
    expect_code(passed, 0, "a ramp with an expect beside it");
    const std::string held = scenario_json(lf(passed.standard_output));
    require(contains(held, "        \"kind\": \"ramp\",\n"
                           "        \"text\": \"ramp Body.level to 30 over 100 ms, expecting Body.level ge 20, le 30\",\n"
                           "        \"status\": \"passed\",\n        \"start_ms\": 100,\n        \"at_ms\": 200,\n"
                           "        \"end_ms\": 200,") &&
                !contains(held, "expect_skipped"),
            "the ramp with its expect in the JSON:\n" + held);

    scenario_ecus(o, "", steps("{ le: 25 }"));
    const Captured broken = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--json"}, dir);
    expect_code(broken, 1, "a ramp whose expect breaks");
    const std::string why = scenario_json(lf(broken.standard_output));
    require(contains(why, "\"code\": \"scenario-failed\",\n        \"message\": \"not true during the ramp (from 100 ms to 200 ms): "
                          "at 160 ms Body.level le 25, but it was 26 (its sample of 160 ms)\""),
            "the failure of the expect beside the ramp:\n" + why);

    // Where the variable of the expect is absent, the ramp runs and its expect is not checked.
    write_file(dir / "sim.yaml", "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                                 "  - name: Body\n    command: [" + ecu(o) + "]\n"
                                 "    variables:\n      body.heater: { absent: true }\n"
                                 "  - name: Door\n    command: [" + ecu(o) + "]\n");
    write_file(dir / "s.yaml", steps("{ le: 30 }, Body.body.heater: true"));
    const std::string reason = "Body.body.heater is absent: participant 'Body' does not have it in this configuration (absent: true in "
                               "its variables)";
    const Captured checked = launch(o, {"check", "sim.yaml", "--scenario", "s.yaml"}, dir);
    expect_code(checked, 0, "check of an expect beside a ramp with an absent variable");
    require(contains(lf(checked.standard_output), "\nscenario s.yaml: 3 steps (1 expect not checked)\n") &&
                contains(lf(checked.standard_output), "\nwarning: s.yaml:4: the ramp runs; its expect is not checked (ramp Body.level to "
                                                      "30 over 100 ms, expect not checked: Body.body.heater; Body.level le 30): " +
                                                          reason + " [scenario-mixed-absent]\n"),
            "the warning of the check:\n" + lf(checked.standard_output));
    const Captured text = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml"}, dir);
    expect_code(text, 0, "run of an expect beside a ramp with an absent variable");
    require(contains(lf(text.standard_output), "\nscenario s.yaml: passed, 3 of 3 steps passed, 1 expect not checked\n") &&
                contains(lf(text.standard_output), "\nline 4 expect not checked: " + reason + "\n"),
            "the summary and the line under the table:\n" + lf(text.standard_output));
    const Captured json = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--json"}, dir);
    expect_code(json, 0, "run --json of an expect beside a ramp with an absent variable");
    require(contains(scenario_json(lf(json.standard_output)), "        \"code\": null,\n        \"message\": null,\n"
                                                              "        \"expect_skipped\": \"" + reason + "\"\n") &&
                contains(scenario_json(lf(json.standard_output)), "\n    \"unchecked_expects\": 1,\n    \"steps\": [\n"),
            "expect_skipped and unchecked_expects in the JSON:\n" + scenario_json(lf(json.standard_output)));
    // vehicle_sil_launch test does not show such a run as a plain pass.
    fs::create_directories(dir / "scn");
    fs::copy_file(dir / "s.yaml", dir / "scn" / "ramp.yaml", fs::copy_options::overwrite_existing);
    const Captured table = launch(o, {"test", "sim.yaml", "scn"}, dir);
    expect_code(table, 0, "test with an expect that is not checked");
    require(contains(lf(table.standard_output), "scn/ramp.yaml  passed  1 expect was not checked, 1 warning\n"),
            "the table of the test:\n" + lf(table.standard_output));
    const Captured tested = launch(o, {"test", "sim.yaml", "scn", "--json"}, dir);
    expect_code(tested, 0, "test --json with an expect that is not checked");
    require(contains(lf(tested.standard_output), "\"reason\": \"1 expect was not checked, 1 warning\"") &&
                contains(lf(tested.standard_output), "\"unchecked_expects\": 1,"),
            "the JSON of the test:\n" + lf(tested.standard_output));
}

void scenario_failures(const Options& o)
{
    const std::string head = "vehicle_sil_scenario: 2\nsteps:\n";
    {
        // A wait that times out: the run fails, and says the line, the time and the value.
        const fs::path dir = scenario_ecus(o, "",
                                           head + "  - set: { Body.level: 5 }\n"
                                                  "  - wait_until: { Body.ticks: { ge: 10 }, Body.level: 6 }\n"
                                                  "    timeout_ms: 100\n"
                                                  "  - set: { Body.level: 7 }\n");
        const Captured run = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml"}, dir);
        expect_code(run, 1, "a wait that times out");
        const std::string out = lf(run.standard_output);
        require(contains(out, "run: the simulation ran until the scenario was over (110 ms) and ended\n") &&
                    contains(out, "scenario s.yaml: FAILED, 1 of 3 steps passed\n") &&
                    contains(out, "error: s.yaml:4: wait_until Body.ticks ge 10; Body.level eq 6 (timeout 100 ms): timed out at 100 ms "
                                  "(100 ms after 0 ms): Body.level eq 6, but it was 5 (its sample of 100 ms) [scenario-timeout]\n") &&
                    contains(out, "\nfailed: 1 error, 0 warnings, 0 notes\n"),
                "the failure in the text:\n" + out);
        // The failed step's line while the run lasts: the result, the time and why.
        const std::string err = lf(run.standard_error);
        require(contains(err, "\n[vehicle_sil_launch] scenario: line 4: wait_until Body.ticks ge 10; Body.level eq 6 (timeout 100 ms): "
                              "FAILED at 100 ms (timed out at 100 ms (100 ms after 0 ms): Body.level eq 6, but it was 5 (its sample of "
                              "100 ms))\n"),
                "the failed step's line on stderr:\n" + err);
        const Captured json = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--json"}, dir);
        expect_code(json, 1, "a wait that times out, --json");
        const std::string j = lf(json.standard_output);
        require(contains(j, "\"code\": \"scenario-timeout\",\n      \"file\": \"s.yaml\",\n      \"line\": 4,") &&
                    contains(j, "\"status\": \"failed\",\n    \"over_at_ms\": 110,") && contains(j, "\"status\": \"not_run\","),
                "the failure in the JSON:\n" + j);
        // The same at a speed.
        const Captured paced = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--json", "--speed", "2"}, dir);
        expect_code(paced, 1, "a wait that times out, at a speed");
        expect_text(scenario_json(lf(paced.standard_output)), scenario_json(j), "the failed scenario at a speed");
    }
    {
        // stop_at_ms ends the run and leaves the pending check undecided.
        const fs::path dir = scenario_ecus(o, "# run-option --stop-at-ms 100\n",
                                           head + "  - at_ms: 50\n    set: { Body.level: 5 }\n"
                                                  "  - at_ms: 90\n    expect: { Body.level: 5 }\n"
                                                  "  - wait_until: { Body.level: 6 }\n    timeout_ms: 1000\n");
        const Captured run = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml"}, dir);
        expect_code(run, 5, "stop_at_ms before the end of the scenario");
        const std::string out = lf(run.standard_output);
        require(contains(out, "run: the simulation ran to stop_at_ms (100 ms) and ended\n") &&
                    contains(out, "scenario s.yaml: incomplete, 2 of 3 steps passed\n") &&
                    contains(out, "the run reached the requested stop_at_ms [scenario-incomplete]"),
                "out of time:\n" + out);
    }
    {
        // An ECU fails in the middle: its failure ends the run as always, and the scenario is incomplete.
        const fs::path dir = scenario_ecus(o, "",
                                           head + "  - set: { Body.level: 5 }\n"
                                                  "  - wait_until: { Door.level: 6 }\n    timeout_ms: 5000\n",
                                           "throw-at-ms 100");
        const Captured run = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml"}, dir);
        expect_code(run, 1, "an ECU fails during the scenario");
        const std::string out = lf(run.standard_output);
        require(contains(out, "run: the simulation was aborted: participant 'Body' failed\n") &&
                    contains(out, "scenario s.yaml: incomplete, 1 of 2 steps passed\n") && contains(out, "participant 'Body': it failed while the simulation was running") &&
                    contains(out, "show what it wrote [participant-failed]\n") &&
                    contains(out, "error: s.yaml:4: the scenario did not get to its end: the simulation ended at ") &&
                    contains(out, " when 1 of 2 steps had passed and the step at line 4 (wait_until Door.level eq 6 (timeout 5000 "
                                  "ms)) was not decided yet; the other findings and the lines above say why the simulation ended "
                                  "[scenario-incomplete]\n"),
                "an incomplete scenario:\n" + out);
    }
    {
        // The ECU that a ramp writes to dies (exit code 7) at some real time. As fast as possible,
        // the scenario's next write to it fails before the launcher's look at the processes; at a
        // slow speed, the look comes first. Either way: the participant's failure is the result,
        // with its exit code, and the scenario did not finish.
        const fs::path dir = scenario_ecus(o, "",
                                           head + "  - set: { Body.level: 0 }\n"
                                                  "  - ramp: { Body.level: { to: 100, over_ms: 3000000 } }\n",
                                           "exit-after-wall-ms 300 7");
        for (const std::string speed : {"max", "0.05", "max"})
        {
            const Captured run = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--speed", speed}, dir);
            expect_code(run, 1, "the written ECU dies, speed " + speed);
            const std::string out = lf(run.standard_output);
            require(contains(out, "run: the simulation was aborted: participant 'Body' failed\n") &&
                        contains(out, "scenario s.yaml: incomplete, 1 of 2 steps passed\n") &&
                        contains(out, "participant 'Body': it failed while the simulation was running, and the launcher aborted the "
                                      "simulation: its process exited with code 7") &&
                        contains(out, "error: s.yaml:4: the scenario did not get to its end: ") && !contains(out, "scenario-write") &&
                        !contains(out, "was not taken by") && contains(out, "\nfailed: 2 errors, "),
                    "the written ECU dies, speed " + speed + ":\n" + out + run.standard_error);
        }
        log("CHECK a participant's failure comes before the scenario's -> ok");
    }
    {
        // A stop command in the middle: stopped in order; the scenario is incomplete, which is the
        // result (5), and the finding that says where it got to is a note, not an error.
        const fs::path dir = scenario_ecus(o, "",
                                           head + "  - set: { Body.level: 5 }\n"
                                                  "  - wait_until: { Door.level: 6 }\n    timeout_ms: 600000\n");
        Live live(o, dir, {"serve", "--once", "--stdin-commands", "--scenario", "s.yaml", "--speed", "1", "sim.yaml"});
        live.wait_for({"\"event\":\"scenario_step\"", "\"line\":4,", "\"status\":\"running\""});
        live.write("{\"command\":\"stop\"}\n");
        const auto [status, lines] = live.finish();
        require(status && status->code == 5, "a stop command during a scenario: 5, not " + code_text(status));
        const std::string& result = lines.back();
        require(contains(result, "\"result\":\"incomplete\",\"end\":\"stopped\",\"ok\":false,\"message\":\"The run was stopped by a stop request "
                                 "before the scenario reached its end, so the scenario has no verdict\",\"strict\":false,\"errors\":0,") &&
                    contains(result, "\"simulation\":\"interrupted\"") &&
                    contains(result, "{\"severity\":\"note\",\"code\":\"scenario-incomplete\"") &&
                    contains(result, "; the run was stopped by a stop request before the scenario's end\"") &&
                    contains(result, "\"name\":null,\"status\":\"incomplete\",\"over_at_ms\":null,") &&
                    contains(result, "\"status\":\"unfinished\""),
                "the stopped scenario:\n" + result);
        log("CHECK a stop command during a scenario -> ok");
    }
    {
        // An ECU hangs in a step while the scenario writes to it: --timeout-ms ends the run, and
        // the scenario's thread with it.
        const fs::path dir = scenario_ecus(o, "# run-option --participant-stop-timeout-ms 500\n",
                                           head + "  - set: { Body.level: 0 }\n"
                                                  "  - ramp: { Body.level: { to: 100, over_ms: 2000 } }\n",
                                           "hang-at-ms 50");
        const Captured run = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--timeout-ms", "1500"}, dir);
        expect_code(run, 1, "--timeout-ms during a scenario");
        const std::string out = lf(run.standard_output);
        require(contains(out, "run: the simulation was aborted: it did not end within --timeout-ms (1500 ms)\n") &&
                    contains(out, "scenario s.yaml: incomplete, 1 of 2 steps passed\n") &&
                    contains(out, "error: s.yaml:4: the scenario did not get to its end: "),
                "--timeout-ms during a scenario:\n" + out);
    }
    {
        // A scenario with errors: the check fails, and nothing is started. check says the same.
        const fs::path dir = scenario_ecus(o, "",
                                           head + "  - set: { Body.levl: 5 }\n"
                                                  "  - at_ms: 10\n    set: { Body.gain: 1, Door.ticks: 2 }\n");
        const std::string errors = "error: s.yaml:3: 'Body.levl': participant 'Body' has no variable 'levl': did you mean 'Body.level'? "
                                   "(vehicle_sil_launch check --json lists the variables) [scenario-variable]\n"
                                   "error: s.yaml:5: Body.gain is a parameter: it can be written only before the first step, that is "
                                   "with set in a step at 0 (at_ms: 0, or the first steps without a time), not at 10 ms [scenario-not-writable]\n"
                                   "error: s.yaml:5: Door.ticks is an output of its ECU: it can be read (expect, wait_until), not "
                                   "written; write one of the ECU's inputs instead [scenario-not-writable]\n";
        const Captured run = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml"}, dir);
        expect_code(run, 1, "run with a scenario that has errors");
        require(contains(lf(run.standard_output), errors) && contains(lf(run.standard_output), "nothing was started: the check found errors") &&
                    !contains(run.standard_error, "starting Body"),
                "nothing is started:\n" + run.standard_output + run.standard_error);
        const Captured check = launch(o, {"check", "sim.yaml", "--scenario", "s.yaml"}, dir);
        expect_code(check, 1, "check with a scenario that has errors");
        require(contains(lf(check.standard_output), errors) && contains(lf(check.standard_output), "\nfailed: 3 errors, 0 warnings, 0 notes\n"),
                check.standard_output);
        // A participant that is left out, and a file that is not there.
        write_file(dir / "s.yaml", head + "  - expect: { Door.level: 0 }\n");
        const Captured disabled = launch(o, {"check", "sim.yaml", "--scenario", "s.yaml", "--disable", "Door"}, dir);
        expect_code(disabled, 1, "a scenario that uses a disabled participant");
        require(contains(lf(disabled.standard_output),
                         "error: s.yaml:3: 'Door.level': participant 'Door' is left out of this run (enabled: false, or --disable): "
                         "take it in (--enable Door), or run a scenario that does not use it [scenario-variable]\n"),
                disabled.standard_output);
        const Captured missing = launch(o, {"run", "sim.yaml", "--scenario", "none.yaml", "--json"}, dir);
        expect_code(missing, 1, "a scenario file that does not exist");
        require(contains(lf(missing.standard_output), "\"code\": \"file\",\n        \"file\": \"none.yaml\",") &&
                    contains(lf(missing.standard_output), "the scenario file does not exist: check the path given with --scenario"),
                missing.standard_output);
    }
    {
        // The command line.
        const fs::path dir = scenario_ecus(o, "", head + "  - set: { Body.level: 5 }\n");
        Captured run = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--stdin-commands", "--start-paused"}, dir);
        expect_code(run, 4, "--scenario with --start-paused");
        require(contains(run.standard_error, "error: --scenario cannot be used with --start-paused: the scenario writes its values "
                                             "for 0 before the first step and runs by itself; pause and step it with "
                                             "--stdin-commands or from a Control Server client (--control) if needed\n"),
                run.standard_error);
        run = launch(o, {"run", "sim.yaml", "--scenario"}, dir);
        expect_code(run, 4, "--scenario without a file");
        const Captured version = launch(o, {"version", "--json"}, dir);
        require(contains(version.standard_output, "\"scenario\""), "version --json lists the feature scenario");
        // With --control: a build with the control server serves it during the scenario (its
        // clients read and move the time, and do not write; tests/control_server/test_launcher.py),
        // and says so in its features.
        const bool server = contains(version.standard_output, "\"control-server\"");
        require(server == contains(version.standard_output, "\"scenario-control\"") &&
                    server == contains(version.standard_output, "\"scenario-time\"") &&
                    server == contains(version.standard_output, "\"initial-control-v1\""),
                "version --json lists scenario-control, scenario-time and initial-control-v1 exactly with control-server: " +
                    version.standard_output);
        run = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--control", "0"}, dir);
        if (server)
        {
            expect_code(run, 0, "--scenario with --control");
            require(contains(run.standard_error, "control server at 127.0.0.1:") && contains(run.standard_error, "scenario: "),
                    run.standard_error);
            run = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--control", "0", "--start-paused"}, dir);
            expect_code(run, 4, "--scenario with --control and --start-paused");
            require(contains(run.standard_error, "error: --scenario cannot be used with --start-paused: "), run.standard_error);
        }
        else
        {
            expect_code(run, 4, "--scenario with --control, without the control server");
            require(contains(run.standard_error, "error: --control needs a vehicle_sil_launch built with the control server"),
                    run.standard_error);
        }
    }
    {
        // end_ms holds the scenario cleanly, and request after_scenario: "pause" with --stdin-commands
        // hands over at end_ms and waits paused until stdin sends stop.
        const fs::path dir = scenario_ecus(o, "",
                                           "vehicle_sil_scenario: 2\nname: handover stdin\nend_ms: 40\nsteps:\n"
                                           "  - at_ms: 0\n    set: { Body.level: 25 }\n"
                                           "  - at_ms: 30\n    expect: { Body.level: 25 }\n");
        write_file(dir / "handover.request.json",
                   "{\"vehicle_sil_run_request\": 1, \"scenario\": \"s.yaml\", \"after_scenario\": \"pause\"}");
        Live live(o, dir, {"serve", "--once", "--request", "handover.request.json", "sim.yaml"});
        const std::string state = live.wait_for({"\"event\":\"state\"", "\"handed_over\":true", "\"scenario_over_at_ms\":40"});
        require(contains(state, "\"paused\":true"), "handover state paused:\n" + state);
        live.write("{\"command\":\"stop\"}\n");
        const auto [status, lines] = live.finish();
        require(status && status->code == 0, "handover via stdin-commands stopped by stdin: " + code_text(status));
        const std::string& result = lines.back();
        require(contains(result, "\"result\":\"stopped\",\"end\":\"stopped\",\"ok\":true,") &&
                    contains(result, "\"scenario\":{\"file\":\"s.yaml\",\"name\":\"handover stdin\",\"status\":\"passed\","
                                     "\"over_at_ms\":40,\"end_ms\":40,"),
                "result event reports scenario passed at 40 ms and run stopped:\n" + result);
        log("CHECK end_ms and after_scenario: pause handover via stdin-commands -> ok");
    }
    {
        // Dither grid write failing in (last_step_at, end_ms] after all steps already passed:
        // fails at scenario level without mutating a Passed step or emitting a contradictory event.
        const fs::path dir = scenario_ecus(o, "",
                                           "vehicle_sil_scenario: 2\n"
                                           "end_ms: 80\n"
                                           "inputs:\n"
                                           "  Body.level: { dither: { square: { amplitude: 5, period_ms: 80, phase_deg: 180 } } }\n"
                                           "steps:\n"
                                           "  - at_ms: 0\n    set: { Body.level: 97 }\n"
                                           "  - at_ms: 0\n    expect: { Body.level: 92 }\n");
        const Captured events = launch(o, {"serve", "--once", "--scenario", "s.yaml", "sim.yaml"}, dir);
        expect_code(events, 1, "serve --once dither grid failure after all steps passed");
        std::vector<std::string> step_events;
        std::istringstream in(lf(events.standard_output));
        std::string last_line;
        for (std::string line; std::getline(in, line);)
        {
            if (contains(line, "\"event\":\"scenario_step\""))
            {
                step_events.push_back(line);
                require(!contains(line, "\"status\":\"failed\""),
                        "no scenario_step event may be failed when all steps passed:\n" + line);
            }
            if (!line.empty())
            {
                last_line = line;
            }
        }
        require(std::any_of(step_events.begin(), step_events.end(),
                            [](const std::string& l) { return contains(l, "\"index\":2") && contains(l, "\"status\":\"passed\""); }),
                "step 2 emitted passed:\n" + events.standard_output);
        require(contains(last_line, "\"result\":\"failed\"") && contains(last_line, "\"code\":\"scenario-write\"") &&
                    contains(last_line, "\"status\":\"failed\",\"over_at_ms\":") &&
                    !contains(last_line, "\"status\":\"failed\",\"start_ms\":"),
                "result event reports scenario-level failure without mutating steps:\n" + last_line);

        const Captured run = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--json", "--timeline", "tl.json"}, dir);
        expect_code(run, 1, "run --json --timeline dither grid failure after all steps passed");
        const std::string sc_json = scenario_json(lf(run.standard_output));
        require(contains(sc_json, "\"status\": \"failed\"") && !contains(sc_json, "\"status\": \"failed\",\n        \"start_ms\""),
                "run --json keeps all steps passed:\n" + sc_json);
        require(contains(run.standard_output, "\"code\": \"scenario-write\"") &&
                    contains(run.standard_output,
                             "the dither of Body.level (line 4) at 40 ms: combined value 102 is above its range 0 to 100; command not sent"),
                "run --json emits scenario-write finding:\n" + run.standard_output);
        const std::string tl = lf(read_text(dir / "tl.json"));
        require(contains(tl, "\"status\": \"failed\"") && contains(tl, "\"failed_at_ms\": 40,") &&
                    contains(tl, "\"recorded_to_ms\": 40,") && contains(tl, "\"not_applied_from\": null,") &&
                    contains(tl, "[30, 92, 97]\n      ]") && !contains(tl, "[40, 102") &&
                    contains(tl, "\"code\": \"scenario-write\"") && contains(tl, "\"failed_line\": 4") &&
                    !contains(tl, "\"status\": \"failed\",\n      \"start_ms\""),
                "timeline.json keeps steps passed and records authoritative scenario.failed_at_ms and unsent write at 40 ms:\n" +
                    tl);
        log("CHECK dither grid failure after all steps passed -> ok");
    }
    {
        // after_scenario: "pause" with a time-locked bridge is refused (outside-real-time);
        // with time_policy: "free" it emits outside-not-real-time note.
        const fs::path dir = scenario_dir(
            o,
            "vehicle_sil_simulation: 3\n"
            "networks: []\n"
            "participants:\n"
            "  - name: Body\n"
            "    command: [" + ecu(o) + "]\n"
            "  - name: Gateway\n"
            "    role: bridge\n"
            "    describe: false\n"
            "    required: false\n"
            "    command: [" + helper(o) + "]\n",
            {{"Body", "scenario-variables"}});
        write_file(dir / "s.yaml", "vehicle_sil_scenario: 2\nend_ms: 40\nsteps:\n  - at_ms: 0\n    set: { Body.level: 10 }\n");
        write_file(dir / "rt.request.json",
                   "{\"vehicle_sil_run_request\": 1, \"scenario\": \"s.yaml\", \"after_scenario\": \"pause\"}");
        write_file(dir / "free.request.json",
                   "{\"vehicle_sil_run_request\": 1, \"scenario\": \"s.yaml\", \"after_scenario\": \"pause\", "
                   "\"time_policy\": \"free\"}");

        const Captured chk_rt = launch(o, {"check", "sim.yaml", "--json", "--request", "rt.request.json"}, dir);
        expect_code(chk_rt, 1, "check with bridge + after_scenario: pause");
        require(contains(chk_rt.standard_output, "\"code\": \"outside-real-time\""),
                "check refuses after_scenario pause under time lock:\n" + chk_rt.standard_output);

        const Captured run_rt = launch(o, {"run", "sim.yaml", "--json", "--request", "rt.request.json", "--stdin-commands"}, dir);
        expect_code(run_rt, 1, "run with bridge + after_scenario: pause");
        require(contains(run_rt.standard_output, "\"result\": \"check_failed\"") &&
                    contains(run_rt.standard_output, "\"code\": \"outside-real-time\""),
                "run refuses after_scenario pause under time lock:\n" + run_rt.standard_output);

        const Captured chk_free = launch(o, {"check", "sim.yaml", "--json", "--request", "free.request.json"}, dir);
        expect_code(chk_free, 0, "check with bridge + time_policy: free + after_scenario: pause");
        require(contains(chk_free.standard_output, "\"code\": \"outside-not-real-time\""),
                "check emits outside-not-real-time note under free time_policy:\n" + chk_free.standard_output);
        log("CHECK after_scenario: pause respects time_lock -> ok");
    }
    {
        // Runtime variable-to-variable comparisons across real SIL Kit ECUs: pass and two-variable failure with --timeline.
        const fs::path dir = scenario_ecus(o, "",
                                           head + "  - set: { Body.level: 35, Door.level: 35 }\n"
                                                  "  - expect: { Body.level: { variable: Door.level } }\n"
                                                  "    hold_for_ms: 20\n"
                                                  "  - set: { Door.level: 40 }\n"
                                                  "  - expect: { Body.level: { eq: { variable: Door.level } } }\n");
        const Captured run = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--timeline", "cmp.timeline.json"}, dir);
        expect_code(run, 1, "run variable-to-variable failure with --timeline");
        const std::string out = lf(run.standard_output);
        require(contains(out, "it was 35 (its sample of 20 ms) while Door.level was 40 (its sample of 20 ms)"),
                "two-variable failure message in real run:\n" + out);
        const std::string tl = lf(read_text(dir / "cmp.timeline.json"));
        require(contains(tl, "\"value\": null,\n                \"variable\": \"Door.level\"") &&
                    contains(tl, "\"compared\": [\n              {\n                \"variable\": \"Door.level\",\n"
                                 "                \"value\": 40,\n                \"sample_ms\": 20\n              }\n            ]"),
                "timeline.json variable-to-variable watch and failed compared in real run:\n" + tl);
        log("CHECK runtime variable-to-variable comparison in real SIL Kit run -> ok");
    }
}

void dynamic_scenarios(const Options& o)
{
    const fs::path dir = scenario_ecus(o, "", "vehicle_sil_scenario: 2\nsteps:\n  - set: { Body.level: 1 }\n");
    write_file(dir / "file_case.yaml",
               "vehicle_sil_scenario: 2\n"
               "name: file with case\n"
               "params:\n"
               "  target: 10\n"
               "cases:\n"
               "  low:\n"
               "    params: { target: 20 }\n"
               "  high:\n"
               "    params: { target: 40 }\n"
               "steps:\n"
               "  - set: { Body.level: \"${target}\" }\n"
               "  - expect: { Body.level: \"${target}\" }\n");

    // 1. Multi-run `serve`: free-run <-> scenarios, inline ramp without from:, refusals, failure recovery,
    //    scenario-busy, mid-scenario stop, and allow_scenarios: false isolation.
    {
        Live serve(Live::Raw{}, o, dir, {"serve", "sim.yaml"});
        serve.wait_for({"\"event\":\"hello\""});
        serve.write("{\"command\":\"prepare\",\"id\":1}\n");
        const std::string prep = serve.wait_for({"\"event\":\"prepare\"", "\"id\":1"});
        require(contains(prep, "\"accepted\":true"), "prepare accepted:\n" + prep);

        // --- Run 1: allow_scenarios: true, two passing scenarios (file+case+params, then inline ramp) ---
        serve.write("{\"command\":\"run\",\"id\":2,\"intent\":{\"allow_scenarios\":true,\"speed\":\"max\"}}\n");
        const std::string run1_start = serve.wait_for({"\"event\":\"run_start\"", "\"id\":2"});
        const std::string run1 = value_of(run1_start, "run");
        require(!run1.empty(), "run1 id:\n" + run1_start);
        serve.wait_for({"\"run\":\"" + run1 + "\"", "\"event\":\"phase\"", "\"phase\":\"running\""});

        // Submit scenario #1 from file with case + params override.
        serve.write("{\"command\":\"run_scenario\",\"id\":10,\"run\":\"" + run1 +
                    "\",\"scenario\":\"file_case.yaml\",\"case\":\"high\",\"params\":{\"target\":42}}\n");
        const std::string c10 = serve.wait_for({"\"event\":\"command\"", "\"id\":10"});
        require(contains(c10, "\"accepted\":true"), "scenario #1 accepted:\n" + c10);
        const std::string s1_start = serve.wait_for({"\"event\":\"scenario_start\"", "\"scenario_id\":1"});
        require(contains(s1_start, "\"id\":10") && contains(s1_start, "\"case\":\"high\""),
                "scenario #1 start:\n" + s1_start);
        const std::string s1_res = serve.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":1"});
        require(contains(s1_res, "\"status\":\"passed\"") && contains(s1_res, "\"start_ms\":"),
                "scenario #1 passed:\n" + s1_res);

        // Invalid YAML & Causality::Parameter write refused with scenario-check-failed.
        serve.write("{\"command\":\"run_scenario\",\"id\":11,\"run\":\"" + run1 +
                    "\",\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n  - set: { Body.no_such: 1 }\\n\"}\n");
        const std::string c11 = serve.wait_for({"\"event\":\"command\"", "\"id\":11"});
        require(contains(c11, "\"accepted\":false") && contains(c11, "\"reason\":\"scenario-check-failed\""),
                "unknown var refused:\n" + c11);

        serve.write("{\"command\":\"run_scenario\",\"id\":12,\"run\":\"" + run1 +
                    "\",\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n  - set: { Body.gain: 5 }\\n\"}\n");
        const std::string c12 = serve.wait_for({"\"event\":\"command\"", "\"id\":12"});
        require(contains(c12, "\"accepted\":false") && contains(c12, "\"reason\":\"scenario-check-failed\""),
                "parameter write refused:\n" + c12);

        // Submit scenario #2 inline YAML: ramp without `from:` seeded from scenario #1's Body.level (42) -> 62.
        serve.write("{\"command\":\"run_scenario\",\"id\":13,\"run\":\"" + run1 +
                    "\",\"yaml\":\"vehicle_sil_scenario: 2\\nname: inline ramp\\nsteps:\\n"
                    "  - ramp: { Body.level: { to: 62, over_ms: 20 } }\\n"
                    "  - expect: { Body.level: 62 }\\n\"}\n");
        const std::string c13 = serve.wait_for({"\"event\":\"command\"", "\"id\":13"});
        require(contains(c13, "\"accepted\":true"), "scenario #2 accepted:\n" + c13);
        const std::string s2_res = serve.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":2"});
        require(contains(s2_res, "\"status\":\"passed\"") && contains(s2_res, "\"file\":\"<inline>\""),
                "scenario #2 passed:\n" + s2_res);

        serve.write("{\"command\":\"stop\",\"id\":14,\"run\":\"" + run1 + "\"}\n");
        const std::string r1 = serve.wait_for({"\"run\":\"" + run1 + "\"", "\"event\":\"result\""});
        require(contains(r1, "\"result\":\"stopped\"") && contains(r1, "\"ok\":true") &&
                    contains(r1, "\"scenarios\":[{\"scenario_id\":1,") && contains(r1, "{\"scenario_id\":2,") &&
                    contains(r1, "\"launcher_state\":\"ready\""),
                "run1 result:\n" + r1);
        log("CHECK serve run1 (free-run <-> 2 scenarios + refusals) -> ok");

        // --- Run 2: failed scenario recovers to free-run -> passing scenario -> busy refusal -> stop mid-scenario ---
        serve.write("{\"command\":\"run\",\"id\":20,\"intent\":{\"allow_scenarios\":true,\"speed\":0.5}}\n");
        const std::string run2_start = serve.wait_for({"\"event\":\"run_start\"", "\"id\":20"});
        const std::string run2 = value_of(run2_start, "run");
        serve.wait_for({"\"run\":\"" + run2 + "\"", "\"event\":\"phase\"", "\"phase\":\"running\""});

        // Failing scenario #1 must NOT stop the simulation.
        serve.write("{\"command\":\"run_scenario\",\"id\":21,\"run\":\"" + run2 +
                    "\",\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n  - expect: { Body.level: 99 }\\n\"}\n");
        const std::string r2_s1 = serve.wait_for({"\"run\":\"" + run2 + "\"", "\"event\":\"scenario_result\"", "\"scenario_id\":1"});
        require(contains(r2_s1, "\"status\":\"failed\""), "run2 scenario #1 failed:\n" + r2_s1);

        // Passing scenario #2 runs right after failed scenario #1.
        serve.write("{\"command\":\"run_scenario\",\"id\":22,\"run\":\"" + run2 +
                    "\",\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n  - set: { Body.level: 15 }\\n  - expect: { Body.level: 15 }\\n\"}\n");
        const std::string r2_s2 = serve.wait_for({"\"run\":\"" + run2 + "\"", "\"event\":\"scenario_result\"", "\"scenario_id\":2"});
        require(contains(r2_s2, "\"status\":\"passed\""), "run2 scenario #2 passed after failure:\n" + r2_s2);

        // Long scenario #3 -> concurrent duplicate rejected with scenario-busy -> stop cuts #3 short.
        serve.write("{\"command\":\"run_scenario\",\"id\":23,\"run\":\"" + run2 +
                    "\",\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n  - expect: { Body.level: 15 }\\n    hold_for_ms: 5000\\n\"}\n");
        serve.wait_for({"\"run\":\"" + run2 + "\"", "\"event\":\"scenario_start\"", "\"scenario_id\":3"});
        serve.write("{\"command\":\"run_scenario\",\"id\":24,\"run\":\"" + run2 +
                    "\",\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n  - set: { Body.level: 1 }\\n\"}\n");
        const std::string c24 = serve.wait_for({"\"event\":\"command\"", "\"id\":24"});
        require(contains(c24, "\"accepted\":false") && contains(c24, "\"reason\":\"scenario-busy\""),
                "concurrent run_scenario rejected with scenario-busy:\n" + c24);

        serve.write("{\"command\":\"stop\",\"id\":25,\"run\":\"" + run2 + "\"}\n");
        const std::string r2_s3 = serve.wait_for({"\"run\":\"" + run2 + "\"", "\"event\":\"scenario_result\"", "\"scenario_id\":3"});
        require(contains(r2_s3, "\"status\":\"incomplete\""), "run2 scenario #3 finalized incomplete:\n" + r2_s3);
        const std::string r2 = serve.wait_for({"\"run\":\"" + run2 + "\"", "\"event\":\"result\""});
        require(contains(r2, "\"result\":\"failed\"") && contains(r2, "\"ok\":false") &&
                    contains(r2, "[scenario #1] ") && contains(r2, "\"launcher_state\":\"ready\""),
                "run2 rolled up failed and returned to ready:\n" + r2);
        log("CHECK serve run2 (failure recovery, scenario-busy, mid-scenario stop, failed rollup) -> ok");

        // --- Run 3: allow_scenarios: false rejects run_scenario and omits "scenarios" ---
        serve.write("{\"command\":\"run\",\"id\":30,\"intent\":{\"speed\":\"max\"}}\n");
        const std::string run3_start = serve.wait_for({"\"event\":\"run_start\"", "\"id\":30"});
        const std::string run3 = value_of(run3_start, "run");
        serve.wait_for({"\"run\":\"" + run3 + "\"", "\"event\":\"phase\"", "\"phase\":\"running\""});
        serve.write("{\"command\":\"run_scenario\",\"id\":31,\"run\":\"" + run3 +
                    "\",\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n  - set: { Body.level: 1 }\\n\"}\n");
        const std::string c31 = serve.wait_for({"\"event\":\"command\"", "\"id\":31"});
        require(contains(c31, "\"accepted\":false") && contains(c31, "\"reason\":\"scenarios-not-allowed\""),
                "allow_scenarios:false rejected:\n" + c31);
        serve.write("{\"command\":\"stop\",\"id\":32,\"run\":\"" + run3 + "\"}\n");
        const std::string r3 = serve.wait_for({"\"run\":\"" + run3 + "\"", "\"event\":\"result\""});
        require(contains(r3, "\"result\":\"stopped\"") && !contains(r3, "\"scenarios\""),
                "run3 omits scenarios key:\n" + r3);
        log("CHECK serve run3 (allow_scenarios: false) -> ok");

        serve.process().close_input();
        const auto [status, lines] = serve.finish_unchecked();
        require(status && status->code == 0, "serve exits 0, not " + code_text(status));
    }

    // 2. Mid-scenario stop without prior failures rolls up to result: "incomplete" and emits scenario_result before result.
    {
        Live once(o, dir, {"serve", "--once", "--allow-scenarios", "--speed", "0.5", "sim.yaml"});
        once.wait_for({"\"event\":\"phase\"", "\"phase\":\"running\""});
        once.write("{\"command\":\"run_scenario\",\"id\":1,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                   "  - expect: { Body.level: 0 }\\n    hold_for_ms: 5000\\n\"}\n");
        once.wait_for({"\"event\":\"scenario_start\"", "\"scenario_id\":1"});
        once.write("{\"command\":\"stop\",\"id\":2}\n");
        const auto [status, lines] = once.finish();
        require(status && status->code != 0, "incomplete exits non-zero");
        const auto pos_res = std::find_if(lines.begin(), lines.end(),
                                          [](const std::string& l) { return contains(l, "\"event\":\"scenario_result\""); });
        const auto pos_end = std::find_if(lines.begin(), lines.end(),
                                          [](const std::string& l) { return contains(l, "\"event\":\"result\""); });
        require(pos_res != lines.end() && pos_end != lines.end() && pos_res < pos_end,
                "scenario_result precedes result");
        require(contains(*pos_res, "\"status\":\"incomplete\"") && contains(*pos_end, "\"result\":\"incomplete\""),
                "incomplete rollup:\n" + *pos_res + "\n" + *pos_end);
        log("CHECK serve --once mid-scenario stop -> incomplete -> ok");
    }

    // 3. `run --stdin-commands --allow-scenarios --json` works end-to-end.
    {
        Live run(o, dir, {"run", "--stdin-commands", "--allow-scenarios", "--json", "--speed", "max", "sim.yaml"});
        require(run.wait_for_error([](const std::string& e) { return contains(e, "simulation running"); })
                    .find("simulation running") != std::string::npos,
                "run reached running");
        run.write("{\"command\":\"run_scenario\",\"id\":1,\"scenario\":\"file_case.yaml\",\"case\":\"low\"}\n");
        require(run.wait_for_error([](const std::string& e) {
                       return contains(e, "scenario #1:") && contains(e, "expect Body.level");
                   })
                    .find("expect Body.level") != std::string::npos,
                "dynamic scenario ran under `run`");
        run.write("{\"command\":\"stop\",\"id\":2}\n");
        const auto [status, lines] = run.finish_unchecked();
        require(status && status->code == 0, "run --allow-scenarios exits 0, not " + code_text(status));
        std::string all;
        for (const std::string& l : lines)
        {
            all += l + "\n";
        }
        require(contains(all, "\"scenarios\": [") && contains(all, "\"scenario_id\": 1") &&
                    contains(all, "\"status\": \"passed\""),
                "run --json includes scenarios:\n" + all);
        log("CHECK run --stdin-commands --allow-scenarios --json -> ok");
    }

    // 4. Multi-rate alignment (5 ms controller + 10 ms Body), strict warnings, and not_observed over_at_ms: null.
    {
        const fs::path multi =
            scenario_ecus(o, "time_step_ms: 5\n", "vehicle_sil_scenario: 2\nsteps:\n  - set: { Body.level: 1 }\n");
        Live once(o, multi, {"serve", "--once", "--allow-scenarios", "--strict", "--start-paused", "--speed", "max", "sim.yaml"});
        once.wait_for({"\"event\":\"phase\"", "\"phase\":\"running\""});
        // Without --control, running can precede the actual pause at zero. This single run
        // visits each target only once. Neither scenario_result nor time alone proves a stop.
        once.wait_standing(0);
        const auto step = [&](int id, int ms, int target) {
            once.write("{\"command\":\"step\",\"id\":" + std::to_string(id) + ",\"ms\":" + std::to_string(ms) + "}\n");
            const std::string answer = once.wait_for({"\"event\":\"command\"", "\"command\":\"step\"", "\"id\":" + std::to_string(id) + ","});
            require(contains(answer, "\"accepted\":true,") && value_of(answer, "at_ms") == std::to_string(target),
                    "expected step to " + std::to_string(target) + " ms:\n" + answer);
            once.wait_standing(target);
        };
        step(1, 5, 5);

        // P = 5 ms on 5 ms/10 ms simulation: aligns to 10 ms and passes during step(20).
        once.write("{\"command\":\"run_scenario\",\"id\":2,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                   "  - set: { Body.level: 50 }\\n  - expect: { Body.level: 50 }\\n\"}\n");
        once.wait_for({"\"event\":\"command\"", "\"id\":2,", "\"accepted\":true"});
        once.wait_for({"\"event\":\"scenario_start\"", "\"scenario_id\":1,"});
        step(3, 20, 25);
        const std::string msRes1 = once.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":1,"});
        // Match the scenario header through over_at_ms, not a nested step with the same start.
        require(contains(msRes1, "\"status\":\"passed\",\"start_ms\":10,\"over_at_ms\":"),
                "multi-rate P=5 passed aligned at 10 ms:\n" + msRes1);

        // Step 5 ms to unaligned P = 30 ms: Body step is 10 ms, so start_ms aligns to 40 ms (not 35 ms).
        step(4, 5, 30);
        once.write("{\"command\":\"run_scenario\",\"id\":5,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                   "  - ramp: { Body.level: { to: 70, over_ms: 20 } }\\n  - expect: { Body.level: 70 }\\n\"}\n");
        once.wait_for({"\"event\":\"command\"", "\"id\":5,", "\"accepted\":true"});
        once.wait_for({"\"event\":\"scenario_start\"", "\"scenario_id\":2,"});
        step(6, 40, 70);
        const std::string msRes2 = once.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":2,"});
        require(contains(msRes2, "\"status\":\"passed\",\"start_ms\":40,\"over_at_ms\":"),
                "multi-rate P=30 passed aligned at 40 ms:\n" + msRes2);

        // --strict refuses scenario warnings (e.g. scenario-wave-undersampled) with scenario-check-failed.
        once.write("{\"command\":\"run_scenario\",\"id\":7,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                   "  - wave: { Body.level: { pulse: { value: 10, width_ms: 5 } } }\\n\"}\n");
        const std::string strictRefusal = once.wait_for({"\"event\":\"command\"", "\"id\":7,"});
        require(contains(strictRefusal, "\"accepted\":false") &&
                    contains(strictRefusal, "\"reason\":\"scenario-check-failed\"") &&
                    contains(strictRefusal, "shorter than the step"),
                "strict dynamic warning rejected:\n" + strictRefusal);

        once.write("{\"command\":\"stop\",\"id\":8}\n");
        const auto [status, lines] = once.finish();
        require(status && status->code == 0, "multi-rate serve --once exits 0, not " + code_text(status));
        log("CHECK multi-rate alignment & --strict dynamic warning -> ok");
    }

    // 5. Dynamic scenario-not-observed fails with over_at_ms: null without stopping the simulation.
    {
        const fs::path noObs =
            scenario_ecus(o, "", "vehicle_sil_scenario: 2\nsteps:\n  - set: { Body.level: 1 }\n");
        write_file(noObs / "test-ecu-step-ms", "1\n");
        write_file(noObs / "test-ecu-own-sample-period", "\n");
        Live once(o, noObs, {"serve", "--once", "--allow-scenarios", "--speed", "max", "sim.yaml"});
        once.wait_for({"\"event\":\"phase\"", "\"phase\":\"running\""});
        once.write("{\"command\":\"run_scenario\",\"id\":1,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                   "  - expect: { Body.level: 0 }\\n\"}\n");
        const std::string res = once.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":1"});
        require(contains(res, "\"status\":\"failed\"") && contains(res, "\"over_at_ms\":null"),
                "dynamic not_observed reports over_at_ms: null:\n" + res);
        once.write("{\"command\":\"stop\",\"id\":2}\n");
        const auto [status, lines] = once.finish();
        require(status && status->code != 0, "dynamic not_observed rolls up failed");
        log("CHECK dynamic not_observed over_at_ms: null -> ok");
    }

    // 6. Mixed present + absent ramp/set parity across check, run, test, and dynamic run_scenario
    //    (both non-strict acceptance with findings and strict refusal with findings, distinct from FAILED).
    {
        const fs::path diagDir = hand_dir(
            o, "mixed_absent_parity",
            "vehicle_sil_simulation: 3\n"
            "networks: []\n"
            "participants:\n"
            "  - name: Body\n"
            "    command: [" + ecu(o) + "]\n"
            "    variables:\n"
            "      body.heater: { absent: true }\n"
            "  - name: Door\n"
            "    command: [" + ecu(o) + "]\n"
            "variants:\n"
            "  small: {}\n",
            {{"Body", "scenario-variables"}, {"Door", "scenario-variables"}});
        const std::string mixedYaml =
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - ramp: { Body.level: { from: 0, to: 30, over_ms: 40 }, Body.body.heater: { from: 0, to: 10, over_ms: 100 } }\n"
            "  - after_ms: 10\n"
            "    set: { Body.level: 42 }\n"
            "  - after_ms: 10\n"
            "    expect: { Body.level: 42 }\n";
        write_file(diagDir / "mixed.yaml", mixedYaml);
        const std::string expectedMsg =
            "the step is skipped (ramp Body.body.heater; Body.level from 0 to 30 over 40 ms): "
            "Body.body.heater is absent: participant 'Body' does not have it in the variant small "
            "(absent: true in its variables); the other steps run, also those that would need what this one does";

        // 6a. CLI check (non-strict passes with warning; strict fails before execution with identical finding).
        const Captured chkOk = launch(o, {"check", "sim.yaml", "--variant", "small", "--scenario", "mixed.yaml", "--json"}, diagDir);
        expect_code(chkOk, 0, "check non-strict mixed absent");
        const Captured chkStrict =
            launch(o, {"check", "sim.yaml", "--variant", "small", "--scenario", "mixed.yaml", "--strict", "--json"}, diagDir);
        expect_code(chkStrict, 1, "check strict mixed absent");
        for (const std::string& out : {lf(chkOk.standard_output), lf(chkStrict.standard_output)})
        {
            require(contains(out, "\"severity\": \"warning\"") &&
                        contains(out, "\"code\": \"scenario-mixed-absent\"") &&
                        contains(out, "\"file\": \"mixed.yaml\"") &&
                        contains(out, "\"line\": 3") &&
                        contains(out, "\"message\": \"" + expectedMsg + "\""),
                    "check finding parity:\n" + out);
        }

        // 6b. CLI run (non-strict skips 100 ms ramp with 0 ramp writes and runs set at 110 ms; strict rejects before execution).
        const Captured runOk = launch(o, {"run", "sim.yaml", "--variant", "small", "--scenario", "mixed.yaml", "--json"}, diagDir);
        expect_code(runOk, 0, "run non-strict mixed absent");
        const std::string runOkOut = lf(runOk.standard_output);
        require(contains(runOkOut, "\"severity\": \"warning\"") &&
                    contains(runOkOut, "\"code\": \"scenario-mixed-absent\"") &&
                    contains(runOkOut, "\"file\": \"mixed.yaml\"") &&
                    contains(runOkOut, "\"line\": 3") &&
                    contains(runOkOut, "\"message\": \"" + expectedMsg + "\"") &&
                    contains(runOkOut, "\"status\": \"skipped\",\n        \"start_ms\": 0,\n        \"at_ms\": null,\n        \"end_ms\": 100,") &&
                    contains(runOkOut, "\"text\": \"set Body.level = 42\",\n        \"status\": \"passed\",\n        \"start_ms\": 110,"),
                "run non-strict mixed absent timing and finding:\n" + runOkOut);

        const Captured runStrict =
            launch(o, {"run", "sim.yaml", "--variant", "small", "--scenario", "mixed.yaml", "--strict", "--json"}, diagDir);
        expect_code(runStrict, 1, "run strict mixed absent");
        const std::string runStrictOut = lf(runStrict.standard_output);
        require(contains(runStrictOut, "\"result\": \"check_failed\"") &&
                    contains(runStrictOut, "\"code\": \"scenario-mixed-absent\"") &&
                    !contains(runStrictOut, "\"status\": \"passed\""),
                "run strict rejects before execution:\n" + runStrictOut);

        // 6c. CLI test (non-strict passes; strict fails pre-execution with scenario-mixed-absent).
        const Captured testOk =
            launch(o, {"test", "sim.yaml", "mixed.yaml", "--variant", "small", "--json"}, diagDir);
        expect_code(testOk, 0, "test non-strict mixed absent");
        const Captured testStrict =
            launch(o, {"test", "sim.yaml", "mixed.yaml", "--variant", "small", "--strict", "--json"}, diagDir);
        expect_code(testStrict, 1, "test strict mixed absent");
        require(contains(lf(testStrict.standard_output), "\"code\": \"scenario-mixed-absent\"") &&
                    contains(lf(testStrict.standard_output), "\"line\": 3"),
                "test strict finding parity:\n" + lf(testStrict.standard_output));

        // 6d. Dynamic run_scenario (non-strict carries identical finding in scenario_start; strict refuses with finding and run stays stopped/ok).
        {
            Live once(o, diagDir, {"serve", "--once", "--variant", "small", "--allow-scenarios", "--speed", "max", "sim.yaml"});
            once.wait_for({"\"event\":\"phase\"", "\"phase\":\"running\""});
            once.write("{\"command\":\"run_scenario\",\"id\":1,\"scenario\":\"mixed.yaml\"}\n");
            const std::string startEv = once.wait_for({"\"event\":\"scenario_start\"", "\"scenario_id\":1"});
            require(contains(startEv, "\"findings\":[{") &&
                        contains(startEv, "\"severity\":\"warning\"") &&
                        contains(startEv, "\"code\":\"scenario-mixed-absent\"") &&
                        contains(startEv, "\"file\":\"mixed.yaml\"") &&
                        contains(startEv, "\"line\":3") &&
                        contains(startEv, "\"message\":\"" + expectedMsg + "\""),
                    "dynamic non-strict scenario_start findings parity:\n" + startEv);
            const std::string resEv = once.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":1"});
            require(contains(resEv, "\"status\":\"passed\"") &&
                        contains(resEv, "\"text\":\"set Body.level = 42\",\"status\":\"passed\""),
                    "dynamic non-strict mixed absent passed:\n" + resEv);
            once.write("{\"command\":\"stop\",\"id\":2}\n");
            const auto [status, lines] = once.finish();
            require(status && status->code == 0, "dynamic non-strict exits 0");
        }
        {
            Live once(o, diagDir, {"serve", "--once", "--variant", "small", "--allow-scenarios", "--strict", "--speed", "max", "sim.yaml"});
            once.wait_for({"\"event\":\"phase\"", "\"phase\":\"running\""});
            once.write("{\"command\":\"run_scenario\",\"id\":1,\"scenario\":\"mixed.yaml\"}\n");
            const std::string refEv = once.wait_for({"\"event\":\"command\"", "\"id\":1"});
            require(contains(refEv, "\"accepted\":false") &&
                        contains(refEv, "\"reason\":\"scenario-check-failed\"") &&
                        contains(refEv, "\"findings\":[{") &&
                        contains(refEv, "\"severity\":\"warning\"") &&
                        contains(refEv, "\"code\":\"scenario-mixed-absent\"") &&
                        contains(refEv, "\"file\":\"mixed.yaml\"") &&
                        contains(refEv, "\"line\":3") &&
                        contains(refEv, "\"message\":\"" + expectedMsg + "\""),
                    "dynamic strict refusal findings parity:\n" + refEv);
            // Verify Body.level is still 0 (0 writes executed) via a clean follow-up scenario,
            // and the run ends cleanly as stopped (strict refusal is distinct from post-execution FAILED).
            once.write("{\"command\":\"run_scenario\",\"id\":2,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n  - expect: { Body.level: 0 }\\n\"}\n");
            const std::string cleanStart = once.wait_for({"\"event\":\"scenario_start\"", "\"scenario_id\":1"});
            require(contains(cleanStart, "\"findings\":[]"), "clean dynamic scenario_start has empty findings:\n" + cleanStart);
            const std::string cleanRes = once.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":1"});
            require(contains(cleanRes, "\"status\":\"passed\""), "Body.level stayed 0 after strict refusal:\n" + cleanRes);
            once.write("{\"command\":\"stop\",\"id\":3}\n");
            const auto [status, lines] = once.finish();
            require(status && status->code == 0, "strict refusal does not mark run failed, exits 0");
        }

        // 6e. Multi-finding parity (mixed-absent + samples: as_sent, and all-absent Note + Warning):
        //     dynamic non-strict AND strict refusal must include scenario_samples_findings and match
        //     check --json finding order (Errors -> Warnings -> Notes, then file, then line).
        {
            const auto require_order = [](const std::string& text, const std::string& first, const std::string& second,
                                          const std::string& label) {
                const auto p1 = text.find(first);
                const auto p2 = text.find(second);
                require(p1 != std::string::npos && p2 != std::string::npos && p1 < p2,
                        label + ": expected '" + first + "' before '" + second + "':\n" + text);
            };

            const std::string mixedSamplesYaml =
                "vehicle_sil_scenario: 2\n"
                "samples: as_sent\n"
                "steps:\n"
                "  - set: { Body.level: 35, Body.body.heater: 1 }\n"
                "  - expect: { Body.level: 0 }\n";
            write_file(diagDir / "mixed_samples.yaml", mixedSamplesYaml);

            const std::string allAbsentYaml =
                "vehicle_sil_scenario: 2\n"
                "steps:\n"
                "  - expect: { Body.body.heater: 1 }\n";
            write_file(diagDir / "all_absent.yaml", allAbsentYaml);

            const Captured chkMixedSamples = launch(
                o, {"check", "sim.yaml", "--variant", "small", "--scenario", "mixed_samples.yaml", "--strict", "--json"},
                diagDir);
            expect_code(chkMixedSamples, 1, "check --strict mixed_samples.yaml");
            require_order(lf(chkMixedSamples.standard_output), "\"code\": \"scenario-mixed-absent\"",
                          "\"code\": \"scenario-samples-as-sent\"", "check --strict mixed_samples.yaml");

            const Captured chkAllAbsent = launch(
                o, {"check", "sim.yaml", "--variant", "small", "--scenario", "all_absent.yaml", "--strict", "--json"},
                diagDir);
            expect_code(chkAllAbsent, 1, "check --strict all_absent.yaml");
            require_order(lf(chkAllAbsent.standard_output), "\"code\": \"scenario-nothing-checked\"",
                          "\"code\": \"scenario-step-skipped\"", "check --strict all_absent.yaml");

            // Dynamic non-strict: both multi-finding scenarios preserve full sorted findings in scenario_start.
            {
                Live once(o, diagDir, {"serve", "--once", "--variant", "small", "--allow-scenarios", "--speed", "max", "sim.yaml"});
                once.wait_for({"\"event\":\"phase\"", "\"phase\":\"running\""});

                once.write("{\"command\":\"run_scenario\",\"id\":1,\"scenario\":\"mixed_samples.yaml\"}\n");
                const std::string msStart = once.wait_for({"\"event\":\"scenario_start\"", "\"scenario_id\":1"});
                require_order(msStart, "\"code\":\"scenario-mixed-absent\"", "\"code\":\"scenario-samples-as-sent\"",
                              "dynamic non-strict mixed_samples.yaml");
                once.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":1"});

                once.write("{\"command\":\"run_scenario\",\"id\":2,\"scenario\":\"all_absent.yaml\"}\n");
                const std::string aaStart = once.wait_for({"\"event\":\"scenario_start\"", "\"scenario_id\":2"});
                require_order(aaStart, "\"code\":\"scenario-nothing-checked\"", "\"code\":\"scenario-step-skipped\"",
                              "dynamic non-strict all_absent.yaml");
                once.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":2"});

                once.write("{\"command\":\"stop\",\"id\":3}\n");
                const auto [status, lines] = once.finish();
                require(status && status->code == 0, "dynamic non-strict multi-finding parity exits 0");
            }

            // Dynamic strict: refusal retains scenario_samples_findings and sorts Warnings before Notes.
            {
                Live once(o, diagDir, {"serve", "--once", "--variant", "small", "--allow-scenarios", "--strict", "--speed", "max", "sim.yaml"});
                once.wait_for({"\"event\":\"phase\"", "\"phase\":\"running\""});

                once.write("{\"command\":\"run_scenario\",\"id\":1,\"scenario\":\"mixed_samples.yaml\"}\n");
                const std::string msRef = once.wait_for({"\"event\":\"command\"", "\"id\":1"});
                require(contains(msRef, "\"accepted\":false") && contains(msRef, "\"reason\":\"scenario-check-failed\""),
                        "dynamic strict mixed_samples.yaml refused:\n" + msRef);
                require_order(msRef, "\"code\":\"scenario-mixed-absent\"", "\"code\":\"scenario-samples-as-sent\"",
                              "dynamic strict mixed_samples.yaml");

                once.write("{\"command\":\"run_scenario\",\"id\":2,\"scenario\":\"all_absent.yaml\"}\n");
                const std::string aaRef = once.wait_for({"\"event\":\"command\"", "\"id\":2"});
                require(contains(aaRef, "\"accepted\":false") && contains(aaRef, "\"reason\":\"scenario-check-failed\""),
                        "dynamic strict all_absent.yaml refused:\n" + aaRef);
                require_order(aaRef, "\"code\":\"scenario-nothing-checked\"", "\"code\":\"scenario-step-skipped\"",
                              "dynamic strict all_absent.yaml");

                once.write("{\"command\":\"stop\",\"id\":3}\n");
                const auto [status, lines] = once.finish();
                require(status && status->code == 0, "dynamic strict multi-finding parity exits 0");
            }
        }
        log("CHECK mixed absent parity across check/run/test/dynamic (strict + non-strict) -> ok");
    }

    // 7. Dynamic run_scenario rejects out-of-range integer (> 2^53) and enum (R / 2 > max 1) writes
    //    before submission so writes to another ECU in the same step are never applied.
    {
        const fs::path rangeDir = hand_dir(
            o, "dynamic_range_validation",
            "vehicle_sil_simulation: 3\n"
            "networks: []\n"
            "participants:\n"
            "  - name: E\n"
            "    command: [" + ecu(o) + "]\n"
            "  - name: Other\n"
            "    command: [" + ecu(o) + "]\n",
            {{"E", "range-variables"}, {"Other", "scenario-variables"}});

        Live once(o, rangeDir, {"serve", "--once", "--allow-scenarios", "--speed", "max", "sim.yaml"});
        once.wait_for({"\"event\":\"phase\"", "\"phase\":\"running\""});

        // 7a. Invalid integer (2^53 + 1) alongside valid write to Other -> refused at pre-check.
        once.write("{\"command\":\"run_scenario\",\"id\":1,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                   "  - set: { Other.level: 42, E.big: 9007199254740993 }\\n\"}\n");
        const std::string refBig = once.wait_for({"\"event\":\"command\"", "\"id\":1"});
        require(contains(refBig, "\"accepted\":false") && contains(refBig, "\"reason\":\"scenario-check-failed\"") &&
                    contains(refBig, "\"code\":\"scenario-value\"") && contains(refBig, "9007199254740993"),
                "dynamic run_scenario rejects E.big=2^53+1 at pre-check:\n" + refBig);

        // 7b. Invalid enum by name (R) alongside valid write to Other -> refused at pre-check.
        once.write("{\"command\":\"run_scenario\",\"id\":2,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                   "  - set: { Other.level: 42, E.gear: R }\\n\"}\n");
        const std::string refGearName = once.wait_for({"\"event\":\"command\"", "\"id\":2"});
        require(contains(refGearName, "\"accepted\":false") && contains(refGearName, "\"reason\":\"scenario-check-failed\"") &&
                    contains(refGearName, "\"code\":\"scenario-value\"") && contains(refGearName, "R (2)"),
                "dynamic run_scenario rejects E.gear=R at pre-check:\n" + refGearName);

        // 7c. Invalid enum by number (2) alongside valid write to Other -> refused at pre-check.
        once.write("{\"command\":\"run_scenario\",\"id\":3,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                   "  - set: { Other.level: 42, E.gear: 2 }\\n\"}\n");
        const std::string refGearNum = once.wait_for({"\"event\":\"command\"", "\"id\":3"});
        require(contains(refGearNum, "\"accepted\":false") && contains(refGearNum, "\"reason\":\"scenario-check-failed\"") &&
                    contains(refGearNum, "\"code\":\"scenario-value\"") && contains(refGearNum, "R (2)"),
                "dynamic run_scenario rejects E.gear=2 at pre-check:\n" + refGearNum);

        // 7d. Verify Other.level remained untouched (0), then valid boundary writes succeed.
        once.write("{\"command\":\"run_scenario\",\"id\":4,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                   "  - expect: { Other.level: 0 }\\n"
                   "  - after_ms: 10\\n"
                   "    set: { Other.level: 42, E.big: 9007199254740992, E.neg: -9007199254740992, E.gear: D }\\n"
                   "  - expect: { Other.level: 42, E.big: 9007199254740992, E.neg: -9007199254740992, E.gear: 1 }\\n\"}\n");
        const std::string accOk = once.wait_for({"\"event\":\"command\"", "\"id\":4"});
        require(contains(accOk, "\"accepted\":true"), "valid boundary dynamic scenario accepted:\n" + accOk);
        const std::string resOk = once.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":1"});
        require(contains(resOk, "\"status\":\"passed\"") && !contains(resOk, "\"status\":\"failed\""),
                "Other.level remained 0 and valid boundary writes succeeded:\n" + resOk);

        once.write("{\"command\":\"stop\",\"id\":5}\n");
        const auto [status, lines] = once.finish();
        require(status && status->code == 0,
                "dynamic range validation run exits 0, got " + code_text(status) + ":\n" + out_of(lines));
        log("CHECK dynamic run_scenario integer/enum range pre-check prevents cross-ECU partial writes -> ok");
    }

    // 8. Plan D static & dynamic integration across real vehicle_sil_launch + SIL Kit + real ECUs:
    //    - Static: lag(settle=false) + sine passes; wide-set inheritance rejected at check;
    //      both same-time dither:none counterexamples fail before sending with 0 ECU writes.
    //    - Dynamic: wide-set inheritance refused pre-check; live-sample counterexamples fail
    //      before sending and leave E.u & E.u_writes completely unchanged; phase 270 passes
    //      while phase 0 fails before sending 2147483648.
    {
        // 8a. Static launcher tests (normal E.u=0 ECU).
        const fs::path staticDir = hand_dir(
            o, "plan_d_static",
            "vehicle_sil_simulation: 3\n"
            "networks: []\n"
            "participants:\n"
            "  - name: E\n"
            "    command: [" + ecu(o) + "]\n"
            "  - name: Other\n"
            "    command: [" + ecu(o) + "]\n",
            {{"E", "range-variables"}, {"Other", "scenario-variables"}});

        write_file(staticDir / "lag_ok.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n"
                   "  - wave: { E.u: { lag: { from: 0, to: 2147483647, tau_ms: 1000 }, for_ms: 20 } }\n"
                   "  - wave: { E.u: { sine: { amplitude: 1, period_ms: 80 }, for_ms: 80 } }\n"
                   "  - expect: { E.u: 42523025 }\n");
        const Captured runLagOk = launch(o, {"run", "sim.yaml", "--scenario", "lag_ok.yaml", "--speed", "max", "--json"}, staticDir);
        expect_code(runLagOk, 0, "static Plan D lag(settle=false)+sine passes");
        require(contains(runLagOk.standard_output, "\"status\": \"passed\""),
                "static lag_ok passed:\n" + runLagOk.standard_output);

        write_file(staticDir / "phase270_ok.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n"
                   "  - set: { Other.level: 42, E.u: 2147483646 }\n"
                   "  - at_ms: 10\n    dither: { E.u: { square: { amplitude: 1, period_ms: 80 } } }\n"
                   "  - at_ms: 20\n    wave: { E.u: { square: { amplitude: 1, period_ms: 80, phase_deg: 270 }, for_ms: 80 } }\n"
                   "  - at_ms: 100\n    expect: { Other.level: 42, E.u: 2147483647 }\n");
        const Captured runPhase270 = launch(o, {"run", "sim.yaml", "--scenario", "phase270_ok.yaml", "--speed", "max", "--json"}, staticDir);
        expect_code(runPhase270, 0, "static Plan D square phase 270 passes");
        require(contains(runPhase270.standard_output, "\"status\": \"passed\""),
                "static phase270_ok passed:\n" + runPhase270.standard_output);

        write_file(staticDir / "wide_set_rej.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n"
                   "  - set: { Other.level: 42, E.u: 9007199254740993 }\n"
                   "  - ramp: { E.u: { to: 0, over_ms: 20 } }\n");
        const Captured chkWide = launch(o, {"check", "sim.yaml", "--scenario", "wide_set_rej.yaml", "--json"}, staticDir);
        expect_code(chkWide, 1, "static Plan D wide-set inheritance rejected at check");
        require(contains(chkWide.standard_output, "\"code\": \"scenario-value\"") &&
                    contains(chkWide.standard_output, "inherits a set outside"),
                "static wide_set_rej finding:\n" + chkWide.standard_output);

        // 8b. Static counterexamples with live ECU initialized to 9007199254740993 and 2147483647.
        {
            const fs::path ce1Dir = hand_dir(
                o, "plan_d_static_ce1",
                "vehicle_sil_simulation: 3\n"
                "networks: []\n"
                "participants:\n"
                "  - name: E\n"
                "    command: [" + ecu(o) + "]\n",
                {{"E", "range-variables u-init 9007199254740993"}});
            write_file(ce1Dir / "ce1.yaml",
                       "vehicle_sil_scenario: 2\nsteps:\n"
                       "  - at_ms: 20\n    dither: { E.u: none }\n"
                       "  - at_ms: 20\n    ramp: { E.u: { to: 0, over_ms: 20 } }\n");
            const Captured runCe1 = launch(o, {"run", "sim.yaml", "--scenario", "ce1.yaml", "--speed", "max", "--json"}, ce1Dir);
            expect_code(runCe1, 1, "static Plan D counterexample 1 fails with scenario-write");
            require(contains(runCe1.standard_output, "\"code\": \"scenario-write\"") &&
                        contains(runCe1.standard_output, "9007199254740993") &&
                        contains(runCe1.standard_output, "command not sent"),
                    "static ce1 diagnostics:\n" + runCe1.standard_output);
        }
        {
            const fs::path ce2Dir = hand_dir(
                o, "plan_d_static_ce2",
                "vehicle_sil_simulation: 3\n"
                "networks: []\n"
                "participants:\n"
                "  - name: E\n"
                "    command: [" + ecu(o) + "]\n",
                {{"E", "range-variables u-init 2147483647"}});
            write_file(ce2Dir / "ce2.yaml",
                       "vehicle_sil_scenario: 2\nsteps:\n"
                       "  - at_ms: 20\n    dither: { E.u: none }\n"
                       "  - at_ms: 20\n    wave: { E.u: { square: { amplitude: 1, period_ms: 80 }, for_ms: 80 } }\n");
            const Captured runCe2 = launch(o, {"run", "sim.yaml", "--scenario", "ce2.yaml", "--speed", "max", "--json"}, ce2Dir);
            expect_code(runCe2, 1, "static Plan D counterexample 2 fails with scenario-write");
            require(contains(runCe2.standard_output, "\"code\": \"scenario-write\"") &&
                        contains(runCe2.standard_output, "2147483648") &&
                        contains(runCe2.standard_output, "command not sent"),
                    "static ce2 diagnostics:\n" + runCe2.standard_output);
        }

        // 8c. Dynamic serve --once --allow-scenarios Plan D integration tests.
        {
            Live once(o, staticDir, {"serve", "--once", "--allow-scenarios", "--speed", "max", "sim.yaml"});
            once.wait_for({"\"event\":\"phase\"", "\"phase\":\"running\""});

            // Wide-set inheritance refused pre-check before touching Other.level.
            once.write("{\"command\":\"run_scenario\",\"id\":1,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                       "  - set: { Other.level: 42, E.u: 9007199254740993 }\\n"
                       "  - ramp: { E.u: { to: 0, over_ms: 20 } }\\n\"}\n");
            const std::string refWide = once.wait_for({"\"event\":\"command\"", "\"id\":1"});
            require(contains(refWide, "\"accepted\":false") && contains(refWide, "\"reason\":\"scenario-check-failed\"") &&
                        contains(refWide, "\"code\":\"scenario-value\""),
                    "dynamic wide-set inheritance refused pre-check:\n" + refWide);

            // Seed E.u = 9007199254740993 via scenario 1 (E.u_writes becomes 1).
            once.write("{\"command\":\"run_scenario\",\"id\":2,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                       "  - expect: { Other.level: 0, E.u_writes: 0 }\\n"
                       "  - at_ms: 10\\n    set: { E.u: 9007199254740993 }\\n"
                       "  - at_ms: 20\\n    expect: { E.u: 9007199254740993, E.u_writes: 1 }\\n\"}\n");
            require(contains(once.wait_for({"\"event\":\"command\"", "\"id\":2"}), "\"accepted\":true"), "seed wide E.u accepted");
            require(contains(once.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":1"}), "\"status\":\"passed\""),
                    "seed wide E.u passed");

            // Counterexample 1 against live sample 9007199254740993: fails before sending; E.u_writes stays 1!
            once.write("{\"command\":\"run_scenario\",\"id\":3,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                       "  - at_ms: 20\\n    dither: { E.u: none }\\n"
                       "  - at_ms: 20\\n    ramp: { E.u: { to: 0, over_ms: 20 } }\\n\"}\n");
            require(contains(once.wait_for({"\"event\":\"command\"", "\"id\":3"}), "\"accepted\":true"), "dynamic ce1 accepted");
            const std::string resCe1 = once.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":2"});
            require(contains(resCe1, "\"status\":\"failed\"") && contains(resCe1, "9007199254740993") &&
                        contains(resCe1, "command not sent"),
                    "dynamic ce1 failed cleanly:\n" + resCe1);

            // Verify 0 writes were applied by ce1 (E.u == 9007199254740993, E.u_writes == 1), then seed 2147483647.
            once.write("{\"command\":\"run_scenario\",\"id\":4,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                       "  - expect: { E.u: 9007199254740993, E.u_writes: 1 }\\n"
                       "  - at_ms: 10\\n    set: { E.u: 2147483647 }\\n"
                       "  - at_ms: 20\\n    expect: { E.u: 2147483647, E.u_writes: 2 }\\n\"}\n");
            require(contains(once.wait_for({"\"event\":\"command\"", "\"id\":4"}), "\"accepted\":true"), "verify ce1 + seed MAX accepted");
            require(contains(once.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":3"}), "\"status\":\"passed\""),
                    "ce1 applied 0 writes and E.u seeded to INT32_MAX");

            // Counterexample 2 against live sample 2147483647: fails before sending; E.u_writes stays 2!
            once.write("{\"command\":\"run_scenario\",\"id\":5,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                       "  - at_ms: 20\\n    dither: { E.u: none }\\n"
                       "  - at_ms: 20\\n    wave: { E.u: { square: { amplitude: 1, period_ms: 80 }, for_ms: 80 } }\\n\"}\n");
            require(contains(once.wait_for({"\"event\":\"command\"", "\"id\":5"}), "\"accepted\":true"), "dynamic ce2 accepted");
            const std::string resCe2 = once.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":4"});
            require(contains(resCe2, "\"status\":\"failed\"") && contains(resCe2, "2147483648") &&
                        contains(resCe2, "command not sent"),
                    "dynamic ce2 failed cleanly:\n" + resCe2);

            // Verify 0 writes were applied by ce2 (E.u == 2147483647, E.u_writes == 2), then run phase 270° pass!
            once.write("{\"command\":\"run_scenario\",\"id\":6,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                       "  - expect: { E.u: 2147483647, E.u_writes: 2 }\\n"
                       "  - at_ms: 10\\n    set: { Other.level: 42, E.u: 2147483646 }\\n"
                       "  - at_ms: 20\\n    dither: { E.u: { square: { amplitude: 1, period_ms: 80 } } }\\n"
                       "  - at_ms: 30\\n    wave: { E.u: { square: { amplitude: 1, period_ms: 80, phase_deg: 270 }, for_ms: 80 } }\\n"
                       "  - at_ms: 110\\n    expect: { Other.level: 42, E.u: 2147483647 }\\n\"}\n");
            require(contains(once.wait_for({"\"event\":\"command\"", "\"id\":6"}), "\"accepted\":true"), "dynamic verify ce2 + phase270 accepted");
            const std::string resOk270 = once.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":5"});
            require(contains(resOk270, "\"status\":\"passed\""),
                    "ce2 applied 0 writes and dynamic phase 270 passed:\n" + resOk270);

            once.write("{\"command\":\"stop\",\"id\":7}\n");
            const auto [status, lines] = once.finish();
            require(status && status->code == 1,
                    "dynamic Plan D run rolls up failed (ce1 and ce2 failed), got " + code_text(status) + ":\n" + out_of(lines));
        }
        log("CHECK Plan D static & dynamic Launcher integration tests -> ok");
    }
}

void scenario_after_steps(const Options& o)
{
    // 1. 10 ms & 20 ms static run parity: compare after_steps: 1 against after_ms: P on BOTH
    //    pre-rounding requested time (start_ms) AND applied time (at_ms, Body.level_changed_at_ms).
    for (const int step_ms : {10, 20})
    {
        const fs::path dir = o.work_dir / ("step_" + std::to_string(step_ms));
        fs::create_directories(dir);
        write_file(dir / "test-ecu-step-ms", std::to_string(step_ms) + "\n");
        write_file(dir / "Body.behaviour", "scenario-variables\n");
        write_file(dir / "sim.yaml",
                   "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                   "  - name: Body\n    command: [" +
                       ecu(o) + "]\n");
        const int applied1 = step_ms;
        const int req2 = 3 + step_ms;
        const int applied2 = 2 * step_ms;
        const std::string ref_yaml =
            "vehicle_sil_scenario: 2\nname: after_ms ref\nsteps:\n"
            "  - at_ms: 3\n    set: { Body.level: 1 }\n"
            "  - after_ms: " +
            std::to_string(step_ms) +
            "\n    set: { Body.level: 0 }\n"
            "  - at_ms: " +
            std::to_string(applied2) +
            "\n    expect: { Body.level: 0, Body.level_changed_at_ms: " + std::to_string(applied2) + " }\n";
        const std::string new_yaml =
            "vehicle_sil_scenario: 2\nname: after_steps\nsteps:\n"
            "  - at_ms: 3\n    set: { Body.level: 1 }\n"
            "  - after_steps: 1\n    set: { Body.level: 0 }\n"
            "  - at_ms: " +
            std::to_string(applied2) +
            "\n    expect: { Body.level: 0, Body.level_changed_at_ms: " + std::to_string(applied2) + " }\n";
        write_file(dir / "ref.yaml", ref_yaml);
        write_file(dir / "new.yaml", new_yaml);

        const Captured run_ref = launch(o, {"run", "sim.yaml", "--scenario", "ref.yaml", "--json"}, dir);
        const Captured run_new = launch(o, {"run", "sim.yaml", "--scenario", "new.yaml", "--json"}, dir);
        expect_code(run_ref, 0, "static run ref.yaml step=" + std::to_string(step_ms));
        expect_code(run_new, 0, "static run new.yaml step=" + std::to_string(step_ms));
        const std::string j_ref = scenario_json(lf(run_ref.standard_output));
        const std::string j_new = scenario_json(lf(run_new.standard_output));
        const std::string want_step1 = "\"start_ms\": 3,\n        \"at_ms\": " + std::to_string(applied1) +
                                       ",\n        \"end_ms\": 3,";
        const std::string want_step2 = "\"start_ms\": " + std::to_string(req2) +
                                       ",\n        \"at_ms\": " + std::to_string(applied2) +
                                       ",\n        \"end_ms\": " + std::to_string(req2) + ",";
        require(contains(j_ref, want_step1) && contains(j_ref, want_step2), "ref timing:\n" + j_ref);
        require(contains(j_new, want_step1) && contains(j_new, want_step2), "after_steps timing:\n" + j_new);
    }
    log("CHECK 10 ms & 20 ms after_steps vs after_ms requested & applied parity -> ok");

    // 2. Same-input parity across standalone check (--scenario-only), bound check, static run,
    //    dynamic file run_scenario, and dynamic inline run_scenario (using examples/ecu_main where
    //    Engine = 10 ms and Dashboard = 5 ms, plus a request-counting Body ECU for 0-writes proof).
    const fs::path mixed_dir = example_copy(o);
    const std::string mixed_yaml =
        "vehicle_sil_scenario: 2\n"
        "name: mixed periods\n"
        "steps:\n"
        "  - after_steps: 1\n"
        "    set: { Engine.engine.throttle: 50, Dashboard.ecu.connected: false }\n";
    const std::string bad_mul_yaml =
        "vehicle_sil_scenario: 2\n"
        "name: mul overflow\n"
        "steps:\n"
        "  - after_steps: 100000000001\n"
        "    set: { Engine.engine.throttle: 50 }\n";
    const std::string valid_engine_yaml =
        "vehicle_sil_scenario: 2\n"
        "name: valid engine after_steps\n"
        "steps:\n"
        "  - at_ms: 0\n"
        "    set: { Engine.engine.throttle: 40 }\n"
        "  - after_steps: 2\n"
        "    set: { Engine.engine.throttle: 60 }\n"
        "  - at_ms: 20\n"
        "    expect: { Engine.engine.throttle: 60 }\n";
    write_file(mixed_dir / "mixed.yaml", mixed_yaml);
    write_file(mixed_dir / "bad_mul.yaml", bad_mul_yaml);
    write_file(mixed_dir / "valid_engine.yaml", valid_engine_yaml);

    // Standalone check (--scenario-only): unverified Note, exit 0 even with --strict!
    const Captured standalone_ok = launch(o, {"check", "--scenario-only", "--strict", "mixed.yaml"}, mixed_dir);
    expect_code(standalone_ok, 0, "standalone check --strict on mixed.yaml");
    require(contains(standalone_ok.standard_output, "[scenario-after-steps-unverified]"),
            "standalone reports unverified note:\n" + standalone_ok.standard_output);

    // Standalone check --strict parity for after_steps: 0 vs after_ms: 0 same-time-order warnings
    // (direct step, template step, and integer ${param}), while after_steps: 1 stays clean.
    write_file(mixed_dir / "same_time_after_ms_0.yaml",
               "vehicle_sil_scenario: 2\nsteps:\n"
               "  - expect: { Engine.engine.throttle: 50 }\n"
               "  - after_ms: 0\n"
               "    set: { Engine.engine.throttle: 50 }\n");
    write_file(mixed_dir / "same_time_after_steps_0.yaml",
               "vehicle_sil_scenario: 2\nsteps:\n"
               "  - expect: { Engine.engine.throttle: 50 }\n"
               "  - after_steps: 0\n"
               "    set: { Engine.engine.throttle: 50 }\n");
    write_file(mixed_dir / "same_time_tpl.yaml",
               "vehicle_sil_scenario_template: 2\nsteps:\n"
               "  - expect: { Engine.engine.throttle: 50 }\n"
               "  - after_steps: 0\n"
               "    set: { Engine.engine.throttle: 50 }\n");
    write_file(mixed_dir / "same_time_call_tpl.yaml",
               "vehicle_sil_scenario: 2\nsteps:\n"
               "  - template: same_time_tpl.yaml\n");
    write_file(mixed_dir / "same_time_param_0.yaml",
               "vehicle_sil_scenario: 2\nparams: { n: 0 }\nsteps:\n"
               "  - expect: { Engine.engine.throttle: 50 }\n"
               "  - after_steps: \"${n}\"\n"
               "    set: { Engine.engine.throttle: 50 }\n");
    write_file(mixed_dir / "same_time_after_steps_1.yaml",
               "vehicle_sil_scenario: 2\nsteps:\n"
               "  - expect: { Engine.engine.throttle: 50 }\n"
               "  - after_steps: 1\n"
               "    set: { Engine.engine.throttle: 50 }\n");

    const Captured strict_ms0 = launch(o, {"check", "--scenario-only", "--strict", "same_time_after_ms_0.yaml"}, mixed_dir);
    expect_code(strict_ms0, 1, "standalone --strict after_ms: 0 fails on same-time-order warning");
    require(contains(strict_ms0.standard_output, "[scenario-same-time-order]"),
            "standalone --strict after_ms: 0 warning:\n" + strict_ms0.standard_output);

    for (const char* name : {"same_time_after_steps_0.yaml", "same_time_call_tpl.yaml", "same_time_param_0.yaml"})
    {
        const Captured strict_s0 = launch(o, {"check", "--scenario-only", "--strict", name}, mixed_dir);
        expect_code(strict_s0, 1, std::string("standalone --strict ") + name + " fails on same-time-order warning");
        require(contains(strict_s0.standard_output, "[scenario-same-time-order]") &&
                    contains(strict_s0.standard_output, "[scenario-after-steps-unverified]"),
                std::string("standalone --strict ") + name + " findings:\n" + strict_s0.standard_output);
    }

    const Captured strict_s1 = launch(o, {"check", "--scenario-only", "--strict", "same_time_after_steps_1.yaml"}, mixed_dir);
    expect_code(strict_s1, 0, "standalone --strict after_steps: 1 passes without false same-time warning");
    require(contains(strict_s1.standard_output, "[scenario-after-steps-unverified]") &&
                !contains(strict_s1.standard_output, "[scenario-same-time-order]"),
            "standalone --strict after_steps: 1 findings:\n" + strict_s1.standard_output);

    // Bound check rejects mixed periods and multiplication overflow; accepts valid_engine.yaml.
    const Captured bound_mixed = launch(o, {"check", "simulation.yaml", "--scenario", "mixed.yaml"}, mixed_dir);
    expect_code(bound_mixed, 1, "bound check rejects mixed periods");
    require(contains(bound_mixed.standard_output, "[scenario-time]") &&
                contains(bound_mixed.standard_output, "Engine.engine.throttle") &&
                contains(bound_mixed.standard_output, "Dashboard.ecu.connected"),
            "bound check mixed message:\n" + bound_mixed.standard_output);

    const Captured bound_mul = launch(o, {"check", "simulation.yaml", "--scenario", "bad_mul.yaml"}, mixed_dir);
    expect_code(bound_mul, 1, "bound check rejects multiplication overflow");
    require(contains(bound_mul.standard_output, "[scenario-time]"), "bound check mul overflow:\n" + bound_mul.standard_output);

    const Captured bound_valid = launch(o, {"check", "simulation.yaml", "--scenario", "valid_engine.yaml"}, mixed_dir);
    expect_code(bound_valid, 0, "bound check accepts valid_engine.yaml");

    // Static run rejects mixed periods before starting.
    const Captured static_mixed = launch(o, {"run", "simulation.yaml", "--scenario", "mixed.yaml"}, mixed_dir);
    expect_code(static_mixed, 1, "static run rejects mixed periods");
    require(contains(static_mixed.standard_output, "[scenario-time]"), "static run mixed:\n" + static_mixed.standard_output);

    // 3. Dynamic file & inline run_scenario parity: rejected inputs send 0 writes and leave run healthy.
    {
        const fs::path dyn_dir = o.work_dir / "dynamic_parity";
        fs::create_directories(dyn_dir);
        write_file(dyn_dir / "Body.behaviour", "request\n");
        write_file(dyn_dir / "sim.yaml",
                   "vehicle_sil_simulation: 3\n"
                   "networks:\n"
                   "  - { name: J1939_CAN, kind: can }\n"
                   "participants:\n"
                   "  - name: Body\n    command: [" +
                       ecu(o) + "]\n"
                   "  - name: Engine\n    command: [" +
                       yaml_quote((mixed_dir / "engine" / (std::string("vehicle_sil_engine_ecu") +
#ifdef _WIN32
                                                           ".exe"
#else
                                                           ""
#endif
                                                           ))
                                      .string()) +
                       "]\n"
                   "  - name: Dashboard\n    command: [" +
                       yaml_quote((mixed_dir / "dashboard" / (std::string("vehicle_sil_dashboard_ecu") +
#ifdef _WIN32
                                                              ".exe"
#else
                                                              ""
#endif
                                                              ))
                                      .string()) +
                       "]\n");
        // Engine = 10 ms, Body = 10 ms, Dashboard = 5 ms.
        write_file(dyn_dir / "bad_mixed_file.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n"
                   "  - set: { Body.request: true }\n"
                   "  - after_steps: 1\n"
                   "    set: { Body.request: true, Dashboard.ecu.connected: false }\n");
        write_file(dyn_dir / "bad_overflow_file.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n"
                   "  - set: { Body.request: true }\n"
                   "  - after_steps: 100000000001\n"
                   "    set: { Body.request: true }\n");
        write_file(dyn_dir / "good_file.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n"
                   "  - set: { Body.request: true }\n"
                   "  - after_steps: 2\n"
                   "    set: { Body.request: true }\n"
                   "  - at_ms: 20\n"
                   "    expect: { Body.requests: 2 }\n");

        Live serve(Live::Raw{}, o, dyn_dir, {"serve", "sim.yaml"});
        serve.wait_for({"\"event\":\"hello\""});
        serve.write("{\"command\":\"prepare\",\"id\":1}\n");
        require(contains(serve.wait_for({"\"event\":\"prepare\"", "\"id\":1"}), "\"accepted\":true"), "prepare accepted");
        serve.write("{\"command\":\"run\",\"id\":2,\"intent\":{\"allow_scenarios\":true,\"speed\":\"max\"}}\n");
        const std::string run_id = value_of(serve.wait_for({"\"event\":\"run_start\"", "\"id\":2"}), "run");
        serve.wait_for({"\"run\":\"" + run_id + "\"", "\"event\":\"phase\"", "\"phase\":\"running\""});

        // Rejected dynamic FILE scenarios (mixed periods & mul overflow) -> scenario-check-failed, 0 writes.
        serve.write("{\"command\":\"run_scenario\",\"id\":10,\"run\":\"" + run_id +
                    "\",\"scenario\":\"bad_mixed_file.yaml\"}\n");
        const std::string c10 = serve.wait_for({"\"event\":\"command\"", "\"id\":10"});
        require(contains(c10, "\"accepted\":false") && contains(c10, "\"reason\":\"scenario-check-failed\"") &&
                    contains(c10, "different periods") && contains(c10, "Body.request") &&
                    contains(c10, "Dashboard.ecu.connected"),
                "dynamic file mixed rejected:\n" + c10);

        serve.write("{\"command\":\"run_scenario\",\"id\":11,\"run\":\"" + run_id +
                    "\",\"scenario\":\"bad_overflow_file.yaml\"}\n");
        const std::string c11 = serve.wait_for({"\"event\":\"command\"", "\"id\":11"});
        require(contains(c11, "\"accepted\":false") && contains(c11, "\"reason\":\"scenario-check-failed\"") &&
                    contains(c11, "after_steps"),
                "dynamic file overflow rejected:\n" + c11);

        // Rejected dynamic INLINE scenarios (mixed periods & negative) -> scenario-check-failed, 0 writes.
        serve.write("{\"command\":\"run_scenario\",\"id\":12,\"run\":\"" + run_id +
                    "\",\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n  - set: { Body.request: true }\\n"
                    "  - after_steps: 1\\n    set: { Body.request: true, Dashboard.ecu.connected: false }\\n\"}\n");
        const std::string c12 = serve.wait_for({"\"event\":\"command\"", "\"id\":12"});
        require(contains(c12, "\"accepted\":false") && contains(c12, "\"reason\":\"scenario-check-failed\"") &&
                    contains(c12, "different periods") && contains(c12, "Body.request") &&
                    contains(c12, "Dashboard.ecu.connected"),
                "dynamic inline mixed rejected:\n" + c12);

        serve.write("{\"command\":\"run_scenario\",\"id\":13,\"run\":\"" + run_id +
                    "\",\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n  - set: { Body.request: true }\\n"
                    "  - after_steps: -1\\n    set: { Body.request: true }\\n\"}\n");
        const std::string c13 = serve.wait_for({"\"event\":\"command\"", "\"id\":13"});
        require(contains(c13, "\"accepted\":false") && contains(c13, "\"reason\":\"scenario-check-failed\"") &&
                    contains(c13, "after_steps"),
                "dynamic inline negative rejected:\n" + c13);

        // Subsequent valid FILE scenario proves 0 writes were sent by all 4 rejected submissions (Body.requests == 2, not > 2)!
        serve.write("{\"command\":\"run_scenario\",\"id\":14,\"run\":\"" + run_id +
                    "\",\"scenario\":\"good_file.yaml\"}\n");
        const std::string c14 = serve.wait_for({"\"event\":\"command\"", "\"id\":14"});
        require(contains(c14, "\"accepted\":true"), "dynamic valid file accepted:\n" + c14);
        const std::string s1 = serve.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":1"});
        require(contains(s1, "\"status\":\"passed\""), "dynamic valid file passed with 0 prior writes:\n" + s1);

        // Subsequent valid INLINE scenario with after_steps succeeds too (Body.requests becomes 4).
        serve.write("{\"command\":\"run_scenario\",\"id\":15,\"run\":\"" + run_id +
                    "\",\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n  - set: { Body.request: true }\\n"
                    "  - after_steps: 1\\n    set: { Body.request: true }\\n"
                    "  - at_ms: 10\\n    expect: { Body.requests: 4 }\\n\"}\n");
        const std::string c15 = serve.wait_for({"\"event\":\"command\"", "\"id\":15"});
        require(contains(c15, "\"accepted\":true"), "dynamic valid inline accepted:\n" + c15);
        const std::string s2 = serve.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":2"});
        require(contains(s2, "\"status\":\"passed\""), "dynamic valid inline passed:\n" + s2);

        serve.write("{\"command\":\"stop\",\"id\":16,\"run\":\"" + run_id + "\"}\n");
        const std::string r_end = serve.wait_for({"\"run\":\"" + run_id + "\"", "\"event\":\"result\""});
        require(contains(r_end, "\"result\":\"stopped\"") && contains(r_end, "\"ok\":true"),
                "dynamic parity run ended cleanly:\n" + r_end);
        serve.process().close_input();
        const auto [status, lines] = serve.finish_unchecked();
        require(status && status->code == 0, "serve exited 0:\n" + out_of(lines));
    }
    log("CHECK standalone/bound/static/dynamic(file+inline) parity + 0 writes on rejection -> ok");
}

void scenario_repeat(const Options& o)
{
    auto strip_line_fields = [](std::string text) {
        // Normalize `"file": "..."`, `"line": <digits>`, and `"failed_line": <digits>` so hand-written vs repeat
        // JSON/timelines can be compared strictly for timestamps, verdicts, write order, and failure status.
        {
            const std::string key = "\"file\": \"";
            std::size_t pos = 0;
            while ((pos = text.find(key, pos)) != std::string::npos)
            {
                const std::size_t start = pos + key.size();
                const std::size_t end = text.find('"', start);
                if (end != std::string::npos)
                {
                    text.replace(start, end - start, "<F>");
                    pos = start + 3;
                }
                else
                {
                    break;
                }
            }
        }
        for (const std::string key : {"\"line\": ", "\"failed_line\": ", "line "})
        {
            std::size_t pos = 0;
            while ((pos = text.find(key, pos)) != std::string::npos)
            {
                const std::size_t start = pos + key.size();
                std::size_t end = start;
                while (end < text.size() && text[end] >= '0' && text[end] <= '9')
                {
                    ++end;
                }
                if (end > start)
                {
                    text.replace(start, end - start, "<L>");
                    pos = start + 3;
                }
                else
                {
                    pos = start;
                }
            }
        }
        return text;
    };

    // 1. Pass equivalence against real examples/ecu_main ECUs (Engine + Dashboard) including same-timestamp
    //    expect+set boundaries at 100, 200, 300 ms, and run the shipped throttle_repeat.yaml example.
    {
        const fs::path dir = example_copy(o);
        write_file(dir / "rep.yaml",
                   "vehicle_sil_scenario: 2\n"
                   "name: repeated throttle\n"
                   "steps:\n"
                   "  - repeat: 2\n"
                   "    steps:\n"
                   "      - set: { Engine.engine.throttle: 50 }\n"
                   "      - after_ms: 100\n"
                   "        expect: { Engine.engine.speed: { ge: 0 } }\n"
                   "      - set: { Engine.engine.throttle: 0 }\n"
                   "      - after_ms: 100\n"
                   "        expect: { Engine.engine.speed: { ge: 0 } }\n");
        write_file(dir / "hand.yaml",
                   "vehicle_sil_scenario: 2\n"
                   "name: repeated throttle\n"
                   "steps:\n"
                   "  - set: { Engine.engine.throttle: 50 }\n"
                   "  - after_ms: 100\n"
                   "    expect: { Engine.engine.speed: { ge: 0 } }\n"
                   "  - set: { Engine.engine.throttle: 0 }\n"
                   "  - after_ms: 100\n"
                   "    expect: { Engine.engine.speed: { ge: 0 } }\n"
                   "  - set: { Engine.engine.throttle: 50 }\n"
                   "  - after_ms: 100\n"
                   "    expect: { Engine.engine.speed: { ge: 0 } }\n"
                   "  - set: { Engine.engine.throttle: 0 }\n"
                   "  - after_ms: 100\n"
                   "    expect: { Engine.engine.speed: { ge: 0 } }\n");

        const Captured runRep = launch(
            o, {"run", "simulation.yaml", "--scenario", "rep.yaml", "--timeline", "rep.timeline.json", "--speed", "max", "--json"},
            dir);
        const Captured runHand = launch(
            o, {"run", "simulation.yaml", "--scenario", "hand.yaml", "--timeline", "hand.timeline.json", "--speed", "max", "--json"},
            dir);
        expect_code(runRep, 0, "repeat pass run");
        expect_code(runHand, 0, "hand-written pass run");
        const std::string jRep = strip_line_fields(scenario_json(lf(runRep.standard_output)));
        const std::string jHand = strip_line_fields(scenario_json(lf(runHand.standard_output)));
        require(jRep == jHand, "repeat vs hand-written scenario JSON mismatch:\n--- rep ---\n" + jRep + "\n--- hand ---\n" + jHand);
        const std::string tlRep = strip_line_fields(lf(read_text(dir / "rep.timeline.json")));
        const std::string tlHand = strip_line_fields(lf(read_text(dir / "hand.timeline.json")));
        require(tlRep == tlHand, "repeat vs hand-written timeline JSON mismatch");

        // Verify the shipped example runs and passes cleanly.
        const Captured runEx = launch(
            o,
            {"run", "simulation.yaml", "--scenario", (o.example_dir / "scenarios" / "throttle_repeat.yaml").string(),
             "--speed", "max", "--json"},
            dir);
        expect_code(runEx, 0, "throttle_repeat.yaml example");
        require(contains(lf(runEx.standard_output), "\"status\": \"passed\""), "example passed");
    }
    log("CHECK repeat vs hand-written pass equivalence + throttle_repeat.yaml -> ok");

    // 2. Mid-repeat failure equivalence: iteration 2 fails deterministically on Body.requests == 2 != 1,
    //    and subsequent writes + iteration 3 stay not_run with zero writes after failure.
    {
        const fs::path dir = o.work_dir / "fail_eq";
        fs::create_directories(dir);
        write_file(dir / "test-ecu-step-ms", "10\n");
        write_file(dir / "Body.behaviour", "scenario-variables\n");
        write_file(dir / "sim.yaml",
                   "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                   "  - name: Body\n    command: [" +
                       ecu(o) + "]\n");
        write_file(dir / "rep_fail.yaml",
                   "vehicle_sil_scenario: 2\n"
                   "name: fail mid repeat\n"
                   "steps:\n"
                   "  - repeat: 3\n"
                   "    steps:\n"
                   "      - after_ms: 20\n"
                   "        set: { Body.level: 50 }\n"
                   "      - after_ms: 20\n"
                   "        expect: { Body.level_changed_at_ms: 20 }\n"
                   "      - after_ms: 20\n"
                   "        set: { Body.level: 0 }\n");
        write_file(dir / "hand_fail.yaml",
                   "vehicle_sil_scenario: 2\n"
                   "name: fail mid repeat\n"
                   "steps:\n"
                   "  - after_ms: 20\n"
                   "    set: { Body.level: 50 }\n"
                   "  - after_ms: 20\n"
                   "    expect: { Body.level_changed_at_ms: 20 }\n"
                   "  - after_ms: 20\n"
                   "    set: { Body.level: 0 }\n"
                   "  - after_ms: 20\n"
                   "    set: { Body.level: 50 }\n"
                   "  - after_ms: 20\n"
                   "    expect: { Body.level_changed_at_ms: 20 }\n"
                   "  - after_ms: 20\n"
                   "    set: { Body.level: 0 }\n"
                   "  - after_ms: 20\n"
                   "    set: { Body.level: 50 }\n"
                   "  - after_ms: 20\n"
                   "    expect: { Body.level_changed_at_ms: 20 }\n"
                   "  - after_ms: 20\n"
                   "    set: { Body.level: 0 }\n");

        const Captured runRep = launch(o, {"run", "sim.yaml", "--scenario", "rep_fail.yaml", "--speed", "max", "--json"}, dir);
        const Captured runHand = launch(o, {"run", "sim.yaml", "--scenario", "hand_fail.yaml", "--speed", "max", "--json"}, dir);
        expect_code(runRep, 1, "repeat mid-failure exits 1");
        expect_code(runHand, 1, "hand mid-failure exits 1");
        const std::string jRep = strip_line_fields(scenario_json(lf(runRep.standard_output)));
        const std::string jHand = strip_line_fields(scenario_json(lf(runHand.standard_output)));
        require(jRep == jHand, "repeat vs hand-written mid-failure JSON mismatch:\n--- rep ---\n" + jRep +
                                   "\n--- hand ---\n" + jHand);
        require(contains(jRep, "\"status\": \"failed\"") && contains(jRep, "\"status\": \"not_run\""),
                "mid-failure has failed + not_run tail:\n" + jRep);

        // Fail-fast check rejections.
        write_file(dir / "huge.yaml", "vehicle_sil_scenario: 2\nsteps:\n  - repeat: 1000000\n    steps: []\n");
        const Captured chkHuge = launch(o, {"check", "sim.yaml", "--scenario", "huge.yaml", "--json"}, dir);
        expect_code(chkHuge, 1, "huge repeat rejected");
        require(contains(chkHuge.standard_output, "scenario-template-steps"),
                "huge repeat code:\n" + chkHuge.standard_output);

        write_file(dir / "abs_inner.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n  - repeat: 2\n    steps:\n      - at_ms: 10\n        set: { Body.level: 1 }\n");
        const Captured chkAbs = launch(o, {"check", "sim.yaml", "--scenario", "abs_inner.yaml", "--json"}, dir);
        expect_code(chkAbs, 1, "inner at_ms rejected");
        require(contains(chkAbs.standard_output, "scenario-time"),
                "inner at_ms code:\n" + chkAbs.standard_output);
    }
    log("CHECK repeat vs hand-written mid-failure + check rejections -> ok");
}

void scenario_conditional_set(const Options& o)
{
    const fs::path dir = example_copy(o);
    fs::create_directories(dir / "templates");
    write_file(dir / "templates/inner_if_set.yaml",
               "vehicle_sil_scenario_template: 2\n"
               "steps:\n"
               "  - after_ms: 50\n"
               "    if: { Engine.engine.speed: { ge: 1000 } }\n"
               "    set: { Engine.engine.throttle: 25 }\n");

    // 1. Check rejections: `if:` on template call step (Owner rule), `if:` on expect, `if:` at static time 0.
    write_file(dir / "bad_template_if.yaml",
               "vehicle_sil_scenario: 2\nsteps:\n"
               "  - at_ms: 50\n    if: { Engine.engine.speed: { ge: 0 } }\n    template: templates/inner_if_set.yaml\n");
    const Captured chkTpl = launch(o, {"check", "simulation.yaml", "--scenario", "bad_template_if.yaml", "--json"}, dir);
    expect_code(chkTpl, 1, "if on template call rejected");
    require(contains(chkTpl.standard_output, "if cannot be used on a template call step"),
            "template if message:\n" + chkTpl.standard_output);

    write_file(dir / "bad_t0_if.yaml",
               "vehicle_sil_scenario: 2\nsteps:\n"
               "  - at_ms: 0\n    if: { Engine.engine.speed: { ge: 0 } }\n    set: { Engine.engine.throttle: 10 }\n");
    const Captured chkT0 = launch(o, {"check", "simulation.yaml", "--scenario", "bad_t0_if.yaml", "--json"}, dir);
    expect_code(chkT0, 1, "if at time 0 rejected");
    require(contains(chkT0.standard_output, "scenario-time"), "t0 if code:\n" + chkT0.standard_output);

    // 2. Live ECU run: false conditional set leaves throttle=50 (no write), true conditional set inside template sets throttle=25,
    //    and both run --json and --timeline record structured `condition` evidence (boundary, sample_ms, generation, matched, reason).
    write_file(dir / "cond_run.yaml",
               "vehicle_sil_scenario: 2\n"
               "name: conditional throttle guard\n"
               "steps:\n"
               "  - at_ms: 0\n"
               "    set: { Engine.engine.throttle: 50 }\n"
               "  - after_ms: 50\n"
               "    if: { Engine.engine.speed: { ge: 99999 } }\n"
               "    set: { Engine.engine.throttle: 10 }\n"
               "  - after_ms: 50\n"
               "    expect: { Engine.engine.speed: { ge: 1000 } }\n"
               "    within_ms: 400\n"
               "  - template: templates/inner_if_set.yaml\n"
               "  - after_ms: 50\n"
               "    expect: { Engine.engine.speed: { ge: 100 } }\n");

    const Captured runRes = launch(
        o, {"run", "simulation.yaml", "--scenario", "cond_run.yaml", "--timeline", "cond.timeline.json", "--speed", "max", "--json"},
        dir);
    expect_code(runRes, 0, "conditional set live run");
    const std::string j = lf(runRes.standard_output);
    require(contains(j, "\"matched\": false") && contains(j, "\"matched\": true") &&
                contains(j, "\"evaluated_at_ms\":") && contains(j, "\"generation\": 1"),
            "run --json condition evidence:\n" + j);
    const std::string tl = lf(read_text(dir / "cond.timeline.json"));
    require(contains(tl, "\"condition\":") && contains(tl, "\"matched\": false") && contains(tl, "\"matched\": true"),
            "timeline condition evidence missing");
    // False step at 50 ms must NOT write 10 to Engine.engine.throttle.
    require(!contains(tl, "[50, 10]"), "false conditional set must not emit write [50, 10]:\n" + tl);
    log("CHECK conditional set live run + template rejection + timeline evidence -> ok");
}
