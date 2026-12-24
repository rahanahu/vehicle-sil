// SPDX-License-Identifier: MIT
//
// End-to-end vehicle_sil_launch scenarios for vehicle_sil_peer: 1 references:
//   peer_reference         direct, peer-referenced, and mixed v3 configurations with same-named
//                          executables in distinct peer directories (dirA/ecu, dirB/ecu),
//                          --describe and real run agreement on executable/cwd/network_names,
//                          unmodified relative arguments resolved against each participant's cwd,
//                          unbuilt disabled participant D not blocking batch runs, and RunPlan base
//                          preservation in mixed configs;
//   peer_reference_manual  manual: true and --manual guidance (human stderr + Events v4
//                          participant manual event) resolving working_directory and command
//                          against peer file directory while direct entries stay on vehicle dir,
//                          verified by executing the emitted guidance verbatim with ByHand.
#include "launch_run_support.hpp"

#include <cctype>

namespace {

/// Copies (or hard-links) an executable to `dest`, plus any runtime DLLs next to `src` on Windows
/// so copied test ECUs and helpers can start from their own peer directories under MSYS2/Windows.
void copy_executable_with_runtime(const fs::path& src, const fs::path& dest)
{
    fs::create_directories(dest.parent_path());
    const auto link_or_copy = [](const fs::path& from, const fs::path& to) {
        std::error_code ec;
        fs::remove(to, ec);
        fs::create_hard_link(from, to, ec);
        if (ec)
        {
            fs::copy_file(from, to, fs::copy_options::overwrite_existing);
        }
    };
    link_or_copy(src, dest);
#ifndef _WIN32
    fs::permissions(dest, fs::status(src).permissions());
#else
    for (const fs::directory_entry& entry : fs::directory_iterator(src.parent_path()))
    {
        if (!entry.is_regular_file())
        {
            continue;
        }
        std::string ext = entry.path().extension().string();
        std::transform(ext.begin(), ext.end(), ext.begin(),
                       [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
        if (ext == ".dll")
        {
            link_or_copy(entry.path(), dest.parent_path() / entry.path().filename());
        }
    }
#endif
}

std::string json_unescape(const std::string& line, const std::string& key)
{
    const std::string raw = value_of(line, key);
    std::string out;
    for (std::size_t i = 0; i < raw.size(); ++i)
    {
        out += raw[i] == '\\' && i + 1 < raw.size() ? raw[++i] : raw[i];
    }
    return out;
}

std::vector<std::string> all_participant_lines(const std::string& err, const std::string& participant)
{
    const std::string prefix = "[" + participant + "] ";
    std::vector<std::string> out;
    for (const std::string& raw : lines_of(lf(err)))
    {
        std::string line = raw;
        if (!line.empty() && line.back() == '\n')
        {
            line.pop_back();
        }
        if (line.rfind(prefix, 0) == 0)
        {
            out.push_back(line.substr(prefix.size()));
        }
    }
    return out;
}

std::string first_command_arg_from_started_event(const std::string& event)
{
    const std::string marker = "\"command\":[\"";
    const auto start = event.find(marker);
    if (start == std::string::npos)
    {
        return {};
    }
    std::string out;
    for (std::size_t i = start + marker.size(); i < event.size() && event[i] != '"'; ++i)
    {
        out += event[i] == '\\' && i + 1 < event.size() ? event[++i] : event[i];
    }
    return out;
}

} // namespace

void peer_reference(const Options& o)
{
    // Run the launcher from a separate directory that is NEITHER the vehicle directory NOR any
    // peer directory, so every cwd check proves the launcher resolved the right effective base.
    const fs::path elsewhere = o.work_dir / "elsewhere";
    fs::create_directories(elsewhere);

    const std::string ecuExt = o.test_ecu.extension().string();
    const std::string helperExt = o.helper.extension().string();
    const std::string ecuExeName = "ecu" + ecuExt;
    const std::string helperExeName = "tool" + helperExt;

    // -------------------------------------------------------------------------
    // Part 1: Same-named executables in distinct peer directories (dirA/ecu, dirB/ecu)
    //         comparing peer-referenced vs equivalent direct v3 configurations for BOTH
    //         --describe (check --json) and real run (run + serve --once), including
    //         network_names wiring and an unbuilt disabled participant D.
    // -------------------------------------------------------------------------
    const fs::path refVehicle = o.work_dir / "vehicle_ref";
    const fs::path dirA = refVehicle / "dirA";
    const fs::path dirB = refVehicle / "dirB";
    copy_executable_with_runtime(o.test_ecu, dirA / ecuExeName);
    copy_executable_with_runtime(o.test_ecu, dirB / ecuExeName);
    write_file(dirA / "test-ecu-step-ms", "10\n");
    write_file(dirA / "EcuA.behaviour", "pid talk BUS_A print FROM_DIR_A\n");
    write_file(dirA / "peer.yaml", "vehicle_sil_peer: 1\n"
                                   "name: EcuA\n"
                                   "command: ./" + ecuExeName + "\n");
    write_file(dirB / "test-ecu-step-ms", "20\n");
    write_file(dirB / "EcuB.behaviour", "pid hear BUS_B print FROM_DIR_B\n");
    write_file(dirB / "peer.yaml", "vehicle_sil_peer: 1\n"
                                   "name: EcuB\n"
                                   "command: ./" + ecuExeName + "\n");
    write_file(refVehicle / "sim.yaml",
               "vehicle_sil_simulation: 3\n"
               "# run-option --stop-at-ms 100\n"
               "networks:\n"
               "  - name: MAIN_BUS\n"
               "    kind: can\n"
               "participants:\n"
               "  - peer: dirA/peer.yaml\n"
               "    network_names:\n"
               "      MAIN_BUS: BUS_A\n"
               "  - peer: dirB/peer.yaml\n"
               "    network_names:\n"
               "      MAIN_BUS: BUS_B\n"
               "  - name: DiagD\n"
               "    command: [./not_built_diag_d]\n"
               "    enabled: false\n");

    // Equivalent direct configuration (same binaries dirA/ecu and dirB/ecu, same step periods,
    // same network_names wiring, same disabled unbuilt DiagD).
    const fs::path directVehicle = o.work_dir / "vehicle_direct";
    const fs::path directDirA = directVehicle / "dirA";
    const fs::path directDirB = directVehicle / "dirB";
    copy_executable_with_runtime(o.test_ecu, directDirA / ecuExeName);
    copy_executable_with_runtime(o.test_ecu, directDirB / ecuExeName);
    write_file(directVehicle / "EcuA.behaviour", "step-ms 10 pid talk BUS_A print FROM_DIRECT_A\n");
    write_file(directVehicle / "EcuB.behaviour", "step-ms 20 pid hear BUS_B print FROM_DIRECT_B\n");
    write_file(directVehicle / "sim.yaml",
               "vehicle_sil_simulation: 3\n"
               "# run-option --stop-at-ms 100\n"
               "networks:\n"
               "  - name: MAIN_BUS\n"
               "    kind: can\n"
               "participants:\n"
               "  - name: EcuA\n"
               "    command: [./dirA/" + ecuExeName + "]\n"
               "    network_names:\n"
               "      MAIN_BUS: BUS_A\n"
               "  - name: EcuB\n"
               "    command: [./dirB/" + ecuExeName + "]\n"
               "    network_names:\n"
               "      MAIN_BUS: BUS_B\n"
               "  - name: DiagD\n"
               "    command: [./not_built_diag_d]\n"
               "    enabled: false\n");

    // 1a. check --json agrees on step_ms, network_names wiring, and disabled batch exclusion
    //     for absolute peer-ref, relative peer-ref (from another CWD), and equivalent direct paths.
    const Captured refCheck = launch(o, {"check", "--json", shown_path(refVehicle / "sim.yaml")}, elsewhere);
    expect_code(refCheck, 0, "peer-referenced check --json");
    const Captured refRelCheck = launch(o, {"check", "--json", "../vehicle_ref/sim.yaml"}, elsewhere);
    expect_code(refRelCheck, 0, "peer-referenced relative-path check --json");
    const Captured directCheck = launch(o, {"check", "--json", shown_path(directVehicle / "sim.yaml")}, elsewhere);
    expect_code(directCheck, 0, "equivalent direct check --json");
    for (const auto& [label, checkOut] :
         std::vector<std::pair<std::string, std::string>>{{"peer-ref", refCheck.standard_output},
                                                          {"peer-ref-rel", refRelCheck.standard_output},
                                                          {"direct", directCheck.standard_output}})
    {
        require(contains(checkOut, "\"result\": \"passed\"") && contains(checkOut, "\"errors\": 0"),
                label + " check passed:\n" + checkOut);
        require(contains(checkOut, "\"name\": \"EcuA\",\n        \"step_ns\": 10000000"),
                label + " EcuA step_ns=10000000 from --describe:\n" + checkOut);
        require(contains(checkOut, "\"name\": \"EcuB\",\n        \"step_ns\": 20000000"),
                label + " EcuB step_ns=20000000 from --describe:\n" + checkOut);
        require(contains(checkOut, "\"name\": \"MAIN_BUS\"") && contains(checkOut, "\"BUS_A\"") &&
                    contains(checkOut, "\"BUS_B\""),
                label + " network_names wiring:\n" + checkOut);
        require(contains(checkOut, "\"name\": \"DiagD\"") && contains(checkOut, "\"status\": \"disabled\""),
                label + " unbuilt DiagD stays disabled:\n" + checkOut);
    }

    // 1b. Real run via serve --once verifies launched executables, real cwds, and CAN wiring.
    {
        Live live(o, elsewhere, {"serve", "--once", shown_path(refVehicle / "sim.yaml")});
        const auto [status, lines] = live.finish();
        require(status && status->code == 0, "peer-referenced serve --once passes:\n" + out_of(lines));
        const auto startedA = events_with(lines, {"\"event\":\"participant\"", "\"name\":\"EcuA\"", "\"state\":\"started\""});
        const auto startedB = events_with(lines, {"\"event\":\"participant\"", "\"name\":\"EcuB\"", "\"state\":\"started\""});
        const auto disabledD = events_with(lines, {"\"event\":\"participant\"", "\"name\":\"DiagD\"", "\"state\":\"disabled\""});
        require(startedA.size() == 1 && startedB.size() == 1 && disabledD.size() == 1,
                "expected started EcuA/EcuB and disabled DiagD:\n" + out_of(lines));
        require(contains(startedA[0], "\"--autonomous-batch-start\"") &&
                    contains(startedB[0], "\"--autonomous-batch-start\""),
                "peer-referenced managed ECUs receive --autonomous-batch-start:\n" + out_of(lines));
        require(!contains(out_of(lines), "asking EcuA to stop") && !contains(out_of(lines), "asking EcuB to stop"),
                "no OS stop request on healthy peer-referenced autonomous children:\n" + out_of(lines));
        const fs::path launchedA = vehicle_sil::process::path_from_utf8(first_command_arg_from_started_event(startedA[0]));
        const fs::path launchedB = vehicle_sil::process::path_from_utf8(first_command_arg_from_started_event(startedB[0]));
        require(fs::equivalent(launchedA, dirA / ecuExeName),
                "EcuA launched from dirA/ecu, got: " + shown_path(launchedA));
        require(fs::equivalent(launchedB, dirB / ecuExeName),
                "EcuB launched from dirB/ecu, got: " + shown_path(launchedB));
        // Real cwd proof: pid/heard files were created in dirA and dirB, NOT in vehicle dir or swapped.
        require(fs::exists(dirA / "EcuA.pid") && !fs::exists(refVehicle / "EcuA.pid") && !fs::exists(dirB / "EcuA.pid"),
                "EcuA ran with cwd=dirA");
        require(fs::exists(dirB / "EcuB.pid") && !fs::exists(refVehicle / "EcuB.pid") && !fs::exists(dirA / "EcuB.pid"),
                "EcuB ran with cwd=dirB");
        require(fs::exists(dirB / "EcuB.heard") && !fs::exists(refVehicle / "EcuB.heard"),
                "EcuB heard CAN frame over MAIN_BUS and wrote EcuB.heard in dirB");
        require(contains(lines.back(), "\"result\":\"passed\"") && contains(lines.back(), "\"delivered\":true"),
                "peer-referenced run passed with delivered MAIN_BUS traffic:\n" + lines.back());
        require(!events_with(lines, {"\"event\":\"log\"", "\"source\":\"EcuA\"", "FROM_DIR_A"}).empty(),
                "EcuA read dirA/EcuA.behaviour:\n" + out_of(lines));
        require(!events_with(lines, {"\"event\":\"log\"", "\"source\":\"EcuB\"", "FROM_DIR_B"}).empty(),
                "EcuB read dirB/EcuB.behaviour:\n" + out_of(lines));
    }

    // 1c. Equivalent direct run passes with the same participant set and delivered MAIN_BUS traffic.
    {
        Live live(o, elsewhere, {"serve", "--once", shown_path(directVehicle / "sim.yaml")});
        const auto [status, lines] = live.finish();
        require(status && status->code == 0, "equivalent direct serve --once passes:\n" + out_of(lines));
        const auto startedA = events_with(lines, {"\"event\":\"participant\"", "\"name\":\"EcuA\"", "\"state\":\"started\""});
        const auto startedB = events_with(lines, {"\"event\":\"participant\"", "\"name\":\"EcuB\"", "\"state\":\"started\""});
        const auto disabledD = events_with(lines, {"\"event\":\"participant\"", "\"name\":\"DiagD\"", "\"state\":\"disabled\""});
        require(startedA.size() == 1 && startedB.size() == 1 && disabledD.size() == 1,
                "direct expected started EcuA/EcuB and disabled DiagD:\n" + out_of(lines));
        const fs::path launchedA = vehicle_sil::process::path_from_utf8(first_command_arg_from_started_event(startedA[0]));
        const fs::path launchedB = vehicle_sil::process::path_from_utf8(first_command_arg_from_started_event(startedB[0]));
        require(fs::equivalent(launchedA, directDirA / ecuExeName),
                "direct EcuA launched from dirA/ecu, got: " + shown_path(launchedA));
        require(fs::equivalent(launchedB, directDirB / ecuExeName),
                "direct EcuB launched from dirB/ecu, got: " + shown_path(launchedB));
        require(fs::exists(directVehicle / "EcuA.pid") && fs::exists(directVehicle / "EcuB.pid") &&
                    fs::exists(directVehicle / "EcuB.heard"),
                "direct EcuA and EcuB ran with cwd=directVehicle");
        require(contains(lines.back(), "\"result\":\"passed\"") && contains(lines.back(), "\"delivered\":true"),
                "direct run passed with delivered MAIN_BUS traffic:\n" + lines.back());
    }

    // 1d. Unbounded FreeRun (no stop_at, autonomous_batch_start) invoked via relative config path
    //     from another CWD (`../vehicle_ref/freerun.yaml`): verifies autonomous batch arguments,
    //     per-peer working_directory, CAN delivery, and clean shutdown detection without OS stop.
    {
        write_file(refVehicle / "freerun.yaml",
                   "vehicle_sil_simulation: 3\n"
                   "networks:\n"
                   "  - name: MAIN_BUS\n"
                   "    kind: can\n"
                   "participants:\n"
                   "  - peer: dirA/peer.yaml\n"
                   "    network_names:\n"
                   "      MAIN_BUS: BUS_A\n"
                   "  - peer: dirB/peer.yaml\n"
                   "    network_names:\n"
                   "      MAIN_BUS: BUS_B\n"
                   "  - name: DiagD\n"
                   "    command: [./not_built_diag_d]\n"
                   "    enabled: false\n");
        for (const fs::path& marker : {dirA / "EcuA.pid", dirB / "EcuB.pid", dirB / "EcuB.heard",
                                       refVehicle / "EcuA.pid", refVehicle / "EcuB.pid"})
        {
            std::error_code ignored;
            fs::remove(marker, ignored);
        }
        Live live(o, elsewhere,
                  {"serve", "--once", "--stdin-commands", "--start-paused", "../vehicle_ref/freerun.yaml"});
        live.wait_standing(0);
        live.write("{\"command\":\"run_until\",\"at_ms\":60,\"id\":1}\n");
        live.wait_standing(60);
        live.write("{\"command\":\"stop\",\"id\":2}\n");
        const auto [status, lines] = live.finish();
        require(status && status->code == 0, "peer-referenced FreeRun serve --once passed:\n" + out_of(lines));
        const auto startedA = events_with(lines, {"\"event\":\"participant\"", "\"name\":\"EcuA\"", "\"state\":\"started\""});
        const auto startedB = events_with(lines, {"\"event\":\"participant\"", "\"name\":\"EcuB\"", "\"state\":\"started\""});
        const auto endedA = events_with(lines, {"\"event\":\"participant\"", "\"name\":\"EcuA\"", "\"state\":\"ended\""});
        const auto endedB = events_with(lines, {"\"event\":\"participant\"", "\"name\":\"EcuB\"", "\"state\":\"ended\""});
        require(startedA.size() == 1 && startedB.size() == 1 && endedA.size() == 1 && endedB.size() == 1,
                "expected started and ended EcuA/EcuB in FreeRun:\n" + out_of(lines));
        require(contains(startedA[0], "\"--autonomous-batch-start\"") &&
                    contains(startedB[0], "\"--autonomous-batch-start\""),
                "FreeRun peer-referenced ECUs receive --autonomous-batch-start:\n" + out_of(lines));
        require(fs::equivalent(vehicle_sil::process::path_from_utf8(first_command_arg_from_started_event(startedA[0])),
                               dirA / ecuExeName) &&
                    fs::equivalent(
                        vehicle_sil::process::path_from_utf8(first_command_arg_from_started_event(startedB[0])),
                        dirB / ecuExeName),
                "FreeRun relative-path config launched dirA/ecu and dirB/ecu:\n" + out_of(lines));
        require(fs::exists(dirA / "EcuA.pid") && !fs::exists(refVehicle / "EcuA.pid") &&
                    fs::exists(dirB / "EcuB.pid") && !fs::exists(refVehicle / "EcuB.pid") &&
                    fs::exists(dirB / "EcuB.heard"),
                "FreeRun peer-referenced ECUs ran in dirA/dirB and delivered CAN traffic");
        require(contains(lines.back(), "\"result\":\"stopped\"") && contains(lines.back(), "\"end\":\"stopped\"") &&
                    !contains(lines.back(), "\"state\":\"stop_requested\"") &&
                    !contains(out_of(lines), "asking EcuA to stop") && !contains(out_of(lines), "asking EcuB to stop"),
                "FreeRun stopped cleanly without OS stop requests:\n" + lines.back());
        require(all_gone(dirA, {"EcuA.pid"}, 30s) && all_gone(dirB, {"EcuB.pid"}, 30s),
                "FreeRun peer-referenced children reaped cleanly");
    }

    // -------------------------------------------------------------------------
    // Part 2: Mixed configuration (direct + peer A + peer B + disabled unbuilt D) with
    //         relative arguments (./rel.cfg, ./desc.json) verifying:
    //         - --describe resolves ./desc.json relative to each participant's base_dir;
    //         - run passes command[1..] verbatim without rewriting ./rel.cfg;
    //         - ToolA resolves ./rel.cfg from dirA, ToolB from dirB, ToolDirect from vehicle dir;
    //         - RunPlan::base stays vehicle dir for direct entries even alongside peer entries.
    // -------------------------------------------------------------------------
    const fs::path mixedVehicle = o.work_dir / "vehicle_mixed";
    const fs::path mixedA = mixedVehicle / "dirA";
    const fs::path mixedB = mixedVehicle / "dirB";
    copy_executable_with_runtime(o.test_ecu, mixedVehicle / ecuExeName);
    copy_executable_with_runtime(o.test_ecu, mixedA / ecuExeName);
    copy_executable_with_runtime(o.test_ecu, mixedB / ecuExeName);
    copy_executable_with_runtime(o.helper, mixedVehicle / helperExeName);
    copy_executable_with_runtime(o.helper, mixedA / helperExeName);
    copy_executable_with_runtime(o.helper, mixedB / helperExeName);

    write_file(mixedVehicle / "DirectEcu.behaviour", "pid talk BUS_DIRECT\n");
    write_file(mixedA / "PeerEcuA.behaviour", "pid hear BUS_PEER_A\n");
    write_file(mixedB / "PeerEcuB.behaviour", "pid hear BUS_PEER_B\n");
    write_file(mixedA / "ecu_peer.yaml", "vehicle_sil_peer: 1\nname: PeerEcuA\ncommand: ./" + ecuExeName + "\n");
    write_file(mixedB / "ecu_peer.yaml", "vehicle_sil_peer: 1\nname: PeerEcuB\ncommand: ./" + ecuExeName + "\n");

    write_file(mixedVehicle / "rel.cfg", "CONFIG_FROM_VEHICLE\n");
    write_file(mixedA / "rel.cfg", "CONFIG_FROM_DIR_A\n");
    write_file(mixedB / "rel.cfg", "CONFIG_FROM_DIR_B\n");
    write_file(mixedA / "tool_peer.yaml",
               "vehicle_sil_peer: 1\n"
               "name: ToolA\n"
               "command: [./" + helperExeName + ", --pwd, --out-file, ./rel.cfg, --echo-args]\n");
    write_file(mixedB / "tool_peer.yaml",
               "vehicle_sil_peer: 1\n"
               "name: ToolB\n"
               "command: [./" + helperExeName + ", --pwd, --out-file, ./rel.cfg, --echo-args]\n");

    // Separate --describe check with relative argument ./desc.json across direct + peer A + peer B.
    write_file(mixedVehicle / "desc.json",
               "{\"vehicle_sil_ecu\": 1, \"vehicle_sil\": \"x\", \"name\": \"DescDirect\", "
               "\"step_ns\": 10000000, \"networks\": [], \"variables\": []}\n");
    write_file(mixedA / "desc.json",
               "{\"vehicle_sil_ecu\": 1, \"vehicle_sil\": \"x\", \"name\": \"DescA\", "
               "\"step_ns\": 5000000, \"networks\": [], \"variables\": []}\n");
    write_file(mixedB / "desc.json",
               "{\"vehicle_sil_ecu\": 1, \"vehicle_sil\": \"x\", \"name\": \"DescB\", "
               "\"step_ns\": 20000000, \"networks\": [], \"variables\": []}\n");
    write_file(mixedA / "desc_peer.yaml",
               "vehicle_sil_peer: 1\nname: DescA\ncommand: [./" + helperExeName + ", --out-file, ./desc.json]\n");
    write_file(mixedB / "desc_peer.yaml",
               "vehicle_sil_peer: 1\nname: DescB\ncommand: [./" + helperExeName + ", --out-file, ./desc.json]\n");
    write_file(mixedVehicle / "check_rel.yaml",
               "vehicle_sil_simulation: 3\n"
               "networks: []\n"
               "participants:\n"
               "  - name: DescDirect\n"
               "    command: [./" + helperExeName + ", --out-file, ./desc.json]\n"
               "  - peer: dirA/desc_peer.yaml\n"
               "  - peer: dirB/desc_peer.yaml\n");
    const Captured checkRel = launch(o, {"check", "--json", shown_path(mixedVehicle / "check_rel.yaml")}, elsewhere);
    expect_code(checkRel, 0, "mixed relative-arg --describe check --json");
    require(contains(checkRel.standard_output, "\"name\": \"DescDirect\",\n        \"step_ns\": 10000000") &&
                contains(checkRel.standard_output, "\"name\": \"DescA\",\n        \"step_ns\": 5000000") &&
                contains(checkRel.standard_output, "\"name\": \"DescB\",\n        \"step_ns\": 20000000"),
            "each participant resolved ./desc.json in its own base directory during --describe:\n" +
                checkRel.standard_output);

    write_file(mixedVehicle / "sim.yaml",
               "vehicle_sil_simulation: 3\n"
               "# run-option --stop-at-ms 100\n"
               "networks:\n"
               "  - name: MIX_BUS\n"
               "    kind: can\n"
               "participants:\n"
               "  - name: DirectEcu\n"
               "    command: [./" + ecuExeName + "]\n"
               "    network_names:\n"
               "      MIX_BUS: BUS_DIRECT\n"
               "  - peer: dirA/ecu_peer.yaml\n"
               "    network_names:\n"
               "      MIX_BUS: BUS_PEER_A\n"
               "  - peer: dirB/ecu_peer.yaml\n"
               "    network_names:\n"
               "      MIX_BUS: BUS_PEER_B\n"
               "  - name: ToolDirect\n"
               "    command: [./" + helperExeName + ", --pwd, --out-file, ./rel.cfg, --echo-args]\n"
               "    describe: false\n"
               "    required: false\n"
               "  - peer: dirA/tool_peer.yaml\n"
               "    describe: false\n"
               "    required: false\n"
               "  - peer: dirB/tool_peer.yaml\n"
               "    describe: false\n"
               "    required: false\n"
               "  - name: DiagD\n"
               "    command: [./not_built_diag_d]\n"
               "    enabled: false\n");

    const Captured mixedRun = launch(o, {"run", shown_path(mixedVehicle / "sim.yaml")}, elsewhere);
    expect_code(mixedRun, 0, "mixed direct + peer run");
    const std::string mixedErr = lf(mixedRun.standard_error);

    const auto check_tool = [&](const std::string& name, const fs::path& expectedDir, const std::string& expectedCfg) {
        const std::vector<std::string> lines = all_participant_lines(mixedErr, name);
        require(!lines.empty(), name + " produced output lines:\n" + mixedErr);
        const fs::path actualCwd = vehicle_sil::process::path_from_utf8(lines.front());
        require(fs::equivalent(actualCwd, expectedDir),
                name + " cwd was " + lines.front() + ", expected " + shown_path(expectedDir) + ":\n" + mixedErr);
        require(std::find(lines.begin(), lines.end(), expectedCfg) != lines.end(),
                name + " resolved ./rel.cfg to " + expectedCfg + ":\n" + mixedErr);
        require(std::find(lines.begin(), lines.end(), "./rel.cfg") != lines.end(),
                name + " received ./rel.cfg verbatim (not path-rewritten):\n" + mixedErr);
    };
    check_tool("ToolDirect", mixedVehicle, "CONFIG_FROM_VEHICLE");
    check_tool("ToolA", mixedA, "CONFIG_FROM_DIR_A");
    check_tool("ToolB", mixedB, "CONFIG_FROM_DIR_B");

    require(fs::exists(mixedVehicle / "DirectEcu.pid") && !fs::exists(mixedA / "DirectEcu.pid"),
            "DirectEcu ran with cwd=mixedVehicle (RunPlan::base preserved)");
    require(fs::exists(mixedA / "PeerEcuA.pid") && fs::exists(mixedA / "PeerEcuA.heard"),
            "PeerEcuA ran with cwd=mixedA and heard DirectEcu on MIX_BUS");
    require(fs::exists(mixedB / "PeerEcuB.pid") && fs::exists(mixedB / "PeerEcuB.heard"),
            "PeerEcuB ran with cwd=mixedB and heard DirectEcu on MIX_BUS");
    require(contains(mixedRun.standard_output, "DiagD        -         not started (disabled)"),
            "DiagD stayed disabled in mixed run:\n" + mixedRun.standard_output);

#ifndef _WIN32
    // Retarget the vehicle directory during --describe. Both directories contain a runnable
    // ECU, so only the location of the PID file tells us which cwd the direct entry used.
    fs::create_directory_symlink("dirA", refVehicle / "current");
    write_file(dirA / "direct.yaml",
               "vehicle_sil_simulation: 3\n"
               "networks: [{name: MAIN_BUS, kind: can}]\n"
               "participants:\n"
               "  - name: Direct\n"
               "    command: ./switch-ecu\n");
    write_file(dirA / "Direct.behaviour", "pid\n");
    write_file(dirB / "Direct.behaviour", "pid\n");
    write_file(dirA / "switch-ecu",
               "#!/bin/sh\n"
               "set -e\n"
               "if [ \"$1\" = --describe ]; then\n"
               "    rm ../current\n"
               "    ln -s dirB ../current\n"
               "fi\n"
               "exec ./ecu \"$@\"\n");
    fs::permissions(dirA / "switch-ecu", fs::perms::owner_exec, fs::perm_options::add);
    const Captured switched = launch(o, {"run", "--stop-at-ms", "100", "../vehicle_ref/current/direct.yaml"}, elsewhere);
    expect_code(switched, 0, "direct run after directory switch");
    require(fs::equivalent(refVehicle / "current", dirB), "--describe switched current to dirB");
    require(fs::exists(dirA / "Direct.pid") && !fs::exists(dirB / "Direct.pid"),
            "direct participant kept the working directory used for --describe");
#endif
}

void peer_reference_manual(const Options& o)
{
    // Verify manual: true and --manual guidance (human stderr + Events v4 participant manual event)
    // for a mixed configuration containing:
    //   - DirectAuto    (direct managed ECU in vehicleDir)
    //   - DirectHand    (direct manual: true ECU in vehicleDir)
    //   - PeerHand      (peer-referenced manual: true ECU in dirA)
    //   - PeerFlagHand  (peer-referenced ECU in dirB, made manual via CLI --manual PeerFlagHand)
    //   - PeerRelTool   (peer-referenced manual: true, describe: false, required: false with ./rel.cfg)
    // Run from `elsewhere` so launcher cwd != vehicleDir != dirA != dirB.
    const fs::path elsewhere = o.work_dir / "elsewhere";
    const fs::path vehicleDir = o.work_dir / "vehicle_manual";
    const fs::path dirA = vehicleDir / "dirA";
    const fs::path dirB = vehicleDir / "dirB";
    fs::create_directories(elsewhere);

    const std::string ecuExeName = "ecu" + o.test_ecu.extension().string();
    const std::string helperExeName = "tool" + o.helper.extension().string();
    copy_executable_with_runtime(o.test_ecu, vehicleDir / ecuExeName);
    copy_executable_with_runtime(o.test_ecu, dirA / ecuExeName);
    copy_executable_with_runtime(o.test_ecu, dirB / ecuExeName);
    copy_executable_with_runtime(o.helper, dirA / helperExeName);

    write_file(vehicleDir / "DirectAuto.behaviour", "pid\n");
    write_file(vehicleDir / "DirectHand.behaviour", "pid\n");
    write_file(dirA / "PeerHand.behaviour", "pid talk BUS_A\n");
    write_file(dirB / "PeerFlagHand.behaviour", "pid hear BUS_B\n");
    write_file(dirA / "rel.cfg", "MANUAL_REL_CFG_A\n");

    write_file(dirA / "peer_hand.yaml", "vehicle_sil_peer: 1\nname: PeerHand\ncommand: ./" + ecuExeName + "\n");
    write_file(dirB / "peer_flag.yaml", "vehicle_sil_peer: 1\nname: PeerFlagHand\ncommand: ./" + ecuExeName + "\n");
    write_file(dirA / "peer_tool.yaml",
               "vehicle_sil_peer: 1\n"
               "name: PeerRelTool\n"
               "command: [./" + helperExeName + ", --pwd, --out-file, ./rel.cfg]\n");

    write_file(vehicleDir / "sim.yaml",
               "vehicle_sil_simulation: 3\n"
               "# run-option --stop-at-ms 100\n"
               "registry_uri: silkit://127.0.0.1:0\n"
               "networks:\n"
               "  - name: MAIN_BUS\n"
               "    kind: can\n"
               "participants:\n"
               "  - name: DirectAuto\n"
               "    command: [./" + ecuExeName + "]\n"
               "  - name: DirectHand\n"
               "    command: [./" + ecuExeName + "]\n"
               "    manual: true\n"
               "  - peer: dirA/peer_hand.yaml\n"
               "    manual: true\n"
               "    network_names:\n"
               "      MAIN_BUS: BUS_A\n"
               "  - peer: dirB/peer_flag.yaml\n"
               "    network_names:\n"
               "      MAIN_BUS: BUS_B\n"
               "  - peer: dirA/peer_tool.yaml\n"
               "    describe: false\n"
               "    required: false\n"
               "    manual: true\n");

    // 1. CLI `run --manual PeerFlagHand`: verify `In the directory <dir>, run:` guidance and run
    //    every manual ECU verbatim using ByHand(hand.line, hand.directory).
    {
        Live live(o, elsewhere, {"run", "--manual", "PeerFlagHand", shown_path(vehicleDir / "sim.yaml")});
        const std::string err = live.wait_for_error([](const std::string& text) {
            return !hand_command(text, "DirectHand").line.empty() && !hand_command(text, "PeerHand").line.empty() &&
                   !hand_command(text, "PeerFlagHand").line.empty() && !hand_command(text, "PeerRelTool").line.empty();
        });
        const HandCommand directHand = hand_command(err, "DirectHand");
        const HandCommand peerHand = hand_command(err, "PeerHand");
        const HandCommand peerFlagHand = hand_command(err, "PeerFlagHand");
        const HandCommand peerRelTool = hand_command(err, "PeerRelTool");
        require(!directHand.line.empty() && !peerHand.line.empty() && !peerFlagHand.line.empty() &&
                    !peerRelTool.line.empty(),
                "manual guidance emitted for all 4 manual participants:\n" + err);
        require(fs::equivalent(vehicle_sil::process::path_from_utf8(directHand.directory), vehicleDir),
                "DirectHand directory is vehicleDir, got: " + directHand.directory);
        require(fs::equivalent(vehicle_sil::process::path_from_utf8(peerHand.directory), dirA),
                "PeerHand directory is dirA, got: " + peerHand.directory);
        require(fs::equivalent(vehicle_sil::process::path_from_utf8(peerFlagHand.directory), dirB),
                "PeerFlagHand (--manual) directory is dirB, got: " + peerFlagHand.directory);
        require(fs::equivalent(vehicle_sil::process::path_from_utf8(peerRelTool.directory), dirA),
                "PeerRelTool directory is dirA, got: " + peerRelTool.directory);
        require(contains(peerRelTool.line, "./rel.cfg"),
                "PeerRelTool manual command line preserves ./rel.cfg verbatim:\n" + peerRelTool.line);

        // Execute the emitted commands in their emitted directories, just as a user would.
        ByHand runDirectHand(directHand.line, directHand.directory);
        ByHand runPeerHand(peerHand.line, peerHand.directory);
        ByHand runPeerFlagHand(peerFlagHand.line, peerFlagHand.directory);
        ByHand runPeerRelTool(peerRelTool.line, peerRelTool.directory);
        const auto toolEnded = runPeerRelTool.wait(30s);
        require(toolEnded && toolEnded->code == 0,
                "PeerRelTool manual command succeeded in dirA:\n" + runPeerRelTool.report("PeerRelTool"));
        require(contains(runPeerRelTool.report("PeerRelTool"), "MANUAL_REL_CFG_A"),
                "PeerRelTool resolved ./rel.cfg in dirA:\n" + runPeerRelTool.report("PeerRelTool"));

        const auto [status, out] = live.finish_unchecked();
        require(status && status->code == 0,
                "CLI run with direct + peer manual participants passed:\n" + out_of(out) + "--- stderr ---\n" +
                    live.err());
        require(runDirectHand.wait(30s).has_value() && runPeerHand.wait(30s).has_value() &&
                    runPeerFlagHand.wait(30s).has_value(),
                "all manual ECUs exited cleanly");
        require(fs::exists(vehicleDir / "DirectAuto.pid") && fs::exists(vehicleDir / "DirectHand.pid"),
                "direct ECUs wrote pid files in vehicleDir");
        require(fs::exists(dirA / "PeerHand.pid") && !fs::exists(vehicleDir / "PeerHand.pid"),
                "PeerHand ran in dirA");
        require(fs::exists(dirB / "PeerFlagHand.pid") && fs::exists(dirB / "PeerFlagHand.heard") &&
                    !fs::exists(vehicleDir / "PeerFlagHand.pid"),
                "PeerFlagHand ran in dirB and heard PeerHand over MAIN_BUS");
    }

    // Remove marker files before testing Events v4 (`serve --once`) independently.
    for (const fs::path& marker : {vehicleDir / "DirectAuto.pid", vehicleDir / "DirectHand.pid", dirA / "PeerHand.pid",
                                   dirB / "PeerFlagHand.pid", dirB / "PeerFlagHand.heard"})
    {
        std::error_code ignored;
        fs::remove(marker, ignored);
    }

    // 2. Events v4 `serve --once --manual PeerFlagHand`: verify `participant` manual events carry
    //    the exact working_directory and command for direct vs peer-referenced participants.
    {
        Live live(o, elsewhere, {"serve", "--once", "--manual", "PeerFlagHand", shown_path(vehicleDir / "sim.yaml")});
        const std::string evDirect = live.wait_for({"\"event\":\"participant\"", "\"name\":\"DirectHand\"", "\"state\":\"manual\""});
        const std::string evPeer = live.wait_for({"\"event\":\"participant\"", "\"name\":\"PeerHand\"", "\"state\":\"manual\""});
        const std::string evPeerFlag = live.wait_for({"\"event\":\"participant\"", "\"name\":\"PeerFlagHand\"", "\"state\":\"manual\""});
        const std::string evPeerTool = live.wait_for({"\"event\":\"participant\"", "\"name\":\"PeerRelTool\"", "\"state\":\"manual\""});

        const std::string wdDirect = json_unescape(evDirect, "working_directory");
        const std::string wdPeer = json_unescape(evPeer, "working_directory");
        const std::string wdPeerFlag = json_unescape(evPeerFlag, "working_directory");
        const std::string wdPeerTool = json_unescape(evPeerTool, "working_directory");

        require(fs::equivalent(vehicle_sil::process::path_from_utf8(wdDirect), vehicleDir),
                "DirectHand event working_directory is vehicleDir:\n" + evDirect);
        require(fs::equivalent(vehicle_sil::process::path_from_utf8(wdPeer), dirA),
                "PeerHand event working_directory is dirA:\n" + evPeer);
        require(fs::equivalent(vehicle_sil::process::path_from_utf8(wdPeerFlag), dirB),
                "PeerFlagHand event working_directory is dirB:\n" + evPeerFlag);
        require(fs::equivalent(vehicle_sil::process::path_from_utf8(wdPeerTool), dirA),
                "PeerRelTool event working_directory is dirA:\n" + evPeerTool);
        require(fs::equivalent(vehicle_sil::process::path_from_utf8(first_command_arg_from_started_event(evDirect)),
                               vehicleDir / ecuExeName),
                "DirectHand event command[0] is vehicleDir/ecu:\n" + evDirect);
        require(fs::equivalent(vehicle_sil::process::path_from_utf8(first_command_arg_from_started_event(evPeer)),
                               dirA / ecuExeName),
                "PeerHand event command[0] is dirA/ecu:\n" + evPeer);
        require(fs::equivalent(vehicle_sil::process::path_from_utf8(first_command_arg_from_started_event(evPeerFlag)),
                               dirB / ecuExeName),
                "PeerFlagHand event command[0] is dirB/ecu:\n" + evPeerFlag);
        require(fs::equivalent(vehicle_sil::process::path_from_utf8(first_command_arg_from_started_event(evPeerTool)),
                               dirA / helperExeName) &&
                    contains(evPeerTool, "\"./rel.cfg\""),
                "PeerRelTool event command[0] is dirA/tool and keeps ./rel.cfg:\n" + evPeerTool);
        require(!contains(evDirect, "\"--autonomous-batch-start\"") &&
                    !contains(evPeer, "\"--autonomous-batch-start\"") &&
                    !contains(evPeerFlag, "\"--autonomous-batch-start\""),
                "manual coordinated run keeps autonomous_batch_start off:\n" + evDirect + "\n" + evPeer + "\n" +
                    evPeerFlag);

        ByHand runDirectHand(json_unescape(evDirect, "command_line"), wdDirect);
        ByHand runPeerHand(json_unescape(evPeer, "command_line"), wdPeer);
        ByHand runPeerFlagHand(json_unescape(evPeerFlag, "command_line"), wdPeerFlag);
        const auto [status, lines] = live.finish();
        require(status && status->code == 0, "serve --once with peer manual participants passed:\n" + out_of(lines));
        require(runDirectHand.wait(30s).has_value() && runPeerHand.wait(30s).has_value() &&
                    runPeerFlagHand.wait(30s).has_value(),
                "all manual ECUs started from serve events exited cleanly");
        require(fs::exists(dirA / "PeerHand.pid") && fs::exists(dirB / "PeerFlagHand.pid") &&
                    fs::exists(dirB / "PeerFlagHand.heard"),
                "manual ECUs started from Events v4 manual guidance ran in dirA and dirB");
    }
}
