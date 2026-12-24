// SPDX-License-Identifier: MIT
//
// The launch_run scenario about the samples a scenario judges with:
//
//   scenario_samples  an ECU with a step of 1 ms whose code sends its values every 10 ms, and an
//                output that is wrong for one step between two of those: a hold_for_ms over the
//                step, a hold_for_ms between two samples and an expect at the step's time all fail
//                (the launcher starts the ECU with --sample-every-step), and pass with
//                samples: as_sent, which the check notes; an ECU that does not follow the argument
//                is refused before the first step (scenario-not-observed), and runs with as_sent;
//                with samples as far apart as its steps (10 ms and 10 ms) it is not refused
#include "launch_run_support.hpp"

void scenario_samples(const Options& o)
{
    // Body steps every 1 ms; its code asks for a sample every 10 ms (0, 10, ...). "healthy" is
    // false in the step at 1053 ms only: between the samples of 1050 ms and 1060 ms.
    const fs::path dir = scenario_dir(o,
                                      "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n"
                                      "  - name: Body\n    command: [" + ecu(o) + "]\n",
                                      {{"Body", "sample-ms 10 scenario-variables glitch 1053"}});
    write_file(dir / "test-ecu-step-ms", "1\n");
    fs::remove(dir / "test-ecu-own-sample-period");
    struct Form
    {
        std::string what;
        std::string step;     ///< the one step of the scenario
        std::string failure;  ///< its message with every step sampled
        std::string as_sent;  ///< "at_ms" of the step that passes with samples: as_sent
    };
    const std::vector<Form> forms{
        {"a hold over a step that is wrong between two samples",
         "  - at_ms: 1000\n    expect: { Body.healthy: true }\n    hold_for_ms: 100\n",
         "not true for 100 ms (from 1000 ms to 1100 ms): at 1053 ms Body.healthy eq true, but it was false (its sample of 1053 ms)", "1100"},
        {"a hold that has no sample of the ECU's own period in it",
         "  - at_ms: 1051\n    expect: { Body.healthy: true }\n    hold_for_ms: 8\n",
         "not true for 8 ms (from 1051 ms to 1059 ms): at 1053 ms Body.healthy eq true, but it was false (its sample of 1053 ms)", "1059"},
        {"an expect at a time between two samples", "  - at_ms: 1053\n    expect: { Body.healthy: true }\n",
         "not true at 1053 ms: Body.healthy eq true, but it was false (its sample of 1053 ms)", "1053"},
    };
    const std::vector<std::string> run{"run", "sim.yaml", "--scenario", "s.yaml", "--json"};
    for (const Form& form : forms)
    {
        // As the file is: the launcher asks the ECU for every step, whatever its code says, and
        // the scenario sees the step.
        write_file(dir / "s.yaml", "vehicle_sil_scenario: 2\nsteps:\n" + form.step);
        const Captured seen = launch(o, run, dir);
        expect_code(seen, 1, form.what);
        const std::string failed = scenario_json(lf(seen.standard_output));
        require(contains(failed, "    \"status\": \"failed\",\n") &&
                    contains(failed, "        \"status\": \"failed\",\n        \"start_ms\": ") &&
                    contains(failed, "        \"at_ms\": 1053,\n") &&
                    contains(failed, "        \"code\": \"scenario-failed\",\n        \"message\": \"" + form.failure + "\",\n") &&
                    contains(failed, "        \"failure\": {\n") &&
                    contains(failed, "              \"variable\": \"Body.healthy\",\n") &&
                    contains(failed, "              \"actual\": false,\n              \"sample_ms\": 1053\n"),
                form.what + ": the step fails at the step of the ECU that was wrong:\n" + failed);
        require(contains(lf(seen.standard_error), " --start-timeout-ms ") &&
                    contains(lf(seen.standard_error), " --sample-every-step\n"),
                form.what + ": the ECU is started with --sample-every-step:\n" + lf(seen.standard_error));

        // samples: as_sent: the ECU is started as without a scenario, the step passes on the
        // samples of its code, and the check notes what that means.
        write_file(dir / "s.yaml", "vehicle_sil_scenario: 2\nsamples: as_sent\nsteps:\n" + form.step);
        const Captured coarse = launch(o, run, dir);
        expect_code(coarse, 0, form.what + " with samples: as_sent");
        const std::string out = lf(coarse.standard_output);
        const std::string passed = scenario_json(out);
        require(contains(passed, "    \"status\": \"passed\",\n") && contains(passed, "        \"at_ms\": " + form.as_sent + ",\n"),
                form.what + " with samples: as_sent passes:\n" + passed);
        require(contains(out, "\"code\": \"scenario-samples-as-sent\"") &&
                    contains(out, "\"code\": \"coarse-sample-period\"") && contains(out, "\"notes\": 2,") &&
                    !contains(lf(coarse.standard_error), "--sample-every-step"),
                form.what + " with samples: as_sent: the notes, and no argument:\n" + out + lf(coarse.standard_error));
    }

    // An ECU that does not follow the argument (its --describe says that it takes it): the
    // scenario is not begun, before any step, and that is a failure with its own code.
    write_file(dir / "test-ecu-own-sample-period", "\n");
    write_file(dir / "s.yaml", "vehicle_sil_scenario: 2\nsteps:\n  - set: { Body.level: 5 }\n" + forms[0].step);
    const Captured refused = launch(o, run, dir);
    expect_code(refused, 1, "an ECU that sends its values less often than its step");
    const std::string out = lf(refused.standard_output);
    const std::string scenario = scenario_json(out);
    require(contains(scenario, "    \"status\": \"failed\",\n    \"over_at_ms\": null,\n") &&
                !contains(scenario, "\"status\": \"passed\"") && !contains(scenario, "\"status\": \"running\"") &&
                contains(scenario, "        \"kind\": \"set\",\n        \"text\": \"set Body.level = 5\",\n        \"status\": \"not_run\",\n"),
            "the scenario failed and no step was run:\n" + scenario);
    require(contains(out, "\"result\": \"failed\"") && contains(out, "\"ok\": false") &&
                contains(out, "\"code\": \"scenario-not-observed\"") && !contains(out, "\"code\": \"scenario-incomplete\"") &&
                contains(out, "the scenario was not begun: it reads values of participant 'Body' and judges with every step of the "
                              "ECU, and 'Body' sends its values every 10 ms (its sample_period) while its step is 1 ms") &&
                contains(out, "It was started with --sample-every-step and did not follow it") &&
                contains(out, "or write samples: as_sent at the top of the scenario"),
            "the finding of the run:\n" + out);
    require(contains(lf(refused.standard_error),
                     "\n[vehicle_sil_launch] scenario: not begun: the scenario reads values of Body, which sends them less often than "
                     "every step of its own (scenario-not-observed)\n") &&
                !contains(lf(refused.standard_error), "scenario: line ") &&
                contains(lf(refused.standard_error),
                         "\n[vehicle_sil_launch] the scenario was not begun: the simulation was stopped before its first step\n") &&
                !contains(lf(refused.standard_error), "the scenario is over"),
            "the lines on stderr, and no step's line:\n" + lf(refused.standard_error));
    // For people: the run's line says that the scenario was not begun, not that it was over.
    const Captured told = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml"}, dir);
    expect_code(told, 1, "the same run, for people");
    require(contains(lf(told.standard_output), "\nrun: the simulation was stopped before its first step: the scenario was not begun\n") &&
                !contains(lf(told.standard_output), "until the scenario was over") &&
                contains(lf(told.standard_output), "\nscenario s.yaml: FAILED, 0 of 2 steps passed\n"),
            "the run's line:\n" + lf(told.standard_output));
    // The same ECU with samples: as_sent runs, and judges as its samples allow.
    write_file(dir / "s.yaml", "vehicle_sil_scenario: 2\nsamples: as_sent\nsteps:\n  - set: { Body.level: 5 }\n" + forms[0].step);
    const Captured allowed = launch(o, run, dir);
    expect_code(allowed, 0, "the same ECU with samples: as_sent");
    require(contains(scenario_json(lf(allowed.standard_output)), "    \"status\": \"passed\",\n"), lf(allowed.standard_output));

    // The limit: an ECU that does not follow the argument and whose code sends its values every
    // 10 ms, with a step of 10 ms, sends one for every step by itself. It is not refused.
    write_file(dir / "test-ecu-step-ms", "10\n");
    write_file(dir / "s.yaml", "vehicle_sil_scenario: 2\nsteps:\n  - set: { Body.level: 5 }\n"
                               "  - at_ms: 100\n    expect: { Body.healthy: true, Body.level: 5 }\n    hold_for_ms: 50\n");
    const Captured enough = launch(o, run, dir);
    expect_code(enough, 0, "an ECU whose own samples are as far apart as its steps");
    require(contains(scenario_json(lf(enough.standard_output)), "    \"status\": \"passed\",\n") &&
                !contains(lf(enough.standard_output), "scenario-not-observed") &&
                contains(lf(enough.standard_error), " --sample-every-step\n"),
            "it runs and passes:\n" + lf(enough.standard_output) + lf(enough.standard_error));
    fs::remove(dir / "test-ecu-own-sample-period");
    fs::remove(dir / "test-ecu-step-ms");
}

void free_run_samples(const Options& o)
{
    // Free-run `samples` selection end-to-end:
    // - Fast & Other (required, 1ms step, 10ms sample_period), Off (disabled),
    //   Raw (describe: false, required: false), Legacy (lacking sample-every-step feature).
    const std::string simYaml =
        "vehicle_sil_simulation: 3\n"
        "# run-option --stop-at-ms 50\n"
        "networks:\n"
        "  - name: OLD_CAN\n"
        "    kind: can\n"
        "participants:\n"
        "  - name: Fast\n"
        "    command: [" + ecu(o) + "]\n"
        "  - name: Other\n"
        "    command: [" + ecu(o) + "]\n"
        "  - name: Off\n"
        "    command: [" + ecu(o) + "]\n"
        "    enabled: false\n"
        "  - name: Raw\n"
        "    command: [" + helper(o) + ", --uri, \"{registry_uri}\"]\n"
        "    describe: false\n"
        "    required: false\n"
        "  - name: Legacy\n"
        "    command: [" + ecu(o) + "]\n";
    const fs::path dir = scenario_dir(
        o, simYaml,
        {{"Fast", "sample-ms 10 scenario-variables"},
         {"Other", "sample-ms 10 scenario-variables"},
         {"Legacy", "sample-ms 10 scenario-variables"}});
    write_file(dir / "test-ecu-step-ms", "1\n");
    write_file(dir / "test-ecu-old", "Legacy\n");
    fs::remove(dir / "test-ecu-own-sample-period");

    const auto starting_line = [](const std::string& stderr_text, const std::string& name) -> std::string {
        const std::string prefix = "[vehicle_sil_launch] starting " + name + ": ";
        const std::size_t pos = stderr_text.find(prefix);
        if (pos == std::string::npos)
        {
            return {};
        }
        const std::size_t end = stderr_text.find('\n', pos);
        return end == std::string::npos ? stderr_text.substr(pos) : stderr_text.substr(pos, end - pos);
    };

    // Baseline (omitted samples): neither Fast nor Other gets --sample-every-step.
    const Captured baseline = launch(o, {"run", "sim.yaml", "--disable", "Legacy", "--json"}, dir);
    expect_code(baseline, 0, "baseline free-run without samples");
    const std::string baseErr = lf(baseline.standard_error);
    require(!contains(starting_line(baseErr, "Fast"), "--sample-every-step") &&
                !contains(starting_line(baseErr, "Other"), "--sample-every-step"),
            "baseline must not pass --sample-every-step:\n" + baseErr);
    require(contains(lf(baseline.standard_output), "\"time_step_ms\": 1,"),
            "baseline time_step_ms is 1:\n" + lf(baseline.standard_output));

    // 1. Explicit list ["Fast"]: only Fast gets --sample-every-step; time_step_ms unchanged; no mismatch warning.
    write_file(dir / "req_fast.json", R"({"vehicle_sil_run_request": 1, "samples": ["Fast"]})");
    const Captured onlyFast = launch(o, {"run", "--request", "req_fast.json", "sim.yaml", "--disable", "Legacy", "--json"}, dir);
    expect_code(onlyFast, 0, "free-run with samples: [Fast]");
    const std::string fastErr = lf(onlyFast.standard_error);
    const std::string fastOut = lf(onlyFast.standard_output);
    require(contains(starting_line(fastErr, "Fast"), "--sample-every-step") &&
                !contains(starting_line(fastErr, "Other"), "--sample-every-step"),
            "only Fast gets --sample-every-step:\n" + fastErr);
    require(contains(fastOut, "\"time_step_ms\": 1,") && !contains(fastOut, "sample-every-step-mismatch"),
            "time_step_ms unchanged and no mismatch:\n" + fastOut);

    // 2. "every_step": selects Fast and Other without promoting optional Raw to required.
    write_file(dir / "req_all.json", R"({"vehicle_sil_run_request": 1, "samples": "every_step"})");
    const Captured allRun = launch(o, {"run", "--request", "req_all.json", "sim.yaml", "--disable", "Legacy", "--json"}, dir);
    expect_code(allRun, 0, "free-run with samples: every_step");
    const std::string allErr = lf(allRun.standard_error);
    const std::string allOut = lf(allRun.standard_output);
    require(contains(starting_line(allErr, "Fast"), "--sample-every-step") &&
                contains(starting_line(allErr, "Other"), "--sample-every-step") &&
                !contains(starting_line(allErr, "Raw"), "--sample-every-step"),
            "every_step selects all enabled described supporting ECUs:\n" + allErr);
    require(contains(allOut, "\"name\": \"Raw\",\n      \"required\": false,") &&
                contains(allOut, "\"time_step_ms\": 1,") && !contains(allOut, "sample-every-step-mismatch"),
            "Raw stays required: false and time_step_ms unchanged:\n" + allOut);

    // 3. Union with --record + --timeline: samples=["Fast"] + --record Other.level --timeline tl.json -> BOTH get it!
    const Captured unionRun = launch(
        o,
        {"run", "--request", "req_fast.json", "sim.yaml", "--disable", "Legacy", "--record", "Other.level",
         "--timeline", "tl.json", "--json"},
        dir);
    expect_code(unionRun, 0, "union of samples: [Fast] and --record Other.level --timeline");
    const std::string unionErr = lf(unionRun.standard_error);
    require(contains(starting_line(unionErr, "Fast"), "--sample-every-step") &&
                contains(starting_line(unionErr, "Other"), "--sample-every-step"),
            "union of samples and --record + --timeline:\n" + unionErr);

    // 3b. Pure-SIL autonomous stop_at_ms=50 includes the final 50 ms sample (51 points: 0..50 ms).
    const Captured autoRun = launch(
        o,
        {"run", "sim.yaml", "--disable", "Legacy", "--disable", "Raw", "--record", "Fast.ticks", "--timeline",
         "tl_auto.json", "--json"},
        dir);
    expect_code(autoRun, 0, "pure-SIL autonomous stop_at_ms=50 recording Fast.ticks");
    const std::string autoTl = read_text(dir / "tl_auto.json");
    const std::string fastKey = "\"variable\": \"Fast.ticks\"";
    const std::size_t fastPos = autoTl.find(fastKey);
    require(fastPos != std::string::npos, "Fast.ticks series present in timeline:\n" + autoTl);
    const std::size_t nextSeries = autoTl.find("\"variable\": \"", fastPos + fastKey.size());
    const std::string fastTicks =
        nextSeries == std::string::npos ? autoTl.substr(fastPos) : autoTl.substr(fastPos, nextSeries - fastPos);
    require(contains(fastTicks, "\"samples\": 51,\n      \"first_ms\": 0,\n      \"last_ms\": 50,"),
            "autonomous stop_at_ms=50 records final 50 ms sample (51 samples 0..50 ms):\n" + fastTicks);

    // 4. Pre-run rejections: empty list, static scenario + samples, unknown, disabled, describe: false, unsupported.
    write_file(dir / "req_empty.json", R"({"vehicle_sil_run_request": 1, "samples": []})");
    expect_code(launch(o, {"check", "--request", "req_empty.json", "sim.yaml", "--json"}, dir), 4, "samples empty list");

    write_file(dir / "s.yaml", "vehicle_sil_scenario: 2\nsteps:\n  - at_ms: 0\n    set: { Fast.level: 1 }\n");
    expect_code(launch(o, {"check", "--request", "req_fast.json", "--scenario", "s.yaml", "sim.yaml", "--json"}, dir),
                4, "samples + static scenario");

    const auto count_substr = [](const std::string& haystack, const std::string& needle) -> std::size_t {
        std::size_t count = 0;
        std::size_t pos = 0;
        while ((pos = haystack.find(needle, pos)) != std::string::npos)
        {
            ++count;
            pos += needle.size();
        }
        return count;
    };
    const auto expect_check_error = [&](const std::string& sim_file, const std::string& filename,
                                        const std::string& json_body, const std::string& expected_code,
                                        const std::string& what) {
        write_file(dir / filename, json_body);
        const Captured res = launch(o, {"check", "--request", filename, sim_file, "--json"}, dir);
        expect_code(res, 1, what);
        const std::string out = lf(res.standard_output);
        const std::string code_needle = "\"code\": \"" + expected_code + "\"";
        require(count_substr(out, code_needle) == 1 && contains(out, "\"errors\": 1,"),
                what + " expected exactly 1 " + expected_code + " error (errors: 1):\n" + out);
    };
    expect_check_error("sim.yaml", "req_unknown.json", R"({"vehicle_sil_run_request": 1, "samples": ["NoSuchEcu"]})",
                       "samples-unknown-participant", "unknown ECU in samples");
    expect_check_error("sim.yaml", "req_disabled.json", R"({"vehicle_sil_run_request": 1, "samples": ["Off"]})",
                       "samples-disabled-participant", "disabled ECU in samples");
    expect_check_error("sim.yaml", "req_nodescribe.json", R"({"vehicle_sil_run_request": 1, "samples": ["Raw"]})",
                       "samples-unsupported-participant", "describe:false ECU in samples");
    expect_check_error("sim.yaml", "req_legacy.json", R"({"vehicle_sil_run_request": 1, "samples": ["Legacy"]})",
                       "samples-unsupported-participant", "unsupported ECU lacking sample-every-step");

    write_file(dir / "sim_noctrl.yaml",
               "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n  - name: NoCtrl\n    command: [" + ecu(o) +
                   ", \"--no-control\"]\n");
    expect_check_error("sim_noctrl.yaml", "req_noctrl.json",
                       R"({"vehicle_sil_run_request": 1, "samples": ["NoCtrl"]})",
                       "samples-unsupported-participant", "--no-control ECU in samples");

    // 5. Effective PeerInfo mismatch warning when ECU ignores --sample-every-step in a free-run.
    write_file(dir / "test-ecu-own-sample-period", "\n");
    const Captured mismatch = launch(o, {"run", "--request", "req_fast.json", "sim.yaml", "--disable", "Legacy", "--json"}, dir);
    expect_code(mismatch, 0, "free-run mismatch emits warning (exit 0 without --strict)");
    require(contains(lf(mismatch.standard_output), "\"code\": \"sample-every-step-mismatch\"") &&
                contains(lf(mismatch.standard_output), "\"severity\": \"warning\"") &&
                contains(lf(mismatch.standard_error), "sample_period=10 ms with step=1 ms"),
            "mismatch warning and stderr diagnostic:\n" + lf(mismatch.standard_output) + lf(mismatch.standard_error));

    fs::remove(dir / "test-ecu-own-sample-period");
    fs::remove(dir / "test-ecu-old");
    fs::remove(dir / "test-ecu-step-ms");
}
