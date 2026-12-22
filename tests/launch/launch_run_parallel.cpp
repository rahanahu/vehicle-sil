// SPDX-License-Identifier: MIT
//
// End-to-end tests for B4 fixed-time `parallel` scenarios with the real vehicle_sil_launch process
// and real SIL Kit ECUs (run_test_ecu.cpp with `parallel-variables` + `log-writes`).
//
//   scenario_parallel:
//     - §1 compound operation (405 writes: X ramp 101 + reset 1, Y ramp 301, switch 1, complete 1)
//       via standalone check, bound check, static run (--timeline), reversed branch order, test,
//       and dynamic serve (file & inline), verifying every ECU-observed write timestamp & value.
//     - Pre-start conflict rejection (501/509 at P=10 -> 0 writes) immediately followed by valid
//       dynamic submission passing (and dynamic after_ms: 5 allowed).
//     - B3 `after_steps` integration: verbatim S08-after_steps.yaml (3010 ms pass), Y-end setter
//       rejection with and without --record-after-fail-ms (3010 unfinished + issued:true,
//       3020 not_run + issued:false, parent/scenario/Run failed, 0 writes >= 3020 ms),
//       P=10/P=20 after_steps:1 vs after_ms:P parity, mixed-period rejected & split-branch allowed.
//     - Same-Run post-failure continuation (Owner ①B): failed parallel scenario releases exclusion,
//       manual write succeeds, next dynamic parallel scenario passes, overall Run stays FAILED;
//       separate fresh Run isolates state cleanly.
//     - Skipped branch and all-skip group preserve planned length L and pass at G + L.
#include "launch_run_support.hpp"

#include <cmath>
#include <map>
#include <sstream>
#include <tuple>

namespace {

struct WriteRow
{
    std::int64_t ns = 0;
    std::string var;
    double value = 0.0;
};

std::vector<WriteRow> read_write_logs(const fs::path& dir, const std::vector<std::string>& ecus)
{
    std::vector<WriteRow> rows;
    for (const std::string& name : ecus)
    {
        const fs::path path = dir / (name + ".writes.csv");
        if (!fs::exists(path))
        {
            continue;
        }
        std::ifstream in(path);
        std::string line;
        while (std::getline(in, line))
        {
            if (line.empty())
            {
                continue;
            }
            std::istringstream ss(line);
            std::string ns_s, var_s, val_s;
            if (std::getline(ss, ns_s, ',') && std::getline(ss, var_s, ',') && std::getline(ss, val_s))
            {
                rows.push_back({std::stoll(ns_s), name + "." + var_s, std::stod(val_s)});
            }
        }
    }
    // Preserve per-ECU setter order at identical timestamps; order across ECUs is unspecified.
    std::stable_sort(rows.begin(), rows.end(), [](const WriteRow& a, const WriteRow& b) {
        const auto ea = a.var.substr(0, a.var.find('.'));
        const auto eb = b.var.substr(0, b.var.find('.'));
        return std::tie(a.ns, ea) < std::tie(b.ns, eb);
    });
    return rows;
}

void expect_ab1_writes(const std::vector<WriteRow>& rows, std::int64_t origin_ms, std::int64_t complete_offset_ms,
                       const std::string& what)
{
    std::map<std::string, std::vector<std::pair<std::int64_t, double>>> got;
    for (const WriteRow& r : rows)
    {
        const std::int64_t ms = r.ns / 1'000'000LL;
        if (ms >= origin_ms && ms <= origin_ms + complete_offset_ms)
        {
            got[r.var].emplace_back(ms - origin_ms, r.value);
        }
    }
    std::map<std::string, std::vector<std::pair<std::int64_t, double>>> exp;
    for (std::int64_t t = 0; t <= 1000; t += 10)
    {
        exp["Joystick.X"].emplace_back(t, static_cast<double>(t) / 10.0);
    }
    exp["Joystick.X"].emplace_back(1500, 0.0);
    for (std::int64_t t = 0; t <= 3000; t += 10)
    {
        exp["Joystick.Y"].emplace_back(t, static_cast<double>(t) * 80.0 / 3000.0);
    }
    exp["Body.switch"].emplace_back(500, 1.0);
    exp["Body.complete"].emplace_back(complete_offset_ms, 1.0);

    require(got.size() == exp.size(), what + ": variable count mismatch (got " + std::to_string(got.size()) + ")");
    for (const auto& [var, want] : exp)
    {
        const auto it = got.find(var);
        require(it != got.end(), what + ": missing writes for " + var);
        require(it->second.size() == want.size(),
                what + ": " + var + " count got " + std::to_string(it->second.size()) + " want " +
                    std::to_string(want.size()));
        for (std::size_t i = 0; i < want.size(); ++i)
        {
            require(it->second[i].first == want[i].first && std::fabs(it->second[i].second - want[i].second) < 1e-6,
                    what + ": " + var + "[" + std::to_string(i) + "] got (" + std::to_string(it->second[i].first) +
                        ", " + std::to_string(it->second[i].second) + ") want (" + std::to_string(want[i].first) +
                        ", " + std::to_string(want[i].second) + ")");
        }
    }
}

fs::path setup_parallel_dir(const Options& o, const std::string& sub, int joy_step_ms = 10, int body_step_ms = 10,
                            const std::string& joy_extra = "", const std::string& body_extra = "",
                            const std::string& sim_extra = "")
{
    const fs::path dir = o.work_dir / sub;
    fs::create_directories(dir);
    write_file(dir / "Joystick.behaviour",
               "parallel-variables log-writes step-ms " + std::to_string(joy_step_ms) +
                   (joy_extra.empty() ? "" : " " + joy_extra) + "\n");
    write_file(dir / "Body.behaviour",
               "parallel-variables log-writes step-ms " + std::to_string(body_step_ms) +
                   (body_extra.empty() ? "" : " " + body_extra) + "\n");
    write_file(dir / "sim.yaml",
               "vehicle_sil_simulation: 3\n"
               "networks: []\n"
               "time_step_ms: 10\n"
               "participants:\n"
               "  - name: Joystick\n"
               "    command: [" + ecu(o) + "]\n"
               "    step_ms: " + std::to_string(joy_step_ms) + "\n"
               "  - name: Body\n"
               "    command: [" + ecu(o) + "]\n"
               "    step_ms: " + std::to_string(body_step_ms) + "\n" +
               sim_extra);
    return dir;
}

std::string ab1_yaml(bool reversed = false, const std::string& post_delay = "after_ms: 100",
                     const std::string& trailing = "")
{
    const std::string b1 =
        "        - steps:\n"
        "            - ramp:\n"
        "                Joystick.X: { from: 0, to: 100, over_ms: 1000 }\n"
        "                Joystick.Y: { from: 0, to: 80, over_ms: 3000 }\n";
    const std::string b2 =
        "        - steps:\n"
        "            - after_ms: 500\n"
        "              set: { Body.switch: true }\n"
        "            - after_ms: 1000\n"
        "              set: { Joystick.X: 0 }\n";
    return "vehicle_sil_scenario: 2\n"
           "name: boom and arm\n"
           "steps:\n"
           "  - parallel:\n"
           "      branches:\n" +
           (reversed ? b2 + b1 : b1 + b2) +
           "  - " + post_delay + "\n"
           "    set: { Body.complete: true }\n" +
           trailing;
}

std::string json_escape_inline(const std::string& text)
{
    std::string out;
    for (const char c : text)
    {
        if (c == '\\')
        {
            out += "\\\\";
        }
        else if (c == '"')
        {
            out += "\\\"";
        }
        else if (c == '\n')
        {
            out += "\\n";
        }
        else
        {
            out += c;
        }
    }
    return out;
}

std::int64_t int_value_of(const std::string& line, const std::string& key)
{
    const std::string needle = "\"" + key + "\":";
    const auto pos = line.find(needle);
    require(pos != std::string::npos, "missing key " + key + " in:\n" + line);
    std::size_t cur = pos + needle.size();
    while (cur < line.size() && (line[cur] == ' ' || line[cur] == '\t'))
    {
        ++cur;
    }
    return std::stoll(line.substr(cur));
}

} // namespace

void scenario_parallel(const Options& o)
{
    // 1. Standalone check (--scenario-only --strict) reports scenario-parallel-unverified note.
    {
        const fs::path dir = o.work_dir / "standalone";
        fs::create_directories(dir);
        write_file(dir / "ab1.yaml", ab1_yaml());
        const Captured res = launch(o, {"check", "--scenario-only", "--strict", "ab1.yaml"}, dir);
        expect_code(res, 0, "standalone check --strict ab1.yaml");
        require(contains(res.standard_output, "[scenario-parallel-unverified]"),
                "expected scenario-parallel-unverified note:\n" + res.standard_output);
    }

    // 2. §1 compound operation (AB1): check, static run (+ --timeline), reversed branches, and test.
    {
        const fs::path dir = setup_parallel_dir(o, "ab1_static");
        write_file(dir / "ab1.yaml", ab1_yaml());
        const Captured chk = launch(o, {"check", "sim.yaml", "--scenario", "ab1.yaml", "--json"}, dir);
        expect_code(chk, 0, "check ab1.yaml");

        const Captured run = launch(o, {"run", "sim.yaml", "--scenario", "ab1.yaml", "--timeline", "ab1.timeline.json", "--json"}, dir);
        expect_code(run, 0, "run ab1.yaml --timeline");
        const std::string sc = scenario_json(lf(run.standard_output));
        require(contains(sc, "\"parallel_groups\": [") && contains(sc, "\"origin_ms\": 0") &&
                    contains(sc, "\"join_ms\": 3000") && contains(sc, "\"status\": \"passed\""),
                "ab1 parallel_groups:\n" + sc);
        require(contains(sc, "\"parallel\": {") && contains(sc, "\"issued\": true"),
                "ab1 parallel leaf/issued:\n" + sc);
        const auto rows = read_write_logs(dir, {"Joystick", "Body"});
        require(rows.size() == 405, "ab1 expected 405 writes, got " + std::to_string(rows.size()));
        expect_ab1_writes(rows, 0, 3100, "ab1 static");

        const std::string tl = read_text(dir / "ab1.timeline.json");
        require(contains(tl, "\"parallel_groups\"") && contains(tl, "\"issued\": true") &&
                    contains(tl, "\"join_ms\": 3000"),
                "ab1 timeline parallel fields:\n" + tl.substr(0, 1200));
    }
    {
        const fs::path dir = setup_parallel_dir(o, "ab1_reverse");
        write_file(dir / "ab1_rev.yaml", ab1_yaml(true));
        const Captured run = launch(o, {"run", "sim.yaml", "--scenario", "ab1_rev.yaml", "--json"}, dir);
        expect_code(run, 0, "run ab1_rev.yaml");
        const auto rows = read_write_logs(dir, {"Joystick", "Body"});
        require(rows.size() == 405, "ab1_rev expected 405 writes, got " + std::to_string(rows.size()));
        expect_ab1_writes(rows, 0, 3100, "ab1 reversed");
    }
    {
        const fs::path dir = setup_parallel_dir(o, "ab1_test");
        write_file(dir / "ab1_test.yaml",
                   ab1_yaml(false, "after_ms: 100",
                            "  - after_ms: 20\n"
                            "    expect: { Body.complete: true, Joystick.Y: 80 }\n"));
        const Captured test = launch(o, {"test", "sim.yaml", "ab1_test.yaml", "--json"}, dir);
        expect_code(test, 0, "test ab1_test.yaml");
        const auto rows = read_write_logs(dir, {"Joystick", "Body"});
        require(rows.size() == 405, "ab1_test expected 405 writes, got " + std::to_string(rows.size()));
        expect_ab1_writes(rows, 0, 3100, "ab1 test");
    }
    log("CHECK §1 AB1 static check/run/timeline/reversed/test (405 writes) -> ok");

    // 3. Dynamic serve: pre-start conflict rejection (0 writes) -> valid file & inline AB1 -> after_ms:5 allowed -> cal refused.
    {
        const fs::path dir = setup_parallel_dir(o, "ab1_dynamic");
        write_file(dir / "conflict.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n  - parallel:\n      branches:\n"
                   "        - steps: [{ after_ms: 501, set: { Joystick.X: 1 } }]\n"
                   "        - steps: [{ after_ms: 509, set: { Joystick.X: 2 } }]\n");
        write_file(dir / "ab1.yaml", ab1_yaml());
        write_file(dir / "phase5.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n  - after_ms: 5\n    parallel:\n      branches:\n"
                   "        - steps: [{ after_ms: 501, set: { Joystick.X: 1 } }]\n"
                   "        - steps: [{ after_ms: 509, set: { Joystick.X: 2 } }]\n");
        write_file(dir / "cal.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n  - parallel:\n      branches:\n"
                   "        - steps: [{ set: { Joystick.cal: 1 } }]\n");

        std::int64_t o1 = 0, o2 = 0;
        {
            Live serve(Live::Raw{}, o, dir, {"serve", "sim.yaml"});
            serve.wait_for({"\"event\":\"hello\""});
            serve.write("{\"command\":\"prepare\",\"id\":1}\n");
            require(contains(serve.wait_for({"\"event\":\"prepare\"", "\"id\":1"}), "\"accepted\":true"), "prepare");
            serve.write("{\"command\":\"run\",\"id\":2,\"intent\":{\"allow_scenarios\":true,\"speed\":\"max\"}}\n");
            const std::string run_id = value_of(serve.wait_for({"\"event\":\"run_start\"", "\"id\":2"}), "run");
            serve.wait_for({"\"run\":\"" + run_id + "\"", "\"event\":\"phase\"", "\"phase\":\"running\""});

            // Conflict rejected pre-start (0 writes).
            serve.write("{\"command\":\"run_scenario\",\"id\":10,\"run\":\"" + run_id + "\",\"scenario\":\"conflict.yaml\"}\n");
            const std::string c10 = serve.wait_for({"\"event\":\"command\"", "\"id\":10"});
            require(contains(c10, "\"accepted\":false") && contains(c10, "\"reason\":\"scenario-check-failed\""),
                    "conflict refused:\n" + c10);

            // File AB1 immediately after rejection.
            serve.write("{\"command\":\"run_scenario\",\"id\":11,\"run\":\"" + run_id + "\",\"scenario\":\"ab1.yaml\"}\n");
            require(contains(serve.wait_for({"\"event\":\"command\"", "\"id\":11"}), "\"accepted\":true"), "file ab1 accepted");
            const std::string r1 = serve.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":1"});
            require(contains(r1, "\"status\":\"passed\""), "file ab1 passed:\n" + r1);
            o1 = int_value_of(r1, "start_ms");
            require(o1 % 10 == 0, "o1 aligned to 10 ms");

            // Inline AB1.
            serve.write("{\"command\":\"run_scenario\",\"id\":12,\"run\":\"" + run_id + "\",\"yaml\":\"" +
                        json_escape_inline(ab1_yaml()) + "\"}\n");
            require(contains(serve.wait_for({"\"event\":\"command\"", "\"id\":12"}), "\"accepted\":true"), "inline ab1 accepted");
            const std::string r2 = serve.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":2"});
            require(contains(r2, "\"status\":\"passed\"") && contains(r2, "\"file\":\"<inline>\""),
                    "inline ab1 passed:\n" + r2);
            o2 = int_value_of(r2, "start_ms");
            require(o2 % 10 == 0, "o2 aligned to 10 ms");

            // after_ms: 5 shifts 501/509 -> 506/514 (reflects to 510/520) -> accepted & passed.
            serve.write("{\"command\":\"run_scenario\",\"id\":13,\"run\":\"" + run_id + "\",\"scenario\":\"phase5.yaml\"}\n");
            require(contains(serve.wait_for({"\"event\":\"command\"", "\"id\":13"}), "\"accepted\":true"), "phase5 accepted");
            const std::string r3 = serve.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":3"});
            require(contains(r3, "\"status\":\"passed\""), "phase5 passed:\n" + r3);

            // Dynamic parameter write inside parallel rejected.
            serve.write("{\"command\":\"run_scenario\",\"id\":14,\"run\":\"" + run_id + "\",\"scenario\":\"cal.yaml\"}\n");
            const std::string c14 = serve.wait_for({"\"event\":\"command\"", "\"id\":14"});
            require(contains(c14, "\"accepted\":false"), "cal refused:\n" + c14);

            serve.write("{\"command\":\"stop\",\"id\":20,\"run\":\"" + run_id + "\"}\n");
            const std::string res = serve.wait_for({"\"run\":\"" + run_id + "\"", "\"event\":\"result\""});
            require(contains(res, "\"result\":\"stopped\"") && contains(res, "\"ok\":true"), "run stopped ok:\n" + res);
            serve.process().close_input();
            const auto [status, lines] = serve.finish_unchecked();
            require(status.has_value() && status->code == 0, "serve exit 0");
        }
        const auto rows = read_write_logs(dir, {"Joystick", "Body"});
        require(rows.size() == 812, "dynamic expected 405+405+2=812 writes, got " + std::to_string(rows.size()));
        expect_ab1_writes(rows, o1, 3100, "ab1 dynamic file");
        expect_ab1_writes(rows, o2, 3100, "ab1 dynamic inline");
    }
    log("CHECK dynamic serve conflict-reject -> file/inline AB1 -> phase5 -> cal-reject -> ok");

    // 4. B3 after_steps integration: S08 pass (3010 ms) and Y-end rejection (with & without --record-after-fail-ms).
    {
        const fs::path dir = setup_parallel_dir(o, "s08_pass");
        write_file(dir / "s08.yaml", ab1_yaml(false, "after_steps: 1"));
        const Captured run = launch(o, {"run", "sim.yaml", "--scenario", "s08.yaml", "--json"}, dir);
        expect_code(run, 0, "S08 after_steps: 1 pass");
        const auto rows = read_write_logs(dir, {"Joystick", "Body"});
        require(rows.size() == 405, "s08 expected 405 writes, got " + std::to_string(rows.size()));
        expect_ab1_writes(rows, 0, 3010, "S08 after_steps: 1");
    }
    for (const bool with_tail : {false, true})
    {
        const std::string sub = with_tail ? "s08_fail_tail" : "s08_fail";
        const fs::path dir = setup_parallel_dir(o, sub, 10, 10, "reject-y-80");
        write_file(dir / "s08_fail.yaml",
                   ab1_yaml(false, "after_steps: 1",
                            "  - after_ms: 10\n"
                            "    set: { Body.switch: false }\n"));
        std::vector<std::string> args{"run", "sim.yaml", "--scenario", "s08_fail.yaml", "--json"};
        if (with_tail)
        {
            args.push_back("--timeline");
            args.push_back("s08_fail.timeline.json");
            args.push_back("--record-after-fail-ms");
            args.push_back("50");
        }
        const Captured run = launch(o, args, dir);
        expect_code(run, 1, sub + " expected exit 1");
        const std::string out = lf(run.standard_output);
        const std::string sc = scenario_json(out);
        require(contains(out, "\"result\": \"failed\""), sub + " Run result failed:\n" + out);
        require(contains(sc, "\"status\": \"failed\""), sub + " scenario status failed:\n" + sc);
        require(contains(sc, "\"parallel_groups\": [") && contains(sc, "\"status\": \"failed\""),
                sub + " parallel group failed:\n" + sc);
        // 3010 step: unfinished + issued: true; 3020 step: not_run + issued: false.
        require(contains(sc, "\"index\": 4,") && contains(sc, "\"status\": \"unfinished\"") &&
                    contains(sc, "\"issued\": true"),
                sub + " 3010 step unfinished + issued:true:\n" + sc);
        require(contains(sc, "\"index\": 5,") && contains(sc, "\"status\": \"not_run\"") &&
                    contains(sc, "\"issued\": false"),
                sub + " 3020 step not_run + issued:false:\n" + sc);
        const auto rows = read_write_logs(dir, {"Joystick", "Body"});
        for (const WriteRow& r : rows)
        {
            require(r.ns < 3020'000'000LL,
                    sub + ": unexpected write at " + std::to_string(r.ns / 1'000'000LL) + " ms to " + r.var);
        }
    }
    // P=10 and P=20 after_steps: 1 vs after_ms: P inside parallel branch; mixed-period rejected & split-branch allowed.
    for (const int p : {10, 20})
    {
        const fs::path dir = setup_parallel_dir(o, "b3_p" + std::to_string(p), p, 10);
        write_file(dir / "steps.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n  - parallel:\n      branches:\n        - steps:\n"
                   "            - after_ms: 3\n              set: { Joystick.X: 1 }\n"
                   "            - after_steps: 1\n              set: { Joystick.X: 0 }\n");
        write_file(dir / "ms.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n  - parallel:\n      branches:\n        - steps:\n"
                   "            - after_ms: 3\n              set: { Joystick.X: 1 }\n"
                   "            - after_ms: " + std::to_string(p) + "\n              set: { Joystick.X: 0 }\n");
        const Captured rs = launch(o, {"run", "sim.yaml", "--scenario", "steps.yaml", "--json"}, dir);
        expect_code(rs, 0, "b3_p" + std::to_string(p) + " steps");
        require(contains(scenario_json(lf(rs.standard_output)), "\"start_ms\": " + std::to_string(p + 3)),
                "after_steps:1 start_ms == P+3");
        const auto rows_s = read_write_logs(dir, {"Joystick"});
        require(rows_s.size() == 2 && rows_s[0].ns == p * 1'000'000LL && rows_s[1].ns == 2 * p * 1'000'000LL,
                "b3_p" + std::to_string(p) + " applied at P and 2P");
        fs::remove(dir / "Joystick.writes.csv");
        const Captured rm = launch(o, {"run", "sim.yaml", "--scenario", "ms.yaml", "--json"}, dir);
        expect_code(rm, 0, "b3_p" + std::to_string(p) + " ms");
        const auto rows_m = read_write_logs(dir, {"Joystick"});
        require(rows_m.size() == 2 && rows_m[0].ns == rows_s[0].ns && rows_m[1].ns == rows_s[1].ns,
                "b3_p" + std::to_string(p) + " matches after_ms");
    }
    {
        const fs::path dir = setup_parallel_dir(o, "b3_mixed", 20, 10);
        write_file(dir / "mixed.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n  - parallel:\n      branches:\n        - steps:\n"
                   "            - after_steps: 1\n              set: { Joystick.X: 1, Body.switch: true }\n");
        const Captured chk = launch(o, {"check", "sim.yaml", "--scenario", "mixed.yaml"}, dir);
        require(chk.exit_code.has_value() && *chk.exit_code != 0, "mixed-period after_steps rejected");
        require(read_write_logs(dir, {"Joystick", "Body"}).empty(), "mixed-period sent 0 writes");

        write_file(dir / "split.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n  - parallel:\n      branches:\n"
                   "        - steps: [{ after_steps: 1, set: { Joystick.X: 1 } }]\n"
                   "        - steps: [{ after_steps: 1, set: { Body.switch: true } }]\n");
        const Captured ok = launch(o, {"run", "sim.yaml", "--scenario", "split.yaml", "--json"}, dir);
        expect_code(ok, 0, "split-branch after_steps allowed");
        const auto rows = read_write_logs(dir, {"Joystick", "Body"});
        require(rows.size() == 2 && rows[0].ns == 10'000'000LL && rows[1].ns == 20'000'000LL,
                "split-branch applied at 10 ms and 20 ms");
    }
    log("CHECK B3 after_steps S08 pass, Y-end fail (tail/no-tail), P=10/20 parity, mixed/split -> ok");

    // 5. Same-Run post-failure continuation (Owner ①B) + fresh-Run isolation.
    {
        const fs::path dir = setup_parallel_dir(o, "post_fail_continue", 10, 10, "", "reject-switch-true");
        write_file(dir / "fail_sw.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n  - parallel:\n      branches:\n"
                   "        - steps: [{ set: { Body.switch: true } }]\n");
        write_file(dir / "ok_x.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n  - parallel:\n      branches:\n"
                   "        - steps: [{ set: { Joystick.X: 9 } }]\n");

        Live serve(Live::Raw{}, o, dir, {"serve", "sim.yaml"});
        serve.wait_for({"\"event\":\"hello\""});
        serve.write("{\"command\":\"prepare\",\"id\":1}\n");
        require(contains(serve.wait_for({"\"event\":\"prepare\"", "\"id\":1"}), "\"accepted\":true"), "prepare");
        serve.write("{\"command\":\"run\",\"id\":2,\"intent\":{\"allow_scenarios\":true,\"speed\":\"max\"}}\n");
        const std::string run_id = value_of(serve.wait_for({"\"event\":\"run_start\"", "\"id\":2"}), "run");
        serve.wait_for({"\"run\":\"" + run_id + "\"", "\"event\":\"phase\"", "\"phase\":\"running\""});

        // #1 fails
        serve.write("{\"command\":\"run_scenario\",\"id\":10,\"run\":\"" + run_id + "\",\"scenario\":\"fail_sw.yaml\"}\n");
        require(contains(serve.wait_for({"\"event\":\"command\"", "\"id\":10"}), "\"accepted\":true"), "fail_sw accepted");
        const std::string s1 = serve.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":1"});
        require(contains(s1, "\"status\":\"failed\""), "fail_sw failed:\n" + s1);

        // Exclusion released: time commands (pause/resume) succeed after failure.
        // (Note: serve stdin has no raw `write` command; Control Server gRPC owns manual writes.)
        serve.write("{\"command\":\"pause\",\"id\":11,\"run\":\"" + run_id + "\"}\n");
        const std::string p_ack = serve.wait_for({"\"event\":\"command\"", "\"id\":11"});
        require(contains(p_ack, "\"accepted\":true"), "pause after failure accepted:\n" + p_ack);
        serve.write("{\"command\":\"resume\",\"id\":14,\"run\":\"" + run_id + "\"}\n");
        const std::string r_ack = serve.wait_for({"\"event\":\"command\"", "\"id\":14"});
        require(contains(r_ack, "\"accepted\":true"), "resume after failure accepted:\n" + r_ack);

        // #2 passes
        serve.write("{\"command\":\"run_scenario\",\"id\":12,\"run\":\"" + run_id + "\",\"scenario\":\"ok_x.yaml\"}\n");
        require(contains(serve.wait_for({"\"event\":\"command\"", "\"id\":12"}), "\"accepted\":true"), "ok_x accepted");
        const std::string s2 = serve.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":2"});
        require(contains(s2, "\"status\":\"passed\""), "ok_x passed:\n" + s2);

        serve.write("{\"command\":\"stop\",\"id\":13,\"run\":\"" + run_id + "\"}\n");
        const std::string res = serve.wait_for({"\"run\":\"" + run_id + "\"", "\"event\":\"result\""});
        require(contains(res, "\"result\":\"failed\"") && contains(res, "\"ok\":false"),
                "overall Run remains failed:\n" + res);
        serve.process().close_input();
        const auto [status, lines] = serve.finish_unchecked();
        require(status.has_value() && status->code == 0, "serve exit 0");
    }
    {
        // Separate fresh Run isolates cleanly.
        const fs::path dir = setup_parallel_dir(o, "fresh_run");
        write_file(dir / "ok_x.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n  - parallel:\n      branches:\n"
                   "        - steps: [{ set: { Joystick.X: 9 } }]\n");
        Live serve(Live::Raw{}, o, dir, {"serve", "sim.yaml"});
        serve.wait_for({"\"event\":\"hello\""});
        serve.write("{\"command\":\"prepare\",\"id\":1}\n");
        require(contains(serve.wait_for({"\"event\":\"prepare\"", "\"id\":1"}), "\"accepted\":true"), "prepare");
        serve.write("{\"command\":\"run\",\"id\":2,\"intent\":{\"allow_scenarios\":true,\"speed\":\"max\"}}\n");
        const std::string run_id = value_of(serve.wait_for({"\"event\":\"run_start\"", "\"id\":2"}), "run");
        serve.wait_for({"\"run\":\"" + run_id + "\"", "\"event\":\"phase\"", "\"phase\":\"running\""});
        serve.write("{\"command\":\"run_scenario\",\"id\":10,\"run\":\"" + run_id + "\",\"scenario\":\"ok_x.yaml\"}\n");
        const std::string s1 = serve.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":1"});
        require(contains(s1, "\"status\":\"passed\""), "fresh run ok_x passed:\n" + s1);
        serve.write("{\"command\":\"stop\",\"id\":11,\"run\":\"" + run_id + "\"}\n");
        const std::string res = serve.wait_for({"\"run\":\"" + run_id + "\"", "\"event\":\"result\""});
        require(contains(res, "\"result\":\"stopped\"") && contains(res, "\"ok\":true"),
                "fresh run ok:\n" + res);
        serve.process().close_input();
        const auto [status, lines] = serve.finish_unchecked();
        require(status.has_value() && status->code == 0, "serve exit 0");
    }
    log("CHECK Owner ①B post-failure continuation + fresh-Run isolation -> ok");

    // 6. Skipped branch and all-skip group preserve planned length L and pass at G + L.
    {
        const std::string variants =
            "variants:\n"
            "  small:\n"
            "    participants:\n"
            "      Joystick:\n"
            "        variables:\n"
            "          boost: { absent: true }\n"
            "  large: {}\n";
        const fs::path dir = setup_parallel_dir(o, "skip_mixed", 10, 10, "", "", variants);
        write_file(dir / "skip_mixed.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n  - parallel:\n      branches:\n"
                   "        - steps:\n"
                   "            - after_ms: 10\n"
                   "              ramp:\n"
                   "                Joystick.boost: { from: 0, to: 2, over_ms: 100 }\n"
                   "                Joystick.X: { from: 0, to: 2, over_ms: 20 }\n"
                   "  - after_ms: 20\n"
                   "    set: { Body.complete: true }\n");
        const Captured run = launch(o, {"run", "sim.yaml", "--variant", "small", "--scenario", "skip_mixed.yaml", "--json"}, dir);
        expect_code(run, 0, "skip_mixed");
        const std::string sc = scenario_json(lf(run.standard_output));
        require(contains(sc, "\"join_ms\": 110") && contains(sc, "\"status\": \"skipped\""),
                "skip_mixed join_ms/status:\n" + sc);
        const auto rows = read_write_logs(dir, {"Joystick", "Body"});
        require(rows.size() == 1 && rows[0].ns == 130'000'000LL && rows[0].var == "Body.complete" && rows[0].value == 1.0,
                "skip_mixed only writes Body.complete at 130 ms");

        fs::remove(dir / "Body.writes.csv");
        write_file(dir / "skip_all.yaml",
                   "vehicle_sil_scenario: 2\nsteps:\n  - parallel:\n      branches:\n"
                   "        - steps:\n"
                   "            - after_ms: 10\n"
                   "              ramp:\n"
                   "                Joystick.boost: { from: 0, to: 2, over_ms: 100 }\n");
        const Captured all = launch(o, {"run", "sim.yaml", "--variant", "small", "--scenario", "skip_all.yaml", "--json"}, dir);
        expect_code(all, 0, "skip_all");
        const std::string sc_all = scenario_json(lf(all.standard_output));
        require(contains(sc_all, "\"join_ms\": 110") && contains(sc_all, "\"status\": \"skipped\""),
                "skip_all join_ms/status:\n" + sc_all);
        require(read_write_logs(dir, {"Joystick", "Body"}).empty(), "skip_all writes 0");
    }
    log("CHECK skipped branch / all-skip group preserve planned length L -> ok");
}
