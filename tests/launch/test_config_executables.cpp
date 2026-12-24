// SPDX-License-Identifier: MIT
//
// The executables of a configuration (resolve_executable(), executable_status(), find_executable()
// and executable_finding()): the part of the configuration's tests that looks at the files of the
// machine through the launcher's probe.
#include "launch_test_util.hpp"

#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/launch/checked.hpp"
#include "vehicle_sil/launch/probe.hpp"
#include "vehicle_sil/launch/request.hpp"
#include "vehicle_sil/process/child_process.hpp"

#include <algorithm>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <optional>
#include <string>
#include <vector>

namespace fs = std::filesystem;
using namespace vehicle_sil;
using namespace vehicle_sil::launch;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::check_text;
using vehicle_sil::config::test::lines;

namespace {

fs::path scratch(const std::string& name)
{
    const fs::path dir = fs::path(VEHICLE_SIL_LAUNCH_SCRATCH) / name;
    fs::remove_all(dir);
    fs::create_directories(dir);
    return dir;
}

/// What check_file() does with a participant's executable: looks at the file, then judges it.
std::optional<Finding> check_executable(const ParticipantConfig& participant, const fs::path& path)
{
    return executable_finding(participant, path, executable_status(path));
}

} // namespace

TEST_CASE(resolves_the_executable_from_the_directory_of_the_file)
{
    const fs::path base = scratch("resolve");
    CHECK(resolve_executable("engine/engine_ecu", base) == base / "engine" / "engine_ecu");
    // Not normalized: ".." keeps its meaning across a symbolic link.
    CHECK(resolve_executable("./a/../b", base) == base / "." / "a" / ".." / "b");
    const fs::path absolute = base / "abs";
    CHECK(resolve_executable(process::utf8_from_path(absolute), "/elsewhere") == absolute);
#ifdef _WIN32
    std::ofstream(base / "tool.exe") << "x";
    std::ofstream(base / "engine.v2.exe") << "x";
    CHECK(resolve_executable("tool", base) == base / "tool.exe");
    CHECK(resolve_executable("engine.v2", base) == base / "engine.v2.exe");
#endif
}

TEST_CASE(checks_that_the_executable_is_an_executable_file)
{
    const fs::path base = scratch("executable");
    ParticipantConfig p;
    p.name = "Engine";
    p.command = {"engine/engine_ecu"};
    p.command_line = 12;
    const fs::path missing = base / "engine" / "engine_ecu";
    const auto none = check_executable(p, missing);
    CHECK(none.has_value());
    check_text(lines({*none}), "E 12 executable: participant 'Engine': the executable engine/engine_ecu does not exist "
                               "(looked for " +
                                   process::shown_path(missing) +
                                   "): build it, or correct the path (a relative path is from the directory of the "
                                   "configuration file)\n");
    CHECK(none->participant == "Engine");
    fs::create_directories(missing);
    check_text(lines({*check_executable(p, missing)}),
               "E 12 executable: participant 'Engine': the executable engine/engine_ecu is a directory (" +
                   process::shown_path(missing) + "): name the executable file in it\n");
    const fs::path file = base / "file";
    std::ofstream(file) << "#!/bin/sh\n";
#ifndef _WIN32
    fs::permissions(file, fs::perms::owner_read | fs::perms::owner_write);
    check_text(lines({*check_executable(p, file)}),
               "E 12 executable: participant 'Engine': the executable engine/engine_ecu is not executable (" +
                   process::shown_path(file) + "): make it executable (chmod +x), or name the right file\n");
    fs::permissions(file, fs::perms::owner_exec, fs::perm_options::add);
#endif
    CHECK(!check_executable(p, file).has_value());
}

TEST_CASE(a_missing_executable_gets_a_hint_for_path_and_arguments)
{
    const fs::path base = scratch("hints");
    ParticipantConfig p;
    p.name = "Tool";
    p.command_line = 4;
    p.command = {"python3", "tool.py"};
    const auto bare = check_executable(p, resolve_executable("python3", base));
    CHECK(bare.has_value());
    CHECK(bare->message.ends_with("; it is not on PATH either"));
    p.command = {"tools/engine --fast"};
    const auto spaced = check_executable(p, resolve_executable(p.command.front(), base));
    CHECK(spaced.has_value());
    CHECK(spaced->message.ends_with("; if the text after a space is an argument, write the command as a list, e.g. "
                                    "command: [tools/engine, ...]"));
    p.command = {"tools/engine"};
    CHECK(check_executable(p, resolve_executable(p.command.front(), base))->message.ends_with("configuration file)"));
}

TEST_CASE(a_batch_file_is_not_an_executable)
{
    const fs::path base = scratch("batch");
    std::ofstream(base / "run.CMD") << "@echo off\n";
#ifndef _WIN32
    fs::permissions(base / "run.CMD", fs::perms::owner_all);
#endif
    ParticipantConfig p;
    p.name = "Tool";
    p.command = {"run.CMD"};
    p.command_line = 4;
    const auto found = check_executable(p, resolve_executable("run.CMD", base));
    CHECK(found.has_value());
    check_text(found->message, "participant 'Tool': the executable run.CMD is a batch file (" +
                                   process::shown_path(base / "run.CMD") +
                                   "), which runs through cmd.exe with other quoting rules: name the executable it starts");
}

TEST_CASE(a_bare_name_that_is_not_next_to_the_file_is_looked_for_on_path)
{
    const fs::path base = scratch("path base");
    const fs::path bin = scratch("path bin");
    const fs::path other = scratch("path other");
    const auto make = [](const fs::path& file) {
        std::ofstream(file) << "#!/bin/sh\n";
        fs::permissions(file, fs::perms::owner_all);
    };
#ifdef _WIN32
    const std::string tool = "tool.exe";
    const char separator = ';';
#else
    const std::string tool = "tool";
    const char separator = ':';
#endif
    make(bin / tool);
    const std::string path = std::string("relative") + separator + other.string() + separator + bin.string();
#ifdef _WIN32
    _putenv_s("PATH", path.c_str());
#else
    ::setenv("PATH", path.c_str(), 1);
#endif
    FoundExecutable found = find_executable("tool", base);
    CHECK(found.on_path);
    CHECK(fs::equivalent(found.path, bin / tool));
    // Next to the file it wins over PATH.
    make(base / tool);
    found = find_executable("tool", base);
    CHECK(!found.on_path);
    CHECK(fs::equivalent(found.path, base / tool));
    // A path with a separator is never looked for on PATH (bin/sub/tool exists).
    fs::create_directories(bin / "sub");
    make(bin / "sub" / tool);
    found = find_executable("sub/tool", base);
    CHECK(!found.on_path);
    CHECK(process::shown_path(found.path) == process::shown_path(base / "sub/tool"));
    // Not anywhere: the path next to the file, for the message.
    found = find_executable("nothing", base);
    CHECK(!found.on_path);
    CHECK(process::shown_path(found.path) == process::shown_path(base / "nothing"));
#ifndef _WIN32
    // A file without the execute permission on PATH is not taken.
    std::ofstream(other / "plain") << "x";
    found = find_executable("plain", base);
    CHECK(!found.on_path);
#endif
}

TEST_CASE(a_file_next_to_the_configuration_that_is_not_executable_does_not_hide_the_program_on_path)
{
#ifndef _WIN32
    const fs::path base = scratch("path data base");
    const fs::path bin = scratch("path data bin");
    std::ofstream(base / "tool") << "data, not a program";
    std::ofstream(bin / "tool") << "#!/bin/sh\n";
    fs::permissions(bin / "tool", fs::perms::owner_all);
    ::setenv("PATH", bin.string().c_str(), 1);
    const FoundExecutable found = find_executable("tool", base);
    CHECK(found.on_path);
    CHECK(fs::equivalent(found.path, bin / "tool"));
#else
    // Windows has no execute permission: a file next to the configuration is the program.
    throw vehicle_sil::unit::Skipped("every file is executable on Windows");
#endif
}

TEST_CASE(peer_reference_resolves_executable_and_describe_working_directory_from_peer_dir)
{
    const fs::path root = scratch("peer_ref_cwd");
    const fs::path vehicleDir = root / "vehicle";
    const fs::path peerDir = root / "peers" / "engine";
    const fs::path diagDir = root / "peers" / "diag";
    fs::create_directories(vehicleDir);
    fs::create_directories(peerDir);
    fs::create_directories(diagDir);

    const fs::path helperSrc(VEHICLE_SIL_PROCESS_HELPER);
    const std::string exeName = std::string("ecu") + helperSrc.extension().string();
    fs::copy_file(helperSrc, vehicleDir / exeName, fs::copy_options::overwrite_existing);
    fs::copy_file(helperSrc, peerDir / exeName, fs::copy_options::overwrite_existing);
#ifndef _WIN32
    fs::permissions(vehicleDir / exeName, fs::perms::owner_all);
    fs::permissions(peerDir / exeName, fs::perms::owner_all);
#endif

    // Same-named data file in BOTH directories with distinct steps so working directory is proven,
    // and command[1..] ("--out-file", "desc.json") is kept verbatim without path rewriting.
    {
        std::ofstream(vehicleDir / "desc.json")
            << R"({"vehicle_sil_ecu":1,"name":"DirectEcu","step_ns":10000000,"networks":[{"name":"CAN1","kind":"can","use":"raw","nodes":[]}]})";
        std::ofstream(peerDir / "desc.json")
            << R"({"vehicle_sil_ecu":1,"name":"Engine","step_ns":5000000,"networks":[{"name":"CAN1","kind":"can","use":"raw","nodes":[]}]})";
        std::ofstream(peerDir / "peer.yaml")
            << "vehicle_sil_peer: 1\nname: Engine\ncommand: [./" << exeName << ", --out-file, desc.json]\n";
        // Disabled peer whose executable is NOT built must not block batch check.
        std::ofstream(diagDir / "peer.yaml")
            << "vehicle_sil_peer: 1\nname: Diag\ncommand: [./not_built_diag_exe]\n";
        std::ofstream(vehicleDir / "simulation.yaml")
            << "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - { name: CAN1, kind: can }\n"
               "participants:\n"
               "  - peer: ../peers/engine/peer.yaml\n"
               "    step_ms: 5\n"
               "  - name: DirectEcu\n"
               "    command: [./" << exeName << ", --out-file, desc.json]\n"
               "    step_ms: 10\n"
               "  - peer: ../peers/diag/peer.yaml\n"
               "    enabled: false\n";
    }

    RunRequest req;
    req.host.config = process::utf8_from_path(vehicleDir / "simulation.yaml");
    const Checked checked = check_file(req);
    if (!checked.passed())
    {
        std::fprintf(stderr, "unexpected findings:\n%s\n", lines(checked.findings).c_str());
    }
    CHECK(checked.passed());
    CHECK(checked.participants.size() == 3);
    CHECK(checked.participants[0].status == ParticipantStatus::Described);
    CHECK(fs::equivalent(checked.participants[0].executable, peerDir / exeName));
    CHECK(checked.participants[0].ecu->description.step == std::chrono::milliseconds(5));
    CHECK(checked.participants[1].status == ParticipantStatus::Described);
    CHECK(fs::equivalent(checked.participants[1].executable, vehicleDir / exeName));
    CHECK(checked.participants[1].ecu->description.step == std::chrono::milliseconds(10));
    CHECK(checked.participants[2].status == ParticipantStatus::Disabled);
    CHECK(checked.peer_files.size() == 2);
    CHECK(checked.inputs_sha256.size() == 64);

    // JSON includes peer provenance, peer_files, and inputs_sha256.
    const std::string json = format_json(checked);
    CHECK(json.find("\"peer\": \"../peers/engine/peer.yaml\"") != std::string::npos);
    CHECK(json.find("\"inputs_sha256\": \"") != std::string::npos);
    CHECK(json.find("\"peer_files\": [") != std::string::npos);

    // Missing peer YAML on an enabled: false row MUST fail before start.
    {
        std::ofstream(vehicleDir / "broken_disabled.yaml")
            << "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - { name: CAN1, kind: can }\n"
               "participants:\n"
               "  - peer: ../peers/engine/peer.yaml\n"
               "  - peer: ../peers/missing/peer.yaml\n"
               "    enabled: false\n";
    }
    RunRequest brokenReq;
    brokenReq.host.config = process::utf8_from_path(vehicleDir / "broken_disabled.yaml");
    const Checked broken = check_file(brokenReq);
    CHECK(!broken.passed());
    CHECK(lines(broken.findings).find("peer-file") != std::string::npos);

    // peer + invalid explicit name ("") MUST be Skipped (never runs --describe) and emit no spurious duplicate-name.
    {
        std::ofstream(vehicleDir / "bad_explicit_name.yaml")
            << "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - { name: CAN1, kind: can }\n"
               "participants:\n"
               "  - peer: ../peers/engine/peer.yaml\n"
               "  - peer: ../peers/engine/peer.yaml\n"
               "    name: \"\"\n";
    }
    RunRequest badNameReq;
    badNameReq.host.config = process::utf8_from_path(vehicleDir / "bad_explicit_name.yaml");
    const Checked badName = check_file(badNameReq);
    CHECK(!badName.passed());
    CHECK(badName.participants.size() == 2);
    CHECK(badName.participants[0].status == ParticipantStatus::Described);
    CHECK(badName.participants[1].status == ParticipantStatus::Skipped);
    CHECK(lines(badName.findings).find("duplicate-name") == std::string::npos);
}

TEST_CASE(peer_reference_saved_descriptions_and_compare_commands_distinguish_base_dir)
{
    const fs::path root = scratch("peer_ref_saved_desc");
    const fs::path dirA = root / "a";
    const fs::path dirB = root / "b";
    fs::create_directories(dirA);
    fs::create_directories(dirB);

    const fs::path helperSrc(VEHICLE_SIL_PROCESS_HELPER);
    const std::string absExe = process::utf8_from_path(fs::absolute(helperSrc));
    {
        std::ofstream(dirA / "desc.json")
            << R"({"vehicle_sil_ecu":1,"name":"Engine","step_ns":5000000,"networks":[{"name":"CAN1","kind":"can","use":"raw","nodes":[]}]})";
        std::ofstream(dirB / "desc.json")
            << R"({"vehicle_sil_ecu":1,"name":"Engine","step_ns":20000000,"networks":[{"name":"CAN1","kind":"can","use":"raw","nodes":[]}]})";
        // Identical absolute executable and identical command array, differing ONLY in peer directory!
        std::ofstream(dirA / "peer.yaml")
            << "vehicle_sil_peer: 1\nname: Engine\ncommand: [\"" << absExe << "\", --out-file, desc.json]\n";
        std::ofstream(dirB / "peer.yaml")
            << "vehicle_sil_peer: 1\nname: Engine\ncommand: [\"" << absExe << "\", --out-file, desc.json]\n";
        std::ofstream(root / "sim_a.yaml")
            << "vehicle_sil_simulation: 3\nnetworks:\n  - { name: CAN1, kind: can }\nparticipants:\n  - peer: a/peer.yaml\n";
        std::ofstream(root / "sim_b.yaml")
            << "vehicle_sil_simulation: 3\nnetworks:\n  - { name: CAN1, kind: can }\nparticipants:\n  - peer: b/peer.yaml\n";
    }

    const fs::path descFile = root / "descriptions.json";
    RunRequest writeReq;
    writeReq.host.config = process::utf8_from_path(root / "sim_a.yaml");
    writeReq.host.write_descriptions = process::utf8_from_path(descFile);
    const Checked savedA = check_file(writeReq);
    CHECK(savedA.passed());
    CHECK(savedA.participants[0].ecu->description.step == std::chrono::milliseconds(5));

    // Reusing descriptions.json for sim_a.yaml hits cache (Described).
    RunRequest reuseA;
    reuseA.host.config = process::utf8_from_path(root / "sim_a.yaml");
    reuseA.host.descriptions = process::utf8_from_path(descFile);
    const Checked hitA = check_file(reuseA);
    CHECK(hitA.passed());
    CHECK(hitA.participants[0].status == ParticipantStatus::Described);

    // Switching to sim_b.yaml (same command + same executable, different peer working_directory)
    // MUST NOT reuse dirA's saved description (NotDescribed) and --compare-commands MUST report Changed!
    RunRequest switchB;
    switchB.host.config = process::utf8_from_path(root / "sim_b.yaml");
    switchB.host.descriptions = process::utf8_from_path(descFile);
    switchB.host.compare_commands = process::utf8_from_path(root / "sim_a.yaml");
    const Checked missB = check_file(switchB);
    CHECK(missB.participants[0].status == ParticipantStatus::NotDescribed);
    CHECK(missB.commands == CommandsCompared::Changed);
    CHECK(missB.compared_peer_files.size() == 1);
    CHECK(missB.compared_inputs_sha256 == savedA.inputs_sha256);
    const std::string missJson = format_json(missB);
    CHECK(missJson.find("\"compared_inputs_sha256\": \"" + savedA.inputs_sha256 + "\"") != std::string::npos);
    CHECK(missJson.find("\"compared_peer_files\": [") != std::string::npos);
}

TEST_CASE(peer_reference_same_target_set_symlink_retarget_changes_inputs_sha256)
{
    const fs::path root = scratch("peer_ref_retarget_set");
    const fs::path dirA = root / "A";
    const fs::path dirB = root / "B";
    fs::create_directories(dirA);
    fs::create_directories(dirB);

    const fs::path helperSrc(VEHICLE_SIL_PROCESS_HELPER);
    const std::string exeName = std::string("ecu") + helperSrc.extension().string();
    fs::copy_file(helperSrc, dirA / exeName, fs::copy_options::overwrite_existing);
    fs::copy_file(helperSrc, dirB / exeName, fs::copy_options::overwrite_existing);
#ifndef _WIN32
    fs::permissions(dirA / exeName, fs::perms::owner_all);
    fs::permissions(dirB / exeName, fs::perms::owner_all);
#endif

    // Byte-for-byte identical peer.yaml in A and B, resolving to different executables/cwds.
    const std::string identicalPeer =
        "vehicle_sil_peer: 1\nname: Engine\ncommand: [./" + exeName + ", --out-file, desc.json]\n";
    {
        std::ofstream(dirA / "desc.json")
            << R"({"vehicle_sil_ecu":1,"name":"Engine","step_ns":5000000,"networks":[{"name":"CAN1","kind":"can","use":"raw","nodes":[]}]})";
        std::ofstream(dirB / "desc.json")
            << R"({"vehicle_sil_ecu":1,"name":"Engine","step_ns":20000000,"networks":[{"name":"CAN1","kind":"can","use":"raw","nodes":[]}]})";
        std::ofstream(dirA / "peer.yaml") << identicalPeer;
        std::ofstream(dirB / "peer.yaml") << identicalPeer;
    }

    // Shared reference (Left + Left2 both writing A/peer.yaml) stays deduplicated to 1 entry.
    {
        std::ofstream(root / "shared.yaml")
            << "vehicle_sil_simulation: 3\n"
               "networks:\n  - { name: CAN1, kind: can }\n"
               "participants:\n"
               "  - name: Left\n    peer: A/peer.yaml\n"
               "  - name: Left2\n    peer: A/peer.yaml\n"
               "  - name: Right\n    peer: B/peer.yaml\n";
    }
    RunRequest sharedReq;
    sharedReq.host.config = process::utf8_from_path(root / "shared.yaml");
    CheckOptions fileOnly;
    fileOnly.file_only = true;
    const Checked sharedChecked = check_file(sharedReq, fileOnly);
    CHECK(sharedChecked.passed());
    CHECK(sharedChecked.peer_files.size() == 2);
    CHECK(sharedChecked.peer_files[0].peer == "A/peer.yaml");
    CHECK(sharedChecked.peer_files[1].peer == "B/peer.yaml");

#ifndef _WIN32
    // Left -> A/peer.yaml, Left2 -> A/peer.yaml, Right -> B/peer.yaml, Rear -> rear.yaml (symlink -> A/peer.yaml).
    const fs::path rearLink = root / "rear.yaml";
    fs::create_symlink(dirA / "peer.yaml", rearLink);
    {
        std::ofstream(root / "sim.yaml")
            << "vehicle_sil_simulation: 3\n"
               "networks:\n  - { name: CAN1, kind: can }\n"
               "participants:\n"
               "  - name: Left\n    peer: A/peer.yaml\n"
               "  - name: Left2\n    peer: A/peer.yaml\n"
               "  - name: Right\n    peer: B/peer.yaml\n"
               "  - name: Rear\n    peer: rear.yaml\n";
    }

    const fs::path descFile = root / "descriptions.json";
    RunRequest beforeReq;
    beforeReq.host.config = process::utf8_from_path(root / "sim.yaml");
    beforeReq.host.write_descriptions = process::utf8_from_path(descFile);
    const Checked before = check_file(beforeReq);
    CHECK(before.peer_files.size() == 3);
    CHECK(before.peer_files[0].peer == "A/peer.yaml");
    CHECK(before.peer_files[1].peer == "B/peer.yaml");
    CHECK(before.peer_files[2].peer == "rear.yaml");
    CHECK(before.peer_files[2].resolved_path == before.peer_files[0].resolved_path);
    CHECK(before.peer_files[0].sha256 == before.peer_files[1].sha256);
    CHECK(before.inputs_sha256.size() == 64);
    CHECK(fs::equivalent(before.participants[3].executable, dirA / exeName));

    // Retarget ONLY rear.yaml from A/peer.yaml to B/peer.yaml (sim.yaml untouched, identical peer bytes!).
    fs::remove(rearLink);
    fs::create_symlink(dirB / "peer.yaml", rearLink);

    RunRequest afterReq;
    afterReq.host.config = process::utf8_from_path(root / "sim.yaml");
    const Checked after = check_file(afterReq);
    CHECK(after.peer_files.size() == 3);
    CHECK(after.peer_files[2].peer == "rear.yaml");
    CHECK(after.peer_files[2].resolved_path == after.peer_files[1].resolved_path);
    CHECK(after.inputs_sha256 != before.inputs_sha256);
    CHECK(fs::equivalent(after.participants[3].executable, dirB / exeName));

    // Saved descriptions from before must NOT reuse A's description for Rear after retargeting to B.
    RunRequest cachedReq;
    cachedReq.host.config = process::utf8_from_path(root / "sim.yaml");
    cachedReq.host.descriptions = process::utf8_from_path(descFile);
    const Checked cached = check_file(cachedReq);
    CHECK(cached.participants[3].status == ParticipantStatus::NotDescribed);
#endif
}

TEST_CASE(peer_reference_legacy_saved_description_without_working_directory_is_not_reused_or_laundered)
{
    const fs::path root = scratch("peer_ref_legacy_desc");
    const fs::path dirA = root / "A";
    const fs::path dirB = root / "B";
    fs::create_directories(dirA);
    fs::create_directories(dirB);

    const fs::path helperSrc(VEHICLE_SIL_PROCESS_HELPER);
    const std::string absExe = process::utf8_from_path(fs::absolute(helperSrc));
    {
        std::ofstream(dirA / "desc.json")
            << R"({"vehicle_sil_ecu":1,"name":"Engine","step_ns":10000000,"networks":[{"name":"CAN1","kind":"can","use":"raw","nodes":[]}]})";
        std::ofstream(dirB / "desc.json")
            << R"({"vehicle_sil_ecu":1,"name":"Engine","step_ns":20000000,"networks":[{"name":"CAN1","kind":"can","use":"raw","nodes":[]}]})";
        const std::string directSim =
            "vehicle_sil_simulation: 3\n"
            "networks:\n  - { name: CAN1, kind: can }\n"
            "participants:\n"
            "  - name: Engine\n"
            "    step_ms: 10\n"
            "    command: [\"" +
            absExe + "\", --out-file, desc.json]\n";
        std::ofstream(dirA / "sim.yaml") << directSim;
        std::ofstream(dirB / "sim.yaml") << directSim;
        std::ofstream(dirB / "peer.yaml")
            << "vehicle_sil_peer: 1\nname: Engine\ncommand: [\"" << absExe << "\", --out-file, desc.json]\n";
        std::ofstream(dirB / "peer-sim.yaml")
            << "vehicle_sil_simulation: 3\n"
               "networks:\n  - { name: CAN1, kind: can }\n"
               "participants:\n"
               "  - peer: peer.yaml\n"
               "    step_ms: 10\n";
    }

    // Generate valid saved description for A (with working_directory) and confirm normal reuse still works.
    const fs::path aDesc = root / "a.json";
    RunRequest writeA;
    writeA.host.config = process::utf8_from_path(dirA / "sim.yaml");
    writeA.host.write_descriptions = process::utf8_from_path(aDesc);
    const Checked checkedA = check_file(writeA);
    CHECK(checkedA.passed());
    CHECK(checkedA.participants[0].status == ParticipantStatus::Described);

    RunRequest reuseA;
    reuseA.host.config = process::utf8_from_path(dirA / "sim.yaml");
    reuseA.host.descriptions = process::utf8_from_path(aDesc);
    const Checked hitA = check_file(reuseA);
    CHECK(hitA.passed());
    CHECK(hitA.participants[0].status == ParticipantStatus::Described);

    // Strip working_directory from A's saved description to build a legacy file (no working_directory key).
    const SavedDescriptions parsedA = read_saved_descriptions(aDesc);
    CHECK(parsedA.problem.empty() && parsedA.entries.size() == 1);
    const fs::path oldDesc = root / "old.json";
    {
        std::ifstream in(aDesc, std::ios::binary);
        std::string text((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
        const std::size_t keyPos = text.find("\"working_directory\"");
        CHECK(keyPos != std::string::npos);
        const std::size_t afterComma = text.find(',', keyPos);
        CHECK(afterComma != std::string::npos);
        text.erase(keyPos, afterComma - keyPos + 1);
        std::ofstream(oldDesc, std::ios::binary) << text;
    }

    // Legacy file without working_directory MUST drop to NotDescribed on direct B/sim.yaml and MUST NOT
    // launder A's output into copied.json under B's working_directory.
    const fs::path copiedDesc = root / "copied.json";
    RunRequest checkBWithOld;
    checkBWithOld.host.config = process::utf8_from_path(dirB / "sim.yaml");
    checkBWithOld.host.descriptions = process::utf8_from_path(oldDesc);
    checkBWithOld.host.write_descriptions = process::utf8_from_path(copiedDesc);
    const Checked bWithOld = check_file(checkBWithOld);
    CHECK(bWithOld.participants.size() == 1);
    CHECK(bWithOld.participants[0].status == ParticipantStatus::NotDescribed);
    const SavedDescriptions copied = read_saved_descriptions(copiedDesc);
    CHECK(copied.problem.empty() && copied.entries.empty());

    // B/peer-sim.yaml with copied.json also remains NotDescribed (cannot reuse laundered A description).
    RunRequest checkBPeerWithCopied;
    checkBPeerWithCopied.host.config = process::utf8_from_path(dirB / "peer-sim.yaml");
    checkBPeerWithCopied.host.descriptions = process::utf8_from_path(copiedDesc);
    const Checked bPeerWithCopied = check_file(checkBPeerWithCopied);
    CHECK(bPeerWithCopied.participants.size() == 1);
    CHECK(bPeerWithCopied.participants[0].status == ParticipantStatus::NotDescribed);

    // Live checks on both B configs catch the real step-mismatch (10ms vs 20ms).
    RunRequest liveBDirect;
    liveBDirect.host.config = process::utf8_from_path(dirB / "sim.yaml");
    const Checked bDirectLive = check_file(liveBDirect);
    CHECK(!bDirectLive.passed());
    CHECK(lines(bDirectLive.findings).find("step-mismatch") != std::string::npos);

    RunRequest liveBPeer;
    liveBPeer.host.config = process::utf8_from_path(dirB / "peer-sim.yaml");
    const Checked bPeerLive = check_file(liveBPeer);
    CHECK(!bPeerLive.passed());
    CHECK(lines(bPeerLive.findings).find("step-mismatch") != std::string::npos);
}

TEST_CASE(direct_write_descriptions_pins_pre_describe_working_directory_across_symlink_retarget)
{
#ifndef _WIN32
    const fs::path root = scratch("direct_write_desc_symlink_retarget");
    const fs::path dirA = root / "A";
    const fs::path dirB = root / "B";
    fs::create_directories(dirA);
    fs::create_directories(dirB);

    const fs::path current = root / "current";
    const fs::path aliasA = root / "aliasA";
    fs::create_symlink(dirA, current);
    fs::create_symlink(dirA, aliasA);

    const fs::path armed = root / "armed";
    const fs::path script = root / "describe_and_retarget.sh";
    {
        std::ofstream(script)
            << "#!/bin/sh\n"
               "set -eu\n"
               "cat \"$1\"\n"
               "if [ -f \"$4\" ]; then\n"
               "    rm -f \"$4\"\n"
               "    rm -f \"$2\"\n"
               "    ln -s \"$3\" \"$2\"\n"
               "fi\n";
        fs::permissions(script, fs::perms::owner_read | fs::perms::owner_write | fs::perms::owner_exec);
        std::ofstream(armed) << "1\n";

        std::ofstream(dirA / "desc.json")
            << R"({"vehicle_sil_ecu":1,"name":"Engine","step_ns":10000000,"networks":[{"name":"CAN1","kind":"can","use":"raw","nodes":[]}]})";
        std::ofstream(dirB / "desc.json")
            << R"({"vehicle_sil_ecu":1,"name":"Engine","step_ns":20000000,"networks":[{"name":"CAN1","kind":"can","use":"raw","nodes":[]}]})";

        const std::string cmdLine = "[\"" + process::utf8_from_path(fs::absolute(script)) +
                                    "\", \"desc.json\", \"" + process::utf8_from_path(fs::absolute(current)) +
                                    "\", \"" + process::utf8_from_path(fs::absolute(dirB)) + "\", \"" +
                                    process::utf8_from_path(fs::absolute(armed)) + "\"]";
        const std::string directSim =
            "vehicle_sil_simulation: 3\n"
            "networks:\n  - { name: CAN1, kind: can }\n"
            "participants:\n"
            "  - name: Engine\n"
            "    step_ms: 10\n"
            "    command: " +
            cmdLine + "\n";
        std::ofstream(dirA / "sim.yaml") << directSim;
        std::ofstream(dirB / "sim.yaml") << directSim;
        std::ofstream(dirB / "peer.yaml") << "vehicle_sil_peer: 1\nname: Engine\ncommand: " << cmdLine << "\n";
        std::ofstream(dirB / "peer-sim.yaml")
            << "vehicle_sil_simulation: 3\n"
               "networks:\n  - { name: CAN1, kind: can }\n"
               "participants:\n"
               "  - peer: peer.yaml\n"
               "    step_ms: 10\n";
    }

    // Run --write-descriptions through current/sim.yaml while current -> A; the child retargets
    // current -> B deterministically after reading A/desc.json and before exiting.
    const fs::path snapshot = root / "snapshot.json";
    RunRequest writeReq;
    writeReq.host.config = process::utf8_from_path(current / "sim.yaml");
    writeReq.host.write_descriptions = process::utf8_from_path(snapshot);
    const Checked written = check_file(writeReq);
    CHECK(written.passed());
    CHECK(written.participants.size() == 1);
    CHECK(written.participants[0].status == ParticipantStatus::Described);
    CHECK(fs::equivalent(current, dirB));

    // Saved working_directory must stay pinned to A (where --describe actually ran), not B.
    const SavedDescriptions parsed = read_saved_descriptions(snapshot);
    CHECK(parsed.problem.empty() && parsed.entries.size() == 1);
    CHECK(parsed.entries[0].working_directory == canonical_directory_utf8(dirA));

    // B (direct, peer-referenced, and current/sim.yaml now targeting B) must NOT reuse A's snapshot.
    for (const fs::path& bCfg : {dirB / "sim.yaml", dirB / "peer-sim.yaml", current / "sim.yaml"})
    {
        RunRequest cachedB;
        cachedB.host.config = process::utf8_from_path(bCfg);
        cachedB.host.descriptions = process::utf8_from_path(snapshot);
        const Checked res = check_file(cachedB);
        CHECK(res.participants.size() == 1);
        CHECK(res.participants[0].status == ParticipantStatus::NotDescribed);
    }

    // Live check on B direct and B peer catches the actual 10ms vs 20ms step-mismatch.
    for (const fs::path& bCfg : {dirB / "sim.yaml", dirB / "peer-sim.yaml"})
    {
        RunRequest liveB;
        liveB.host.config = process::utf8_from_path(bCfg);
        const Checked res = check_file(liveB);
        CHECK(!res.passed());
        CHECK(lines(res.findings).find("step-mismatch") != std::string::npos);
    }

    // Same-entity aliases pointing to A still reuse the saved snapshot cleanly.
    for (const fs::path& aCfg : {dirA / "sim.yaml", aliasA / "sim.yaml"})
    {
        RunRequest reuseA;
        reuseA.host.config = process::utf8_from_path(aCfg);
        reuseA.host.descriptions = process::utf8_from_path(snapshot);
        const Checked res = check_file(reuseA);
        CHECK(res.passed());
        CHECK(res.participants.size() == 1);
        CHECK(res.participants[0].status == ParticipantStatus::Described);
    }
#endif
}

TEST_CASE(direct_relative_executables_pin_pre_describe_base_across_symlink_retarget)
{
#ifndef _WIN32
    // With kMaxDescribeConcurrency = 6, participant P7 runs only after at least one of P1..P6
    // completes and retargets current -> B. Relative command[0] ("./p7.sh") must stay pinned to A's
    // canonical directory instead of resolving through the retargeted current symlink to B/p7.sh.
    const fs::path root = scratch("direct_rel_exe_symlink_retarget");
    const fs::path dirA = root / "A";
    const fs::path dirB = root / "B";
    fs::create_directories(dirA);
    fs::create_directories(dirB);

    const fs::path current = root / "current";
    fs::create_symlink(dirA, current);

    const auto make_exec = [](const fs::path& file, const std::string& body) {
        std::ofstream(file) << body;
        fs::permissions(file, fs::perms::owner_read | fs::perms::owner_write | fs::perms::owner_exec);
    };

    const std::string dirBStr = process::utf8_from_path(fs::absolute(dirB));
    const std::string curStr = process::utf8_from_path(fs::absolute(current));
    const std::string swapper =
        "#!/bin/sh\n"
        "set -eu\n"
        "name=\"$1\"\n"
        "printf '{\"vehicle_sil_ecu\":1,\"name\":\"%s\",\"step_ns\":10000000,\"networks\":[{\"name\":\"CAN1\",\"kind\":\"can\",\"use\":\"raw\",\"nodes\":[]}]}\\n' \"$name\"\n"
        "ln -s \"" +
        dirBStr + "\" \"" + curStr + ".next.$$\"\n"
        "if ! mv -Tf \"" +
        curStr + ".next.$$\" \"" + curStr + "\" 2>/dev/null; then\n"
        "    rm -f \"" +
        curStr + ".next.$$\"\n"
        "    ln -sfn \"" +
        dirBStr + "\" \"" + curStr + "\"\n"
        "fi\n";

    // P1..P6 swap current -> B before exiting; P7 fails in A (20ms) and would falsely pass in B (10ms).
    make_exec(dirA / "p_swap.sh", swapper);
    make_exec(dirB / "p_swap.sh", swapper);
    make_exec(dirA / "p7.sh",
              "#!/bin/sh\n"
              "printf '{\"vehicle_sil_ecu\":1,\"name\":\"P7\",\"step_ns\":20000000,\"networks\":[{\"name\":\"CAN1\",\"kind\":\"can\",\"use\":\"raw\",\"nodes\":[]}]}\\n'\n");
    make_exec(dirB / "p7.sh",
              "#!/bin/sh\n"
              "printf '{\"vehicle_sil_ecu\":1,\"name\":\"P7\",\"step_ns\":10000000,\"networks\":[{\"name\":\"CAN1\",\"kind\":\"can\",\"use\":\"raw\",\"nodes\":[]}]}\\n'\n");

    std::string sim = "vehicle_sil_simulation: 3\nnetworks:\n  - { name: CAN1, kind: can }\nparticipants:\n";
    for (int i = 1; i <= 6; ++i)
    {
        sim += "  - name: P" + std::to_string(i) + "\n    step_ms: 10\n    command: [\"./p_swap.sh\", \"P" +
               std::to_string(i) + "\"]\n";
    }
    sim += "  - name: P7\n    step_ms: 10\n    command: [\"./p7.sh\"]\n";
    std::ofstream(dirA / "sim.yaml") << sim;
    std::ofstream(dirB / "sim.yaml") << sim;

    const fs::path snapshot = root / "snapshot.json";
    RunRequest writeReq;
    writeReq.host.config = process::utf8_from_path(current / "sim.yaml");
    writeReq.host.write_descriptions = process::utf8_from_path(snapshot);
    const Checked checked = check_file(writeReq);

    CHECK(fs::equivalent(current, dirB));
    CHECK(!checked.passed());
    CHECK(lines(checked.findings).find("step-mismatch") != std::string::npos);
    CHECK(checked.participants.size() == 7);
    CHECK(fs::equivalent(checked.participants[6].executable, dirA / "p7.sh"));

    const SavedDescriptions parsed = read_saved_descriptions(snapshot);
    CHECK(parsed.problem.empty() && parsed.entries.size() == 7);
    const std::string canonA = canonical_directory_utf8(dirA);
    for (const SavedDescription& entry : parsed.entries)
    {
        CHECK(entry.working_directory == canonA);
    }

    // Saved snapshot from A reuses all 7 entries (including P7 -> step-mismatch) on A/sim.yaml,
    // and never leaks onto B/sim.yaml.
    RunRequest reuseA;
    reuseA.host.config = process::utf8_from_path(dirA / "sim.yaml");
    reuseA.host.descriptions = process::utf8_from_path(snapshot);
    const Checked hitA = check_file(reuseA);
    CHECK(!hitA.passed());
    CHECK(lines(hitA.findings).find("step-mismatch") != std::string::npos);
    CHECK(hitA.participants.size() == 7);
    CHECK(hitA.participants[6].status == ParticipantStatus::Described);

    RunRequest reuseB;
    reuseB.host.config = process::utf8_from_path(dirB / "sim.yaml");
    reuseB.host.descriptions = process::utf8_from_path(snapshot);
    const Checked missB = check_file(reuseB);
    CHECK(missB.participants.size() == 7);
    CHECK(missB.participants[6].status == ParticipantStatus::NotDescribed);
#endif
}
