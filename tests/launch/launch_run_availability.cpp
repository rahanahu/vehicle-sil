// SPDX-License-Identifier: MIT
//
// The launch_run scenario about the availability of variables (VariableOptions::availability):
//
//   availability  an ECU that decides in its first steps which inputs and outputs it uses, and
//                 reports it (the test ECU's "availability"): a scenario writes an input that it
//                 reported Inactive and expects the output of it, and passes. The same ECU without
//                 the report ("availability-silent") gives the same scenario result and the same
//                 timeline (the availability is information only for writes/reads), while
//                 --describe reports "reports_availability": true only on reporting variables.
#include "launch_run_support.hpp"

#include <array>

void availability(const Options& o)
{
    // Profile 1: io.in0 and io.out0 are used, io.in1 and io.out1 are not (Inactive from 20 ms on).
    const std::string file = "vehicle_sil_scenario: 2\n"
                             "name: unused inputs\n"
                             "steps:\n"
                             "  - set: { Nvm.nvm.profile: 1, Nvm.io.in0: 2 }\n"
                             "  - expect: { Nvm.io.out0: 4, Nvm.nvm.decided: false }\n"
                             "  - wait_until: { Nvm.nvm.decided: true }\n"
                             "    timeout_ms: 500\n"
                             "  - set: { Nvm.io.in1: 7 }\n"
                             "  - expect: { Nvm.io.out1: 14, Nvm.io.out0: 4 }\n"
                             "  - after_ms: 50\n"
                             "    ramp: { Nvm.io.in1: { to: 0, over_ms: 50 } }\n"
                             "  - expect: { Nvm.io.out1: 0 }\n";
    const auto run = [&](const std::string& behaviour) {
        const fs::path dir = scenario_dir(o,
                                          "vehicle_sil_simulation: 3\n"
                                          "# run-option --stop-at-ms 1000\n"
                                          "networks: []\n"
                                          "participants:\n"
                                          "  - name: Nvm\n"
                                          "    command: [" + ecu(o) + "]\n",
                                          {{"Nvm", behaviour}});
        write_file(dir / "s.yaml", file);
        const Captured r = launch(o, {"run", "sim.yaml", "--scenario", "s.yaml", "--json", "--timeline", "timeline.json"}, dir);
        expect_code(r, 0, behaviour);
        const std::string out = lf(r.standard_output);
        require(contains(out, "\"status\": \"passed\""), behaviour + ": the scenario passes:\n" + out);
        vehicle_sil::process::CaptureOptions options;
        options.timeout = scaled_timeout(60s);
        options.working_directory = dir;
        const Captured describe = vehicle_sil::process::run_captured(o.test_ecu, {"--describe", "--name", "Nvm"}, options);
        require(describe.exit_code == 0, behaviour + ": --describe ends with 0:\n" + describe.standard_error);
        return std::array<std::string, 3>{scenario_json(out), read_text(dir / "timeline.json"), lf(describe.standard_output)};
    };
    const auto reported = run("availability");
    require(contains(reported[1], "\"variable\": \"Nvm.io.in1\""), "the timeline has the input:\n" + reported[1]);
    require(contains(reported[2], "\"name\": \"io.in1\""), "--describe has the input:\n" + reported[2]);
    require(contains(reported[2], "\"describe-availability\""), "--describe has describe-availability feature:\n" + reported[2]);
    require(contains(reported[2], "\"reports_availability\": true"),
            "--describe reports_availability on reporting variables:\n" + reported[2]);
    require(!contains(reported[2], "\"unknown\""), "--describe does not emit initial availability state:\n" + reported[2]);
    log("CHECK a scenario that writes an Inactive input and expects its output passes -> ok");
    const auto silent = run("availability-silent");
    expect_text(silent[0], reported[0], "the scenario of the ECU that does not report its availability");
    expect_text(silent[1], reported[1], "the timeline of the ECU that does not report its availability");
    require(contains(silent[2], "\"describe-availability\""),
            "silent --describe also has describe-availability feature:\n" + silent[2]);
    require(!contains(silent[2], "reports_availability"),
            "silent --describe omits reports_availability:\n" + silent[2]);
    std::string reported_without_flag = reported[2];
    const std::string flag = ",\n      \"reports_availability\": true";
    std::size_t count = 0;
    for (std::size_t pos = 0; (pos = reported_without_flag.find(flag, pos)) != std::string::npos;)
    {
        reported_without_flag.erase(pos, flag.size());
        ++count;
    }
    require(count == 4, "exactly 4 io.* variables report availability, got " + std::to_string(count));
    expect_text(silent[2], reported_without_flag, "--describe without reports_availability matches silent");
    log("CHECK the same scenario result and timeline, and --describe differs only by reports_availability -> ok");

    // Non-interference under samples: as_sent (timeout without seeing 30 ms pulse,
    // hold_for_ms pass with 0/100/200 ms samples only, Incomplete --stop-at-ms 80 with recorded_to_ms == 0).
    // Byte-for-byte identical run --json scenario & timeline.json between reporting and non-reporting ECUs.
    {
        const auto run_t1 = [&](const std::string& behaviour, const std::string& scen_yaml,
                                const std::vector<std::string>& extra_args, int expected_code) {
            const fs::path dir = scenario_dir(o,
                                              "vehicle_sil_simulation: 3\n"
                                              "# run-option --stop-at-ms 1000\n"
                                              "networks: []\n"
                                              "participants:\n"
                                              "  - name: Pulse\n"
                                              "    command: [" + ecu(o) + "]\n",
                                              {{"Pulse", behaviour}});
            write_file(dir / "s.yaml", scen_yaml);
            std::vector<std::string> args{"run", "sim.yaml", "--scenario", "s.yaml", "--json", "--timeline",
                                          "timeline.json"};
            args.insert(args.end(), extra_args.begin(), extra_args.end());
            const Captured r = launch(o, args, dir);
            expect_code(r, expected_code, "as_sent " + behaviour);
            const std::string out = lf(r.standard_output);
            return std::array<std::string, 2>{scenario_json(out), read_text(dir / "timeline.json")};
        };

        // 1a: timeout at 200 ms without seeing the 30 ms short pulse.
        const std::string t1a_yaml = "vehicle_sil_scenario: 2\n"
                                     "samples: as_sent\n"
                                     "steps:\n"
                                     "  - wait_until: { Pulse.x: 0.0 }\n"
                                     "    timeout_ms: 200\n";
        const auto t1a_rep = run_t1("availability-pulse", t1a_yaml, {}, 1);
        const auto t1a_sil = run_t1("availability-pulse-silent", t1a_yaml, {}, 1);
        require(contains(t1a_rep[0], "\"code\": \"scenario-timeout\""), "as_sent timeout:\n" + t1a_rep[0]);
        require(contains(t1a_rep[0], "\"at_ms\": 200"), "as_sent at_ms 200:\n" + t1a_rep[0]);
        expect_text(t1a_sil[0], t1a_rep[0], "as_sent timeout scenario JSON matches");
        expect_text(t1a_sil[1], t1a_rep[1], "as_sent timeout timeline JSON matches");

        // 1b: hold_for_ms: 200 passes with 3 samples (0, 100, 200 ms) only.
        const std::string t1b_yaml = "vehicle_sil_scenario: 2\n"
                                     "samples: as_sent\n"
                                     "steps:\n"
                                     "  - at_ms: 0\n"
                                     "    expect: { Pulse.x: { near: 0.8, tolerance: 0.01 } }\n"
                                     "    hold_for_ms: 200\n";
        const auto t1b_rep = run_t1("availability-pulse", t1b_yaml, {}, 0);
        const auto t1b_sil = run_t1("availability-pulse-silent", t1b_yaml, {}, 0);
        require(contains(t1b_rep[0], "\"status\": \"passed\""), "as_sent hold passed:\n" + t1b_rep[0]);
        require(contains(t1b_rep[1], "\"samples\": 3"), "as_sent hold 3 samples (0/100/200):\n" + t1b_rep[1]);
        expect_text(t1b_sil[0], t1b_rep[0], "as_sent hold scenario JSON matches");
        expect_text(t1b_sil[1], t1b_rep[1], "as_sent hold timeline JSON matches");

        // 1c: Incomplete via --stop-at-ms 80 with recorded_to_ms == 0.
        const std::string t1c_yaml = "vehicle_sil_scenario: 2\n"
                                     "samples: as_sent\n"
                                     "steps:\n"
                                     "  - wait_until: { Pulse.x: 0.0 }\n"
                                     "    timeout_ms: 500\n";
        const auto t1c_rep = run_t1("availability-pulse", t1c_yaml, {"--stop-at-ms", "80"}, 5);
        const auto t1c_sil = run_t1("availability-pulse-silent", t1c_yaml, {"--stop-at-ms", "80"}, 5);
        require(contains(t1c_rep[0], "\"status\": \"incomplete\""), "as_sent incomplete:\n" + t1c_rep[0]);
        require(contains(t1c_rep[1], "\"recorded_to_ms\": 0,"), "as_sent recorded_to_ms == 0:\n" + t1c_rep[1]);
        expect_text(t1c_sil[0], t1c_rep[0], "as_sent incomplete scenario JSON matches");
        expect_text(t1c_sil[1], t1c_rep[1], "as_sent incomplete timeline JSON matches");
        log("CHECK as_sent non-interference (timeout, hold_for_ms, Incomplete) -> ok");
    }

    // End-to-end variables: rename (aux.lever_pos: { from: raw_lever }) + ${param} cases +
    // fitted valve response pass + unfitted inactive write non-interference compound hold pass & fail evidence.
    {
        const std::string sim_yaml =
            "vehicle_sil_simulation: 3\n"
            "networks: []\n"
            "participants:\n"
            "  - name: AuxEcu\n"
            "    command: [" + ecu(o) + "]\n"
            "    variables:\n"
            "      aux.lever_pos: { from: raw_lever }\n"
            "variants:\n"
            "  fitted: {}\n"
            "  unfitted: {}\n";
        const std::string t6_yaml =
            "vehicle_sil_scenario: 2\n"
            "name: fitted aux lever\n"
            "params:\n"
            "  expected_avail: active\n"
            "cases:\n"
            "  fitted:\n"
            "    only: [fitted]\n"
            "    params: { expected_avail: active }\n"
            "steps:\n"
            "  - wait_until: { AuxEcu.aux.lever_pos: { availability: \"${expected_avail}\" } }\n"
            "    timeout_ms: 500\n"
            "  - set: { AuxEcu.aux.lever_pos: 0.8 }\n"
            "  - wait_until: { AuxEcu.aux.valve_cmd: { ge: 450 } }\n"
            "    timeout_ms: 100\n";
        const fs::path dir6 = scenario_dir(o, sim_yaml, {{"AuxEcu", "aux-lever fitted"}});
        write_file(dir6 / "t6.yaml", t6_yaml);
        const Captured chk6 = launch(o, {"check", "sim.yaml", "--variant", "fitted", "--scenario", "t6.yaml", "--case",
                                         "fitted", "--json"}, dir6);
        expect_code(chk6, 0, "fitted check");
        const Captured run6 = launch(o, {"run", "sim.yaml", "--variant", "fitted", "--scenario", "t6.yaml", "--case",
                                         "fitted", "--json", "--timeline", "timeline.json"}, dir6);
        expect_code(run6, 0, "fitted run");
        const std::string run6_out = lf(run6.standard_output);
        require(contains(run6_out, "\"status\": \"passed\""), "fitted passed:\n" + run6_out);
        require(contains(run6_out, "\"at_ms\": 120"), "fitted step 1 at_ms 120:\n" + run6_out);
        const std::string tl6 = read_text(dir6 / "timeline.json");
        require(contains(tl6, "\"availability\": \"active\""), "fitted watch availability:\n" + tl6);
        require(contains(tl6, "\"availability_per_series\":"), "fitted limits.availability_per_series:\n" + tl6);
        require(contains(tl6, "\"state\": \"unknown\""), "fitted series availability unknown:\n" + tl6);
        require(contains(tl6, "\"state\": \"active\""), "fitted series availability active:\n" + tl6);

        const std::string t7_yaml =
            "vehicle_sil_scenario: 2\n"
            "name: unfitted aux lever\n"
            "params:\n"
            "  expected_avail: inactive\n"
            "cases:\n"
            "  unfitted:\n"
            "    only: [unfitted]\n"
            "    params: { expected_avail: inactive }\n"
            "steps:\n"
            "  - wait_until: { AuxEcu.aux.lever_pos: { availability: \"${expected_avail}\" } }\n"
            "    timeout_ms: 500\n"
            "  - set: { AuxEcu.aux.lever_pos: 0.8 }\n"
            "  - expect:\n"
            "      AuxEcu.aux.valve_cmd: { near: 0.0, tolerance: 1.0 }\n"
            "      AuxEcu.aux.lever_pos: { availability: \"${expected_avail}\", near: 0.8, tolerance: 0.05 }\n"
            "    hold_for_ms: 200\n";
        const fs::path dir7 = scenario_dir(o, sim_yaml, {{"AuxEcu", "aux-lever unfitted"}});
        write_file(dir7 / "t7.yaml", t7_yaml);
        const Captured run7 = launch(o, {"run", "sim.yaml", "--variant", "unfitted", "--scenario", "t7.yaml", "--case",
                                         "unfitted", "--json", "--timeline", "timeline.json"}, dir7);
        expect_code(run7, 0, "unfitted pass run");
        require(contains(lf(run7.standard_output), "\"status\": \"passed\""), "unfitted passed:\n" + run7.standard_output);

        const fs::path dir7b = scenario_dir(o, sim_yaml, {{"AuxEcu", "aux-lever unfitted-stuck-active"}});
        write_file(dir7b / "t7.yaml", t7_yaml);
        const Captured run7b = launch(o, {"run", "sim.yaml", "--variant", "unfitted", "--scenario", "t7.yaml", "--case",
                                          "unfitted", "--json", "--timeline", "timeline.json"}, dir7b);
        expect_code(run7b, 1, "unfitted fail run");
        const std::string out7b = lf(run7b.standard_output);
        const std::string tl7b = read_text(dir7b / "timeline.json");
        for (const std::string& json : {out7b, tl7b})
        {
            require(contains(json, "\"expected_availability\": \"inactive\""), "unfitted fail expected_availability:\n" + json);
            require(contains(json, "\"actual_availability\": \"active\""), "unfitted fail actual_availability:\n" + json);
            require(contains(json, "\"availability_ms\": 150"), "unfitted fail availability_ms:\n" + json);
            require(contains(json, "\"availability_since_ms\": 150"), "unfitted fail availability_since_ms:\n" + json);
            require(contains(json, "\"availability_reason\": \"mismatch\""), "unfitted fail availability_reason:\n" + json);
        }

        // CLI check --scenario-only passes valid and rejects invalid (scenario-value).
        const Captured so_ok = launch(o, {"check", "--scenario-only", "t6.yaml", "--json"}, dir6);
        expect_code(so_ok, 0, "scenario-only valid");
        write_file(dir6 / "bad_avail.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n  - expect: { AuxEcu.aux.lever_pos: { availability: on } }\n");
        const Captured so_bad = launch(o, {"check", "--scenario-only", "bad_avail.yaml", "--json"}, dir6);
        expect_code(so_bad, 1, "scenario-only invalid");
        require(contains(lf(so_bad.standard_output), "\"code\": \"scenario-value\""),
                "scenario-only scenario-value:\n" + so_bad.standard_output);
        log("CHECK fitted rename+param, unfitted pass+fail evidence, and CLI --scenario-only -> ok");
    }
}
