// SPDX-License-Identifier: MIT
//
// The launch_run scenarios about the participants' processes: the run of the example, a
// participant that fails, hangs or leaves a process behind, an interrupt, a time-out, the
// command line:
//
//   docs         the run of the example and its output in docs/simulation-run.md (text and
//                JSON, byte for byte but for the version; also without Dashboard), the
//                participants' lines on stderr, --log-dir
//   check        a configuration with an error: nothing is started (exit 1)
//   crash        a required ECU's process ends while the simulation runs: aborted (exit 1)
//   step         a required ECU's step throws: aborted (exit 1)
//   optional     a participant with required: false fails: a warning (exit 0; --strict 1)
//   not_joined   a required participant never joins: the start times out (exit 1)
//   quitter      a required participant ends before the start: nothing waits for the time-out
//   hang         ECUs that do not end after the simulation: stopped, and killed (exit 1)
//   grandchild   an ECU leaves a process running: the launcher ends it (a warning)
//   path         a bare executable name found on PATH; the working directory of the participants
//   interrupt    the launcher is interrupted (POSIX SIGINT, Windows Ctrl+Break): it stops the
//                simulation in order and exits 130; no participant is left
//   interrupt_twice  a second interrupt ends the waiting for a participant that does not end
//   interrupt_ending an interrupt while the launcher waits for the participants after the
//                simulation: it stops them at once and exits 130
//   ended_early  a participant stops the simulation long before stop_at_ms: a note
//   timeout      an ECU hangs in a step: --timeout-ms aborts the run
//   no_console   (Windows) the launcher without a console ends a participant at once
//   killed       the launcher dies (SIGKILL / TerminateProcess): no participant is left
//   sigkill_socket_cleanup  (POSIX) a managed child ECU dies with SIGKILL mid-run: its local-domain
//                socket and the per-run socket directory are removed when the run ends
//   usage        wrong command lines (exit 4), also with --json
//   disabled     participants left out (enabled: false, --disable): not started, not waited for,
//                no log; --enable takes one in again; a name the file does not have (exit 4)
#include "launch_run_support.hpp"

/// How the launcher asks a participant to stop, as the result names it.
const std::string kStop =
#ifdef _WIN32
    "Ctrl+Break";
#else
    "SIGTERM";
#endif

std::int64_t json_int(const std::string& json, const std::string& key)
{
    const std::string head = "\"" + key + "\": ";
    const auto at = json.find(head);
    require(at != std::string::npos, "no " + key + " in:\n" + json);
    const auto from = at + head.size();
    return std::stoll(json.substr(from, json.find_first_of(",\n", from) - from));
}

/// The copies in docs/howto/*.md: the block after each line "<!-- vehicle_sil_launch {command} ... -->"
/// there is the block after the same line in a document directly in `docs` (which this test compares
/// with the output).
void howto_copies_agree(const fs::path& docs, const std::string& command)
{
    const std::string head = "<!-- vehicle_sil_launch " + command + " ";
    const fs::path howto = docs / "howto";
    std::size_t copies = 0;
    for (const auto& entry : fs::directory_iterator(howto))
    {
        if (entry.path().extension() != ".md")
        {
            continue;
        }
        std::istringstream in(lf(read_text(entry.path())));
        for (std::string line; std::getline(in, line);)
        {
            if (line.rfind(head, 0) == 0 && line.size() > 4 && line.compare(line.size() - 4, 4, " -->") == 0)
            {
                const fs::path original = marked_file(docs, line);
                expect_text(block_after(entry.path(), line), block_after(original, line),
                            entry.path().generic_string() + ": the copy after " + line +
                                " (copy the block after the same line in " + original.filename().string() + ")");
                ++copies;
            }
        }
    }
    require(copies > 0, "no copy of a vehicle_sil_launch " + command + " example in " + howto.string());
}

void docs(const Options& o)
{
    const fs::path dir = example_copy(o);
    const Captured text = launch(o, {"run", "simulation.yaml", "--stop-at-ms", "1000"}, dir);
    expect_code(text, 0, "run simulation.yaml");
    expect_text(text.standard_output, block_after(o.docs, "<!-- vehicle_sil_launch run simulation.yaml -->"),
                "run simulation.yaml");
    const std::string err = lf(text.standard_error);
    require(contains(err, "\n[Dashboard] t=0 ms engine speed 0 rpm (0 messages)\n"),
            "the participants' lines on stderr after [<name>]:\n" + err);
    require(err.rfind("[vehicle_sil_launch] registry at silkit://127.0.0.1:", 0) == 0,
            "the first line on stderr is where the registry listens:\n" + err);
    require(contains(err, "\n[vehicle_sil_launch] simulation running\n"), "the start on stderr:\n" + err);

    const Captured without = launch(o, {"run", "simulation.yaml", "--stop-at-ms", "1000", "--disable", "Dashboard"}, dir);
    expect_code(without, 0, "run simulation.yaml --disable Dashboard");
    expect_text(without.standard_output,
                block_after(o.docs, "<!-- vehicle_sil_launch run simulation.yaml --disable Dashboard -->"),
                "run simulation.yaml --disable Dashboard");

    const Captured json = launch(o, {"run", "simulation.yaml", "--stop-at-ms", "1000", "--json"}, dir);
    expect_code(json, 0, "run simulation.yaml --json");
    // Byte for byte: "\n" also on Windows.
    expect_text(without_timing(without_versions(json.standard_output)),
                without_versions(block_after(o.docs, "<!-- vehicle_sil_launch run simulation.yaml --json -->")),
                "run simulation.yaml --json");
    // registry_uri is where the registry listened (the port it took), as the "registry at" line says.
    const std::string at = "[vehicle_sil_launch] registry at ";
    const auto atLine = json.standard_error.find(at);
    require(atLine != std::string::npos, "run --json says where the registry is on stderr:\n" + json.standard_error);
    const std::string listened = json.standard_error.substr(atLine + at.size(), json.standard_error.find_first_of("\r\n", atLine) - atLine - at.size());
    require(listened.rfind("silkit://127.0.0.1:", 0) == 0 && listened != "silkit://127.0.0.1:0" &&
                contains(json.standard_output, "  \"registry_uri\": \"" + listened + "\",\n"),
            "registry_uri of run --json is " + listened + ":\n" + json.standard_output);
    // As fast as possible: the time as it went, never late, never paused.
    require(contains(json.standard_output, "  \"timing\": {\n    \"speed\": \"max\",\n    \"time_step_ms\": 5,\n") &&
                contains(json.standard_output, "    \"sim_ms\": 1000,\n") &&
                contains(json.standard_output, "    \"paced_steps\": 0,\n    \"late_steps\": 0,\n    \"max_late_ms\": 0,\n"
                                               "    \"slipped_ms\": 0,\n    \"late_ms\": 0,\n    \"paused_ms\": 0\n  },\n"),
            "the timing of a run as fast as possible:\n" + json.standard_output);
    // With a speed: the line of the time, as the manual shows it (the numbers that depend on the
    // machine as <...>). The controller steps every 5 ms then, as Dashboard does: 200 steps.
    const Captured paced = launch(o, {"run", "simulation.yaml", "--stop-at-ms", "1000", "--speed", "4"}, dir);
    expect_code(paced, 0, "run simulation.yaml --speed 4");
    const auto timeAt = paced.standard_output.find("\ntime: ");
    require(timeAt != std::string::npos, "no line of the time:\n" + paced.standard_output);
    std::string timeLine = paced.standard_output.substr(timeAt + 1, paced.standard_output.find('\n', timeAt + 1) - timeAt);
    for (const auto& [before, name] : std::vector<std::pair<std::string, std::string>>{
             {"ran at ", "<actual_speed>"}, {"real time; ", "<late_steps>"}, {"the latest by ", "<max_late_ms>"}, {"ms), ", "<slipped_ms>"}})
    {
        const auto from = timeLine.find(before);
        require(from != std::string::npos, "the line of the time has no '" + before + "': " + timeLine);
        timeLine.replace(from + before.size(), timeLine.find(' ', from + before.size()) - from - before.size(), name);
    }
    expect_text(timeLine, block_after(o.docs, "<!-- vehicle_sil_launch run simulation.yaml --speed 4: the line of the time -->"),
                "the line of the time");
    howto_copies_agree(o.docs, "run");

    const fs::path logs = o.work_dir / "logs";
    const Captured logged = launch(o, {"run", "--json", "--log-dir", shown_path(logs), "--stop-at-ms", "1000", "simulation.yaml"}, dir);
    expect_code(logged, 0, "run --log-dir");
    // The JSON names each participant's file.
    require(contains(logged.standard_output, "      \"log\": \"" + shown_path(logs / "Dashboard.log") + "\",\n"),
            "the JSON names Dashboard's log:\n" + logged.standard_output);
    const std::string dashboard = lf(read_text(logs / "Dashboard.log"));
    require(dashboard.rfind("t=0 ms engine speed 0 rpm (0 messages)\n", 0) == 0,
            "Dashboard.log has the lines without [Dashboard]:\n" + dashboard);
    require(fs::exists(logs / "Engine.log"), "--log-dir makes a file for every participant (Engine.log)");
}

void check(const Options& o)
{
    const fs::path dir = scenario_dir(o, "vehicle_sil_simulation: 3\n"
                                         "networks: []\n"
                                         "participants:\n"
                                         "  - name: Logger\n"
                                         "    command: [" + helper(o) + ", --pid-file, logger.pid]\n"
                                         "    describe: false\n"
                                         "    requried: false\n");
    const Captured run = launch(o, {"run", "sim.yaml"}, dir);
    expect_code(run, 1, "run with an error in the file");
    expect_text(run.standard_output,
                "sim.yaml: 1 participant, 0 networks\n"
                "\n"
                "participant  step  networks\n"
                "Logger       -     not checked (describe: false)\n"
                "\n"
                "error: sim.yaml:7:5: participant 'Logger': unknown key 'requried': did you mean 'required'? (the keys "
                "here: name, command, peer, step_ms, describe, required, enabled, manual, role, variables, network_names, j1939_nodes) [unknown-key]\n"
                "note: sim.yaml:4: participant 'Logger': not checked (describe: false): vehicle_sil_launch cannot "
                "compare its name, step and networks with this file [not-checked]\n"
                "note: sim.yaml:5: participant 'Logger': the command has no {registry_uri}, so the executable is not told "
                "where the simulation's registry is: if it needs it, add its option for the registry URI with "
                "\"{registry_uri}\" as the value [no-registry-uri]\n"
                "\n"
                "nothing was started: the check found errors (vehicle_sil_launch check sim.yaml shows the same)\n"
                "\n"
                "failed: 1 error, 0 warnings, 2 notes\n",
                "run with an error in the file");
    require(!fs::exists(dir / "logger.pid"), "nothing was started");
    require(!contains(run.standard_error, "[vehicle_sil_launch] registry"), "no registry was started:\n" + run.standard_error);
}

const std::string kTwoEcusTable = "participant  step   networks\n";

void crash(const Options& o)
{
    const fs::path dir = scenario_dir(o,
                                      "vehicle_sil_simulation: 3\n"
                                      "# run-option --stop-at-ms 1000\n"
                                      "networks: []\n"
                                      "participants:\n"
                                      "  - name: Engine\n"
                                      "    command: [" + ecu(o) + "]\n"
                                      "  - name: Brake\n"
                                      "    command: [" + ecu(o) + "]\n",
                                      {{"Engine", "pid exit-at-ms 200 7"}, {"Brake", "pid"}});
    const Captured run = launch(o, {"run", "sim.yaml"}, dir);
    expect_code(run, 1, "run with a crashing ECU");
    expect_text(run.standard_output,
                "sim.yaml: 2 participants, 0 networks\n"
                "\n"
                "participant  step   networks\n"
                "Engine       10 ms  -\n"
                "Brake        10 ms  -\n"
                "\n"
                "run: the simulation was aborted: participant 'Engine' failed\n"
                "\n"
                "participant  required  ended\n"
                "Engine       yes       exit code 7\n"
                "Brake        yes       exit code 0\n"
                "\n"
                "traffic: no network in use\n"
                "\n"
                "error: sim.yaml:5: participant 'Engine': it failed while the simulation was running, and the launcher "
                "aborted the simulation: its process exited with code 7; the lines [Engine] above show what it wrote [participant-failed]\n"
                "\n"
                "failed: 1 error, 0 warnings, 0 notes\n",
                "run with a crashing ECU");
    require(all_gone(dir, {"Engine.pid", "Brake.pid"}, 10s), "every participant has ended");
}

void step(const Options& o)
{
    const fs::path dir = scenario_dir(o,
                                      "vehicle_sil_simulation: 3\n"
                                      "# run-option --stop-at-ms 1000\n"
                                      "networks: []\n"
                                      "participants:\n"
                                      "  - name: Engine\n"
                                      "    command: [" + ecu(o) + "]\n"
                                      "  - name: Brake\n"
                                      "    command: [" + ecu(o) + "]\n",
                                      {{"Engine", "throw-at-ms 200"}});
    const Captured run = launch(o, {"run", "sim.yaml"}, dir);
    expect_code(run, 1, "run with an ECU whose step fails");
    expect_text(run_part(run.standard_output),
                "run: the simulation was aborted: participant 'Engine' failed\n"
                "\n"
                "participant  required  ended\n"
                "Engine       yes       exit code 1\n"
                "Brake        yes       exit code 0\n"
                "\n"
                "traffic: no network in use\n"
                "\n"
                "error: sim.yaml:5: participant 'Engine': it failed while the simulation was running, and the launcher "
                "aborted the simulation: its process exited with code 1; the lines [Engine] above show what it wrote [participant-failed]\n"
                "\n"
                "failed: 1 error, 0 warnings, 0 notes\n",
                "run with an ECU whose step fails");
    require(contains(lf(run.standard_error), "[Engine] error: Engine: "), "the ECU's own message after [Engine]:\n" + run.standard_error);
}

void optional(const Options& o)
{
    const fs::path dir = scenario_dir(o, "vehicle_sil_simulation: 3\n"
                                         "# run-option --stop-at-ms 1000\n"
                                         "networks: []\n"
                                         "participants:\n"
                                         "  - name: Engine\n"
                                         "    command: [" + ecu(o) + "]\n"
                                         "  - name: Logger\n"
                                         "    command: [" + helper(o) + ", --err, \"cannot open the log\\n\", --exit, \"5\", --uri, \"{registry_uri}\"]\n"
                                         "    describe: false\n"
                                         "    required: false\n");
    const std::string expected = "run: the simulation ran to stop_at_ms (1000 ms) and ended\n"
                                 "\n"
                                 "participant  required  ended\n"
                                 "Engine       yes       exit code 0\n"
                                 "Logger       no        exit code 5\n"
                                 "\n"
                                 "traffic: no network in use\n"
                                 "\n"
                                 "warning: sim.yaml:7: participant 'Logger': its process exited with code 5; the lines "
                                 "[Logger] above show what it wrote [exit-code]\n"
                                 "\n";
    const Captured run = launch(o, {"run", "sim.yaml"}, dir);
    expect_code(run, 0, "run with a failing optional participant");
    expect_text(run_part(run.standard_output), expected + "passed: 0 errors, 1 warning, 1 note\n",
                "run with a failing optional participant");
    require(contains(lf(run.standard_error), "\n[Logger] cannot open the log\n"), "the participant's line:\n" + run.standard_error);
    const Captured strict = launch(o, {"run", "--strict", "sim.yaml"}, dir);
    expect_code(strict, 1, "run --strict with a failing optional participant");
    expect_text(run_part(strict.standard_output), expected + "failed: 0 errors, 1 warning, 1 note (--strict)\n",
                "run --strict with a failing optional participant");
}

void not_joined(const Options& o)
{
    if (!can_request_stop())
    {
        throw Skip("no console to send Ctrl+Break through (the participants are ended at once)");
    }
    // 1.5 s for Engine to join is ample; Ghost never joins.
    const fs::path dir = scenario_dir(o, "vehicle_sil_simulation: 3\n"
                                         "# run-option --stop-at-ms 1000\n"
                                         "# run-option --participant-start-timeout-ms 1500\n"
                                         "networks: []\n"
                                         "participants:\n"
                                         "  - name: Engine\n"
                                         "    command: [" + ecu(o) + "]\n"
                                         "  - name: Ghost\n"
                                         "    command: [" + helper(o) + ", --on-stop, \"9\", --pid-file, ghost.pid, --sleep-ms, \"600000\", --uri, \"{registry_uri}\"]\n"
                                         "    describe: false\n",
                                      {{"Engine", "print waiting-for-the-start"}});
    const Captured run = launch(o, {"run", "sim.yaml"}, dir);
    expect_code(run, 1, "run with a participant that never joins");
    expect_text(run_part(run.standard_output),
                "run: the simulation did not start\n"
                "\n"
                "participant  required  ended\n"
                "Engine       yes       stopped (" + kStop + "), exit code 130\n"
                "Ghost        yes       stopped (" + kStop + "), exit code 9\n"
                "\n"
                "error: sim.yaml:8: participant 'Ghost': it did not join the simulation within 1500 ms "
                "(start_timeout_ms), although its process was running: it must connect to the registry given with "
                "{registry_uri} as the participant 'Ghost' with a coordinated lifecycle (or set required: false); if it "
                "is only slow, raise start_timeout_ms [not-joined]\n"
                "\n"
                "failed: 1 error, 0 warnings, 1 note\n",
                "run with a participant that never joins");
    // The ECU waits longer than the launcher (start_timeout_ms + stop_timeout_ms + 10 s), so that the
    // launcher, not the ECU's own limit, ends the start and names who did not join.
    require(contains(lf(run.standard_error), " --start-timeout-ms 21500\n"), "the ECU's limit:\n" + run.standard_error);
    // What the ECU wrote to stdout before it was stopped (without a flush) is not lost.
    require(contains(lf(run.standard_error), "\n[Engine] waiting-for-the-start\n"),
            "the ECU's unflushed line:\n" + run.standard_error);
    // ecu_main ends at once on a stop request before the start, with its own message.
    require(contains(lf(run.standard_error), "[Engine] error: Engine: interrupted (" + kStop + ") before the simulation started"),
            "the ECU's message:\n" + run.standard_error);
    require(all_gone(dir, {"ghost.pid"}, 10s), "Ghost has ended");
}

void quitter(const Options& o)
{
    if (!can_request_stop())
    {
        throw Skip("no console to send Ctrl+Break through (the participants are ended at once)");
    }
    // The start would wait 10 minutes: the launcher must not wait for it once Quitter has ended.
    // Engine is only the other side: a helper that sleeps and ends with 130 on a stop request. It does not
    // join the simulation, so no wait inside SIL Kit can keep the request from reaching it (under the thread
    // sanitizer a signal is held back while a thread sleeps in such a wait); that ecu_main ends at once on a
    // stop request before the start is checked by not_joined.
    const fs::path dir = scenario_dir(o, "vehicle_sil_simulation: 3\n"
                                         "# run-option --stop-at-ms 1000\n"
                                         "# run-option --participant-start-timeout-ms 600000\n"
                                         "networks: []\n"
                                         "participants:\n"
                                         "  - name: Engine\n"
                                         "    command: [" + helper(o) + ", --sleep-ms, \"600000\", --on-stop, \"130\", --uri, \"{registry_uri}\"]\n"
                                         "    describe: false\n"
                                         "  - name: Quitter\n"
                                         "    command: [" + helper(o) + ", --err, \"no configuration\\n\", --exit, \"2\", --uri, \"{registry_uri}\"]\n"
                                         "    describe: false\n");
    const Captured run = launch(o, {"run", "sim.yaml"}, dir);
    expect_code(run, 1, "run with a participant that ends before the start");
    // Engine is told to stop right after it was started. On a slow machine that is before it installs its handler,
    // and it ends by the signal itself (on Windows, by Ctrl+Break with the code 0xC000013A). Both endings are right:
    // this scenario is about Quitter.
    std::string shown = run_part(run.standard_output);
    for (const std::string& by_signal : {"stopped (" + kStop + "), signal " + kStop + "\n",
                                         "stopped (" + kStop + "), exit code 0xC000013A (Windows ended it on a Ctrl+C, a "
                                         "Ctrl+Break or a closed console)\n"})
    {
        if (const auto at = shown.find(by_signal); at != std::string::npos)
        {
            shown.replace(at, by_signal.size(), "stopped (" + kStop + "), exit code 130\n");
        }
    }
    try
    {
        expect_text(shown,
                    "run: the simulation did not start\n"
                    "\n"
                    "participant  required  ended\n"
                    "Engine       yes       stopped (" + kStop + "), exit code 130\n"
                    "Quitter      yes       exit code 2\n"
                    "\n"
                    "error: sim.yaml:9: participant 'Quitter': it ended before the simulation started: its process exited "
                    "with code 2, so the simulation could not start; the lines [Quitter] above show what it wrote [ended-before-start]\n"
                    "\n"
                    "failed: 1 error, 0 warnings, 2 notes\n",
                    "run with a participant that ends before the start");
    }
    catch (const std::runtime_error& e)
    {
        // Show what the participants wrote: it tells how Engine ended.
        throw std::runtime_error(std::string(e.what()) + "\n--- stderr ---\n" + run.standard_error);
    }
}

void hang(const Options& o)
{
    if (!can_request_stop())
    {
        throw Skip("no console to send Ctrl+Break through (the participants are ended at once)");
    }
    // Both hang after the simulation for ever: the time is not a guess about how fast they get
    // there. After the stop request, Stuck has to leave ecu_main and exit with 9 before the
    // second period ends (else it is killed too): scaled, as that takes longer on a slow machine.
    const std::string stop_ms = std::to_string(scaled_timeout(300ms).count());
    const fs::path dir = scenario_dir(o,
                                      "vehicle_sil_simulation: 3\n"
                                      "# run-option --stop-at-ms 1000\n"
                                      "# run-option --participant-stop-timeout-ms " + stop_ms + "\n"
                                      "networks: []\n"
                                      "participants:\n"
                                      "  - name: Stuck\n"
                                      "    command: [" + ecu(o) + "]\n"
                                      "  - name: Deaf\n"
                                      "    command: [" + ecu(o) + "]\n",
                                      {{"Stuck", "pid hang-after-end stop-exit 9"}, {"Deaf", "pid hang-after-end ignore-stop"}});
    const Captured run = launch(o, {"run", "sim.yaml"}, dir);
    expect_code(run, 1, "run with ECUs that do not end");
    expect_text(run_part(run.standard_output),
                "run: the simulation ran to stop_at_ms (1000 ms) and ended\n"
                "\n"
                "participant  required  ended\n"
                "Stuck        yes       stopped (" + kStop + "), exit code 9\n"
                "Deaf         yes       killed\n"
                "\n"
                "traffic: no network in use\n"
                "\n"
                "error: sim.yaml:6: participant 'Stuck': it was still running " + stop_ms + " ms (stop_timeout_ms) after the "
                "simulation ended: the launcher asked it to stop (" + kStop + "), and its process exited with code 9; a "
                "participant should end when the simulation ends (the lines [Stuck] above show what it wrote) [did-not-end]\n"
                "error: sim.yaml:8: participant 'Deaf': it was still running " + stop_ms + " ms (stop_timeout_ms) after the "
                "simulation ended: the launcher asked it to stop (" + kStop + "), and as it did not end within " + stop_ms + " ms "
                "either, ended it with the processes it started; a participant should end when the simulation ends (the "
                "lines [Deaf] above show what it wrote) [did-not-end]\n"
                "\n"
                "failed: 2 errors, 0 warnings, 0 notes\n",
                "run with ECUs that do not end");
    require(all_gone(dir, {"Stuck.pid", "Deaf.pid"}, 10s), "both have ended");
}

void grandchild(const Options& o)
{
    const fs::path dir = scenario_dir(o,
                                      "vehicle_sil_simulation: 3\n"
                                      "# run-option --stop-at-ms 1000\n"
                                      "networks: []\n"
                                      "participants:\n"
                                      "  - name: Engine\n"
                                      "    command: [" + ecu(o) + "]\n",
                                      {{"Engine", "grandchild " + shown_path(o.helper)}});
    const Captured run = launch(o, {"run", "sim.yaml"}, dir);
    const long sleeper = read_pid((dir / "Engine-grandchild.pid").string(), 10s);
    const bool gone = sleeper > 0 && wait_gone(sleeper, 10s);
    if (sleeper > 0 && !gone)
    {
        kill_one(sleeper);
    }
    expect_code(run, 0, "run with an ECU that leaves a process");
    expect_text(run_part(run.standard_output),
                "run: the simulation ran to stop_at_ms (1000 ms) and ended\n"
                "\n"
                "participant  required  ended\n"
                "Engine       yes       exit code 0\n"
                "\n"
                "traffic: no network in use\n"
                "\n"
                "warning: sim.yaml:5: participant 'Engine': processes it started were still running after it had ended: "
                "the launcher ended them; end them in the participant before it exits [left-processes]\n"
                "\n"
                "passed: 0 errors, 1 warning, 0 notes\n",
                "run with an ECU that leaves a process");
    const std::string shown = "\n--- output ---\n" + run.standard_output + "--- errors ---\n" + run.standard_error;
    require(sleeper > 0, "the ECU started its process (Engine-grandchild.pid)" + shown);
    require(gone, "the process the ECU left has ended (" + std::to_string(sleeper) + ")" + shown);
}

void path(const Options& o)
{
    // A bare name runs from PATH (here: only the helper's directory); the participants run in the
    // directory of the configuration file.
    const fs::path dir = scenario_dir(o, "vehicle_sil_simulation: 3\n"
                                         "# run-option --stop-at-ms 1000\n"
                                         "networks: []\n"
                                         "participants:\n"
                                         "  - name: Engine\n"
                                         "    command: [" + ecu(o) + "]\n"
                                         "  - name: Where\n"
                                         "    command: [" + o.helper.stem().string() + ", --pwd, --uri, \"{registry_uri}\"]\n"
                                         "    describe: false\n"
                                         "    required: false\n");
    const fs::path elsewhere = o.work_dir / "elsewhere";
    fs::create_directories(elsewhere);
    // In front of the PATH there is (Windows finds the launcher's DLLs on it).
    const char* old_path = std::getenv("PATH");
#ifdef _WIN32
    const std::string path = o.helper.parent_path().string() + ";" + (old_path != nullptr ? old_path : "");
    _putenv_s("PATH", path.c_str());
#else
    const std::string path = o.helper.parent_path().string() + ":" + (old_path != nullptr ? old_path : "");
    ::setenv("PATH", path.c_str(), 1);
#endif
    const Captured run = launch(o, {"run", shown_path(dir / "sim.yaml")}, elsewhere);
    expect_code(run, 0, "run with a participant on PATH");
    const std::string out = run.standard_output;
    require(contains(out, "note: " + shown_path(dir / "sim.yaml") + ":8: participant 'Where': " + o.helper.stem().string() +
                              " is not in the directory of the configuration file; it runs " + shown_path(o.helper) +
                              " (found on PATH) [found-on-path]\n"),
            "the note names where it runs from:\n" + out);
    require(contains(out, "Where        no        exit code 0\n"), "it ran:\n" + out);
    const std::string err = lf(run.standard_error);
    // check runs --describe in the directory of the configuration file too: the helper writes a
    // description from a file there (a relative path).
    write_file(dir / "check.yaml", "vehicle_sil_simulation: 3\n"
                                   "networks: []\n"
                                   "participants:\n"
                                   "  - name: Described\n"
                                   "    command: [" + helper(o) + ", --out-file, described.json]\n");
    write_file(dir / "described.json", "{\"vehicle_sil_ecu\": 1, \"vehicle_sil\": \"x\", \"name\": \"Described\", "
                                       "\"step_ns\": 10000000, \"networks\": [], \"variables\": []}\n");
    const Captured checked = launch(o, {"check", shown_path(dir / "check.yaml")}, elsewhere);
    expect_code(checked, 0, "check with --describe in the directory of the file");
    const auto at = err.find("[Where] ");
    require(at != std::string::npos, "its line:\n" + err);
    const std::string where = err.substr(at + 8, err.find('\n', at) - at - 8);
    require(fs::equivalent(fs::path(where), dir), "it ran in " + where + ", not in the directory of the configuration file");
}

void interrupt(const Options& o)
{
#ifdef _WIN32
    if (!can_request_stop())
    {
        throw Skip("no console to send Ctrl+Break through");
    }
    const std::string by = "Ctrl+Break";
#else
    const std::string by = "SIGINT";
#endif
    // No stop_at_ms: the simulation runs until it is interrupted.
    const fs::path dir = scenario_dir(o,
                                      "vehicle_sil_simulation: 3\n"
                                      "networks: []\n"
                                      "participants:\n"
                                      "  - name: Engine\n"
                                      "    command: [" + ecu(o) + "]\n"
                                      "  - name: Brake\n"
                                      "    command: [" + ecu(o) + "]\n",
                                      {{"Engine", "pid"}, {"Brake", "pid"}});
    const auto [status, out] = run_until_running(o, dir, [](vehicle_sil::process::Process& launcher) {
#ifdef _WIN32
        require(launcher.request_stop(), "Ctrl+Break could not be sent");
#else
        ::kill(static_cast<pid_t>(launcher.id()), SIGINT);
#endif
    });
    const bool gone = all_gone(dir, {"Engine.pid", "Brake.pid"}, 30s);
    require(status.has_value() && status->code == 130 && !status->signal,
            "the launcher ends with 130 when interrupted, not " + (status ? std::to_string(status->code) : std::string("running")));
    expect_text(run_part(out),
                "run: interrupted (" + by + "): the simulation was stopped\n"
                "\n"
                "participant  required  ended\n"
                "Engine       yes       exit code 0\n"
                "Brake        yes       exit code 0\n"
                "\n"
                "traffic: no network in use\n"
                "\n"
                "note: sim.yaml: interrupted (" + by + "): the launcher stopped the simulation and the participants [interrupted]\n"
                "\n"
                "interrupted: 0 errors, 0 warnings, 1 note\n",
                "run interrupted");
    require(gone, "no participant is left");
}

void interrupt_twice(const Options& o)
{
#ifdef _WIN32
    if (!can_request_stop())
    {
        throw Skip("no console to send Ctrl+Break through");
    }
#endif
    // Deaf does not end after the simulation and ignores the stop request; stop_timeout_ms would
    // wait 10 minutes twice. A second interrupt ends the waiting.
    const fs::path dir = scenario_dir(o,
                                      "vehicle_sil_simulation: 3\n"
                                      "# run-option --participant-stop-timeout-ms 600000\n"
                                      "networks: []\n"
                                      "participants:\n"
                                      "  - name: Deaf\n"
                                      "    command: [" + ecu(o) + "]\n",
                                      {{"Deaf", "pid hang-after-end ignore-stop"}});
    std::mutex mutex;
    std::condition_variable changed;
    std::string out;
    std::string err;
    vehicle_sil::process::ProcessOptions options;
    options.working_directory = dir;
    options.on_line = [&](vehicle_sil::process::Stream stream, std::string_view line) {
        const std::lock_guard lock(mutex);
        (stream == vehicle_sil::process::Stream::Output ? out : err) += std::string(line) + "\n";
        changed.notify_all();
    };
    vehicle_sil::process::Process launcher(o.launch, fixture_run_arguments(dir, {"run", "sim.yaml"}), std::move(options));
    const auto wait_for_line = [&](const std::string& line) {
        std::unique_lock lock(mutex);
        // Only a last line against a hang.
        require(changed.wait_for(lock, scaled_timeout(120s), [&] { return contains(err, line); }), "no line " + line + " in:\n" + err);
    };
    const auto interrupt_it = [&] {
#ifdef _WIN32
        require(launcher.request_stop(), "Ctrl+Break could not be sent");
#else
        ::kill(static_cast<pid_t>(launcher.id()), SIGINT);
#endif
    };
    wait_for_line("[vehicle_sil_launch] simulation running\n");
    interrupt_it();
    wait_for_line("): the simulation was stopped\n");
    interrupt_it();
    const auto status = launcher.wait_for(scaled_timeout(120s));
    launcher.finish_output(scaled_timeout(10s));
    const bool gone = all_gone(dir, {"Deaf.pid"}, 30s);
    require(status.has_value() && status->code == 130, "the launcher ends with 130 after the second interrupt");
    const std::lock_guard lock(mutex);
    require(contains(out, "Deaf         yes       killed\n"), "Deaf was killed at once:\n" + out);
    require(gone, "Deaf has ended");
}

/// Asks the process `pid` to stop as the launcher would (POSIX SIGTERM; Windows Ctrl+Break to its
/// process group: the launcher starts each participant as the leader of one).
void ask_to_stop(long pid)
{
#ifdef _WIN32
    require(GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, static_cast<DWORD>(pid)) != 0, "Ctrl+Break could not be sent");
#else
    ::kill(static_cast<pid_t>(pid), SIGTERM);
#endif
}

void ended_early(const Options& o)
{
    if (!can_request_stop())
    {
        throw Skip("no console to send Ctrl+Break through");
    }
    // Part 1 (§3.5 / 2-A): Pure-SIL single-Engine FreeRun with stop_at_ms far away.
    // Sending SIGTERM directly to Engine is an unexpected departure of a required ECU:
    // Launcher exit 1, Engine exit 130, result "failed", end "failed", simulation "aborted",
    // finding participant-failed targeting Engine, and NO ended-before-stop-at note.
    {
        const fs::path dir = scenario_dir(o,
                                          "vehicle_sil_simulation: 3\n"
                                          "# run-option --stop-at-ms 1000000000000\n"
                                          "networks: []\n"
                                          "participants:\n"
                                          "  - name: Engine\n"
                                          "    command: [" + ecu(o) + "]\n",
                                          {{"Engine", "pid"}});
        const auto [status, out] = run_until_running(o, dir, [&dir](vehicle_sil::process::Process&) {
            ask_to_stop(read_pid((dir / "Engine.pid").string(), 60s));
        });
        require(status.has_value() && status->code == 1, "FreeRun: launcher ends with 1");
        expect_text(run_part(out),
                    "run: the simulation was aborted: participant 'Engine' failed\n"
                    "\n"
                    "participant  required  ended\n"
                    "Engine       yes       exit code 130\n"
                    "\n"
                    "traffic: no network in use\n"
                    "\n"
                    "error: sim.yaml:5: participant 'Engine': it failed while the simulation was running, and the "
                    "launcher aborted the simulation: its process exited with code 130; the lines [Engine] above "
                    "show what it wrote [participant-failed]\n"
                    "\n"
                    "failed: 1 error, 0 warnings, 0 notes\n",
                    "FreeRun ended early by direct SIGTERM to Engine");
        require(!contains(out, "ended-before-stop-at"), "FreeRun does not emit ended-before-stop-at:\n" + out);

        // Also check JSON contract fields (result/end/simulation/participant-failed).
        fs::remove(dir / "Engine.pid");
        std::mutex mutex;
        std::condition_variable changed;
        std::string jsonOut;
        std::string err;
        vehicle_sil::process::ProcessOptions options;
        options.working_directory = dir;
        options.on_line = [&](vehicle_sil::process::Stream stream, std::string_view line) {
            const std::lock_guard lock(mutex);
            (stream == vehicle_sil::process::Stream::Output ? jsonOut : err) += std::string(line) + "\n";
            changed.notify_all();
        };
        vehicle_sil::process::Process launcher(o.launch, fixture_run_arguments(dir, {"run", "--json", "sim.yaml"}),
                                               std::move(options));
        {
            std::unique_lock lock(mutex);
            require(changed.wait_for(lock, scaled_timeout(120s),
                                     [&] { return contains(err, "[vehicle_sil_launch] simulation running\n"); }),
                    "simulation did not start:\n" + err);
        }
        ask_to_stop(read_pid((dir / "Engine.pid").string(), 60s));
        const auto jsonStatus = launcher.wait_for(scaled_timeout(120s));
        launcher.finish_output(scaled_timeout(10s));
        require(jsonStatus.has_value() && jsonStatus->code == 1, "FreeRun --json exit 1");
        const std::lock_guard lock(mutex);
        require(contains(jsonOut, "\"result\": \"failed\"") && contains(jsonOut, "\"end\": \"failed\"") &&
                    contains(jsonOut, "\"simulation\": \"aborted\"") &&
                    contains(jsonOut, "\"code\": \"participant-failed\"") &&
                    contains(jsonOut, "\"participant\": \"Engine\"") &&
                    contains(jsonOut, "\"exit_code\": 130") &&
                    !contains(jsonOut, "ended-before-stop-at") &&
                    json_int(jsonOut, "sim_ms") < 1000000000000LL,
                "FreeRun --json ended_early:\n" + jsonOut);
    }

    // Part 2 (§10.1 Coordinated contrast): Static scenario with an unrun step + stop_at_ms far away.
    // Sending SIGTERM directly to Engine runs on the Coordinated path:
    // Launcher exit 1, Engine exit 130, result "failed", end "completed", simulation "ended",
    // findings exit-code + ended-before-stop-at + scenario-incomplete.
    {
        const fs::path dir = scenario_dir(o,
                                          "vehicle_sil_simulation: 3\n"
                                          "# run-option --stop-at-ms 1000000000000\n"
                                          "networks: []\n"
                                          "participants:\n"
                                          "  - name: Engine\n"
                                          "    command: [" + ecu(o) + "]\n",
                                          {{"Engine", "pid scenario-variables"}});
        fs::remove(dir / "Engine.pid");
        write_file(dir / "s.yaml",
                   "vehicle_sil_scenario: 2\n"
                   "steps:\n"
                   "  - at_ms: 500000\n"
                   "    expect: { Engine.level: 0 }\n");
        std::mutex mutex;
        std::condition_variable changed;
        std::string jsonOut;
        std::string err;
        vehicle_sil::process::ProcessOptions options;
        options.working_directory = dir;
        options.on_line = [&](vehicle_sil::process::Stream stream, std::string_view line) {
            const std::lock_guard lock(mutex);
            (stream == vehicle_sil::process::Stream::Output ? jsonOut : err) += std::string(line) + "\n";
            changed.notify_all();
        };
        vehicle_sil::process::Process launcher(
            o.launch,
            fixture_run_arguments(dir, {"run", "--scenario", "s.yaml", "--speed", "1", "--json", "sim.yaml"}),
            std::move(options));
        {
            std::unique_lock lock(mutex);
            require(changed.wait_for(lock, scaled_timeout(120s),
                                     [&] { return contains(err, "[vehicle_sil_launch] simulation running\n"); }),
                    "Coordinated scenario did not start:\n" + err);
        }
        ask_to_stop(read_pid((dir / "Engine.pid").string(), 60s));
        const auto status = launcher.wait_for(scaled_timeout(120s));
        launcher.finish_output(scaled_timeout(10s));
        require(status.has_value() && status->code == 1, "Coordinated scenario exit 1");
        const std::lock_guard lock(mutex);
        require(contains(jsonOut, "\"result\": \"failed\"") && contains(jsonOut, "\"end\": \"completed\"") &&
                    contains(jsonOut, "\"simulation\": \"ended\"") &&
                    contains(jsonOut, "\"code\": \"exit-code\"") &&
                    contains(jsonOut, "\"exit_code\": 130") &&
                    contains(jsonOut, "\"code\": \"ended-before-stop-at\"") &&
                    contains(jsonOut, "\"code\": \"scenario-incomplete\"") &&
                    !contains(jsonOut, "\"code\": \"participant-failed\""),
                "Coordinated static scenario ended_early contrast:\n" + jsonOut);
    }
}

void interrupt_ending(const Options& o)
{
    if (!can_request_stop())
    {
        throw Skip("no console to send Ctrl+Break through");
    }
#ifdef _WIN32
    const std::string by = "Ctrl+Break";
#else
    const std::string by = "SIGINT";
#endif
    // Stuck does not end after the simulation; the launcher would wait 10 minutes for it.
    const fs::path dir = scenario_dir(o,
                                      "vehicle_sil_simulation: 3\n"
                                      "# run-option --stop-at-ms 1000\n"
                                      "# run-option --participant-stop-timeout-ms 600000\n"
                                      "networks: []\n"
                                      "participants:\n"
                                      "  - name: Stuck\n"
                                      "    command: [" + ecu(o) + "]\n",
                                      {{"Stuck", "pid hang-after-end stop-exit 9"}});
    std::mutex mutex;
    std::condition_variable changed;
    std::string out;
    std::string err;
    vehicle_sil::process::ProcessOptions options;
    options.working_directory = dir;
    options.on_line = [&](vehicle_sil::process::Stream stream, std::string_view line) {
        const std::lock_guard lock(mutex);
        (stream == vehicle_sil::process::Stream::Output ? out : err) += std::string(line) + "\n";
        changed.notify_all();
    };
    vehicle_sil::process::Process launcher(o.launch, fixture_run_arguments(dir, {"run", "sim.yaml"}), std::move(options));
    {
        std::unique_lock lock(mutex);
        // Only a last line against a hang.
        require(changed.wait_for(lock, scaled_timeout(120s), [&] { return contains(err, "[vehicle_sil_launch] the simulation ended\n"); }),
                "the simulation did not end:\n" + err);
    }
    wait_hanging(dir, "Stuck");
#ifdef _WIN32
    require(launcher.request_stop(), "Ctrl+Break could not be sent");
#else
    ::kill(static_cast<pid_t>(launcher.id()), SIGINT);
#endif
    const auto status = launcher.wait_for(scaled_timeout(120s));
    launcher.finish_output(scaled_timeout(10s));
    const bool gone = all_gone(dir, {"Stuck.pid"}, 30s);
    require(status.has_value() && status->code == 130, "the launcher ends with 130 when interrupted while it waits");
    const std::lock_guard lock(mutex);
    expect_text(run_part(out),
                "run: the simulation ran to stop_at_ms (1000 ms) and ended\n"
                "\n"
                "participant  required  ended\n"
                "Stuck        yes       stopped (" + kStop + "), exit code 9\n"
                "\n"
                "traffic: no network in use\n"
                "\n"
                "note: sim.yaml: interrupted (" + by + "): the launcher stopped the participants instead of waiting for "
                "them to end [interrupted]\n"
                "\n"
                "interrupted: 0 errors, 0 warnings, 1 note\n",
                "run interrupted while it waits for the participants");
    require(gone, "Stuck has ended");
}

void timeout(const Options& o)
{
    if (!can_request_stop())
    {
        throw Skip("no console to send Ctrl+Break through");
    }
    // Hang never returns from its step at 200 ms: virtual time stops for everyone, and only the
    // wall-clock limit ends the run.
    const fs::path dir = scenario_dir(o,
                                      "vehicle_sil_simulation: 3\n"
                                      "# run-option --stop-at-ms 1000\n"
                                      "# run-option --participant-stop-timeout-ms 300\n"
                                      "networks: []\n"
                                      "participants:\n"
                                      "  - name: Hang\n"
                                      "    command: [" + ecu(o) + "]\n",
                                      {{"Hang", "pid hang-at-ms 200"}});
    const Captured run = launch(o, {"run", "--timeout-ms", "1500", "sim.yaml"}, dir);
    expect_code(run, 1, "run with an ECU that hangs in a step");
    expect_text(run_part(run.standard_output),
                "run: the simulation was aborted: it did not end within --timeout-ms (1500 ms)\n"
                "\n"
                "participant  required  ended\n"
                "Hang         yes       killed\n"
                "\n"
                "traffic: no network in use\n"
                "\n"
                "error: sim.yaml: the simulation did not end within 1500 ms of wall-clock time (--timeout-ms), so the "
                "launcher aborted it: a participant may hang in a step (the lines above show what the participants "
                "wrote); if it is only slow, raise --timeout-ms [timeout]\n"
                "error: sim.yaml:6: participant 'Hang': it was still running 300 ms (stop_timeout_ms) after the "
                "simulation ended: the launcher asked it to stop (" + kStop + "), and as it did not end within 300 ms "
                "either, ended it with the processes it started; a participant should end when the simulation ends (the "
                "lines [Hang] above show what it wrote) [did-not-end]\n"
                "\n"
                "failed: 2 errors, 0 warnings, 0 notes\n",
                "run with an ECU that hangs in a step");
    require(all_gone(dir, {"Hang.pid"}, 10s), "Hang has ended");
}

void no_console(const Options& o)
{
#ifdef _WIN32
    // The launcher without a console (as from a service): it cannot send Ctrl+Break, so it ends a
    // participant that does not end at once, and says so.
    const fs::path dir = scenario_dir(o,
                                      "vehicle_sil_simulation: 3\n"
                                      "# run-option --stop-at-ms 1000\n"
                                      "# run-option --participant-stop-timeout-ms 300\n"
                                      "networks: []\n"
                                      "participants:\n"
                                      "  - name: Deaf\n"
                                      "    command: [" + ecu(o) + "]\n",
                                      {{"Deaf", "pid hang-after-end ignore-stop"}});
    vehicle_sil::process::CaptureOptions options;
    options.timeout = scaled_timeout(240s);
    options.working_directory = dir;
    const Captured run = vehicle_sil::process::run_captured(
        o.helper, {"--run-detached", shown_path(o.launch), "run", "sim.yaml", "--stop-at-ms", "1000",
                   "--participant-stop-timeout-ms", "300"}, options);
    expect_code(run, 1, "run without a console");
    expect_text(run_part(run.standard_output),
                "run: the simulation ran to stop_at_ms (1000 ms) and ended\n"
                "\n"
                "participant  required  ended\n"
                "Deaf         yes       killed\n"
                "\n"
                "traffic: no network in use\n"
                "\n"
                "error: sim.yaml:6: participant 'Deaf': it was still running 300 ms (stop_timeout_ms) after the "
                "simulation ended: the launcher could not ask it to stop (no console to send Ctrl+Break through) and "
                "ended it with the processes it started; a participant should end when the simulation ends (the lines "
                "[Deaf] above show what it wrote) [did-not-end]\n"
                "\n"
                "failed: 1 error, 0 warnings, 0 notes\n",
                "run without a console");
    require(all_gone(dir, {"Deaf.pid"}, 10s), "Deaf has ended");
#else
    static_cast<void>(o);
    throw Skip("a launcher without a console is a Windows case");
#endif
}

void killed(const Options& o)
{
    const fs::path dir = scenario_dir(o,
                                      "vehicle_sil_simulation: 3\n"
                                      "networks: []\n"
                                      "participants:\n"
                                      "  - name: Engine\n"
                                      "    command: [" + ecu(o) + "]\n"
                                      "  - name: Logger\n"
                                      "    command: [" + helper(o) + ", --pid-file, logger.pid, --ignore-stop, --sleep-ms, \"600000\"]\n"
                                      "    describe: false\n"
                                      "    required: false\n",
                                      {{"Engine", "pid grandchild " + shown_path(o.helper)}});
    const IsolatedSocketTmpDir isolated_sockets;
    std::vector<long> pids;
    const auto result = run_until_running(
        o, dir,
        [&](vehicle_sil::process::Process& launcher) {
            for (const char* file : {"Engine.pid", "logger.pid", "Engine-grandchild.pid"})
            {
                pids.push_back(read_pid((dir / file).string(), 60s));
            }
            // The launcher alone, as a crash would end it (not its process group or job).
            kill_one(launcher.id());
        },
        {"run", "sim.yaml"}, isolated_sockets.environment());
    require(result.first.has_value(), "the launcher has ended");
    for (const long pid : pids)
    {
        require(pid > 0, "every participant wrote its process ID");
    }
    // The participants themselves (Engine, Logger, which ignores a stop request) end on every system.
    const bool participantsGone = wait_gone(pids[0], 60s) && wait_gone(pids[1], 60s);
#ifdef _WIN32
    // Windows: the job objects end what the participants started too.
    const bool grandchildGone = wait_gone(pids[2], 60s);
#else
    // Linux: what a participant started itself is not ended (docs/simulation-run.md says so).
    const bool grandchildGone = true;
    log(process_alive(pids[2]) ? "the grandchild was left, as documented (ended by the test)" : "the grandchild ended too");
#endif
    for (const long pid : pids)
    {
        if (process_alive(pid))
        {
            kill_one(pid); // clean up after a failure (and the documented grandchild)
        }
    }
    require(participantsGone, "no participant is left after the launcher died");
    require(grandchildGone, "no process a participant started is left after the launcher died (the job objects end them)");
}

void sigkill_socket_cleanup(const Options& o)
{
#ifdef _WIN32
    static_cast<void>(o);
    throw Skip("POSIX per-run local-domain socket cleanup is not used on Windows");
#else
    std::string tmpl = "/tmp/vsil-t-XXXXXX";
    require(::mkdtemp(tmpl.data()) != nullptr, "mkdtemp for isolated TMPDIR failed");
    struct TempGuard
    {
        fs::path path;
        ~TempGuard()
        {
            std::error_code ignored;
            fs::remove_all(path, ignored);
        }
    } isolated{fs::path(tmpl)};

    const fs::path dir = scenario_dir(o,
                                      "vehicle_sil_simulation: 3\n"
                                      "networks: []\n"
                                      "participants:\n"
                                      "  - name: Engine\n"
                                      "    command: [" + ecu(o) + "]\n"
                                      "  - name: Brake\n"
                                      "    command: [" + ecu(o) + "]\n",
                                      {{"Engine", "pid"}, {"Brake", "pid"}});

    fs::path run_socket_dir;
    std::size_t sockets_during_run = 0;
    const auto result = run_until_running(
        o, dir,
        [&](vehicle_sil::process::Process&) {
            const long engine_pid = read_pid((dir / "Engine.pid").string(), 60s);
            const long brake_pid = read_pid((dir / "Brake.pid").string(), 60s);
            require(engine_pid > 0 && brake_pid > 0, "both ECUs wrote their process IDs");

            std::size_t run_dirs = 0;
            for (const auto& entry : fs::directory_iterator(isolated.path))
            {
                const std::string name = entry.path().filename().string();
                if (entry.is_directory() && name.rfind("vsil-", 0) == 0)
                {
                    ++run_dirs;
                    run_socket_dir = entry.path();
                }
            }
            require(run_dirs == 1, "expected exactly one per-run vsil-* socket directory in isolated TMPDIR");
            for (const auto& entry : fs::directory_iterator(run_socket_dir))
            {
                const std::string name = entry.path().filename().string();
                if (name.rfind("vsil-", 0) == 0 && name.size() == 28 && name.compare(21, 7, ".silkit") == 0)
                {
                    ++sockets_during_run;
                }
            }
            require(sockets_during_run >= 2, "expected both managed ECUs to bind sockets in the per-run directory");

            // Kill Engine with SIGKILL mid-run so SIL Kit cannot unlink its local-domain socket.
            kill_one(engine_pid);
        },
        {"run", "sim.yaml"},
        {{"TMPDIR", isolated.path.native()}, {"VEHICLE_SIL_SOCKET_DIR", "/nonexistent-inherited-socket-dir"}});

    require(result.first.has_value() && result.first->code == 1,
            "launcher should abort with exit code 1 after child SIGKILL, got " + code_text(result.first) + "\n" + result.second);
    require(all_gone(dir, {"Engine.pid", "Brake.pid"}, 10s), "every participant has ended");

    std::vector<std::string> leftovers;
    for (const auto& entry : fs::recursive_directory_iterator(isolated.path))
    {
        leftovers.push_back(entry.path().string());
    }
    require(leftovers.empty(), "expected zero leftover sockets or vsil-* directories after run end, found " +
                                   std::to_string(leftovers.size()) +
                                   (leftovers.empty() ? std::string{} : " (first: " + leftovers.front() + ")"));
#endif
}

void usage(const Options& o)
{
    const fs::path dir = o.work_dir;
    const Captured none = launch(o, {"run"}, dir);
    expect_code(none, 4, "run without a file");
    require(contains(lf(none.standard_error), "error: run needs the configuration file: vehicle_sil_launch run <file>\n"),
            "the message:\n" + none.standard_error);
    const Captured json = launch(o, {"run", "--json", "--bad"}, dir);
    expect_code(json, 4, "run --json --bad");
    require(contains(json.standard_output, "\"vehicle_sil_run\": 3,\n") && contains(json.standard_output, "\"result\": \"usage\",\n") &&
                contains(json.standard_output, "\"message\": \"unknown option --bad\""),
            "the run's JSON for a usage error:\n" + json.standard_output);
    const Captured logDir = launch(o, {"check", "--log-dir", "x", "sim.yaml"}, dir);
    expect_code(logDir, 4, "check --log-dir");
    require(contains(lf(logDir.standard_error), "error: unknown option --log-dir\n"),
            "the message:\n" + logDir.standard_error);
    const Captured missing = launch(o, {"run", "--json", "missing.yaml"}, dir);
    expect_code(missing, 3, "run missing.yaml");
    require(contains(missing.standard_output, "\"result\": \"unreadable\",\n") &&
                contains(missing.standard_output, "\"simulation\": null,\n"),
            "the run's JSON for a file that cannot be read:\n" + missing.standard_output);
}

/// The ECUs' control agents: who is connected when the simulation starts, in the events, the
/// result and the findings.
void control(const Options& o)
{
    {
        // Engine and Brake offer variables; Tool declares none (it has ecu.connected); Quiet has some and does not offer them
        // (--no-control, which its --describe says too).
        const fs::path dir = scenario_dir(o,
                                          "vehicle_sil_simulation: 3\n"
                                          "# run-option --stop-at-ms 200\n"
                                          "networks: []\n"
                                          "participants:\n"
                                          "  - name: Engine\n"
                                          "    command: [" + ecu(o) + "]\n"
                                          "  - name: Brake\n"
                                          "    command: [" + ecu(o) + "]\n"
                                          "  - name: Tool\n"
                                          "    command: [" + ecu(o) + "]\n"
                                          "  - name: Quiet\n"
                                          "    command: [" + ecu(o) + ", --no-control]\n",
                                          {{"Engine", "variables"}, {"Brake", "variables"}, {"Quiet", "variables"}});
        const auto begin = std::chrono::steady_clock::now();
        const Captured run = launch(o, {"serve", "--once", "sim.yaml"}, dir);
        expect_code(run, 0, "run with control agents");
        // Nobody is waited for in vain: the hellos are there when the start looks for them.
        require(std::chrono::steady_clock::now() - begin < scaled_timeout(60s), "the run with control agents took too long");
        const std::string out = lf(run.standard_output);
        // ecu.connected, the four variables and the three outputs that the ECU's run adds (peer.*).
        for (const std::string name : {"Engine", "Brake"})
        {
            require(contains(out, "\"name\":\"" + name + "\",\"state\":\"connected\",\"variables\":8}\n"),
                    name + " is connected with its variables:\n" + out);
        }
        // An ECU that declares no variable has ecu.connected (and the outputs peer.*).
        require(contains(out, "\"event\":\"control_link\"") &&
                    contains(out, "\"name\":\"Tool\",\"state\":\"connected\",\"variables\":4}\n"),
                "Tool is connected with ecu.connected:\n" + out);
        require(contains(out, "\"name\":\"Quiet\",\"state\":\"not_offered\"}\n"), "Quiet does not offer its variables:\n" + out);
        // After everyone joined, before the simulation runs.
        const auto first = out.find("{\"event\":\"control_link\"");
        const auto last = out.rfind("{\"event\":\"control_link\"");
        const auto joined = out.rfind("\"state\":\"joined\"", first);
        const auto running = out.find("\"phase\":\"running\"");
        require(first != std::string::npos && joined != std::string::npos && running != std::string::npos && joined < first &&
                    last < running && out.find("\"state\":\"joined\"", first) == std::string::npos,
                "the control events come between the last joined and running:\n" + out);
        require(contains(out, "\"log\":null,\"control_link\":{\"state\":\"connected\",\"variables\":8,\"version\":null,"
                              "\"late_messages\":0}},{\"name\":\"Brake\"") &&
                    contains(out, "\"log\":null,\"control_link\":{\"state\":\"not_offered\",\"variables\":null,\"version\":null,"
                                  "\"late_messages\":0}}],\"outside\":[],\"traffic\":{\"before_ms\":"),
                "the result has each participant's control link:\n" + out);
        // The check notes the variables that are not offered, and says what each executable offers.
        require(contains(out, "\"code\":\"control-link-not-offered\"") &&
                    contains(out, "participant 'Quiet': it describes variables, but does not offer them to the simulation") &&
                    contains(out, "\"control\":{\"transport\":\"silkit\",\"wire_version\":2,\"wire_revision\":1}") && contains(out, "\"control\":null") &&
                    !contains(out, "control-link-no-hello") && !contains(out, "control-link-version"),
                "the check notes what is not offered, and nothing else is found:\n" + out);
        log("CHECK control agents in the events and the result -> ok");
    }
    {
        // An ECU whose --describe offers its variables and whose run does not (it runs with
        // --no-control behind the launcher's back): the start waits for its hello in vain, and
        // says so.
        const fs::path dir = scenario_dir(o,
                                          "vehicle_sil_simulation: 3\n"
                                          "# run-option --stop-at-ms 200\n"
                                          "networks: []\n"
                                          "participants:\n"
                                          "  - name: Engine\n"
                                          "    command: [" + ecu(o) + "]\n",
                                          {{"Engine", "variables"}});
        write_file(dir / "test-ecu-no-control", "\n");
        const Captured run = launch(o, {"run", "sim.yaml", "--json"}, dir);
        fs::remove(dir / "test-ecu-no-control");
        expect_code(run, 0, "run with an ECU that does not say hello");
        const std::string out = lf(run.standard_output);
        require(contains(out, "        \"state\": \"no_hello\",\n") && contains(out, "\"code\": \"control-link-no-hello\"") &&
                    contains(out, "participant 'Engine': it offers its variables (--describe), but its control agent did not "
                                  "say hello within 5000 ms before the simulation started") &&
                    contains(out, "  \"warnings\": 1,\n") && contains(out, "  \"simulation\": \"reached_stop_at\",\n"),
                "the ECU without a hello is a warning, and the simulation runs:\n" + out);
        log("CHECK an ECU that does not say hello -> ok");
    }
}

void disabled(const Options& o)
{
    // Ghost's executable does not exist, and it is required: started or waited for, it would fail
    // the run.
    const fs::path dir = scenario_dir(o,
                                      "vehicle_sil_simulation: 3\n"
                                      "# run-option --stop-at-ms 300\n"
                                      "networks: []\n"
                                      "participants:\n"
                                      "  - name: Engine\n"
                                      "    command: [" + ecu(o) + "]\n"
                                      "  - name: Brake\n"
                                      "    command: [" + ecu(o) + "]\n"
                                      "    enabled: false\n"
                                      "  - name: Ghost\n"
                                      "    command: [missing/ghost]\n"
                                      "    enabled: false\n",
                                      {{"Engine", "pid"}, {"Brake", "pid"}});
    const fs::path logs = o.work_dir / "disabled-logs";
    const Captured run = launch(o, {"run", "sim.yaml", "--log-dir", shown_path(logs)}, dir);
    expect_code(run, 0, "run with disabled participants");
    expect_text(run.standard_output,
                "sim.yaml: 3 participants (2 disabled), 0 networks\n"
                "\n"
                "participant  step   networks\n"
                "Engine       10 ms  -\n"
                "Brake        -      disabled\n"
                "Ghost        -      disabled\n"
                "\n"
                "note: sim.yaml:7: participant 'Brake': disabled (enabled: false, or --disable): it is neither checked nor "
                "started, and the other findings are about the simulation without it [participant-disabled]\n"
                "note: sim.yaml:10: participant 'Ghost': disabled (enabled: false, or --disable): it is neither checked nor "
                "started, and the other findings are about the simulation without it [participant-disabled]\n"
                "\n"
                "run: the simulation ran to stop_at_ms (300 ms) and ended\n"
                "\n"
                "participant  required  ended\n"
                "Engine       yes       exit code 0\n"
                "Brake        -         not started (disabled)\n"
                "Ghost        -         not started (disabled)\n"
                "\n"
                "traffic: no network in use\n"
                "\n"
                "passed: 0 errors, 0 warnings, 2 notes\n",
                "run with disabled participants");
    const std::string err = lf(run.standard_error);
    require(contains(err, "\n[vehicle_sil_launch] not starting Brake: disabled\n") &&
                contains(err, "\n[vehicle_sil_launch] not starting Ghost: disabled\n"),
            "the launcher says whom it does not start:\n" + err);
    require(fs::exists(dir / "Engine.pid") && !fs::exists(dir / "Brake.pid"), "Engine ran, Brake did not");
    require(fs::exists(logs / "Engine.log") && !fs::exists(logs / "Brake.log") && !fs::exists(logs / "Ghost.log"),
            "no log for a participant that was not started");
    fs::remove(dir / "Engine.pid");

    // The command line swaps them: Brake runs, Engine does not.
    const Captured swapped = launch(o, {"run", "--json", "--disable", "Engine", "--enable", "Brake", "sim.yaml"}, dir);
    expect_code(swapped, 0, "run --disable Engine --enable Brake");
    const std::string json = swapped.standard_output;
    require(contains(json, "      \"name\": \"Engine\",\n      \"required\": true,\n      \"enabled\": false,\n      \"manual\": false,\n      \"for_network\": null,\n"
                           "      \"ended\": \"not_started\",\n      \"exit_code\": null,\n      \"signal\": null,\n"
                           "      \"left_processes\": false,\n      \"log\": null,\n      \"control_link\": {\n"
                           "        \"state\": \"none\",\n") &&
                contains(json, "      \"name\": \"Brake\",\n      \"required\": true,\n      \"enabled\": true,\n      \"manual\": false,\n      \"for_network\": null,\n"
                               "      \"ended\": \"exited\",\n      \"exit_code\": 0,\n") &&
                !contains(json, "    \"participants\": ["),
            "the run's JSON for --disable Engine --enable Brake:\n" + json);
    require(fs::exists(dir / "Brake.pid") && !fs::exists(dir / "Engine.pid"), "Brake ran, Engine did not");
    // The run's check leaves the participants to check --json, which says the same of them.
    fs::remove(dir / "Brake.pid");
    const Captured checked = launch(o, {"check", "--json", "--disable", "Engine", "--enable", "Brake", "sim.yaml"}, dir);
    expect_code(checked, 0, "check --disable Engine --enable Brake");
    require(contains(checked.standard_output, "      \"enabled\": false,\n      \"manual\": false,\n      \"role\": \"ecu\",\n      \"step_ms\": null,\n      \"status\": \"disabled\",\n"),
            "check --json for --disable Engine --enable Brake:\n" + checked.standard_output);

    // A name the file does not have: nothing is started.
    fs::remove(dir / "Brake.pid");
    const Captured typo = launch(o, {"run", "sim.yaml", "--enable", "Brak"}, dir);
    expect_code(typo, 4, "run --enable Brak");
    require(lf(typo.standard_error).rfind("error: --enable Brak: the file has no participant with this name (did you mean "
                                          "'Brake'?); its participants are Engine, Brake, Ghost\nusage: ", 0) == 0 &&
                typo.standard_output.empty(),
            "run --enable Brak wrote:\n" + typo.standard_output + typo.standard_error);
    // Conflicting --disable and --enable with --json: usage error JSON retains file, nothing starts.
    const Captured typoJson = launch(o, {"run", "--json", "--disable", "Engine", "sim.yaml", "--enable", "Engine"}, dir);
    expect_code(typoJson, 4, "run --json --disable Engine --enable Engine");
    require(contains(typoJson.standard_output, "\"vehicle_sil_run\": 3,\n") &&
                contains(typoJson.standard_output, "\"file\": \"sim.yaml\",\n") &&
                contains(typoJson.standard_output, "\"result\": \"usage\",\n") &&
                contains(typoJson.standard_output, "\"message\": \"--disable and --enable both name Engine: give one of them\""),
            "the run's JSON for --disable and --enable of one name:\n" + typoJson.standard_output);
    // Options before the command are rejected (exit code 4, nothing starts).
    const Captured preCmd = launch(o, {"--json", "--disable", "Engine", "run", "sim.yaml", "--enable", "Engine"}, dir);
    expect_code(preCmd, 4, "options before command");
    require(preCmd.standard_output.empty() &&
                contains(lf(preCmd.standard_error), "error: expected a command first: vehicle_sil_launch <command> [options]"),
            "options before command wrote:\n" + preCmd.standard_output + preCmd.standard_error);
    require(!fs::exists(dir / "Engine.pid") && !fs::exists(dir / "Brake.pid"), "nothing was started after a usage error");

    // A run that fails with a disabled participant: it stays not started, with no finding.
    const fs::path failing = scenario_dir(o,
                                          "vehicle_sil_simulation: 3\n"
                                          "# run-option --stop-at-ms 1000\n"
                                          "networks: []\n"
                                          "participants:\n"
                                          "  - name: Engine\n"
                                          "    command: [" + ecu(o) + "]\n"
                                          "  - name: Brake\n"
                                          "    command: [" + ecu(o) + "]\n"
                                          "    enabled: false\n",
                                          {{"Engine", "exit-at-ms 200 7"}, {"Brake", "pid"}});
    const Captured crashed = launch(o, {"run", "--json", "sim.yaml"}, failing);
    expect_code(crashed, 1, "run with a crashing ECU and a disabled one");
    require(contains(crashed.standard_output, "  \"result\": \"failed\",\n") &&
                contains(crashed.standard_output, "      \"name\": \"Brake\",\n      \"required\": true,\n      \"enabled\": "
                                                  "false,\n      \"manual\": false,\n      \"for_network\": null,\n      \"ended\": \"not_started\",\n      \"exit_code\": null,\n"
                                                  "      \"signal\": null,\n      \"left_processes\": false,\n") &&
                !contains(crashed.standard_output.substr(0, crashed.standard_output.find("  \"check\": {")),
                          "\"participant\": \"Brake\""),
            "the run's JSON with a crashing ECU and a disabled one:\n" + crashed.standard_output);
    require(!fs::exists(failing / "Brake.pid"), "Brake was not started");

    // --strict: leaving Dashboard out of the example gives a warning (one participant on
    // J1939_CAN), so nothing is started.
    const Captured strict = launch(o, {"run", "--strict", "simulation.yaml", "--stop-at-ms", "1000", "--disable", "Dashboard"}, o.example_dir);
    expect_code(strict, 1, "run --strict simulation.yaml --disable Dashboard");
    require(contains(strict.standard_output, "\nnothing was started: the check found warnings, and --strict fails on them") &&
                !contains(strict.standard_error, "[vehicle_sil_launch] registry"),
            "run --strict simulation.yaml --disable Dashboard wrote:\n" + strict.standard_output);
}

namespace {

/// Reads `path` as text (requires it to exist and be readable).
std::string read_file_text(const fs::path& path)
{
    std::ifstream in(path, std::ios::binary);
    require(in.good(), "could not open " + path.string());
    return std::string(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
}

/// Returns the timeline series block for `variable` (from `"variable": "<variable>"` to the next
/// `"variable":` or end of file).
std::string timeline_series(const std::string& tl, const std::string& variable)
{
    const std::string key = "\"variable\": \"" + variable + "\"";
    const std::size_t start = tl.find(key);
    require(start != std::string::npos, "missing timeline series " + variable + " in:\n" + tl);
    const std::size_t next = tl.find("\"variable\": \"", start + key.size());
    return next == std::string::npos ? tl.substr(start) : tl.substr(start, next - start);
}

std::string expected_step_points(int step_ms, int count, bool one_based_count)
{
    std::string out = "\"points\": [\n";
    for (int i = 0; i < count; ++i)
    {
        const int t = i * step_ms;
        const int v = one_based_count ? (i + 1) : t;
        out += "        [" + std::to_string(t) + ", " + std::to_string(v) + "]";
        if (i + 1 < count)
        {
            out += ",";
        }
        out += "\n";
    }
    out += "      ]";
    return out;
}

} // namespace

void autonomous_batch_start(const Options& o)
{
    const std::string twoSimYaml =
        "vehicle_sil_simulation: 3\n"
        "networks: []\n"
        "participants:\n"
        "  - name: A\n"
        "    command: [" + ecu(o) + "]\n"
        "  - name: B\n"
        "    command: [" + ecu(o) + "]\n";
    const auto wait_file_exists = [](const fs::path& path, std::chrono::seconds timeout) {
        const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(timeout);
        while (std::chrono::steady_clock::now() < deadline)
        {
            std::error_code ec;
            if (fs::exists(path, ec) && !ec)
            {
                return true;
            }
            std::this_thread::sleep_for(5ms);
        }
        return false;
    };

    // 1. A (5 ms) and B (10 ms) with deterministic delayed & reversed readiness order (no sleep):
    //    - Both bounded stop_at_ms=100 AND unbounded run_until 100 -> Pause -> Stop (including
    //      slow final step on B at 100 ms and full timeline inspection).
    //    - Both start at 0 ms, zero jump-ahead, 21 & 11 steps/samples across 0..100 ms inclusive,
    //      healthy children all exited with code 0 and zero OS stop requests.
    for (const bool reverse_order : {false, true})
    {
        const std::string first = reverse_order ? "B" : "A";
        const std::string second = reverse_order ? "A" : "B";
        const std::string gate = second + ".go";

        const fs::path dir = scenario_dir(
            o, twoSimYaml,
            {{"A", std::string("step-ms 5 sample-ms 5 step-variables pid mark-at-ms 100 A.at100") +
                       (first == "A" ? "" : " wait-file-before-connect " + gate)},
             {"B", std::string("step-ms 10 sample-ms 10 step-variables slow-at-ms 100 80 pid mark-at-ms 100 B.at100") +
                       (first == "B" ? "" : " wait-file-before-connect " + gate)}});
        write_file(dir / "req_unbounded.json",
                   R"({"vehicle_sil_run_request": 1, "start_paused": true, "samples": "every_step", )"
                   R"("record": ["A.first_step_ms", "A.last_step_ms", "A.step_count", )"
                   R"("B.first_step_ms", "B.last_step_ms", "B.step_count"]})");
        write_file(dir / "req_bounded.json",
                   R"({"vehicle_sil_run_request": 1, "stop_at_ms": 100, "samples": "every_step", )"
                   R"("record": ["A.first_step_ms", "A.last_step_ms", "A.step_count", )"
                   R"("B.first_step_ms", "B.last_step_ms", "B.step_count"]})");

        // (a) Unbounded serve + run_until 100 -> Pause -> Stop: 0..100 ms inclusive (21 & 11 points).
        {
            fs::remove(dir / gate);
            fs::remove(dir / "A.at100");
            fs::remove(dir / "B.at100");
            fs::remove(dir / "tl_unbounded.json");
            Live live(o, dir,
                      {"serve", "--once", "--stdin-commands", "--request", "req_unbounded.json", "--timeline",
                       "tl_unbounded.json", "sim.yaml"});
            // Wait until `first` has joined SIL Kit before allowing `second` to connect (deterministic order).
            live.wait_for({"\"event\":\"participant\"", "\"name\":\"" + first + "\"", "\"state\":\"joined\""});
            write_file(dir / gate, "go\n");

            live.wait_standing(0);
            live.write("{\"command\":\"run_until\",\"at_ms\":100,\"id\":1}\n");
            live.wait_standing(100);
            // Controller pause at 100 ms holds the gate before 100 ms completes while peer 100 ms
            // steps enter asynchronously over peer-to-peer NextSimTask links. Confirm both peers
            // have entered step 100 ms (mark-at-ms fires in on_step before B's 80 ms slow-at-ms
            // callback) before issuing Stop so Stop still races B's in-flight slow final step.
            require(wait_file_exists(dir / "A.at100", 30s) && wait_file_exists(dir / "B.at100", 30s),
                    "A and B entered step 100 ms while paused (" + first + " first)");
            live.write("{\"command\":\"stop\",\"id\":2}\n");
            const auto [status, lines] = live.finish();
            require(status && status->code == 0, "unbounded run_until 100 exit 0 (" + first + " first)");
            const std::string& result = lines.back();
            require(contains(result, "\"result\":\"stopped\"") && contains(result, "\"end\":\"stopped\"") &&
                        contains(result, "\"name\":\"A\"") && contains(result, "\"name\":\"B\"") &&
                        !contains(result, "\"state\":\"stop_requested\""),
                    "unbounded result:\n" + result);
            for (const std::string& l : lines)
            {
                require(!contains(l, "asking A to stop") && !contains(l, "asking B to stop"),
                        "no OS stop request on healthy autonomous child:\n" + l);
                if (contains(l, "\"event\":\"participant\"") && contains(l, "\"state\":\"started\""))
                {
                    require(contains(l, "\"--autonomous-batch-start\""),
                            "autonomous flag passed to child:\n" + l);
                }
            }
            const std::string tl = read_file_text(dir / "tl_unbounded.json");
            const std::string aFirst = timeline_series(tl, "A.first_step_ms");
            const std::string aLast = timeline_series(tl, "A.last_step_ms");
            const std::string aCount = timeline_series(tl, "A.step_count");
            const std::string bFirst = timeline_series(tl, "B.first_step_ms");
            const std::string bLast = timeline_series(tl, "B.last_step_ms");
            const std::string bCount = timeline_series(tl, "B.step_count");
            // Verify 21 points for A (0..100 ms every 5 ms) and 11 points for B (0..100 ms every 10 ms),
            // including B's slow 100 ms final step, and first_step_ms == 0 for both.
            require(contains(aFirst, "\"samples\": 21,\n      \"first_ms\": 0,\n      \"last_ms\": 100,") &&
                        contains(aFirst, "\"points\": [\n        [0, 0]\n      ]"),
                    "A.first_step_ms series:\n" + aFirst);
            require(contains(bFirst, "\"samples\": 11,\n      \"first_ms\": 0,\n      \"last_ms\": 100,") &&
                        contains(bFirst, "\"points\": [\n        [0, 0]\n      ]"),
                    "B.first_step_ms series:\n" + bFirst);
            require(contains(aLast, expected_step_points(5, 21, false)) &&
                        contains(aCount, expected_step_points(5, 21, true)),
                    "A 0..100 ms full 21-point series:\n" + aLast + "\n" + aCount);
            require(contains(bLast, expected_step_points(10, 11, false)) &&
                        contains(bCount, expected_step_points(10, 11, true)),
                    "B 0..100 ms full 11-point series:\n" + bLast + "\n" + bCount);
            require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "children reaped cleanly");
        }

        // (b) Bounded stop_at_ms=100 (2-A + T + 1 ns stop-sync): same autonomous mode, passed,
        //     children exited 0 without OS stop, first step 0 ms for both, full inclusive 0..100 ms
        //     series (21 steps for A, 11 steps for B including B's slow 80 ms final step at 100 ms).
        {
            fs::remove(dir / gate);
            fs::remove(dir / "A.at100");
            fs::remove(dir / "B.at100");
            fs::remove(dir / "tl_bounded.json");
            Live live(o, dir,
                      {"serve", "--once", "--request", "req_bounded.json", "--timeline", "tl_bounded.json", "sim.yaml"});
            live.wait_for({"\"event\":\"participant\"", "\"name\":\"" + first + "\"", "\"state\":\"joined\""});
            write_file(dir / gate, "go\n");
            const auto [status, lines] = live.finish();
            require(status && status->code == 0, "bounded stop_at_ms=100 exit 0 (" + first + " first)");
            require(fs::exists(dir / "A.at100") && fs::exists(dir / "B.at100"),
                    "bounded stop_at_ms=100 waited for A and B step 100 ms (" + first + " first)");
            const std::string& result = lines.back();
            require(contains(result, "\"result\":\"passed\"") && contains(result, "\"end\":\"completed\"") &&
                        contains(result, "\"simulation\":\"reached_stop_at\"") &&
                        contains(result, "\"sim_ms\":100"),
                    "bounded result:\n" + result);
            for (const std::string& l : lines)
            {
                require(!contains(l, "asking A to stop") && !contains(l, "asking B to stop"),
                        "no OS stop on normal stop_at_ms:\n" + l);
            }
            const std::string tl = read_file_text(dir / "tl_bounded.json");
            const std::string aFirst = timeline_series(tl, "A.first_step_ms");
            const std::string aLast = timeline_series(tl, "A.last_step_ms");
            const std::string aCount = timeline_series(tl, "A.step_count");
            const std::string bFirst = timeline_series(tl, "B.first_step_ms");
            const std::string bLast = timeline_series(tl, "B.last_step_ms");
            const std::string bCount = timeline_series(tl, "B.step_count");
            require(contains(aFirst, "\"samples\": 21,\n      \"first_ms\": 0,\n      \"last_ms\": 100,") &&
                        contains(aFirst, "\"points\": [\n        [0, 0]\n      ]"),
                    "bounded A.first_step_ms 21 samples 0..100 ms:\n" + aFirst);
            require(contains(bFirst, "\"samples\": 11,\n      \"first_ms\": 0,\n      \"last_ms\": 100,") &&
                        contains(bFirst, "\"points\": [\n        [0, 0]\n      ]"),
                    "bounded B.first_step_ms 11 samples 0..100 ms:\n" + bFirst);
            require(contains(aLast, expected_step_points(5, 21, false)) &&
                        contains(aCount, expected_step_points(5, 21, true)),
                    "bounded A 0..100 ms full 21-point series:\n" + aLast + "\n" + aCount);
            require(contains(bLast, expected_step_points(10, 11, false)) &&
                        contains(bCount, expected_step_points(10, 11, true)),
                    "bounded B 0..100 ms full 11-point series (including slow 100 ms step):\n" + bLast + "\n" + bCount);
            require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "children reaped cleanly");
        }
    }

    // 1b. Non-multiple ECU stop_at_ms=95 (A 5 ms: 0..95 = 20 steps, B 10 ms: 0..90 = 10 steps),
    //     T == d (0 -> 1 ms with 1 ms ECUs: 2 steps each), and no-recording bounded run.
    {
        const fs::path dir = scenario_dir(
            o, twoSimYaml,
            {{"A", "step-ms 5 sample-ms 5 step-variables pid"},
             {"B", "step-ms 10 sample-ms 10 step-variables pid"}});
        write_file(dir / "req_95.json",
                   R"({"vehicle_sil_run_request": 1, "stop_at_ms": 95, "samples": "every_step", )"
                   R"("record": ["A.last_step_ms", "A.step_count", "B.last_step_ms", "B.step_count"]})");
        const Captured res95 =
            launch(o, {"run", "--request", "req_95.json", "--timeline", "tl_95.json", "--json", "sim.yaml"}, dir);
        expect_code(res95, 0, "stop_at_ms=95 passes");
        require(contains(res95.standard_output, "\"result\": \"passed\"") &&
                    contains(res95.standard_output, "\"simulation\": \"reached_stop_at\"") &&
                    contains(res95.standard_output, "\"sim_ms\": 95"),
                "stop_at_ms=95 result:\n" + res95.standard_output);
        const std::string tl95 = read_file_text(dir / "tl_95.json");
        const std::string a95Last = timeline_series(tl95, "A.last_step_ms");
        const std::string a95Count = timeline_series(tl95, "A.step_count");
        const std::string b95Last = timeline_series(tl95, "B.last_step_ms");
        const std::string b95Count = timeline_series(tl95, "B.step_count");
        require(contains(a95Count, "\"samples\": 20,\n      \"first_ms\": 0,\n      \"last_ms\": 95,") &&
                    contains(a95Last, expected_step_points(5, 20, false)) &&
                    contains(a95Count, expected_step_points(5, 20, true)),
                "stop_at_ms=95 A 0..95 (20 steps):\n" + a95Last + "\n" + a95Count);
        require(contains(b95Count, "\"samples\": 10,\n      \"first_ms\": 0,\n      \"last_ms\": 90,") &&
                    contains(b95Last, expected_step_points(10, 10, false)) &&
                    contains(b95Count, expected_step_points(10, 10, true)),
                "stop_at_ms=95 B 0..90 (10 steps):\n" + b95Last + "\n" + b95Count);
        require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "stop_at_ms=95 children reaped");

        // No-recording bounded run (no --timeline, no record, no samples).
        const Captured noRec = launch(o, {"run", "--stop-at-ms", "50", "--json", "sim.yaml"}, dir);
        expect_code(noRec, 0, "no-recording bounded stop_at_ms=50 passes");
        require(contains(noRec.standard_output, "\"result\": \"passed\"") &&
                    contains(noRec.standard_output, "\"simulation\": \"reached_stop_at\"") &&
                    contains(noRec.standard_output, "\"sim_ms\": 50") &&
                    contains(noRec.standard_output, "\"timeline\": null"),
                "no-recording result:\n" + noRec.standard_output);
        require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "no-recording children reaped");
    }
    {
        // 0 -> 1 ms (T == d with 1 ms ECUs): 2 steps each (0 ms and 1 ms).
        const fs::path dir = scenario_dir(
            o, twoSimYaml,
            {{"A", "step-ms 1 sample-ms 1 step-variables pid"},
             {"B", "step-ms 1 sample-ms 1 step-variables pid"}});
        write_file(dir / "req_1.json",
                   R"({"vehicle_sil_run_request": 1, "stop_at_ms": 1, "samples": "every_step", )"
                   R"("record": ["A.step_count", "B.step_count"]})");
        const Captured res1 =
            launch(o, {"run", "--request", "req_1.json", "--timeline", "tl_1.json", "--json", "sim.yaml"}, dir);
        expect_code(res1, 0, "stop_at_ms=1 (T == d) passes");
        require(contains(res1.standard_output, "\"result\": \"passed\"") &&
                    contains(res1.standard_output, "\"simulation\": \"reached_stop_at\"") &&
                    contains(res1.standard_output, "\"sim_ms\": 1"),
                "stop_at_ms=1 result:\n" + res1.standard_output);
        const std::string tl1 = read_file_text(dir / "tl_1.json");
        const std::string a1Count = timeline_series(tl1, "A.step_count");
        const std::string b1Count = timeline_series(tl1, "B.step_count");
        require(contains(a1Count, "\"samples\": 2,\n      \"first_ms\": 0,\n      \"last_ms\": 1,") &&
                    contains(a1Count, expected_step_points(1, 2, true)) &&
                    contains(b1Count, "\"samples\": 2,\n      \"first_ms\": 0,\n      \"last_ms\": 1,") &&
                    contains(b1Count, expected_step_points(1, 2, true)),
                "stop_at_ms=1 A & B execute 0 ms and 1 ms:\n" + tl1);
        require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "stop_at_ms=1 children reaped");
    }

    // 2. Sequential multi-run `serve` series on one `serve` process (with `--control 127.0.0.1:0`
    //    when built with the control server):
    //    Run 1: A in CommunicationReady, B unconnected -> Stop cancels mid-prep (0 steps, cleanly reaped).
    //    Run 2 (control-server builds): Pre-start hold (--control --start-paused) -> Stop ends before
    //           step 0 (not_started, 0 steps, 0 samples, cleanly reaped; contrasted with paused-after-0ms Stop below).
    //    Run 3: Normal bounded Run succeeds (passed, both exited 0).
    {
        const fs::path dir = scenario_dir(
            o, twoSimYaml,
            {{"A", "step-ms 5 sample-ms 5 step-variables pid"},
             {"B", "step-ms 10 sample-ms 10 step-variables pid wait-file-before-connect B.series_go"}});
        const bool hasControlServer =
            contains(launch(o, {"version", "--json"}, dir).standard_output, "\"control-server\"");
        write_file(dir / "r_prep.json", R"({"vehicle_sil_run_request": 1})");
        write_file(dir / "r_hold.json",
                   R"({"vehicle_sil_run_request": 1, "start_paused": true, "samples": "every_step", )"
                   R"("record": ["A.step_count", "B.step_count"]})");
        write_file(dir / "r_norm.json", R"({"vehicle_sil_run_request": 1, "stop_at_ms": 50})");

        std::vector<std::string> serveArgs = {"serve"};
        if (hasControlServer)
        {
            serveArgs.emplace_back("--control");
            serveArgs.emplace_back("127.0.0.1:0");
        }
        serveArgs.emplace_back("sim.yaml");
        Live live(Live::Raw{}, o, dir, serveArgs);
        live.wait_for({"\"event\":\"hello\""});

        // Run 1: Mid-prep cancel (A joined, B still blocked before connect).
        fs::remove(dir / "B.series_go");
        fs::remove(dir / "A.pid");
        fs::remove(dir / "B.pid");
        live.write("{\"command\":\"run\",\"id\":1,\"request\":\"r_prep.json\"}\n");
        const std::string run1Start = live.wait_for({"\"event\":\"run_start\"", "\"id\":1"});
        const std::string run1Id = value_of(run1Start, "run");
        require(!run1Id.empty(), "Run 1 id present:\n" + run1Start);
        live.wait_for({"\"event\":\"participant\"", "\"run\":\"" + run1Id + "\"", "\"name\":\"A\"",
                       "\"state\":\"joined\""});
        live.write("{\"command\":\"stop\",\"id\":2,\"run\":\"" + run1Id + "\"}\n");
        const std::string res1 = live.wait_for({"\"event\":\"result\"", "\"run\":\"" + run1Id + "\""});
        require(contains(res1, "\"result\":\"stopped\"") && contains(res1, "\"simulation\":\"not_started\""),
                "Run 1 cancelled before start:\n" + res1);
        require(!fs::exists(dir / "A.pid") && !fs::exists(dir / "B.pid"), "Run 1 executed 0 steps");

        write_file(dir / "B.series_go", "go\n");
        if (hasControlServer)
        {
            // Run 2: Pre-start hold (--control --start-paused) -> Stop ends before step 0 (0 steps, 0 samples).
            live.write("{\"command\":\"run\",\"id\":3,\"request\":\"r_hold.json\",\"timeline\":\"tl_hold.json\"}\n");
            const std::string run2Start = live.wait_for({"\"event\":\"run_start\"", "\"id\":3"});
            const std::string run2Id = value_of(run2Start, "run");
            require(!run2Id.empty(), "Run 2 id present:\n" + run2Start);
            const auto parse_pid = [](const std::string& event) {
                const auto at = event.find("\"pid\":");
                require(at != std::string::npos, "no pid in " + event);
                return std::stol(event.substr(at + 6));
            };
            const long pidA = parse_pid(live.wait_for(
                {"\"event\":\"participant\"", "\"run\":\"" + run2Id + "\"", "\"name\":\"A\"", "\"state\":\"started\""}));
            const long pidB = parse_pid(live.wait_for(
                {"\"event\":\"participant\"", "\"run\":\"" + run2Id + "\"", "\"name\":\"B\"", "\"state\":\"started\""}));
            live.wait_for({"\"run\":\"" + run2Id + "\"", "standing still before the first step"});
            require(!fs::exists(dir / "A.pid") && !fs::exists(dir / "B.pid"), "0 steps while held before start");
            live.write("{\"command\":\"stop\",\"id\":4,\"run\":\"" + run2Id + "\"}\n");
            const std::string res2 = live.wait_for({"\"event\":\"result\"", "\"run\":\"" + run2Id + "\""});
            require(contains(res2, "\"result\":\"stopped\"") && contains(res2, "\"simulation\":\"not_started\""),
                    "Run 2 stopped cleanly from pre-start hold before step 0:\n" + res2);
            require(!fs::exists(dir / "A.pid") && !fs::exists(dir / "B.pid"), "Run 2 executed 0 steps for A and B");
            const std::string tlHold = read_file_text(dir / "tl_hold.json");
            require(contains(tlHold, "\"recorded_to_ms\": null,") &&
                        contains(tlHold, "\"steps\": [],") &&
                        contains(tlHold, "\"series\": [],"),
                    "Pre-start hold Stop records 0 steps and 0 series:\n" + tlHold);
            require(wait_gone(pidA, 30s) && wait_gone(pidB, 30s) && all_gone(dir, {"A.pid", "B.pid"}, 30s),
                    "Run 2 children reaped");
        }

        // Run 3: Normal Run passes on the same serve process.
        live.write("{\"command\":\"run\",\"id\":5,\"request\":\"r_norm.json\"}\n");
        const std::string run3Start = live.wait_for({"\"event\":\"run_start\"", "\"id\":5"});
        const std::string run3Id = value_of(run3Start, "run");
        require(!run3Id.empty(), "Run 3 id present:\n" + run3Start);
        const std::string res3 = live.wait_for({"\"event\":\"result\"", "\"run\":\"" + run3Id + "\""});
        require(contains(res3, "\"result\":\"passed\"") && contains(res3, "\"simulation\":\"reached_stop_at\""),
                "Run 3 passed after mid-prep cancel and pre-start hold Stop:\n" + res3);
        require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "Run 3 children reaped");

        live.process().close_input();
        const auto [status, allLines] = live.finish_unchecked();
        require(status && status->code == 0, "multi-run serve exited 0");
        static_cast<void>(allLines);
    }

    // Contrast: Paused AFTER step 0 (run_until 0) -> Stop executes 0 extra steps (still step_count == 1).
    {
        const fs::path dir = scenario_dir(
            o, twoSimYaml,
            {{"A", "step-ms 5 sample-ms 5 step-variables pid"},
             {"B", "step-ms 10 sample-ms 10 step-variables pid"}});
        write_file(dir / "req.json",
                   R"({"vehicle_sil_run_request": 1, "start_paused": true, "samples": "every_step", )"
                   R"("record": ["A.step_count", "B.step_count"]})");
        Live live(o, dir,
                  {"serve", "--once", "--stdin-commands", "--request", "req.json", "--timeline", "tl_p0.json",
                   "sim.yaml"});
        live.wait_standing(0);
        live.write("{\"command\":\"stop\",\"id\":1}\n");
        const auto [status, lines] = live.finish();
        require(status && status->code == 0, "paused-at-0 Stop exited 0");
        const std::string tl = read_file_text(dir / "tl_p0.json");
        const std::string p0A = timeline_series(tl, "A.step_count");
        const std::string p0B = timeline_series(tl, "B.step_count");
        require(contains(p0A, "\"samples\": 1,\n      \"first_ms\": 0,\n      \"last_ms\": 0,") &&
                    contains(p0A, "[0, 1]") &&
                    contains(p0B, "\"samples\": 1,\n      \"first_ms\": 0,\n      \"last_ms\": 0,") &&
                    contains(p0B, "[0, 1]"),
                "paused-at-0 Stop executes 0 extra steps:\n" + tl);
        require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "children reaped");
    }

    // 4. Defect 1 regression: normal stop_at_ms auto-end while watch.failed() is blocked on output
    //    between reading controller state and look_at_children(false) must still pass (never
    //    misclassify a healthy child exiting 0 as participant-failed / aborted).
    {
        const fs::path dir = scenario_dir(
            o, twoSimYaml,
            {{"A", "step-ms 10 pid chatter 100"},
             {"B", "step-ms 10 pid slow-at-ms 60 200"}});
        for (int round = 0; round < 3; ++round)
        {
            fs::remove(dir / "A.pid");
            fs::remove(dir / "B.pid");
            std::mutex mutex;
            std::condition_variable changed;
            bool running = false;
#ifdef __linux__
            bool releaseStderr = false;
#endif
            std::string jsonOut;
            std::string err;
            vehicle_sil::process::ProcessOptions options;
            options.working_directory = dir;
            options.on_line = [&](vehicle_sil::process::Stream stream, std::string_view line) {
                std::unique_lock lock(mutex);
                if (stream == vehicle_sil::process::Stream::Output)
                {
                    jsonOut += std::string(line) + "\n";
                    return;
                }
                err += std::string(line) + "\n";
                if (!running && contains(err, "[vehicle_sil_launch] simulation running\n"))
                {
                    running = true;
                    changed.notify_all();
#ifdef __linux__
                    // Hold stderr reading so A's chatter fills the stderr pipe and blocks
                    // watch.failed() between reading controller state and look_at_children(false)
                    // while stop_at_ms=100 completes and both healthy children exit 0.
                    changed.wait(lock, [&] { return releaseStderr; });
#endif
                }
            };
            vehicle_sil::process::Process launcher(
                o.launch, fixture_run_arguments(dir, {"run", "--json", "--stop-at-ms", "100", "sim.yaml"}),
                std::move(options));
#ifdef __linux__
            // Declared after `launcher` so unwinding on any throw releases `on_line` before
            // `~Process()` joins the stderr reader thread (preventing a teardown deadlock).
            struct ReleaseStderrGuard
            {
                std::mutex& mutex;
                std::condition_variable& changed;
                bool& release;
                ~ReleaseStderrGuard()
                {
                    {
                        const std::lock_guard lock(mutex);
                        release = true;
                    }
                    changed.notify_all();
                }
            } const release_stderr_guard{mutex, changed, releaseStderr};
#endif
            {
                const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(120s);
                bool started = false;
                bool exited = false;
                {
                    std::unique_lock lock(mutex);
                    while (!running && !exited && std::chrono::steady_clock::now() < deadline)
                    {
                        static_cast<void>(changed.wait_for(lock, 100ms, [&] { return running; }));
                        if (!running)
                        {
                            exited = launcher.poll().has_value();
                        }
                    }
                    started = running;
                    if (!started && !exited)
                    {
                        exited = launcher.poll().has_value();
                    }
                }
                if (!started)
                {
#ifdef __linux__
                    {
                        const std::lock_guard lock(mutex);
                        releaseStderr = true;
                    }
                    changed.notify_all();
#endif
                    if (!exited)
                    {
                        launcher.kill_tree();
                    }
                    launcher.finish_output(scaled_timeout(10s));
                    const std::lock_guard lock(mutex);
                    require(exited && running, "simulation did not reach running:\n" + err);
                }
            }
#ifdef __linux__
            const auto exited_or_zombie = [](long pid) {
                std::ifstream stat("/proc/" + std::to_string(pid) + "/stat");
                if (!stat)
                {
                    return true;
                }
                std::string text;
                std::getline(stat, text);
                const std::size_t rparen = text.rfind(')');
                if (rparen == std::string::npos || rparen + 2 >= text.size())
                {
                    return false;
                }
                return text[rparen + 2] == 'Z';
            };
            const long aPid = read_pid((dir / "A.pid").string(), 30s);
            const long bPid = read_pid((dir / "B.pid").string(), 30s);
            const auto waitDeadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
            while (std::chrono::steady_clock::now() < waitDeadline &&
                   !(exited_or_zombie(aPid) && exited_or_zombie(bPid)))
            {
                std::this_thread::sleep_for(10ms);
            }
            {
                const std::lock_guard lock(mutex);
                releaseStderr = true;
            }
            changed.notify_all();
#endif
            const auto status = launcher.wait_for(scaled_timeout(120s));
            launcher.finish_output(scaled_timeout(10s));
            require(status.has_value() && status->code == 0,
                    "normal auto-end under stderr backpressure must exit 0 (round " + std::to_string(round) +
                        "):\n" + jsonOut);
            const std::lock_guard lock(mutex);
            require(contains(jsonOut, "\"result\": \"passed\"") &&
                        contains(jsonOut, "\"simulation\": \"reached_stop_at\"") &&
                        !contains(jsonOut, "\"code\": \"participant-failed\""),
                    "normal auto-end under stderr backpressure result (round " + std::to_string(round) +
                        "):\n" + jsonOut);
            require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "children reaped cleanly");
        }
    }

    // 5. Real `serve` interactive operations with T + 1 ns stop-sync (deterministic entry-marker sync,
    //    no fixed sleep as pass/fail condition):
    //    (a) 0 ms Pause -> already-accepted dynamic scenario completes before T -> run_until 45 ->
    //        step 5 ms (45 -> 50) -> while B holds inside step T = 50 ms, Pause AND new dynamic
    //        run_scenario are refused with not-running and unchanged time_epoch -> release B ->
    //        passes with reached_stop_at and final 50 ms samples.
    //    (b) 0 ms Pause -> Resume -> while B holds inside step T = 50 ms, manual Stop is accepted
    //        -> release B -> ends as stopped/interrupted (not reached_stop_at), natural exit 0.
    //    (c) 0 ms Pause -> run_until 50 directly to stop_at_ms=50 -> passes with reached_stop_at.
    {
        const fs::path dir = scenario_dir(
            o, twoSimYaml,
            {{"A", "step-ms 5 sample-ms 5 scenario-variables step-variables pid"},
             {"B", "step-ms 10 sample-ms 10 step-variables pid gate-at-ms 50 B.at50 B.go50"}});
        write_file(dir / "req_serve50.json",
                   R"({"vehicle_sil_run_request": 1, "stop_at_ms": 50, "start_paused": true, )"
                   R"("allow_scenarios": true, "samples": "every_step", )"
                   R"("record": ["A.step_count", "B.step_count"]})");

        // (a) 0 Pause -> pre-T dynamic scenario completes -> run_until 45 -> 45->50 Step ->
        //     Pause & new run_scenario rejected (not-running, epoch unchanged) during T -> pass.
        {
            fs::remove(dir / "A.pid");
            fs::remove(dir / "B.pid");
            fs::remove(dir / "B.at50");
            fs::remove(dir / "B.go50");
            fs::remove(dir / "tl_serve50.json");
            Live live(o, dir,
                      {"serve", "--once", "--stdin-commands", "--request", "req_serve50.json", "--timeline",
                       "tl_serve50.json", "sim.yaml"});
            live.wait_standing(0);

            live.write("{\"command\":\"run_scenario\",\"id\":1,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                       "  - set: { A.level: 25 }\\n  - expect: { A.level: 25 }\\n\"}\n");
            const std::string c1 = live.wait_for({"\"event\":\"command\"", "\"id\":1"});
            require(contains(c1, "\"accepted\":true"), "pre-T dynamic scenario accepted:\n" + c1);

            live.write("{\"command\":\"run_until\",\"at_ms\":45,\"id\":2}\n");
            const std::string c2 = live.wait_for({"\"event\":\"command\"", "\"id\":2"});
            require(contains(c2, "\"accepted\":true"), "run_until 45 accepted:\n" + c2);
            const std::string s1 = live.wait_for({"\"event\":\"scenario_result\"", "\"scenario_id\":1"});
            require(contains(s1, "\"status\":\"passed\""), "pre-T dynamic scenario passed:\n" + s1);
            live.wait_standing(45);

            live.write("{\"command\":\"step\",\"ms\":5,\"id\":3}\n");
            const std::string c3 = live.wait_for({"\"event\":\"command\"", "\"id\":3"});
            require(contains(c3, "\"accepted\":true"), "step 45->50 accepted:\n" + c3);
            const auto event_int = [](const std::string& line, const std::string& key) -> std::int64_t {
                const std::string needle = "\"" + key + "\":";
                const std::size_t pos = line.find(needle);
                require(pos != std::string::npos, "missing " + key + " in:\n" + line);
                return std::stoll(line.substr(pos + needle.size()));
            };
            const std::int64_t epochBeforeT = event_int(c3, "time_epoch");
            require(wait_file_exists(dir / "B.at50", 30s), "B entered step 50 ms");
            // Wait until SimulationController has also entered step T = 50 ms (now_ns_ == 50 ms)
            // and serve published the resulting cutoff state before sending commands.
            static_cast<void>(live.wait_for_after(
                {"\"event\":\"command\"", "\"id\":3"},
                {"\"event\":\"state\"", "\"phase\":\"running\"", "\"pause\":{\"ok\":false,\"reason\":\"not-running\""}));

            // While step T = 50 ms is executing (before F = 50 ms + 1 ns):
            live.write("{\"command\":\"pause\",\"id\":4}\n");
            const std::string c4 = live.wait_for({"\"event\":\"command\"", "\"id\":4"});
            require(contains(c4, "\"accepted\":false") && contains(c4, "\"reason\":\"not-running\"") &&
                        event_int(c4, "time_epoch") == epochBeforeT,
                    "pause during T must be refused with not-running and unchanged epoch:\n" + c4);

            live.write("{\"command\":\"run_scenario\",\"id\":5,\"yaml\":\"vehicle_sil_scenario: 2\\nsteps:\\n"
                       "  - expect: { A.level: 25 }\\n\"}\n");
            const std::string c5 = live.wait_for({"\"event\":\"command\"", "\"id\":5"});
            require(contains(c5, "\"accepted\":false") && contains(c5, "\"reason\":\"not-running\"") &&
                        event_int(c5, "time_epoch") == epochBeforeT,
                    "new dynamic scenario during T must be refused with not-running and unchanged epoch:\n" + c5);

            write_file(dir / "B.go50", "go\n");
            const auto [status, lines] = live.finish();
            require(status && status->code == 0, "serve 45->50 step run exited 0");
            const std::string& result = lines.back();
            require(contains(result, "\"result\":\"passed\"") && contains(result, "\"simulation\":\"reached_stop_at\"") &&
                        contains(result, "\"sim_ms\":50") && contains(result, "\"scenarios\":[{\"scenario_id\":1,"),
                    "serve 45->50 result:\n" + result);
            const std::string tl = read_file_text(dir / "tl_serve50.json");
            const std::string aCount = timeline_series(tl, "A.step_count");
            const std::string bCount = timeline_series(tl, "B.step_count");
            require(contains(aCount, "\"samples\": 11,\n      \"first_ms\": 0,\n      \"last_ms\": 50,") &&
                        contains(bCount, "\"samples\": 6,\n      \"first_ms\": 0,\n      \"last_ms\": 50,"),
                    "serve 45->50 final 50 ms samples recorded:\n" + tl);
            require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "serve 45->50 children reaped");
        }

        // (b) 0 Pause -> Resume -> manual Stop while T = 50 ms is executing -> accepted & interrupted.
        {
            fs::remove(dir / "A.pid");
            fs::remove(dir / "B.pid");
            fs::remove(dir / "B.at50");
            fs::remove(dir / "B.go50");
            Live live(o, dir, {"serve", "--once", "--stdin-commands", "--request", "req_serve50.json", "sim.yaml"});
            live.wait_standing(0);
            live.write("{\"command\":\"resume\",\"id\":1}\n");
            const std::string c1 = live.wait_for({"\"event\":\"command\"", "\"id\":1"});
            require(contains(c1, "\"accepted\":true"), "resume accepted:\n" + c1);
            require(wait_file_exists(dir / "B.at50", 30s), "B entered step 50 ms (manual stop case)");
            static_cast<void>(live.wait_for_after(
                {"\"event\":\"command\"", "\"id\":1"},
                {"\"event\":\"state\"", "\"phase\":\"running\"", "\"pause\":{\"ok\":false,\"reason\":\"not-running\""}));

            live.write("{\"command\":\"stop\",\"id\":2}\n");
            const std::string c2 = live.wait_for({"\"event\":\"command\"", "\"id\":2"});
            require(contains(c2, "\"accepted\":true"), "manual stop during T must be accepted:\n" + c2);
            write_file(dir / "B.go50", "go\n");

            const auto [status, lines] = live.finish();
            require(status && status->code == 0, "manual stop during T exited 0");
            const std::string& result = lines.back();
            require(contains(result, "\"result\":\"stopped\"") && contains(result, "\"simulation\":\"interrupted\"") &&
                        !contains(result, "participant-failed"),
                    "manual stop during T result:\n" + result);
            require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "manual stop during T children reaped");
        }

        // (c) 0 Pause -> run_until 50 directly to stop_at_ms=50 -> passes as reached_stop_at.
        {
            fs::remove(dir / "A.pid");
            fs::remove(dir / "B.pid");
            fs::remove(dir / "B.at50");
            write_file(dir / "B.go50", "go\n");
            Live live(o, dir, {"serve", "--once", "--stdin-commands", "--request", "req_serve50.json", "sim.yaml"});
            live.wait_standing(0);
            live.write("{\"command\":\"run_until\",\"at_ms\":50,\"id\":1}\n");
            const std::string c1 = live.wait_for({"\"event\":\"command\"", "\"id\":1"});
            require(contains(c1, "\"accepted\":true"), "run_until 50 accepted:\n" + c1);
            const auto [status, lines] = live.finish();
            require(status && status->code == 0, "run_until 50 exited 0");
            const std::string& result = lines.back();
            require(contains(result, "\"result\":\"passed\"") && contains(result, "\"simulation\":\"reached_stop_at\"") &&
                        contains(result, "\"sim_ms\":50"),
                    "run_until 50 result:\n" + result);
            require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "run_until 50 children reaped");
        }
    }
}

void autonomous_batch_failures(const Options& o)
{
    const std::string twoSimYaml =
        "vehicle_sil_simulation: 3\n"
        "networks: []\n"
        "participants:\n"
        "  - name: A\n"
        "    command: [" + ecu(o) + "]\n"
        "  - name: B\n"
        "    command: [" + ecu(o) + "]\n";

    // 1. Pre-start required B exit 0 (after connecting to registry, before StartLifecycle): fails with ended-before-start.
    {
        const fs::path dir = scenario_dir(
            o, twoSimYaml,
            {{"A", "step-ms 5 pid"},
             {"B", "step-ms 10 exit-before-start 0"}});
        const Captured res = launch(o, {"run", "--json", "sim.yaml"}, dir);
        expect_code(res, 1, "pre-start exit 0 fails");
        require(contains(res.standard_output, "\"result\": \"failed\"") &&
                    contains(res.standard_output, "\"code\": \"ended-before-start\"") &&
                    contains(res.standard_output, "\"participant\": \"B\""),
                "pre-start exit 0 finding:\n" + res.standard_output);
    }

    // 2. Paused after start: unexpected B _exit(0), exit(42), and voluntary clean Shutdown (clean-stop-on-file).
    //    Also paired against clean normal Stop (passing as stopped).
    for (const std::string mode : {"abrupt0", "abrupt42", "voluntary_shutdown", "clean_stop"})
    {
        const std::string bBeh =
            mode == "abrupt0"              ? "step-ms 10 pid exit-on-file B.trigger 0"
            : mode == "abrupt42"           ? "step-ms 10 pid exit-on-file B.trigger 42"
            : mode == "voluntary_shutdown" ? "step-ms 10 pid clean-stop-on-file B.trigger"
                                           : "step-ms 10 pid";
        const fs::path dir = scenario_dir(o, twoSimYaml, {{"A", "step-ms 5 pid"}, {"B", bBeh}});
        fs::remove(dir / "A.pid");
        fs::remove(dir / "B.pid");
        fs::remove(dir / "B.trigger");
        Live live(o, dir, {"serve", "--once", "--stdin-commands", "--start-paused", "sim.yaml"});
        live.wait_standing(0);
        if (mode == "clean_stop")
        {
            live.write("{\"command\":\"stop\",\"id\":1}\n");
            const auto [status, lines] = live.finish();
            require(status && status->code == 0, "clean Stop control case exits 0");
            require(contains(lines.back(), "\"result\":\"stopped\"") &&
                        !contains(lines.back(), "participant-failed") &&
                        !contains(lines.back(), "exit-code"),
                    "clean Stop control result:\n" + lines.back());
        }
        else
        {
            write_file(dir / "B.trigger", "go\n");
            const auto [status, lines] = live.finish();
            require(status && status->code == 1, "paused unexpected departure fails (" + mode + ")");
            const std::string& result = lines.back();
            require(contains(result, "\"result\":\"failed\"") && contains(result, "\"participant\":\"B\"") &&
                        contains(result, "\"code\":\"participant-failed\""),
                    "paused unexpected departure result (" + mode + "):\n" + result);
            if (mode == "abrupt0")
            {
                require(contains(result, "\"exit_code\":0"), "abrupt0 preserves exit code 0:\n" + result);
            }
            else if (mode == "abrupt42")
            {
                require(contains(result, "\"exit_code\":42"), "abrupt42 preserves exit code 42:\n" + result);
            }
        }
        require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "children reaped (" + mode + ")");
    }

    // 3. Stop-boundary races: BOTH sudden _exit(0) AND voluntary clean Shutdown injected right before explicit Stop.
    //    Wait for B's process to exit BEFORE sending Stop (deterministic proof departure preceded Stop!).
    for (const std::string mode : {"sudden_zero_before_stop", "voluntary_before_stop"})
    {
        const std::string bBeh = mode == "sudden_zero_before_stop"
                                     ? "step-ms 10 pid exit-on-file B.trigger 0"
                                     : "step-ms 10 pid clean-stop-on-file B.trigger";
        const fs::path dir = scenario_dir(o, twoSimYaml, {{"A", "step-ms 5 pid"}, {"B", bBeh}});
        fs::remove(dir / "A.pid");
        fs::remove(dir / "B.pid");
        fs::remove(dir / "B.trigger");
        Live live(o, dir, {"serve", "--once", "--stdin-commands", "--start-paused", "sim.yaml"});
        live.wait_standing(0);
        const long bPid = read_pid((dir / "B.pid").string(), 30s);
        write_file(dir / "B.trigger", "go\n");
        require(wait_gone(bPid, 30s), "B process exited before Stop (" + mode + ")");
        // RunWatch wakes immediately on required-ECU departure, so serve --once may already have
        // aborted and closed stdin before Stop is written; either way the run must fail naming B.
        static_cast<void>(live.try_write("{\"command\":\"stop\",\"id\":1}\n"));
        const auto [status, lines] = live.finish();
        require(status && status->code == 1, "departure before Stop cannot pass (" + mode + ")");
        const std::string& result = lines.back();
        require(contains(result, "\"result\":\"failed\"") && contains(result, "\"participant\":\"B\"") &&
                    (contains(result, "\"code\":\"participant-failed\"") || contains(result, "\"code\":\"exit-code\"")),
                "departure before Stop names B and fails (" + mode + "):\n" + result);
        require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "children reaped (" + mode + ")");
    }

    // 4. Stop-at-ms boundary: preserve 40 ms mid-run departure AND prove ALL THREE faults at EXACT
    //    stop_at_ms=50 (sudden _exit(0), voluntary request_stop(), and exception) actually fire
    //    (via mark-at-ms evidence) and fail naming B, distinguishing aborted vs reached_stop_at
    //    by actual abort presence without weakening expectations.
    for (const std::string mode :
         {"voluntary_at_40", "sudden_zero_at_50", "voluntary_at_50", "throw_at_50"})
    {
        const std::string bBeh =
            mode == "voluntary_at_40"     ? "step-ms 10 pid mark-at-ms 40 B.fired clean-stop-at-ms 40"
            : mode == "sudden_zero_at_50" ? "step-ms 10 pid mark-at-ms 50 B.fired exit-at-ms 50 0"
            : mode == "voluntary_at_50"   ? "step-ms 10 pid mark-at-ms 50 B.fired clean-stop-at-ms 50"
                                          : "step-ms 10 pid mark-at-ms 50 B.fired throw-at-ms 50";
        const fs::path dir = scenario_dir(
            o,
            "vehicle_sil_simulation: 3\n"
            "# run-option --stop-at-ms 50\n"
            "networks: []\n"
            "participants:\n"
            "  - name: A\n"
            "    command: [" + ecu(o) + "]\n"
            "  - name: B\n"
            "    command: [" + ecu(o) + "]\n",
            {{"A", "step-ms 5 pid"}, {"B", bBeh}});
        fs::remove(dir / "A.pid");
        fs::remove(dir / "B.pid");
        fs::remove(dir / "B.fired");
        const Captured res = launch(o, {"run", "--json", "sim.yaml"}, dir);
        expect_code(res, 1, "unexpected departure at/before stop_at_ms=50 fails (" + mode + ")");
        require(fs::exists(dir / "B.fired"), "fault step must actually have fired (" + mode + ")");
        const std::string runPart = res.standard_output.substr(0, res.standard_output.find("  \"check\": {"));
        require(contains(runPart, "\"result\": \"failed\"") &&
                    contains(runPart, "\"participant\": \"B\""),
                "unexpected departure names B and fails (" + mode + "):\n" + res.standard_output);
        if (mode == "sudden_zero_at_50")
        {
            require(contains(runPart, "\"code\": \"participant-failed\"") &&
                        contains(runPart, "\"exit_code\": 0"),
                    "sudden_zero_at_50 preserves exit code 0 + participant-failed:\n" + res.standard_output);
        }
        else if (mode == "voluntary_at_40")
        {
            require(contains(runPart, "\"simulation\": \"aborted\"") &&
                        contains(runPart, "\"code\": \"participant-failed\""),
                    "40 ms mid-run departure aborts with participant-failed:\n" + res.standard_output);
        }
        else
        {
            require(contains(runPart, "\"code\": \"participant-failed\"") ||
                        contains(runPart, "\"code\": \"exit-code\""),
                    "exact 50 ms fault reports participant-failed or exit-code (" + mode + "):\n" +
                        res.standard_output);
        }
        if (contains(runPart, "\"simulation\": \"reached_stop_at\""))
        {
            require(!contains(runPart, "the launcher aborted the simulation"),
                    "post-reap discovery must not falsely claim launcher aborted (" + mode + "):\n" +
                        res.standard_output);
        }
        else
        {
            require(contains(runPart, "\"simulation\": \"aborted\"") &&
                        contains(runPart, "\"code\": \"participant-failed\""),
                    "non-reached_stop_at failure must be aborted with participant-failed (" + mode + "):\n" +
                        res.standard_output);
        }
        require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "children reaped (" + mode + ")");
    }

    // 4b. Hung final step at T = 50 ms (hang-at-ms 50) with --timeout-ms: virtual time never
    //     reaches F = T + 1 ns, so --timeout-ms aborts (timeout) and reaping emits did-not-end.
    {
        const std::string timeout_ms = std::to_string(scaled_timeout(500ms).count());
        const std::string stop_ms = std::to_string(scaled_timeout(300ms).count());
        const fs::path dir = scenario_dir(
            o,
            "vehicle_sil_simulation: 3\n"
            "# run-option --stop-at-ms 50\n"
            "# run-option --timeout-ms " + timeout_ms + "\n"
            "# run-option --participant-stop-timeout-ms " + stop_ms + "\n"
            "networks: []\n"
            "participants:\n"
            "  - name: A\n"
            "    command: [" + ecu(o) + "]\n"
            "  - name: B\n"
            "    command: [" + ecu(o) + "]\n",
            {{"A", "step-ms 5 pid"}, {"B", "step-ms 10 pid mark-at-ms 50 B.fired hang-at-ms 50 ignore-stop"}});
        fs::remove(dir / "A.pid");
        fs::remove(dir / "B.pid");
        fs::remove(dir / "B.fired");
        const Captured res = launch(o, {"run", "--json", "sim.yaml"}, dir);
        expect_code(res, 1, "hung final step at 50 ms fails with timeout + did-not-end");
        require(fs::exists(dir / "B.fired"), "B entered hung 50 ms step");
        const std::string runPart = res.standard_output.substr(0, res.standard_output.find("  \"check\": {"));
        require(contains(runPart, "\"result\": \"failed\"") &&
                    contains(runPart, "\"simulation\": \"aborted\"") &&
                    contains(runPart, "\"code\": \"timeout\"") &&
                    contains(runPart, "\"code\": \"did-not-end\"") &&
                    contains(runPart, "\"participant\": \"B\""),
                "hung final step findings:\n" + res.standard_output);
        require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "hung final step children reaped");
    }

    // 5. Pre-start hold --timeout-ms expires -> timeout error (requires control-server build).
    {
        const fs::path dir = scenario_dir(o, twoSimYaml, {{"A", "step-ms 5 pid"}, {"B", "step-ms 10 pid"}});
        if (contains(launch(o, {"version", "--json"}, dir).standard_output, "\"control-server\""))
        {
            fs::remove(dir / "A.pid");
            fs::remove(dir / "B.pid");
            const std::string timeout_ms = std::to_string(scaled_timeout(800ms).count());
            Live live(o, dir,
                      {"serve", "--once", "--control", "127.0.0.1:0", "--start-paused", "--timeout-ms", timeout_ms,
                       "sim.yaml"});
            const auto [status, lines] = live.finish();
            require(status && status->code == 1, "pre-start hold timeout exits 1");
            require(contains(lines.back(), "\"result\":\"failed\"") && contains(lines.back(), "\"code\":\"timeout\""),
                    "pre-start hold timeout finding:\n" + lines.back());
            require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "children reaped after hold timeout");
        }
    }

    // 6. Unresponsive B (hang-after-end) gets did-not-end only after waiting full stop_timeout_ms.
    {
        const std::string stop_ms = std::to_string(scaled_timeout(400ms).count());
        const fs::path dir = scenario_dir(
            o,
            "vehicle_sil_simulation: 3\n"
            "# run-option --stop-at-ms 50\n"
            "# run-option --participant-stop-timeout-ms " + stop_ms + "\n"
            "networks: []\n"
            "participants:\n"
            "  - name: A\n"
            "    command: [" + ecu(o) + "]\n"
            "  - name: B\n"
            "    command: [" + ecu(o) + "]\n",
            {{"A", "step-ms 5 pid"}, {"B", "step-ms 10 pid hang-after-end ignore-stop"}});
        const Captured res = launch(o, {"run", "--json", "sim.yaml"}, dir);
        expect_code(res, 1, "unresponsive B fails with did-not-end");
        require(contains(res.standard_output, "\"result\": \"failed\"") &&
                    contains(res.standard_output, "\"code\": \"did-not-end\"") &&
                    contains(res.standard_output, "\"participant\": \"B\"") &&
                    !contains(res.standard_output, "\"participant\": \"A\",\n      \"network\": null,\n      \"message\": \"participant 'A': it was still running"),
                "only unresponsive B gets did-not-end:\n" + res.standard_output);
        require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "unresponsive B reaped");
    }

    // 7. Early required-ECU departure before stop_at_ms at --speed max must freeze virtual time
    //    near departure and never race past stop_at_ms (preserving the timing.sim_ms < stop_at_ms contract).
    for (const std::string mode : {"abrupt0_early", "voluntary_early"})
    {
        const std::string bBeh =
            mode == "abrupt0_early" ? "step-ms 10 pid exit-at-ms 50 0" : "step-ms 10 pid clean-stop-at-ms 50";
        const fs::path dir = scenario_dir(
            o,
            "vehicle_sil_simulation: 3\n"
            "# run-option --stop-at-ms 1000\n"
            "networks: []\n"
            "participants:\n"
            "  - name: A\n"
            "    command: [" + ecu(o) + "]\n"
            "  - name: B\n"
            "    command: [" + ecu(o) + "]\n",
            {{"A", "step-ms 5 pid"}, {"B", bBeh}});
        fs::remove(dir / "A.pid");
        fs::remove(dir / "B.pid");
        const Captured res = launch(o, {"run", "--json", "sim.yaml"}, dir);
        expect_code(res, 1, "early departure before stop_at_ms=1000 fails (" + mode + ")");
        const std::int64_t reached = json_int(res.standard_output, "sim_ms");
        require(contains(res.standard_output, "\"result\": \"failed\"") &&
                    contains(res.standard_output, "\"simulation\": \"aborted\"") &&
                    contains(res.standard_output, "\"code\": \"participant-failed\"") &&
                    contains(res.standard_output, "\"participant\": \"B\"") &&
                    reached < 1000,
                "early departure must abort with timing.sim_ms < 1000 (" + mode + ", got " +
                    std::to_string(reached) + " ms):\n" + res.standard_output);
        require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "children reaped (" + mode + ")");
    }

    // 8. Defect 2 regression (post-reap Fix B): an extra interrupt while end_children() waits for
    //    a lingering participant must only cut extra waiting short, NEVER skip Shutdown judgment of
    //    an already-reaped required ECU that did _exit(0) without confirmed SIL Kit Shutdown — and
    //    paired control case must NEVER falsely blame a healthy ECU that cleanly shut down and
    //    exited 0. Using exit-on-stop 0 lets SimulationController deterministically finish T + 1 ns
    //    as reached_stop_at and then aborts B's process before B delivers SIL Kit Shutdown,
    //    guaranteeing RunnerImpl::run()'s post-reap check runs on every execution.
    //    (a) Extra operator Stop command during end_children() (all platforms): abrupt B fails
    //        (exit 1, result=failed, simulation=reached_stop_at, participant-failed naming B with
    //        "without confirmed SIL Kit Shutdown"), healthy B stays stopped (exit 0).
    for (const bool abrupt_b : {true, false})
    {
        const fs::path dir = scenario_dir(
            o,
            "vehicle_sil_simulation: 3\n"
            "# run-option --stop-at-ms 50\n"
            "# run-option --participant-stop-timeout-ms 60000\n"
            "networks: []\n"
            "participants:\n"
            "  - name: B\n"
            "    command: [" + ecu(o) + "]\n"
            "  - name: Stuck\n"
            "    command: [" + ecu(o) + "]\n",
            {{"B", abrupt_b ? "step-ms 10 pid mark-at-ms 50 B.fired exit-on-stop 0" : "step-ms 10 pid"},
             {"Stuck", "step-ms 10 pid hang-after-end stop-exit 0"}});
        fs::remove(dir / "B.pid");
        fs::remove(dir / "B.fired");
        fs::remove(dir / "Stuck.pid");
        fs::remove(dir / "Stuck.hanging");
        Live live(o, dir,
                  {"serve", "--once", "--stdin-commands", "--stop-at-ms", "50",
                   "--participant-stop-timeout-ms", "60000", "sim.yaml"});
        live.wait_for({"\"phase\":\"stopping\""});
        const long bPid = read_pid((dir / "B.pid").string(), 30s);
        require(wait_gone(bPid, 30s), "B process exited before extra Stop");
        wait_hanging(dir, "Stuck");
        live.wait_for({"\"event\":\"participant\"", "\"name\":\"B\"", "\"state\":\"ended\""});
        live.write("{\"command\":\"stop\",\"id\":1}\n");
        const auto [status, lines] = live.finish();
        const std::string& result = lines.back();
        if (abrupt_b)
        {
            require(fs::exists(dir / "B.fired"), "abrupt B 50 ms step fired");
            require(status.has_value() && status->code == 1,
                    "abrupt _exit(0) + extra operator Stop must fail (exit 1):\n" + result);
            require(contains(result, "\"result\":\"failed\"") &&
                        contains(result, "\"simulation\":\"reached_stop_at\"") &&
                        contains(result, "\"code\":\"participant-failed\"") &&
                        contains(result, "\"participant\":\"B\"") &&
                        contains(result, "without confirmed SIL Kit Shutdown") &&
                        contains(result, "\"code\":\"stopped\"") &&
                        contains(result, "\"exit_code\":0") &&
                        !contains(result, "the launcher aborted the simulation"),
                    "abrupt _exit(0) + extra operator Stop must exercise post-reap check without claiming abort:\n" +
                        result);
        }
        else
        {
            require(status.has_value() && status->code == 0,
                    "healthy B + extra operator Stop during end_children must exit 0:\n" + result);
            require(contains(result, "\"result\":\"stopped\"") &&
                        contains(result, "\"simulation\":\"reached_stop_at\"") &&
                        contains(result, "\"code\":\"stopped\"") &&
                        !contains(result, "\"code\":\"participant-failed\""),
                    "healthy B + extra operator Stop must not falsely blame B:\n" + result);
        }
        require(all_gone(dir, {"B.pid", "Stuck.pid"}, 30s), "children reaped");
    }
    //    (b) Extra SIGINT / Ctrl+Break during end_children(): preserves existing exit code 130 and
    //        interrupted reason while recording Error finding participant-failed via post-reap Fix B
    //        for abrupt B (and 0 errors / no participant-failed for healthy B).
    if (can_request_stop())
    {
        for (const bool abrupt_b : {true, false})
        {
            const fs::path dir = scenario_dir(
                o,
                "vehicle_sil_simulation: 3\n"
                "# run-option --stop-at-ms 50\n"
                "# run-option --participant-stop-timeout-ms 60000\n"
                "networks: []\n"
                "participants:\n"
                "  - name: B\n"
                "    command: [" + ecu(o) + "]\n"
                "  - name: Stuck\n"
                "    command: [" + ecu(o) + "]\n",
                {{"B", abrupt_b ? "step-ms 10 pid mark-at-ms 50 B.fired exit-on-stop 0" : "step-ms 10 pid"},
                 {"Stuck", "step-ms 10 pid hang-after-end stop-exit 0"}});
            fs::remove(dir / "B.pid");
            fs::remove(dir / "B.fired");
            fs::remove(dir / "Stuck.pid");
            fs::remove(dir / "Stuck.hanging");
            std::mutex mutex;
            std::condition_variable changed;
            std::string jsonOut;
            std::string err;
            vehicle_sil::process::ProcessOptions options;
            options.working_directory = dir;
            options.on_line = [&](vehicle_sil::process::Stream stream, std::string_view line) {
                const std::lock_guard lock(mutex);
                (stream == vehicle_sil::process::Stream::Output ? jsonOut : err) += std::string(line) + "\n";
                changed.notify_all();
            };
            vehicle_sil::process::Process launcher(
                o.launch,
                fixture_run_arguments(dir, {"run", "--json", "--stop-at-ms", "50",
                                            "--participant-stop-timeout-ms", "60000", "sim.yaml"}),
                std::move(options));
            {
                std::unique_lock lock(mutex);
                require(changed.wait_for(
                            lock, scaled_timeout(120s),
                            [&] { return contains(err, "[vehicle_sil_launch] the simulation ended\n"); }),
                        "simulation did not reach normal end before stopping:\n" + err);
            }
            const long bPid = read_pid((dir / "B.pid").string(), 30s);
            require(wait_gone(bPid, 30s), "B process exited before extra interrupt");
            wait_hanging(dir, "Stuck");
            {
                std::unique_lock lock(mutex);
                require(changed.wait_for(lock, scaled_timeout(30s),
                                         [&] { return contains(err, "[vehicle_sil_launch] B exited with code 0\n"); }),
                        "launcher did not reap B before extra interrupt:\n" + err);
            }
#ifdef _WIN32
            require(launcher.request_stop(), "Ctrl+Break could not be sent");
#else
            ::kill(static_cast<pid_t>(launcher.id()), SIGINT);
#endif
            const auto status = launcher.wait_for(scaled_timeout(120s));
            launcher.finish_output(scaled_timeout(10s));
            const std::lock_guard lock(mutex);
            require(status.has_value() && status->code == 130,
                    "extra signal interrupt during end_children preserves exit 130:\n" + jsonOut);
            if (abrupt_b)
            {
                require(fs::exists(dir / "B.fired"), "abrupt B 50 ms step fired (SIGINT case)");
                require(contains(jsonOut, "\"result\": \"interrupted\"") &&
                            contains(jsonOut, "\"errors\": 1") &&
                            contains(jsonOut, "\"simulation\": \"reached_stop_at\"") &&
                            contains(jsonOut, "\"code\": \"participant-failed\"") &&
                            contains(jsonOut, "\"participant\": \"B\"") &&
                            contains(jsonOut, "without confirmed SIL Kit Shutdown") &&
                            contains(jsonOut, "\"code\": \"interrupted\"") &&
                            contains(jsonOut, "\"exit_code\": 0") &&
                            !contains(jsonOut, "the launcher aborted the simulation"),
                        "abrupt _exit(0) + extra SIGINT must exercise post-reap check without claiming abort:\n" +
                            jsonOut);
            }
            else
            {
                require(contains(jsonOut, "\"result\": \"interrupted\"") &&
                            contains(jsonOut, "\"errors\": 0") &&
                            contains(jsonOut, "\"simulation\": \"reached_stop_at\"") &&
                            contains(jsonOut, "\"code\": \"interrupted\"") &&
                            !contains(jsonOut, "\"code\": \"participant-failed\""),
                        "healthy B + extra SIGINT must not falsely blame B:\n" + jsonOut);
            }
            require(all_gone(dir, {"B.pid", "Stuck.pid"}, 30s), "children reaped");
        }
    }

    // 9. Post-reap Shutdown check with two required healthy ECUs (A & B) plus a lingering Stuck ECU
    //    when an extra operator Stop arrives during end_children():
    //    - A Shutdown + B Shutdown: extra interrupt alone creates zero new participant-failed findings.
    //    - Known primary cause / non-zero exit 42 (B exits 42 while Running): preserves primary cause
    //      and actual exit_code 42 without blaming healthy A.
    {
        const fs::path dir = scenario_dir(
            o,
            "vehicle_sil_simulation: 3\n"
            "# run-option --stop-at-ms 50\n"
            "# run-option --participant-stop-timeout-ms 60000\n"
            "networks: []\n"
            "participants:\n"
            "  - name: A\n"
            "    command: [" + ecu(o) + "]\n"
            "  - name: B\n"
            "    command: [" + ecu(o) + "]\n"
            "  - name: Stuck\n"
            "    command: [" + ecu(o) + "]\n",
            {{"A", "step-ms 5 pid"},
             {"B", "step-ms 10 pid"},
             {"Stuck", "step-ms 10 pid hang-after-end stop-exit 0"}});
        fs::remove(dir / "A.pid");
        fs::remove(dir / "B.pid");
        fs::remove(dir / "Stuck.pid");
        fs::remove(dir / "Stuck.hanging");
        Live live(o, dir,
                  {"serve", "--once", "--stdin-commands", "--stop-at-ms", "50",
                   "--participant-stop-timeout-ms", "60000", "sim.yaml"});
        live.wait_for({"\"phase\":\"stopping\""});
        const long aPid = read_pid((dir / "A.pid").string(), 30s);
        const long bPid = read_pid((dir / "B.pid").string(), 30s);
        require(wait_gone(aPid, 30s) && wait_gone(bPid, 30s), "A and B exited cleanly before extra Stop");
        wait_hanging(dir, "Stuck");
        live.wait_for({"\"event\":\"participant\"", "\"name\":\"A\"", "\"state\":\"ended\""});
        live.wait_for({"\"event\":\"participant\"", "\"name\":\"B\"", "\"state\":\"ended\""});
        live.write("{\"command\":\"stop\",\"id\":1}\n");
        const auto [status, lines] = live.finish();
        const std::string& result = lines.back();
        require(status.has_value() && status->code == 0,
                "A/B both Shutdown + extra Stop must exit 0:\n" + result);
        require(contains(result, "\"result\":\"stopped\"") &&
                    contains(result, "\"simulation\":\"reached_stop_at\"") &&
                    contains(result, "\"code\":\"stopped\"") &&
                    !contains(result, "\"code\":\"participant-failed\""),
                "A/B both Shutdown + extra Stop must not create participant-failed:\n" + result);
        require(all_gone(dir, {"A.pid", "B.pid", "Stuck.pid"}, 30s), "children reaped");
    }
    {
        const fs::path dir = scenario_dir(
            o,
            "vehicle_sil_simulation: 3\n"
            "# run-option --stop-at-ms 50\n"
            "networks: []\n"
            "participants:\n"
            "  - name: A\n"
            "    command: [" + ecu(o) + "]\n"
            "  - name: B\n"
            "    command: [" + ecu(o) + "]\n",
            {{"A", "step-ms 5 pid"}, {"B", "step-ms 10 pid exit-at-ms 30 42"}});
        fs::remove(dir / "A.pid");
        fs::remove(dir / "B.pid");
        const Captured res = launch(o, {"run", "--json", "sim.yaml"}, dir);
        expect_code(res, 1, "B non-zero exit 42 while Running fails with exit 1");
        const std::string runPart = res.standard_output.substr(0, res.standard_output.find("  \"check\": {"));
        // B's failure can abort A before A claims its own stop. Verify the
        // exit code of each process as well as the single finding for B.
        const auto a = runPart.find("\"name\": \"A\"");
        const auto b = runPart.find("\"name\": \"B\"");
        require(a < b && b != std::string::npos && json_int(runPart.substr(a, b - a), "exit_code") == 0 &&
                    json_int(runPart.substr(b), "exit_code") == 42 &&
                    contains(runPart, "\"result\": \"failed\"") &&
                    json_int(runPart, "errors") == 1 &&
                    contains(runPart, "\"simulation\": \"aborted\"") &&
                    contains(runPart, "\"code\": \"participant-failed\"") &&
                    contains(runPart, "\"participant\": \"B\"") &&
                    !contains(runPart, "\"participant\": \"A\""),
                "expected only B to fail with exit 42 and A to exit 0 on abort:\n" + res.standard_output);
        require(all_gone(dir, {"A.pid", "B.pid"}, 30s), "children reaped");
    }
}
