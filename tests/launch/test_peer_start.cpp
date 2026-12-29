// SPDX-License-Identifier: MIT
//
// Individual peer Start (vehicle-sil v0.15.0 operation 02):
// - §0.3 resolve-first peer reader consistency across symlink retargets
// - §5 pre-describe expected version checks, ExecutableIdentity same-size/same-mtime swap
//   detection (during --describe and pre-spawn), fallback content hash, and SelectionPrerequisite
// - §9 all counterexamples and next valid operations (missing peer vs missing standby exe,
//   same-name different-cwd, legacy saved descriptions never substituted, portless/single-CAN/
//   empty-vehicle/0-peer-Run/all-standby, X/Y + explicit + multiport + 3-vs-2 + same-name wrong
//   kind, 2-bus active occupant + scoped conflicts + strict + 07 pre-spawn revalidation,
//   10 active + 1 standby batch invariance + fixed-scenario failure + initial inputs handoff)
#include "launch_test_util.hpp"
#include "silkit_test_util.hpp"
#include "time_commands_internal.hpp"
#include "usecases/check_describe.hpp"
#include "usecases/local_peer.hpp"
#include "usecases/peer_start.hpp"
#include "usecases/sha256.hpp"

#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/config/connect.hpp"
#include "vehicle_sil/config/detail/individual_start.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/launch/checked.hpp"
#include "vehicle_sil/launch/probe.hpp"
#include "vehicle_sil/launch/request.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/runner/detail/runner.hpp"
#include "vehicle_sil/runner/run_controls.hpp"
#include "vehicle_sil/runner/run_plan.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <functional>
#include <future>
#include <limits>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::config;
using namespace vehicle_sil::config::detail;
using namespace vehicle_sil::launch;
using namespace vehicle_sil::launch::detail;

namespace {

fs::path scratch(const std::string& name)
{
    const fs::path dir = fs::path(VEHICLE_SIL_LAUNCH_SCRATCH) / "peer_start" / name;
    fs::remove_all(dir);
    fs::create_directories(dir);
    return dir;
}

void write_text(const fs::path& path, const std::string& content)
{
    fs::create_directories(path.parent_path());
    std::ofstream out(path, std::ios::binary | std::ios::trunc);
    out << content;
    CHECK(static_cast<bool>(out));
}

fs::path copy_helper(const fs::path& dir, const std::string& stem = "ecu")
{
    fs::create_directories(dir);
    const fs::path helper_src(VEHICLE_SIL_PROCESS_HELPER);
    const fs::path dst = dir / (stem + helper_src.extension().string());
    fs::copy_file(helper_src, dst, fs::copy_options::overwrite_existing);
#ifndef _WIN32
    fs::permissions(dst, fs::perms::owner_all);
#endif
    return dst;
}

bool has_code(const std::vector<Finding>& findings, const std::string& code,
              std::optional<Severity> severity = std::nullopt)
{
    return std::any_of(findings.begin(), findings.end(), [&](const Finding& f) {
        return f.code == code && (!severity || f.severity == *severity);
    });
}

std::string make_can_ecu_json(const std::string& name, std::int64_t step_ms, const std::string& net_name,
                              std::optional<int> j1939_addr = std::nullopt, bool with_map = true,
                              bool with_initial_inputs = false, bool with_control = true, bool late_join = false)
{
    std::string features = "[";
    bool first_feat = true;
    const auto add_feat = [&](const char* f) {
        if (!first_feat)
        {
            features += ",";
        }
        first_feat = false;
        features += std::string("\"") + f + "\"";
    };
    if (with_map)
    {
        add_feat("map-network");
    }
    if (with_initial_inputs)
    {
        add_feat("initial-inputs");
    }
    if (late_join)
    {
        add_feat("autonomous-late-join");
    }
    features += "]";

    std::string net_json;
    if (!net_name.empty())
    {
        if (j1939_addr)
        {
            net_json = "{\"name\":\"" + net_name + "\",\"kind\":\"can\",\"use\":\"j1939\",\"nodes\":[{\"address\":" +
                       std::to_string(*j1939_addr) +
                       ",\"j1939_name\":null,\"arbitrary_address_capable\":false}]}";
        }
        else
        {
            net_json = "{\"name\":\"" + net_name + "\",\"kind\":\"can\",\"use\":\"raw\",\"nodes\":[]}";
        }
    }

    std::string control_json;
    if (with_control || with_initial_inputs)
    {
        control_json = ",\"control\":{\"transport\":\"silkit\",\"wire_version\":" +
                       std::to_string(control::wire::kVersion) +
                       "},\"variables\":["
                       "{\"name\":\"rpm_cmd\",\"type\":\"real\",\"causality\":\"input\",\"unit\":\"rpm\","
                       "\"min\":0,\"max\":6000,\"step\":null,\"description\":\"\",\"items\":[]},"
                       "{\"name\":\"rpm_actual\",\"type\":\"real\",\"causality\":\"output\",\"unit\":\"rpm\","
                       "\"min\":null,\"max\":null,\"step\":null,\"description\":\"\",\"items\":[]},"
                       "{\"name\":\"mode\",\"type\":\"enum\",\"causality\":\"parameter\",\"unit\":\"\","
                       "\"min\":null,\"max\":null,\"step\":null,\"description\":\"\","
                       "\"items\":[{\"name\":\"off\",\"value\":0},{\"name\":\"on\",\"value\":1}]}"
                       "]";
    }

    return "{\"vehicle_sil_ecu\":1,\"vehicle_sil\":\"" + std::string(vehicle_sil::version()) + "\",\"name\":\"" +
           name + "\",\"step_ns\":" + std::to_string(step_ms * 1000000LL) + ",\"features\":" + features +
           ",\"networks\":[" + net_json + "]" + control_json + "}";
}

struct DescribeSpy
{
    std::size_t calls = 0;
    std::vector<std::string> names{};
    std::vector<std::vector<std::string>> args{};
    std::vector<fs::path> executables{};

    DescribeSource wrap(DescribeSource inner)
    {
        return [this, inner = std::move(inner)](const ParticipantConfig& p, const fs::path& exe,
                                                const std::vector<std::string>& a) -> std::optional<DescribeRun> {
            ++calls;
            names.push_back(p.name);
            args.push_back(a);
            executables.push_back(exe);
            return inner(p, exe, a);
        };
    }
};

} // namespace

TEST_CASE(peer_start_resolve_first_peer_reader_and_missing_peer_vs_missing_standby_exe)
{
    const fs::path root = scratch("resolve_first_and_missing");
    const fs::path dir_a = root / "peer_a";
    const fs::path dir_b = root / "peer_b";
    const fs::path vehicle_dir = root / "vehicle";
    const fs::path diag_dir = root / "diag";
    fs::create_directories(dir_a);
    fs::create_directories(dir_b);
    fs::create_directories(vehicle_dir);
    fs::create_directories(diag_dir);

    write_text(dir_a / "peer.yaml", "vehicle_sil_peer: 1\nname: PeerA\ncommand: [./ecu_a]\n");
    write_text(dir_b / "peer.yaml", "vehicle_sil_peer: 1\nname: PeerB\ncommand: [./ecu_b]\n");

#ifndef _WIN32
    // Resolve-first peer reader: symlink retarget A -> B always returns consistent (text, resolved_path, base_dir).
    const fs::path link = root / "active_peer.yaml";
    fs::create_symlink(dir_a / "peer.yaml", link);
    const PeerFileReader reader = peer_files_in_directory(root);
    std::string problem;
    auto doc1 = reader("active_peer.yaml", problem);
    CHECK(doc1.has_value());
    CHECK(doc1->text.find("PeerA") != std::string::npos);
    CHECK(fs::equivalent(doc1->resolved_path, dir_a / "peer.yaml"));
    CHECK(fs::equivalent(doc1->base_dir, dir_a));

    fs::remove(link);
    fs::create_symlink(dir_b / "peer.yaml", link);
    problem.clear();
    auto doc2 = reader("active_peer.yaml", problem);
    CHECK(doc2.has_value());
    CHECK(doc2->text.find("PeerB") != std::string::npos);
    CHECK(fs::equivalent(doc2->resolved_path, dir_b / "peer.yaml"));
    CHECK(fs::equivalent(doc2->base_dir, dir_b));

    // Missing file preserves existing diagnostic message.
    problem.clear();
    CHECK(!reader("does_not_exist.yaml", problem).has_value());
    CHECK(problem.find("does not exist") != std::string::npos);
#endif

    // Missing peer YAML fails at config load (0 describes).
    const fs::path engine_dir = root / "engine";
    const fs::path engine_exe = copy_helper(engine_dir, "engine_ecu");
    write_text(engine_dir / "desc.json", make_can_ecu_json("Engine", 10, "HydraulicCAN"));
    write_text(engine_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Engine\ncommand: [./" + engine_exe.filename().string() +
                   ", --out-file, desc.json]\n");

    const fs::path missing_peer_cfg = vehicle_dir / "missing_peer.yaml";
    write_text(missing_peer_cfg,
               "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - { name: HydraulicCAN, kind: can }\n"
               "participants:\n"
               "  - { peer: ../engine/peer.yaml }\n"
               "  - { peer: ../diag/missing.yaml, enabled: false }\n");

    DescribeSpy spy;
    {
        IndividualStartRequest req;
        req.vehicle_config_path = process::utf8_from_path(missing_peer_cfg);
        req.registered_name = "Engine";
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, vehicle_dir));
        const IndividualStartPreparation prep = prepare_individual_start(req, opts);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, "peer-file", Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});
    }

    // Missing standby executable: batch check_file PASSES (0 describes for disabled D),
    // individual Start REJECTS with "executable" (0 describes), then after building D's exe
    // individual Start SUCCEEDS with exactly 1 live describe in D's peer cwd.
    const std::string diag_exe_name = std::string("diag_ecu") + fs::path(VEHICLE_SIL_PROCESS_HELPER).extension().string();
    write_text(diag_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + diag_exe_name + ", --out-file, desc.json]\n");
    write_text(diag_dir / "desc.json", make_can_ecu_json("Diag", 5, "CAN0"));
    const fs::path x_cfg = vehicle_dir / "X.yaml";
    write_text(x_cfg,
               "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - { name: HydraulicCAN, kind: can }\n"
               "participants:\n"
               "  - { peer: ../engine/peer.yaml }\n"
               "  - { peer: ../diag/peer.yaml, enabled: false }\n");

    RunRequest batch_req;
    batch_req.host.config = process::utf8_from_path(x_cfg);
    const Checked batch = check_file(batch_req);
    CHECK(batch.passed());
    CHECK(batch.participants.size() == 2);
    CHECK(batch.participants[0].status == ParticipantStatus::Described);
    CHECK(batch.participants[1].status == ParticipantStatus::Disabled);

    spy = {};
    {
        IndividualStartRequest req;
        req.vehicle_config_path = process::utf8_from_path(x_cfg);
        req.registered_name = "Diag";
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, vehicle_dir));
        const IndividualStartPreparation prep = prepare_individual_start(req, opts);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, "executable", Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});
    }

    // Build D's executable -> next individual Start succeeds with 1 describe, peer cwd, and --map-network.
    const fs::path diag_exe = copy_helper(diag_dir, "diag_ecu");
    spy = {};
    {
        IndividualStartRequest req;
        req.vehicle_config_path = process::utf8_from_path(x_cfg);
        req.registered_name = "Diag";
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, vehicle_dir));
        const IndividualStartPreparation prep = prepare_individual_start(req, opts);
        CHECK(prep.ready());
        CHECK_EQ(spy.calls, std::size_t{1});
        CHECK(spy.names.front() == std::string("Diag"));
        CHECK(fs::equivalent(spy.executables.front(), diag_exe));
        // Verify --describe --name Diag was passed verbatim after command[1..].
        const auto& passed_args = spy.args.front();
        CHECK(passed_args.size() >= 3);
        CHECK(passed_args[passed_args.size() - 3] == std::string("--describe"));
        CHECK(passed_args[passed_args.size() - 2] == std::string("--name"));
        CHECK(passed_args[passed_args.size() - 1] == std::string("Diag"));
        CHECK(fs::equivalent(process::path_from_utf8(prep.prepared->executable_identity.working_directory), diag_dir));
        const std::vector<std::string> map_args = map_network_arguments(prep.prepared->effective_participant);
        CHECK_EQ(map_args.size(), std::size_t{2});
        CHECK(map_args[0] == std::string("--map-network"));
        CHECK(map_args[1] == std::string("HydraulicCAN=CAN0"));
        // Batch config preserved in run_fixed_config (Diag stays enabled=false).
        CHECK(prep.prepared->is_initial_run);
        CHECK(prep.prepared->run_fixed_config.has_value());
        CHECK(prep.prepared->run_fixed_config->participants[1].enabled == false);
        CHECK(prep.prepared->initial_timing.has_value());
        CHECK_EQ(prep.prepared->initial_timing->time_step_ms, std::int64_t{5});
    }
}

TEST_CASE(peer_start_same_name_different_cwd_version_mismatch_and_stale_selection)
{
    const fs::path root = scratch("version_and_selection");
    const fs::path peer_dir = root / "diag";
    const fs::path alt_dir = root / "diag_alt";
    const fs::path vehicle_dir = root / "vehicle";
    const fs::path diag_exe = copy_helper(peer_dir, "diag");
    const fs::path alt_exe = copy_helper(alt_dir, "diag");
    (void)alt_exe;

    write_text(peer_dir / "desc.json", make_can_ecu_json("Diag", 10, "CAN0"));
    write_text(alt_dir / "desc.json", make_can_ecu_json("Diag", 20, "CAN0"));
    write_text(peer_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + diag_exe.filename().string() +
                   ", --out-file, desc.json]\n");
    write_text(alt_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + diag_exe.filename().string() +
                   ", --out-file, desc.json]\n");

    const fs::path y_cfg = vehicle_dir / "Y.yaml";
    const std::string y_yaml =
        "vehicle_sil_simulation: 3\n"
        "networks:\n"
        "  - { name: HydraulicCAN, kind: can }\n"
        "  - { name: ServiceCAN, kind: can }\n"
        "participants:\n"
        "  - { peer: ../diag/peer.yaml, enabled: false }\n";
    write_text(y_cfg, y_yaml);

    // Expected file_sha256 mismatch rejects BEFORE any describe (0 describes).
    DescribeSpy spy;
    {
        IndividualStartRequest req;
        req.vehicle_config_path = process::utf8_from_path(y_cfg);
        req.registered_name = "Diag";
        req.expected_file_sha256 = std::string(64, '0');
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, vehicle_dir));
        const IndividualStartPreparation prep = prepare_individual_start(req, opts);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, "config-version-mismatch", Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});
    }

    // Expected peer_sha256 mismatch for standalone peer rejects BEFORE any describe (0 describes).
    spy = {};
    {
        IndividualStartRequest req;
        req.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        req.expected_peer_sha256 = std::string(64, 'f');
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, peer_dir));
        const IndividualStartPreparation prep = prepare_individual_start(req, opts);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, "peer-version-mismatch", Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});
    }

    // Same executable name in different cwd produces distinct step & working_directory (live describe).
    {
        IndividualStartRequest req_a;
        req_a.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        const IndividualStartPreparation prep_a = prepare_individual_start(req_a);
        CHECK(prep_a.ready());
        CHECK_EQ(prep_a.prepared->initial_timing->time_step_ms, std::int64_t{10});

        IndividualStartRequest req_b;
        req_b.unregistered_peer_path = process::utf8_from_path(alt_dir / "peer.yaml");
        const IndividualStartPreparation prep_b = prepare_individual_start(req_b);
        CHECK(prep_b.ready());
        CHECK_EQ(prep_b.prepared->initial_timing->time_step_ms, std::int64_t{10}); // capped by kDefaultTimeStepMs=10
        CHECK(prep_b.prepared->result.ecu->description.step == std::chrono::milliseconds(20));
        CHECK(prep_a.prepared->executable_identity.working_directory !=
              prep_b.prepared->executable_identity.working_directory);
    }

    // SelectionRequired -> stale selection prerequisite (modified config or manager) rejected with 0 describes;
    // resubmission with matching prerequisite + valid explicit bus succeeds.
    IndividualStartRequest sel_req;
    sel_req.expected_manager_id = "mgr-1";
    sel_req.current_manager_id = "mgr-1";
    sel_req.vehicle_config_path = process::utf8_from_path(y_cfg);
    sel_req.registered_name = "Diag";
    const IndividualStartPreparation first = prepare_individual_start(sel_req);
    CHECK(first.status == IndividualStartStatus::SelectionRequired);
    CHECK(!first.prepared.has_value());
    CHECK(first.selection_prerequisite.has_value());
    CHECK_EQ(first.pending_choices.size(), std::size_t{1});
    CHECK_EQ(first.pending_choices[0].candidate_buses.size(), std::size_t{2});

    // Valid resubmission with prerequisite succeeds.
    {
        IndividualStartRequest retry = sel_req;
        retry.expected_selection = first.selection_prerequisite;
        retry.explicit_assignments = {{"CAN0", "ServiceCAN"}};
        const IndividualStartPreparation ok = prepare_individual_start(retry);
        CHECK(ok.ready());
        CHECK_EQ(ok.resolved_assignments.size(), std::size_t{1});
        CHECK(ok.resolved_assignments[0].simulation_bus == std::string("ServiceCAN"));
    }

    // Mutating Y.yaml invalidates the old SelectionPrerequisite BEFORE --describe (0 describes).
    write_text(y_cfg, y_yaml + "# edited\n");
    spy = {};
    {
        IndividualStartRequest stale = sel_req;
        stale.expected_selection = first.selection_prerequisite;
        stale.explicit_assignments = {{"CAN0", "ServiceCAN"}};
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, vehicle_dir));
        const IndividualStartPreparation rejected = prepare_individual_start(stale, opts);
        CHECK(rejected.status == IndividualStartStatus::Rejected);
        CHECK(has_code(rejected.findings, "selection-stale", Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});
    }
}

TEST_CASE(peer_start_executable_identity_detects_same_size_same_mtime_swap_and_fallback_hash)
{
    const fs::path root = scratch("exe_identity");
    const fs::path peer_dir = root / "diag";
    const fs::path diag_exe = copy_helper(peer_dir, "diag");
    write_text(peer_dir / "desc.json", make_can_ecu_json("Diag", 10, "CAN0"));
    write_text(peer_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + diag_exe.filename().string() +
                   ", --out-file, desc.json]\n");

    // Helper that atomically replaces `target` with a brand-new file of IDENTICAL byte size and
    // IDENTICAL last_write_time (mtime), so ExecutableStamp alone is identical.
    const auto replace_same_size_same_mtime = [](const fs::path& target) {
        const auto orig_time = fs::last_write_time(target);
        const fs::path tmp = target.parent_path() / (target.filename().string() + ".new");
        fs::copy_file(target, tmp, fs::copy_options::overwrite_existing);
#ifndef _WIN32
        fs::permissions(tmp, fs::perms::owner_all);
#endif
        fs::last_write_time(tmp, orig_time);
        fs::rename(tmp, target);
    };

    // 1. Mid-describe replacement: same size & same mtime -> ExecutableStamp matches, but
    //    ExecutableIdentity detects inode/ctime change and rejects with "executable-changed".
    {
        const auto stamp_before = executable_stamp(diag_exe);
        CHECK(stamp_before.has_value());

        IndividualStartRequest req;
        req.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        IndividualStartOptions opts;
        const DescribeSource live = describe_by_running(5000ms, peer_dir);
        opts.describe = [&](const ParticipantConfig& p, const fs::path& exe,
                            const std::vector<std::string>& args) -> std::optional<DescribeRun> {
            auto r = live(p, exe, args);
            replace_same_size_same_mtime(exe);
            return r;
        };
        const IndividualStartPreparation prep = prepare_individual_start(req, opts);
        const auto stamp_after = executable_stamp(diag_exe);
        CHECK(stamp_after.has_value());
        CHECK(*stamp_before == *stamp_after); // Proves ExecutableStamp alone could NOT detect this!
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, "executable-changed", Severity::Error));
    }

    // 2. Clean preparation succeeds; then same-size/same-mtime swap right before spawn is caught by
    //    revalidate_prepared_individual_start(), and the next fresh preparation recovers cleanly.
    IndividualStartRequest req;
    req.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
    const IndividualStartPreparation prepared = prepare_individual_start(req);
    CHECK(prepared.ready());

    IndividualRevalidationContext rev_ctx;
    rev_ctx.vehicle_config = nullptr;
    rev_ctx.default_base = peer_dir;
    CHECK(revalidate_prepared_individual_start(*prepared.prepared, rev_ctx).ok);

    replace_same_size_same_mtime(diag_exe);
    const IndividualRevalidationResult after_swap =
        revalidate_prepared_individual_start(*prepared.prepared, rev_ctx);
    CHECK(!after_swap.ok);
    CHECK(has_code(after_swap.findings, "executable-changed", Severity::Error));

    // Next legitimate prepare + revalidate succeeds.
    const IndividualStartPreparation recovered = prepare_individual_start(req);
    CHECK(recovered.ready());
    CHECK(revalidate_prepared_individual_start(*recovered.prepared, rev_ctx).ok);

    // 3. Fallback single-target SHA-256 verification when OS identity is unavailable.
    const fs::path dummy = root / "fallback_bin";
    write_text(dummy, "ABCD1234");
    const auto orig_time = fs::last_write_time(dummy);
    auto id1 = executable_identity(dummy, canonical_directory_utf8(root));
    CHECK(id1.has_value());
    id1->has_os_identity = false;
    CHECK(finalize_executable_identity(*id1).empty());
    CHECK_EQ(id1->content_sha256.size(), std::size_t{64});

    write_text(dummy, "WXYZ1234"); // Same length, different bytes.
    fs::last_write_time(dummy, orig_time);
    auto id2 = executable_identity(dummy, canonical_directory_utf8(root));
    CHECK(id2.has_value());
    id2->has_os_identity = false;
    CHECK(finalize_executable_identity(*id2).empty());
    CHECK(id1->content_sha256 != id2->content_sha256);
}

TEST_CASE(peer_start_approved_standalone_discovery_without_vehicle)
{
    const auto root = scratch("approved_standalone");
    const auto exe = copy_helper(root, "diag");
    const auto yaml = "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + exe.filename().string() +
                      ", --out-file, desc.json]\n";
    write_text(root / "peer.yaml", yaml);
    write_text(root / "desc.json", make_can_ecu_json("Diag", 10, "CAN0"));
    const auto path = canonical_inputs_path(fs::canonical(root / "peer.yaml"));
    std::vector<Finding> findings;
    CHECK(!read_approved_peer(path, sha256_hex(yaml + "#"), findings));
    CHECK(has_code(findings, "peer-version-mismatch", Severity::Error));
    findings.clear();
    auto peer = read_approved_peer(path, sha256_hex(yaml), findings);
    CHECK(peer.has_value());
    peer->enabled = true;
    const auto live = describe_by_running(5000ms, peer->base_dir);
    int calls = 0;
    const DescribeSource counted = [&](const auto&... args) {
        ++calls;
        return live(args...);
    };
    CHECK(!describe_approved_peer(*peer, peer->base_dir, counted, {}).result.ecu);
    CHECK(!describe_approved_peer(*peer, peer->base_dir, counted, [](const auto&, const auto&) {
        return false;
    }).result.ecu);
    CHECK_EQ(calls, 0);
    const auto report = describe_approved_peer(*peer, peer->base_dir, counted,
        [&](const fs::path& resolved, const ExecutableIdentity& identity) {
            return fs::equivalent(resolved, exe) && identity.working_directory == canonical_directory_utf8(root);
        });
    CHECK_EQ(calls, 1);
    CHECK(report.result.ecu && report.identity_before && report.identity_before == report.identity_after);
}

TEST_CASE(peer_start_standalone_portless_single_can_empty_vehicle_zero_peer_run_and_all_standby)
{
    const fs::path root = scratch("standalone_and_zero_run");
    const fs::path portless_dir = root / "portless";
    const fs::path can_dir = root / "single_can";
    const fs::path vehicle_dir = root / "vehicle";
    const fs::path portless_exe = copy_helper(portless_dir, "portless");
    const fs::path can_exe = copy_helper(can_dir, "can_ecu");

    write_text(portless_dir / "desc.json", make_can_ecu_json("Portless", 10, ""));
    write_text(portless_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Portless\ncommand: [./" + portless_exe.filename().string() +
                   ", --out-file, desc.json]\n");

    write_text(can_dir / "desc.json", make_can_ecu_json("SingleCan", 5, "CAN0"));
    write_text(can_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: SingleCan\ncommand: [./" + can_exe.filename().string() +
                   ", --out-file, desc.json]\n");

    // 1. Standalone portless peer -> empty effective_buses.
    {
        IndividualStartRequest req;
        req.unregistered_peer_path = process::utf8_from_path(portless_dir / "peer.yaml");
        const IndividualStartPreparation prep = prepare_individual_start(req);
        CHECK(prep.ready());
        CHECK(prep.prepared->effective_buses.empty());
        CHECK(prep.prepared->resolved_assignments.empty());
        CHECK(prep.prepared->is_initial_run);
        CHECK(prep.prepared->initial_timing.has_value());
        CHECK_EQ(prep.prepared->initial_timing->time_step_ms, std::int64_t{10});
    }

    // 2. Standalone CAN peer -> ephemeral virtual bus derived.
    {
        IndividualStartRequest req;
        req.unregistered_peer_path = process::utf8_from_path(can_dir / "peer.yaml");
        const IndividualStartPreparation prep = prepare_individual_start(req);
        CHECK(prep.ready());
        CHECK_EQ(prep.prepared->effective_buses.size(), std::size_t{1});
        CHECK(prep.prepared->effective_buses[0].name == std::string("CAN0"));
        CHECK(prep.prepared->run_fixed_config.has_value());
        CHECK(prep.prepared->run_fixed_config->participants.empty());
        CHECK_EQ(prep.prepared->run_fixed_config->networks.size(), std::size_t{1});
        CHECK_EQ(prep.prepared->initial_timing->time_step_ms, std::int64_t{5});
    }

    // 3. Empty vehicle (0 buses) -> standalone CAN peer rejected (no bus synthesis when vehicle selected).
    const fs::path empty_vehicle = vehicle_dir / "empty.yaml";
    write_text(empty_vehicle,
               "vehicle_sil_simulation: 3\n"
               "networks: []\n"
               "participants:\n"
               "  - { peer: ../portless/peer.yaml, enabled: false }\n");
    {
        IndividualStartRequest req;
        req.vehicle_config_path = process::utf8_from_path(empty_vehicle);
        req.unregistered_peer_path = process::utf8_from_path(can_dir / "peer.yaml");
        const IndividualStartPreparation prep = prepare_individual_start(req);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, "no-compatible-bus", Severity::Error));
    }

    // 4. 0-occupant existing Run -> uses fixed Run bus table, never replans initial_timing,
    //    rejects if fixed bus table has no matching bus, succeeds on fixed Run bus.
    {
        SimulationConfig zero_run_cfg;
        zero_run_cfg.networks.push_back(NetworkConfig{"RunCAN", NetworkKind::Can, 1, true, std::nullopt, {}});

        IndividualStartRequest req;
        req.expected_run_id = "run-42";
        req.current_run_id = "run-42";
        req.run_config = &zero_run_cfg;
        req.run_participant_base = vehicle_dir;
        req.unregistered_peer_path = process::utf8_from_path(can_dir / "peer.yaml");
        const IndividualStartPreparation prep = prepare_individual_start(req);
        CHECK(prep.ready());
        CHECK(!prep.prepared->is_initial_run);
        CHECK(!prep.prepared->initial_timing.has_value());
        CHECK_EQ(prep.resolved_assignments.size(), std::size_t{1});
        CHECK(prep.resolved_assignments[0].simulation_bus == std::string("RunCAN"));
    }

    // 5. All-standby vehicle: batch check_file rejects (no-required-participant), individual Start succeeds.
    const fs::path standby_cfg = vehicle_dir / "all_standby.yaml";
    write_text(standby_cfg,
               "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - { name: HydraulicCAN, kind: can }\n"
               "participants:\n"
               "  - { peer: ../single_can/peer.yaml, enabled: false }\n");
    {
        RunRequest batch_req;
        batch_req.host.config = process::utf8_from_path(standby_cfg);
        const Checked batch = check_file(batch_req);
        CHECK(!batch.passed());
        CHECK(has_code(batch.findings, "no-required-participant", Severity::Error));

        IndividualStartRequest req;
        req.vehicle_config_path = process::utf8_from_path(standby_cfg);
        req.registered_name = "SingleCan";
        const IndividualStartPreparation prep = prepare_individual_start(req);
        CHECK(prep.ready());
        CHECK(prep.prepared->is_initial_run);
        CHECK(prep.prepared->run_fixed_config->participants[0].enabled == false);
    }
}

TEST_CASE(peer_start_x_y_explicit_multiport_wrong_kind_and_reserved_args)
{
    const fs::path root = scratch("xy_and_reserved_args");
    const fs::path diag_dir = root / "diag";
    const fs::path multi_dir = root / "multi";
    const fs::path vehicle_dir = root / "vehicle";
    const fs::path diag_exe = copy_helper(diag_dir, "diag");
    const fs::path multi_exe = copy_helper(multi_dir, "multi");

    write_text(diag_dir / "desc.json", make_can_ecu_json("Diag", 10, "CAN0"));
    write_text(diag_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + diag_exe.filename().string() +
                   ", --out-file, desc.json]\n");

    // 3 CAN ports on 2 CAN buses -> insufficient-distinct-buses (never SelectionRequired).
    write_text(multi_dir / "desc.json",
               "{\"vehicle_sil_ecu\":1,\"vehicle_sil\":\"" + std::string(vehicle_sil::version()) +
                   "\",\"name\":\"Multi\",\"step_ns\":10000000,\"features\":[\"map-network\"],"
                   "\"control\":{\"transport\":\"silkit\",\"wire_version\":" +
                   std::to_string(control::wire::kVersion) +
                   "},\"networks\":["
                   "{\"name\":\"C0\",\"kind\":\"can\",\"use\":\"raw\",\"nodes\":[]},"
                   "{\"name\":\"C1\",\"kind\":\"can\",\"use\":\"raw\",\"nodes\":[]},"
                   "{\"name\":\"C2\",\"kind\":\"can\",\"use\":\"raw\",\"nodes\":[]}"
                   "]}");
    write_text(multi_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Multi\ncommand: [./" + multi_exe.filename().string() +
                   ", --out-file, desc.json]\n");

    const fs::path y_cfg = vehicle_dir / "Y.yaml";
    write_text(y_cfg,
               "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - { name: HydraulicCAN, kind: can }\n"
               "  - { name: ServiceCAN, kind: can }\n"
               "participants:\n"
               "  - { peer: ../diag/peer.yaml, enabled: false, network_names: { ServiceCAN: CAN0 } }\n");

    // Saved network_names on Y picks ServiceCAN automatically.
    {
        IndividualStartRequest req;
        req.vehicle_config_path = process::utf8_from_path(y_cfg);
        req.registered_name = "Diag";
        const IndividualStartPreparation prep = prepare_individual_start(req);
        CHECK(prep.ready());
        CHECK(prep.resolved_assignments[0].simulation_bus == std::string("ServiceCAN"));
    }

    // 3 CAN ports against 2 CAN buses -> rejected immediately, NOT SelectionRequired.
    {
        IndividualStartRequest req;
        req.vehicle_config_path = process::utf8_from_path(y_cfg);
        req.unregistered_peer_path = process::utf8_from_path(multi_dir / "peer.yaml");
        const IndividualStartPreparation prep = prepare_individual_start(req);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, "insufficient-distinct-buses", Severity::Error));
    }

    // Same-name wrong-kind bus (LIN named CAN0 beside CAN bus) rejects without silent fallback;
    // explicit valid bus assignment succeeds.
    const fs::path mixed_cfg = vehicle_dir / "mixed_kind.yaml";
    write_text(mixed_cfg,
               "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - { name: CAN0, kind: lin }\n"
               "  - { name: HydraulicCAN, kind: can }\n"
               "participants:\n"
               "  - { peer: ../diag/peer.yaml, enabled: false }\n");
    {
        IndividualStartRequest req;
        req.vehicle_config_path = process::utf8_from_path(mixed_cfg);
        req.registered_name = "Diag";
        const IndividualStartPreparation bad = prepare_individual_start(req);
        CHECK(bad.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad.findings, "kind-mismatch", Severity::Error));

        req.explicit_assignments = {{"CAN0", "HydraulicCAN"}};
        const IndividualStartPreparation ok = prepare_individual_start(req);
        CHECK(ok.ready());
        CHECK(ok.resolved_assignments[0].simulation_bus == std::string("HydraulicCAN"));
    }

    // #877 reserved argument --initial-inputs (both space and = forms) rejected in standalone peer
    // BEFORE --describe (0 describes).
    for (const std::string& arg_yaml :
         {std::string("[./" + diag_exe.filename().string() + ", --initial-inputs, init.bin]"),
          std::string("[./" + diag_exe.filename().string() + ", --initial-inputs=init.bin]")})
    {
        const fs::path bad_peer = diag_dir / "bad_reserved.yaml";
        write_text(bad_peer, "vehicle_sil_peer: 1\nname: BadDiag\ncommand: " + arg_yaml + "\n");
        DescribeSpy spy;
        IndividualStartRequest req;
        req.unregistered_peer_path = process::utf8_from_path(bad_peer);
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, diag_dir));
        const IndividualStartPreparation prep = prepare_individual_start(req, opts);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, "launcher-argument", Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});
    }
}

TEST_CASE(peer_start_two_bus_occupant_scoped_conflicts_and_pre_spawn_revalidation)
{
    const fs::path root = scratch("two_bus_and_revalidation");
    const fs::path diag_dir = root / "diag";
    const fs::path diag_exe = copy_helper(diag_dir, "diag");

    write_text(diag_dir / "desc.json", make_can_ecu_json("Diag", 10, "CAN0", /*j1939_addr=*/0x10));
    write_text(diag_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + diag_exe.filename().string() +
                   ", --out-file, desc.json]\n");

    // Active Run fixed config: HydraulicCAN + OtherCAN; active occupant A is on both buses with
    // J1939 address 0x10 on HydraulicCAN and an unrelated J1939/LIN/variable setup on OtherCAN.
    SimulationConfig run_cfg;
    run_cfg.networks.push_back(NetworkConfig{"HydraulicCAN", NetworkKind::Can, 1, true, std::nullopt, {}});
    run_cfg.networks.push_back(NetworkConfig{"OtherCAN", NetworkKind::Can, 2, true, std::nullopt, {}});
    ParticipantConfig p_a;
    p_a.name = "ActiveA";
    p_a.command = {"./active_a"};
    p_a.enabled = true;
    run_cfg.participants.push_back(p_a);
    ParticipantConfig p_d;
    p_d.name = "Diag";
    p_d.command = {"./" + diag_exe.filename().string(), "--out-file", "desc.json"};
    p_d.base_dir = diag_dir;
    p_d.enabled = false;
    p_d.network_names.push_back(NetworkName{"HydraulicCAN", "CAN0", 5});
    run_cfg.participants.push_back(p_d);

    ActiveOccupant occ_a;
    occ_a.effective_participant = p_a;
    occ_a.result.status = ParticipantStatus::Described;
    occ_a.result.ecu = read_description(
        "{\"vehicle_sil_ecu\":1,\"vehicle_sil\":\"" + std::string(vehicle_sil::version()) +
        "\",\"name\":\"ActiveA\",\"step_ns\":10000000,\"features\":[\"map-network\"],"
        "\"networks\":["
        "{\"name\":\"HydraulicCAN\",\"kind\":\"can\",\"use\":\"j1939\",\"nodes\":[{\"address\":16,\"j1939_name\":null,\"arbitrary_address_capable\":false}]},"
        "{\"name\":\"OtherCAN\",\"kind\":\"can\",\"use\":\"j1939\",\"nodes\":[{\"address\":32,\"j1939_name\":null,\"arbitrary_address_capable\":false}]}"
        "]}");

    // 1. Conflict on HydraulicCAN (both address 0x10) rejects D with 1 describe for D and 0 for A.
    std::vector<ActiveOccupant> occupants{occ_a};
    DescribeSpy spy;
    {
        IndividualStartRequest req;
        req.expected_run_id = "run-1";
        req.current_run_id = "run-1";
        req.run_config = &run_cfg;
        req.run_participant_base = root;
        req.occupants = occupants;
        req.registered_name = "Diag";
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, root));
        const IndividualStartPreparation prep = prepare_individual_start(req, opts);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, "address-conflict", Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{1});
        CHECK(spy.names.front() == std::string("Diag"));
    }

    // 2. Resolve conflict (Diag uses 0x20) -> D succeeds; then pre-spawn revalidation catches:
    //    - same-name reservation/occupant appearing
    //    - new conflicting occupant appearing (NO fallback to OtherCAN!)
    //    - Run change, Run stopping, scenario running
    write_text(diag_dir / "desc.json", make_can_ecu_json("Diag", 10, "CAN0", /*j1939_addr=*/0x20));
    IndividualStartRequest ok_req;
    ok_req.expected_manager_id = "mgr-A";
    ok_req.current_manager_id = "mgr-A";
    ok_req.expected_run_id = "run-1";
    ok_req.current_run_id = "run-1";
    ok_req.run_config = &run_cfg;
    ok_req.run_participant_base = root;
    ok_req.occupants = occupants;
    ok_req.registered_name = "Diag";
    const IndividualStartPreparation ready = prepare_individual_start(ok_req);
    CHECK(ready.ready());

    IndividualRevalidationContext rev;
    rev.expected_manager_id = "mgr-A";
    rev.current_manager_id = "mgr-A";
    rev.expected_run_id = "run-1";
    rev.current_run_id = "run-1";
    rev.vehicle_config = &run_cfg;
    rev.default_base = root;
    rev.occupants = occupants;
    CHECK(revalidate_prepared_individual_start(*ready.prepared, rev).ok);

    // Run changed before spawn -> rejected.
    {
        IndividualRevalidationContext bad = rev;
        bad.current_run_id = "run-2";
        const auto r = revalidate_prepared_individual_start(*ready.prepared, bad);
        CHECK(!r.ok);
        CHECK(has_code(r.findings, "run-changed", Severity::Error));
    }

    // Run stopping before spawn -> rejected.
    {
        IndividualRevalidationContext bad = rev;
        bad.run_stopping = true;
        const auto r = revalidate_prepared_individual_start(*ready.prepared, bad);
        CHECK(!r.ok);
        CHECK(has_code(r.findings, "run-stopping", Severity::Error));
    }

    // Scenario started before spawn -> rejected.
    {
        IndividualRevalidationContext bad = rev;
        bad.scenario_running = true;
        const auto r = revalidate_prepared_individual_start(*ready.prepared, bad);
        CHECK(!r.ok);
    }

    // Conflicting occupant takes address 0x20 on HydraulicCAN right before spawn -> rejected (no
    // silent fallback to OtherCAN!).
    {
        ActiveOccupant occ_conflict;
        occ_conflict.effective_participant.name = "LateB";
        occ_conflict.effective_participant.command = {"./late_b"};
        occ_conflict.effective_participant.enabled = true;
        occ_conflict.result.status = ParticipantStatus::Described;
        occ_conflict.result.ecu = read_description(make_can_ecu_json("LateB", 10, "HydraulicCAN", 0x20));
        std::vector<ActiveOccupant> updated = occupants;
        updated.push_back(occ_conflict);

        IndividualRevalidationContext bad = rev;
        bad.occupants = updated;
        const auto r = revalidate_prepared_individual_start(*ready.prepared, bad);
        CHECK(!r.ok);
        CHECK(has_code(r.findings, "address-conflict", Severity::Error));
    }

    // Same-name occupant started concurrently -> rejected.
    {
        ActiveOccupant dup;
        dup.effective_participant = ready.prepared->effective_participant;
        dup.result = ready.prepared->result;
        std::vector<ActiveOccupant> updated = occupants;
        updated.push_back(dup);
        IndividualRevalidationContext bad = rev;
        bad.occupants = updated;
        const auto r = revalidate_prepared_individual_start(*ready.prepared, bad);
        CHECK(!r.ok);
        CHECK(has_code(r.findings, "name-conflict", Severity::Error));
    }
}

TEST_CASE(peer_start_ten_active_plus_standby_batch_invariance_and_initial_inputs_handoff)
{
    const fs::path root = scratch("ten_plus_standby_and_inputs");
    const fs::path vehicle_dir = root / "vehicle";
    const fs::path diag_dir = root / "diag";
    fs::create_directories(vehicle_dir);
    fs::create_directories(diag_dir);

    std::string participants_yaml;
    for (int i = 0; i < 10; ++i)
    {
        const std::string name = "Ecu" + std::to_string(i);
        const fs::path pdir = root / ("ecu_" + std::to_string(i));
        const fs::path exe = copy_helper(pdir, "ecu");
        write_text(pdir / "desc.json", make_can_ecu_json(name, 5, "VehicleCAN", 0x10 + i));
        write_text(pdir / "peer.yaml",
                   "vehicle_sil_peer: 1\nname: " + name + "\ncommand: [./" + exe.filename().string() +
                       ", --out-file, desc.json]\n");
        participants_yaml += "  - { peer: ../ecu_" + std::to_string(i) + "/peer.yaml }\n";
    }

    const fs::path diag_exe = copy_helper(diag_dir, "diag");
    write_text(diag_dir / "desc.json",
               make_can_ecu_json("Diag", 2, "CAN0", /*j1939_addr=*/0x40, /*with_map=*/true,
                                 /*with_initial_inputs=*/true, /*with_control=*/true));
    write_text(diag_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + diag_exe.filename().string() +
                   ", --out-file, desc.json]\n");
    participants_yaml += "  - { peer: ../diag/peer.yaml, enabled: false }\n";

    const fs::path veh_cfg = vehicle_dir / "fleet.yaml";
    write_text(veh_cfg,
               "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - { name: VehicleCAN, kind: can }\n"
               "participants:\n" +
                   participants_yaml);

    // 1. Batch check_file runs 10 describes (0 for standby Diag) and keeps step 5ms (ignoring Diag's 2ms).
    RunRequest batch_req;
    batch_req.host.config = process::utf8_from_path(veh_cfg);
    const Checked batch = check_file(batch_req);
    CHECK(batch.passed());
    CHECK_EQ(batch.participants.size(), std::size_t{11});
    std::size_t described_count = 0;
    for (std::size_t i = 0; i < 10; ++i)
    {
        CHECK(batch.participants[i].status == ParticipantStatus::Described);
        ++described_count;
    }
    CHECK_EQ(described_count, std::size_t{10});
    CHECK(batch.participants[10].status == ParticipantStatus::Disabled);
    CHECK(batch.run_timing.has_value());
    CHECK_EQ(batch.run_timing->time_step_ms, std::int64_t{5});

    // 2. Fixed scenario referencing standby Diag still fails with scenario-variable.
    const fs::path sc_path = vehicle_dir / "sc.yaml";
    write_text(sc_path,
               "vehicle_sil_scenario: 2\n"
               "steps:\n"
               "  - at_ms: 0\n"
               "    set: { Diag.rpm_cmd: 1000 }\n");
    RunRequest sc_req = batch_req;
    sc_req.intent.scenario = process::utf8_from_path(sc_path);
    const Checked sc_checked = check_file(sc_req);
    CHECK(!sc_checked.passed());
    CHECK(has_code(sc_checked.findings, "scenario-variable", Severity::Error));

    // 3. Individual Start for Diag in the active 10-ECU Run:
    //    - runs ONLY 1 describe (for Diag, 0 for the 10 active ECUs)
    //    - validates initial inputs against MappedSchema (rejects read-only output / out-of-range)
    //    - delivers valid initial inputs once via take_once() to target Diag.
    std::vector<ActiveOccupant> active_ten;
    active_ten.reserve(10);
    for (std::size_t i = 0; i < 10; ++i)
    {
        active_ten.push_back(ActiveOccupant{batch.config->participants[i], batch.participants[i]});
    }

    // Unauthorized request rejected with 0 describes.
    {
        DescribeSpy spy;
        IndividualStartRequest req;
        req.authorized = false;
        req.expected_run_id = "run-10";
        req.current_run_id = "run-10";
        req.run_config = &*batch.config;
        req.run_participant_base = batch.participant_base;
        req.occupants = active_ten;
        req.registered_name = "Diag";
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, batch.participant_base));
        const auto prep = prepare_individual_start(req, opts);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, "not-authorized", Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});
    }

    // Invalid initial input (read-only output variable) -> rejected.
    {
        IndividualStartRequest req;
        req.expected_run_id = "run-10";
        req.current_run_id = "run-10";
        req.run_config = &*batch.config;
        req.run_participant_base = batch.participant_base;
        req.occupants = active_ten;
        req.registered_name = "Diag";
        req.initial_inputs = {control::Write{"rpm_actual", 1500.0}};
        const auto prep = prepare_individual_start(req);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, "initial-input-not-writable", Severity::Error));
    }

    // Valid initial inputs -> 1 describe, --map-network VehicleCAN=CAN0, batch config untouched,
    // and initial_inputs delivered exactly once.
    {
        DescribeSpy spy;
        IndividualStartRequest req;
        req.expected_run_id = "run-10";
        req.current_run_id = "run-10";
        req.run_config = &*batch.config;
        req.run_participant_base = batch.participant_base;
        req.occupants = active_ten;
        req.registered_name = "Diag";
        req.initial_inputs = {control::Write{"rpm_cmd", 1800.0}, control::Write{"mode", std::int64_t{1}}};
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, batch.participant_base));
        IndividualStartPreparation prep = prepare_individual_start(req, opts);
        CHECK(prep.ready());
        CHECK_EQ(spy.calls, std::size_t{1});
        CHECK(spy.names.front() == std::string("Diag"));
        CHECK(batch.config->participants[10].enabled == false); // Batch config untouched.
        CHECK_EQ(prep.resolved_assignments.size(), std::size_t{1});
        CHECK(prep.resolved_assignments[0].simulation_bus == std::string("VehicleCAN"));
        CHECK(prep.prepared->initial_inputs.has_value());
        CHECK(prep.prepared->initial_inputs->target_name == std::string("Diag"));
        const auto once = prep.prepared->initial_inputs->take_once();
        CHECK(once.has_value());
        CHECK_EQ(once->size(), std::size_t{2});
        CHECK((*once)[0].name == std::string("rpm_cmd"));
        CHECK(!prep.prepared->initial_inputs->take_once().has_value()); // Delivered once only.
    }
}

TEST_CASE(peer_start_selection_prerequisite_tracks_overrides_and_existing_run_checks_expected_variant)
{
    const fs::path root = scratch("overrides_and_variant");
    const fs::path diag_dir = root / "diag";
    const fs::path vehicle_dir = root / "vehicle";
    const fs::path diag_exe = copy_helper(diag_dir, "diag");
    write_text(diag_dir / "desc.json", make_can_ecu_json("Diag", 10, "CAN0"));
    write_text(diag_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + diag_exe.filename().string() +
                   ", --out-file, desc.json]\n");

    const fs::path veh_cfg = vehicle_dir / "variants.yaml";
    write_text(veh_cfg,
               "vehicle_sil_simulation: 3\n"
               "variants:\n"
               "  v1: {}\n"
               "  v2: {}\n"
               "networks:\n"
               "  - { name: Bus1, kind: can }\n"
               "  - { name: Bus2, kind: can }\n"
               "participants:\n"
               "  - { name: Other, command: [./missing_other] }\n"
               "  - { name: Third, command: [./missing_third] }\n"
               "  - { peer: ../diag/peer.yaml, enabled: false }\n");

    // 1. SelectionRequired captures normalized overrides (disable/enable/manual).
    IndividualStartRequest base_req;
    base_req.vehicle_config_path = process::utf8_from_path(veh_cfg);
    base_req.overrides.variant = "v1";
    base_req.overrides.disable = {"Third", "Other", "Other"};
    base_req.registered_name = "Diag";
    const IndividualStartPreparation first = prepare_individual_start(base_req);
    CHECK(first.status == IndividualStartStatus::SelectionRequired);
    CHECK(first.selection_prerequisite.has_value());
    CHECK((first.selection_prerequisite->override_disable == std::vector<std::string>{"Other", "Third"}));

    // Semantically equivalent reordered/deduplicated overrides pass with matching prerequisite.
    {
        IndividualStartRequest equiv = base_req;
        equiv.overrides.disable = {"Other", "Third"};
        equiv.explicit_assignments = {{"CAN0", "Bus1"}};
        equiv.expected_selection = first.selection_prerequisite;
        const IndividualStartPreparation ok = prepare_individual_start(equiv);
        CHECK(ok.ready());
        CHECK(ok.prepared->run_fixed_config.has_value());
        CHECK(!ok.prepared->run_fixed_config->participants[0].enabled);
        CHECK(!ok.prepared->run_fixed_config->participants[1].enabled);
    }

    // Mutating overrides (disable / enable / manual) rejects BEFORE --describe with selection-stale.
    for (const auto& mutate : std::vector<std::function<void(EnabledOverrides&)>>{
             [](EnabledOverrides& o) { o.disable.clear(); },
             [](EnabledOverrides& o) { o.disable = {"Other"}; },
             [](EnabledOverrides& o) {
                 o.disable = {"Other"};
                 o.enable = {"Third"};
             },
             [](EnabledOverrides& o) {
                 o.disable = {"Other"};
                 o.manual = {"Third"};
             },
         })
    {
        DescribeSpy spy;
        IndividualStartRequest stale = base_req;
        mutate(stale.overrides);
        stale.explicit_assignments = {{"CAN0", "Bus1"}};
        stale.expected_selection = first.selection_prerequisite;
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, vehicle_dir));
        const IndividualStartPreparation rejected = prepare_individual_start(stale, opts);
        CHECK(rejected.status == IndividualStartStatus::Rejected);
        CHECK(has_code(rejected.findings, "selection-stale", Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});
    }

    // Fresh request with updated overrides (without stale prerequisite) succeeds cleanly.
    {
        IndividualStartRequest fresh = base_req;
        fresh.overrides.disable.clear();
        fresh.explicit_assignments = {{"CAN0", "Bus1"}};
        const IndividualStartPreparation ok = prepare_individual_start(fresh);
        CHECK(ok.ready());
        CHECK(ok.prepared->run_fixed_config->participants[0].enabled);
    }

    // 2. Existing Run (`has_run == true`): expected_variant mismatch rejects BEFORE --describe with
    //    config-version-mismatch; matching expected_variant succeeds.
    SimulationConfig run_cfg;
    run_cfg.variant = "v1";
    run_cfg.networks.push_back(NetworkConfig{"Bus1", NetworkKind::Can, 1, true, std::nullopt, {}});
    ParticipantConfig p_diag;
    p_diag.name = "Diag";
    p_diag.command = {"./" + diag_exe.filename().string(), "--out-file", "desc.json"};
    p_diag.base_dir = diag_dir;
    p_diag.enabled = false;
    run_cfg.participants.push_back(p_diag);

    {
        DescribeSpy spy;
        IndividualStartRequest req;
        req.expected_run_id = "run-v1";
        req.current_run_id = "run-v1";
        req.run_config = &run_cfg;
        req.run_participant_base = vehicle_dir;
        req.registered_name = "Diag";
        req.expected_variant = "v2";
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, vehicle_dir));
        const IndividualStartPreparation rejected = prepare_individual_start(req, opts);
        CHECK(rejected.status == IndividualStartStatus::Rejected);
        CHECK(has_code(rejected.findings, "config-version-mismatch", Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});

        req.expected_variant = "v1";
        const IndividualStartPreparation ok = prepare_individual_start(req, opts);
        CHECK(ok.ready());
        CHECK_EQ(spy.calls, std::size_t{1});
    }
}

TEST_CASE(peer_start_initial_vehicle_checks_network_codecs_before_describe)
{
    const fs::path root = scratch("network_codecs");
    const fs::path diag_dir = root / "diag";
    const fs::path vehicle_dir = root / "vehicle";
    const fs::path diag_exe = copy_helper(diag_dir, "diag");
    write_text(diag_dir / "desc.json", make_can_ecu_json("Diag", 10, "CAN0"));
    write_text(diag_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + diag_exe.filename().string() +
                   ", --out-file, desc.json]\n");

    write_text(vehicle_dir / "codecs/broken.yaml", "not_a_codec: 123\n");
    write_text(vehicle_dir / "codecs/dup1.yaml",
               "vehicle_sil_codec: 1\n"
               "messages:\n"
               "  - name: DupMsg\n"
               "    pgn: 0xFF40\n"
               "    length: 8\n"
               "    signals:\n"
               "      - { name: A, start_bit: 0, length: 8 }\n");
    write_text(vehicle_dir / "codecs/dup2.yaml",
               "vehicle_sil_codec: 1\n"
               "messages:\n"
               "  - name: DupMsgOther\n"
               "    pgn: 0xFF40\n"
               "    length: 8\n"
               "    signals:\n"
               "      - { name: B, start_bit: 0, length: 8 }\n");

    struct CodecCase
    {
        std::string name;
        std::string codecs_yaml;
        std::string expected_code;
    };
    const std::vector<CodecCase> bad_cases = {
        {"missing", "[codecs/missing.yaml]", "scenario-codec-file"},
        {"broken", "[codecs/broken.yaml]", "scenario-codec"},
        {"conflict", "[codecs/dup1.yaml, codecs/dup2.yaml]", "scenario-codec-conflict"},
    };
    for (const CodecCase& c : bad_cases)
    {
        const fs::path cfg = vehicle_dir / (c.name + ".yaml");
        write_text(cfg,
                   "vehicle_sil_simulation: 3\n"
                   "networks:\n"
                   "  - { name: CAN0, kind: can, codecs: " +
                       c.codecs_yaml +
                       " }\n"
                       "participants:\n"
                       "  - { peer: ../diag/peer.yaml, enabled: false }\n");
        DescribeSpy spy;
        IndividualStartRequest req;
        req.vehicle_config_path = process::utf8_from_path(cfg);
        req.registered_name = "Diag";
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, vehicle_dir));
        const IndividualStartPreparation prep = prepare_individual_start(req, opts);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, c.expected_code, Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});
    }

    // Valid codec passes and runs 1 describe.
    const fs::path valid_cfg = vehicle_dir / "valid.yaml";
    write_text(valid_cfg,
               "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - { name: CAN0, kind: can, codecs: [codecs/dup1.yaml] }\n"
               "participants:\n"
               "  - { peer: ../diag/peer.yaml, enabled: false }\n");
    {
        DescribeSpy spy;
        IndividualStartRequest req;
        req.vehicle_config_path = process::utf8_from_path(valid_cfg);
        req.registered_name = "Diag";
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, vehicle_dir));
        const IndividualStartPreparation prep = prepare_individual_start(req, opts);
        CHECK(prep.ready());
        CHECK_EQ(spy.calls, std::size_t{1});
    }
}

TEST_CASE(peer_start_initial_input_int64_above_2pow53_and_relative_revalidate_and_external_outside)
{
    const fs::path root = scratch("int64_revalidate_external");
    const fs::path diag_dir = root / "diag";
    const fs::path vehicle_dir = root / "vehicle";
    const fs::path diag_exe = copy_helper(diag_dir, "diag");
    const fs::path direct_exe = copy_helper(vehicle_dir, "direct_ecu");

    // 1. Exact 64-bit integer initial-input range check above 2^53 (9007199254740992).
    write_text(diag_dir / "desc.json",
               "{\"vehicle_sil_ecu\":1,\"vehicle_sil\":\"" + std::string(vehicle_sil::version()) +
                   "\",\"name\":\"Diag\",\"step_ns\":10000000,"
                   "\"features\":[\"map-network\",\"initial-inputs\"],"
                   "\"networks\":[{\"name\":\"CAN0\",\"kind\":\"can\",\"use\":\"raw\",\"nodes\":[]}],"
                   "\"control\":{\"transport\":\"silkit\",\"wire_version\":" +
                   std::to_string(control::wire::kVersion) +
                   "},\"variables\":["
                   "{\"name\":\"v_big\",\"type\":\"integer\",\"causality\":\"input\",\"unit\":\"\","
                   "\"min\":0,\"max\":9007199254740992,\"step\":null,\"description\":\"\",\"items\":[]},"
                   "{\"name\":\"v_empty\",\"type\":\"integer\",\"causality\":\"input\",\"unit\":\"\","
                   "\"min\":0.2,\"max\":0.8,\"step\":null,\"description\":\"\",\"items\":[]}"
                   "]}");
    write_text(diag_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + diag_exe.filename().string() +
                   ", --out-file, desc.json]\n");

    constexpr std::int64_t kTwoPow53 = 9007199254740992LL;
    {
        IndividualStartRequest req;
        req.unregistered_peer_path = process::utf8_from_path(diag_dir / "peer.yaml");
        req.initial_inputs = {control::Write{"v_big", kTwoPow53 + 1}};
        const IndividualStartPreparation bad = prepare_individual_start(req);
        CHECK(bad.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad.findings, "initial-input-value", Severity::Error));

        req.initial_inputs = {control::Write{"v_empty", std::int64_t{0}}};
        const IndividualStartPreparation bad_empty = prepare_individual_start(req);
        CHECK(bad_empty.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad_empty.findings, "initial-input-value", Severity::Error));

        req.initial_inputs = {control::Write{"v_big", kTwoPow53}};
        const IndividualStartPreparation ok = prepare_individual_start(req);
        CHECK(ok.ready());
    }

    // 2. prepare_individual_start() allows YAML networks[].external metadata in pure SIL, while
    //    active request.outside excludes that bus from auto-selection and rejects explicit targeting.
    write_text(vehicle_dir / "direct_desc.json", make_can_ecu_json("DirectEcu", 10, "CAN0"));
    const fs::path ext_cfg = vehicle_dir / "ext.yaml";
    write_text(ext_cfg,
               "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - name: HydraulicCAN\n"
               "    kind: can\n"
               "    external:\n"
               "      bitrate: 500000\n"
               "  - name: ServiceCAN\n"
               "    kind: can\n"
               "participants:\n"
               "  - name: DirectEcu\n"
               "    command: [./" +
                   direct_exe.filename().string() +
                   ", --out-file, direct_desc.json]\n"
                   "    enabled: false\n");

    IndividualStartPreparation prepared_direct;
    {
        IndividualStartRequest req;
        req.vehicle_config_path = process::utf8_from_path(ext_cfg);
        req.registered_name = "DirectEcu";
        req.explicit_assignments = {{"CAN0", "HydraulicCAN"}};
        prepared_direct = prepare_individual_start(req);
        CHECK(prepared_direct.ready());
        CHECK_EQ(prepared_direct.resolved_assignments.size(), std::size_t{1});
        CHECK(prepared_direct.resolved_assignments[0].simulation_bus == std::string("HydraulicCAN"));

        // Active outside connection on HydraulicCAN disqualifies the Run from pure SIL individual
        // Start BEFORE --describe (0 describes), even though ServiceCAN is virtual.
        DescribeSpy out_spy;
        const std::vector<std::string> outside{"HydraulicCAN"};
        req.outside = outside;
        IndividualStartOptions out_opts;
        out_opts.describe = out_spy.wrap(describe_by_running(5000ms, vehicle_dir));
        const IndividualStartPreparation bad_out = prepare_individual_start(req, out_opts);
        CHECK(bad_out.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad_out.findings, "external-bus-connected", Severity::Error));
        CHECK_EQ(out_spy.calls, std::size_t{0});

        req.explicit_assignments.clear();
        const IndividualStartPreparation bad_auto = prepare_individual_start(req, out_opts);
        CHECK(bad_auto.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad_auto.findings, "external-bus-connected", Severity::Error));
        CHECK_EQ(out_spy.calls, std::size_t{0});

        // Clearing active outside recovers pure SIL Start.
        req.outside = {};
        req.explicit_assignments = {{"CAN0", "ServiceCAN"}};
        const IndividualStartPreparation recovered = prepare_individual_start(req);
        CHECK(recovered.ready());
        CHECK(recovered.resolved_assignments[0].simulation_bus == std::string("ServiceCAN"));
    }

    // 3. revalidate_prepared_individual_start() with relative ctx.default_base (and symlink dir alias)
    //    succeeds without false-positive executable-changed.
    {
        std::error_code ec;
        const fs::path rel_vehicle_dir = fs::relative(vehicle_dir, fs::current_path(ec), ec);
        if (!ec && !rel_vehicle_dir.empty() && rel_vehicle_dir.is_relative())
        {
            IndividualRevalidationContext rev;
            rev.vehicle_config = &*prepared_direct.prepared->run_fixed_config;
            rev.default_base = rel_vehicle_dir;
            const IndividualRevalidationResult res =
                revalidate_prepared_individual_start(*prepared_direct.prepared, rev);
            CHECK(res.ok);
        }
#ifndef _WIN32
        const fs::path link_dir = root / "vehicle_link";
        fs::create_directory_symlink(vehicle_dir, link_dir);
        IndividualRevalidationContext rev_link;
        rev_link.vehicle_config = &*prepared_direct.prepared->run_fixed_config;
        rev_link.default_base = link_dir;
        const IndividualRevalidationResult res_link =
            revalidate_prepared_individual_start(*prepared_direct.prepared, rev_link);
        CHECK(res_link.ok);
#endif
    }

    // 4. read_executable_bytes() enforces exact max_bytes upper bound.
    {
        const fs::path sample = root / "bounded.bin";
        write_text(sample, "0123456789");
        std::string bytes;
        CHECK(read_executable_bytes(sample, bytes, 10).empty());
        CHECK(bytes == std::string("0123456789"));
        CHECK(!read_executable_bytes(sample, bytes, 9).empty());
        CHECK(bytes.empty());
    }
}

TEST_CASE(peer_start_vehicle_symlink_base_pinning_selection_replay_and_path_shadowing)
{
    const fs::path root = scratch("symlink_base_and_path_shadow");

    // 1a & 1b. Identical vehicle YAML in dirs a/ and b/:
    //   - SelectionPrerequisite from a/ is rejected on b/ (0 describes) while alias_a -> a succeeds.
    //   - Directory symlink current -> a pins a/ before opening so retargeting current -> b cannot
    //     mix a's YAML with b's executable/cwd.
    const fs::path dir_a = root / "a";
    const fs::path dir_b = root / "b";
    const fs::path peer_dir = root / "unreg_peer";
    const fs::path peer_exe = copy_helper(peer_dir, "diag");
    write_text(peer_dir / "desc.json", make_can_ecu_json("Diag", 10, "CAN0"));
    write_text(peer_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + peer_exe.filename().string() +
                   ", --out-file, desc.json]\n");

    const std::string identical_veh =
        "vehicle_sil_simulation: 3\n"
        "networks:\n"
        "  - { name: Bus1, kind: can }\n"
        "  - { name: Bus2, kind: can }\n"
        "participants:\n"
        "  - { name: Placeholder, command: [./missing_placeholder], enabled: false }\n";
    write_text(dir_a / "sim.yaml", identical_veh);
    write_text(dir_b / "sim.yaml", identical_veh);

    IndividualStartRequest req_a;
    req_a.vehicle_config_path = process::utf8_from_path(dir_a / "sim.yaml");
    req_a.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
    const IndividualStartPreparation sel_a = prepare_individual_start(req_a);
    CHECK(sel_a.status == IndividualStartStatus::SelectionRequired);
    CHECK(sel_a.selection_prerequisite.has_value());

    // Replaying a's prerequisite on b/ (identical YAML content) fails BEFORE --describe.
    {
        DescribeSpy spy;
        IndividualStartRequest replay_b = req_a;
        replay_b.vehicle_config_path = process::utf8_from_path(dir_b / "sim.yaml");
        replay_b.expected_selection = sel_a.selection_prerequisite;
        replay_b.explicit_assignments = {{"CAN0", "Bus1"}};
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, dir_b));
        const IndividualStartPreparation rej = prepare_individual_start(replay_b, opts);
        CHECK(rej.status == IndividualStartStatus::Rejected);
        CHECK(has_code(rej.findings, "selection-stale", Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});
    }

#ifndef _WIN32
    // Legitimate symlink alias to a/ still accepts a's prerequisite.
    const fs::path alias_a = root / "alias_a";
    fs::create_directory_symlink(dir_a, alias_a);
    {
        IndividualStartRequest ok_alias = req_a;
        ok_alias.vehicle_config_path = process::utf8_from_path(alias_a / "sim.yaml");
        ok_alias.expected_selection = sel_a.selection_prerequisite;
        ok_alias.explicit_assignments = {{"CAN0", "Bus1"}};
        const IndividualStartPreparation ok = prepare_individual_start(ok_alias);
        CHECK(ok.ready());
        CHECK(fs::equivalent(ok.prepared->run_participant_base, dir_a));
    }

    // 1a. Directory symlink current -> a resolves-first before opening sim.yaml, pinning a/ for
    //     YAML, codecs, executable resolution, cwd, and run_participant_base across retargets.
    {
        const fs::path dir_sa = root / "sym_a";
        const fs::path dir_sb = root / "sym_b";
        const fs::path exe_sa = copy_helper(dir_sa, "ecu");
        (void)copy_helper(dir_sb, "ecu");
        write_text(dir_sa / "desc.json", make_can_ecu_json("Direct", 10, "Bus1"));
        write_text(dir_sb / "desc.json", make_can_ecu_json("Direct", 20, "Bus1"));
        write_text(dir_sa / "codecs/c.yaml",
                   "vehicle_sil_codec: 1\nmessages:\n  - { name: M, pgn: 0xFF41, length: 8, signals: [{ name: S, start_bit: 0, length: 8 }] }\n");
        const std::string sim_body =
            "vehicle_sil_simulation: 3\n"
            "networks:\n"
            "  - { name: Bus1, kind: can, codecs: [codecs/c.yaml] }\n"
            "participants:\n"
            "  - { name: Direct, command: [./" + exe_sa.filename().string() + ", --out-file, desc.json], enabled: false }\n";
        write_text(dir_sa / "sim.yaml", sim_body);
        write_text(dir_sb / "sim.yaml", sim_body);

        const fs::path current = root / "current_veh";
        fs::create_directory_symlink(dir_sa, current);

        IndividualStartRequest req_cur;
        req_cur.vehicle_config_path = process::utf8_from_path(current / "sim.yaml");
        req_cur.registered_name = "Direct";
        IndividualStartOptions opts;
        const DescribeSource live = describe_by_running(5000ms, dir_sa);
        opts.describe = [&](const ParticipantConfig& p, const fs::path& exe,
                            const std::vector<std::string>& args) -> std::optional<DescribeRun> {
            // Retarget current -> sym_b mid-prepare; pinned base must stay sym_a.
            fs::remove(current);
            fs::create_directory_symlink(dir_sb, current);
            return live(p, exe, args);
        };
        const IndividualStartPreparation prep = prepare_individual_start(req_cur, opts);
        CHECK(prep.ready());
        CHECK(fs::equivalent(prep.prepared->result.executable, exe_sa));
        CHECK(fs::equivalent(process::path_from_utf8(prep.prepared->executable_identity.working_directory), dir_sa));
        CHECK(fs::equivalent(prep.prepared->run_participant_base, dir_sa));
        CHECK(prep.prepared->result.ecu->description.step == std::chrono::milliseconds(10));
    }

    // 1c. PATH-resolved executable shadowed by a newly created local ./ecu during --describe must
    //     be rejected immediately with executable-changed (not deferred to revalidate).
    const fs::path path_bin = root / "path_bin";
    const fs::path work_dir = root / "work_shadow";
    const std::string bare_name = "sil_shadow_test_ecu";
    const fs::path path_exe = copy_helper(path_bin, bare_name);
    fs::create_directories(work_dir);
    write_text(work_dir / "desc.json", make_can_ecu_json("Shadow", 10, "CAN0"));
    write_text(work_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Shadow\ncommand: [" + bare_name + ", --out-file, desc.json]\n");

    const char* old_path_env = std::getenv("PATH");
    const std::string saved_path = old_path_env ? std::string(old_path_env) : std::string{};
    const std::string aug_path = process::utf8_from_path(path_bin) + (saved_path.empty() ? "" : ":" + saved_path);
    ::setenv("PATH", aug_path.c_str(), 1);
    struct PathGuard
    {
        std::string orig;
        ~PathGuard()
        {
            if (orig.empty())
            {
                ::unsetenv("PATH");
            }
            else
            {
                ::setenv("PATH", orig.c_str(), 1);
            }
        }
    } guard{saved_path};

    {
        IndividualStartRequest req;
        req.unregistered_peer_path = process::utf8_from_path(work_dir / "peer.yaml");
        IndividualStartOptions opts;
        const DescribeSource live = describe_by_running(5000ms, work_dir);
        opts.describe = [&](const ParticipantConfig& p, const fs::path& exe,
                            const std::vector<std::string>& args) -> std::optional<DescribeRun> {
            CHECK(fs::equivalent(exe, path_exe));
            auto r = live(p, exe, args);
            // Local executable appears mid-describe, shadowing PATH/sil_shadow_test_ecu.
            (void)copy_helper(work_dir, bare_name);
            return r;
        };
        const IndividualStartPreparation prep = prepare_individual_start(req, opts);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, "executable-changed", Severity::Error));

        // Next fresh prepare picks up the settled local executable cleanly.
        const IndividualStartPreparation recovered = prepare_individual_start(req);
        CHECK(recovered.ready());
        CHECK(fs::equivalent(recovered.prepared->result.executable, work_dir / bare_name));
    }

    // 1d. Search-path symlink shadowing to the same canonical target binary while the originally
    //     resolved launch path is replaced with an unverified file: both describe_single_participant
    //     and revalidate_prepared_individual_start must reject with executable-changed (while
    //     relative and absolute default_base spellings on unchanged paths never false-positive).
    {
        const fs::path shadow_root = root / "symlink_shadow_swap";
        const fs::path good_dir = shadow_root / "good";
        const fs::path early_path_dir = shadow_root / "early_bin";
        const fs::path late_path_dir = shadow_root / "late_bin";
        const fs::path peer_shadow_dir = shadow_root / "peer_work";
        const std::string sym_cmd = "sil_sym_shadow_ecu";
        const fs::path good_target = copy_helper(good_dir, "good_ecu_bin");
        fs::create_directories(early_path_dir);
        fs::create_directories(late_path_dir);
        fs::create_directories(peer_shadow_dir);

        const fs::path late_link = late_path_dir / sym_cmd;
        fs::create_symlink(good_target, late_link);
        write_text(peer_shadow_dir / "desc.json", make_can_ecu_json("SymShadow", 10, "CAN0"));
        write_text(peer_shadow_dir / "peer.yaml",
                   "vehicle_sil_peer: 1\nname: SymShadow\ncommand: [" + sym_cmd + ", --out-file, desc.json]\n");

        const std::string shadow_path = process::utf8_from_path(early_path_dir) + ":" +
                                        process::utf8_from_path(late_path_dir) +
                                        (saved_path.empty() ? "" : ":" + saved_path);
        ::setenv("PATH", shadow_path.c_str(), 1);

        const auto replace_launch_path_with_unverified_script = [](const fs::path& target_path) {
            fs::remove(target_path);
            write_text(target_path, "#!/bin/sh\nexit 77\n");
            fs::permissions(target_path, fs::perms::owner_all);
        };
        const auto restore_late_symlink = [&]() {
            fs::remove(peer_shadow_dir / sym_cmd);
            fs::remove(early_path_dir / sym_cmd);
            fs::remove(late_link);
            fs::create_symlink(good_target, late_link);
        };

        // Direct describe_single_participant with relative default_base on an unchanged ./local_ecu
        // succeeds without false-positive executable-changed.
        {
            const fs::path local_exe = copy_helper(peer_shadow_dir, "local_rel_ecu");
            std::error_code rel_ec;
            const fs::path rel_base = fs::relative(peer_shadow_dir, fs::current_path(rel_ec), rel_ec);
            const fs::path use_base = (!rel_ec && !rel_base.empty()) ? rel_base : peer_shadow_dir;

            ParticipantConfig local_p;
            local_p.name = "SymShadow";
            local_p.command = {"./" + local_exe.filename().string(), "--out-file", "desc.json"};
            local_p.enabled = true;
            local_p.valid = true;
            local_p.describe = true;
            const SingleDescribeOutcome ok_rel =
                describe_single_participant(local_p, use_base, describe_by_running(5000ms, use_base));
            CHECK(ok_rel.result.status == ParticipantStatus::Described);
            CHECK(!has_code(ok_rel.findings, "executable-changed", Severity::Error));

            // Bare command on PATH shadowed mid-describe by base_dir/<cmd> -> good_target while
            // late_link is replaced with an unverified script rejects with executable-changed.
            ParticipantConfig bare_p;
            bare_p.name = "SymShadow";
            bare_p.command = {sym_cmd, "--out-file", "desc.json"};
            bare_p.enabled = true;
            bare_p.valid = true;
            bare_p.describe = true;
            const DescribeSource live_rel = describe_by_running(5000ms, use_base);
            const SingleDescribeOutcome swapped_mid_desc = describe_single_participant(
                bare_p, use_base,
                [&](const ParticipantConfig& p, const fs::path& exe,
                    const std::vector<std::string>& args) -> std::optional<DescribeRun> {
                    auto r = live_rel(p, exe, args);
                    fs::create_symlink(good_target, peer_shadow_dir / sym_cmd);
                    replace_launch_path_with_unverified_script(late_link);
                    return r;
                });
            CHECK(swapped_mid_desc.result.status == ParticipantStatus::Failed);
            CHECK(has_code(swapped_mid_desc.findings, "executable-changed", Severity::Error));
            restore_late_symlink();
        }

        // Pre-spawn revalidation: unchanged relative and absolute default_base succeed, while
        // shadowing via either base_dir/<cmd> -> good_target or early_path_dir/<cmd> -> good_target
        // coupled with replacement of late_link rejects with executable-changed.
        {
            IndividualStartRequest req;
            req.unregistered_peer_path = process::utf8_from_path(peer_shadow_dir / "peer.yaml");
            const IndividualStartPreparation prep = prepare_individual_start(req);
            CHECK(prep.ready());
            CHECK(process::shown_path(prep.prepared->result.executable) == process::shown_path(late_link));

            IndividualRevalidationContext rev_abs;
            rev_abs.default_base = peer_shadow_dir;
            CHECK(revalidate_prepared_individual_start(*prep.prepared, rev_abs).ok);

            std::error_code rel_ec;
            const fs::path rel_peer_dir = fs::relative(peer_shadow_dir, fs::current_path(rel_ec), rel_ec);
            if (!rel_ec && !rel_peer_dir.empty() && rel_peer_dir.is_relative())
            {
                IndividualRevalidationContext rev_rel;
                rev_rel.default_base = rel_peer_dir;
                CHECK(revalidate_prepared_individual_start(*prep.prepared, rev_rel).ok);
            }

            // Shadow 1: higher-precedence base_dir/<cmd> symlink to good_target + replace late_link.
            fs::create_symlink(good_target, peer_shadow_dir / sym_cmd);
            replace_launch_path_with_unverified_script(late_link);
            const IndividualRevalidationResult rej_base =
                revalidate_prepared_individual_start(*prep.prepared, rev_abs);
            CHECK(!rej_base.ok);
            CHECK(has_code(rej_base.findings, "executable-changed", Severity::Error));
            restore_late_symlink();

            // Shadow 2: earlier PATH entry symlink to good_target + replace late_link.
            fs::create_symlink(good_target, early_path_dir / sym_cmd);
            replace_launch_path_with_unverified_script(late_link);
            const IndividualRevalidationResult rej_path =
                revalidate_prepared_individual_start(*prep.prepared, rev_abs);
            CHECK(!rej_path.ok);
            CHECK(has_code(rej_path.findings, "executable-changed", Severity::Error));

            // Restoring original symlink recovers revalidation and fresh preparation.
            restore_late_symlink();
            CHECK(revalidate_prepared_individual_start(*prep.prepared, rev_abs).ok);

            // Executable replacement occurring during scoped bus conflict re-evaluation (after
            // eligibility checks, both with and without initial_inputs) must still be caught by the
            // final executable check right before child spawn, with zero extra --describe calls.
            write_text(peer_shadow_dir / "desc.json",
                       make_can_ecu_json("SymShadow", 10, "CAN0", std::nullopt, true, /*with_initial_inputs=*/true));
            for (const bool with_inputs : {true, false})
            {
                DescribeSpy bus_swap_spy;
                IndividualStartRequest req_bus = req;
                if (with_inputs)
                {
                    req_bus.initial_inputs = {control::Write{"rpm_cmd", 1200.0}};
                }
                IndividualStartOptions bus_opts;
                bus_opts.describe = bus_swap_spy.wrap(describe_by_running(5000ms, peer_shadow_dir));
                const IndividualStartPreparation prep_bus = prepare_individual_start(req_bus, bus_opts);
                CHECK(prep_bus.ready());
                CHECK_EQ(bus_swap_spy.calls, std::size_t{1});

                IndividualRevalidationContext rev_during_bus;
                rev_during_bus.default_base = peer_shadow_dir;
                rev_during_bus.on_bus_evaluation = [&] {
                    replace_launch_path_with_unverified_script(late_link);
                };
                const IndividualRevalidationResult rej_during_bus =
                    revalidate_prepared_individual_start(*prep_bus.prepared, rev_during_bus);
                CHECK(!rej_during_bus.ok);
                CHECK(has_code(rej_during_bus.findings, "executable-changed", Severity::Error));
                CHECK_EQ(bus_swap_spy.calls, std::size_t{1});
                restore_late_symlink();
                CHECK(revalidate_prepared_individual_start(*prep_bus.prepared, rev_abs).ok);
            }
            write_text(peer_shadow_dir / "desc.json", make_can_ecu_json("SymShadow", 10, "CAN0"));

            const IndividualStartPreparation fresh = prepare_individual_start(req);
            CHECK(fresh.ready());
            CHECK(revalidate_prepared_individual_start(*fresh.prepared, rev_abs).ok);
        }

        // SelectionRequired binds the resolved launch path: an earlier PATH entry symlink to the same
        // good_target plus replacement of late_link must reject the resubmitted expected_selection
        // with selection-stale before any --describe, even though the file identity is unchanged.
        {
            IndividualStartRequest req_sel;
            req_sel.vehicle_config_path = process::utf8_from_path(dir_a / "sim.yaml");
            req_sel.unregistered_peer_path = process::utf8_from_path(peer_shadow_dir / "peer.yaml");
            const IndividualStartPreparation sel = prepare_individual_start(req_sel);
            CHECK(sel.status == IndividualStartStatus::SelectionRequired);
            CHECK(sel.selection_prerequisite.has_value());
            if (sel.selection_prerequisite)
            {
                CHECK(process::shown_path(process::path_from_utf8(sel.selection_prerequisite->executable_path)) ==
                      process::shown_path(late_link));
            }

            IndividualStartRequest resubmit = req_sel;
            resubmit.expected_selection = sel.selection_prerequisite;
            resubmit.explicit_assignments = {{"CAN0", "Bus1"}};

            fs::create_symlink(good_target, early_path_dir / sym_cmd);
            replace_launch_path_with_unverified_script(late_link);
            {
                DescribeSpy spy;
                IndividualStartOptions opts;
                opts.describe = spy.wrap(describe_by_running(5000ms, peer_shadow_dir));
                const IndividualStartPreparation stale = prepare_individual_start(resubmit, opts);
                CHECK(stale.status == IndividualStartStatus::Rejected);
                CHECK(has_code(stale.findings, "selection-stale", Severity::Error));
                CHECK_EQ(spy.calls, std::size_t{0});
            }

            // Restoring the original launch path accepts the selection, and a fresh prepare succeeds.
            restore_late_symlink();
            const IndividualStartPreparation restored = prepare_individual_start(resubmit);
            CHECK(restored.ready());
            const IndividualStartPreparation fresh_sel = prepare_individual_start(req_sel);
            CHECK(fresh_sel.status == IndividualStartStatus::SelectionRequired);
        }
    }
#endif
}

TEST_CASE(peer_start_unregistered_same_run_restart_uses_fixed_definition_across_edit_and_delete)
{
    const fs::path root = scratch("unregistered_same_run_restart");
    const fs::path peer_dir = root / "peer_d";
    const fs::path alt_dir = root / "peer_alt";
    const fs::path old_exe = copy_helper(peer_dir, "old_ecu");
    const fs::path new_exe = copy_helper(peer_dir, "new_ecu");
    (void)new_exe;
    write_text(peer_dir / "desc_old.json", make_can_ecu_json("ExtD", 10, "CAN0"));
    write_text(peer_dir / "desc_new.json", make_can_ecu_json("ExtD", 20, "CAN0"));

    const fs::path peer_yaml = peer_dir / "peer.yaml";
    const std::string old_yaml =
        "vehicle_sil_peer: 1\nname: ExtD\ncommand: [./" + old_exe.filename().string() +
        ", --out-file, desc_old.json]\n";
    const std::string new_yaml =
        "vehicle_sil_peer: 1\nname: ExtD\ncommand: [./" + new_exe.filename().string() +
        ", --out-file, desc_new.json]\n";
    write_text(peer_yaml, old_yaml);

    SimulationConfig run_cfg;
    run_cfg.networks.push_back(NetworkConfig{"BusA", NetworkKind::Can, 1, true, std::nullopt, {}});
    run_cfg.networks.push_back(NetworkConfig{"BusB", NetworkKind::Can, 2, true, std::nullopt, {}});

    // 1. Initial acceptance in Run 1 on BusA.
    IndividualStartRequest req;
    req.expected_run_id = "run-1";
    req.current_run_id = "run-1";
    req.run_config = &run_cfg;
    req.run_participant_base = root;
    req.unregistered_peer_path = process::utf8_from_path(peer_yaml);
    req.explicit_assignments = {{"CAN0", "BusA"}};
    const IndividualStartPreparation first = prepare_individual_start(req);
    CHECK(first.ready());
    CHECK(first.prepared->unregistered_origin.has_value());
    CHECK(first.prepared->unregistered_origin->definition.has_value());
    CHECK(first.prepared->unregistered_origin->definition->network_names.empty());
    CHECK(fs::equivalent(first.prepared->result.executable, old_exe));

    // 07 records unregistered_origin in Run history; peer then stops (occupants empty).
    const std::vector<UnregisteredPeerOrigin> history{*first.prepared->unregistered_origin};
    const std::string old_sha = first.prepared->unregistered_origin->sha256;
    const std::string new_sha = sha256_hex(new_yaml);

    // 2. Edit peer.yaml on disk to ./new_ecu:
    write_text(peer_yaml, new_yaml);

    //   - Passing new_sha as expected_peer_sha256 is rejected with peer-version-mismatch (0 describes).
    {
        DescribeSpy spy;
        IndividualStartRequest bad_sha = req;
        bad_sha.unregistered_history = history;
        bad_sha.expected_peer_sha256 = new_sha;
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, root));
        const IndividualStartPreparation rej = prepare_individual_start(bad_sha, opts);
        CHECK(rej.status == IndividualStartStatus::Rejected);
        CHECK(has_code(rej.findings, "peer-version-mismatch", Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});
    }

    //   - Without explicit bus, prior BusA assignment is NOT reused (SelectionRequired across BusA/BusB).
    {
        IndividualStartRequest no_bus = req;
        no_bus.unregistered_history = history;
        no_bus.explicit_assignments.clear();
        const IndividualStartPreparation sel = prepare_individual_start(no_bus);
        CHECK(sel.status == IndividualStartStatus::SelectionRequired);
    }

    //   - With no-SHA or old-SHA and explicit BusB, re-Start reuses Run-fixed ./old_ecu (not ./new_ecu).
    for (const std::optional<std::string>& exp_sha : {std::optional<std::string>{}, std::optional<std::string>{old_sha}})
    {
        IndividualStartRequest restart = req;
        restart.unregistered_history = history;
        restart.expected_peer_sha256 = exp_sha;
        restart.explicit_assignments = {{"CAN0", "BusB"}};
        const IndividualStartPreparation ok = prepare_individual_start(restart);
        CHECK(ok.ready());
        CHECK(fs::equivalent(ok.prepared->result.executable, old_exe));
        CHECK(ok.resolved_assignments[0].simulation_bus == std::string("BusB"));
    }

    // 3. Delete peer.yaml from disk AND update desc_old.json (simulating rebuilt ./old_ecu):
    //    Re-Start still succeeds without peer-file error AND picks up the fresh live --describe (5ms)!
    fs::remove(peer_yaml);
    write_text(peer_dir / "desc_old.json", make_can_ecu_json("ExtD", 5, "CAN0"));
    {
        DescribeSpy spy;
        IndividualStartRequest after_del = req;
        after_del.unregistered_history = history;
        after_del.explicit_assignments = {{"CAN0", "BusA"}};
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, root));
        const IndividualStartPreparation ok = prepare_individual_start(after_del, opts);
        CHECK(ok.ready());
        CHECK_EQ(spy.calls, std::size_t{1});
        CHECK(fs::equivalent(ok.prepared->result.executable, old_exe));
        CHECK(ok.prepared->result.ecu->description.step == std::chrono::milliseconds(5));
    }

    // 4. Different origin path defining the same name ExtD is still rejected with origin-mismatch.
    const fs::path other_yaml = alt_dir / "peer.yaml";
    write_text(other_yaml, old_yaml);
    {
        IndividualStartRequest wrong_origin = req;
        wrong_origin.unregistered_history = history;
        wrong_origin.unregistered_peer_path = process::utf8_from_path(other_yaml);
        const IndividualStartPreparation rej = prepare_individual_start(wrong_origin);
        CHECK(rej.status == IndividualStartStatus::Rejected);
        CHECK(has_code(rej.findings, "origin-mismatch", Severity::Error));
    }
}

TEST_CASE(peer_start_mid_run_diagnostic_binds_approval_bus_and_run_fixed_origin)
{
    const fs::path root = scratch("mid_run_diagnostic");
    const fs::path dir = root / "tools";
    const fs::path exe = copy_helper(dir, "diagnostic");
    const fs::path path = dir / "peer.yaml";
    const std::string yaml = "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + exe.filename().string() +
                             ", --out-file, desc.json]\n";
    write_text(path, yaml);
    write_text(dir / "desc.json", make_can_ecu_json("Diag", 10, "CAN0", std::nullopt, true, false, true,
                                                    /*late_join=*/true));

    SimulationConfig vehicle;
    vehicle.participants.emplace_back().name = "Engine";
    vehicle.networks.push_back(NetworkConfig{"Vehicle", NetworkKind::Can, 1, true, std::nullopt, {}});
    vehicle.networks.push_back(NetworkConfig{"Other", NetworkKind::Lin, 2, true, std::nullopt, {}});
    IndividualStartRequest req;
    req.expected_run_id = req.current_run_id = "live";
    req.run_config = &vehicle;
    req.run_participant_base = root;
    req.unregistered_peer_path = process::utf8_from_path(path);
    req.expected_peer_resolved_path = canonical_inputs_path(fs::canonical(path));
    req.expected_peer_sha256 = sha256_hex(yaml);
    req.explicit_assignments = {{"CAN0", "Vehicle"}};
    DescribeSpy spy;
    IndividualStartOptions opts;
    opts.describe = spy.wrap(describe_by_running(5000ms, root));
    const auto rejected = [&](IndividualStartRequest invalid, const std::string& code) {
        const auto prep = prepare_mid_run_individual_start(std::move(invalid), opts);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, code, Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});
    };
    auto invalid = req;
    invalid.current_run_id.reset();
    invalid.expected_run_id.reset();
    rejected(invalid, "run-changed");
    invalid = req;
    invalid.expected_peer_resolved_path.reset();
    rejected(invalid, "peer-version-mismatch");
    invalid = req;
    invalid.expected_peer_sha256.reset();
    rejected(invalid, "peer-version-mismatch");
    invalid.expected_peer_sha256 = sha256_hex(yaml + "\n");
    rejected(invalid, "peer-version-mismatch");
    invalid = req;
    invalid.explicit_assignments.clear();
    rejected(invalid, "bus-selection-required");
    invalid.explicit_assignments = {{"CAN0", "Other"}};
    rejected(invalid, "bus-selection-required");
    invalid.explicit_assignments = {{"CAN0", "Missing"}};
    rejected(invalid, "bus-selection-required");

    auto prep = prepare_mid_run_individual_start(req, opts);
    CHECK(prep.ready());
    CHECK_EQ(spy.calls, std::size_t{1});
    CHECK(prep.resolved_assignments == req.explicit_assignments);
    CHECK(!prep.prepared->is_registered);
    CHECK(prep.prepared->unregistered_origin.has_value());
    const auto origin = *prep.prepared->unregistered_origin;
    CHECK(origin.definition.has_value());
    CHECK(!origin.definition->required);
    CHECK(origin.definition->network_names.empty());
    CHECK_EQ(vehicle.participants.size(), std::size_t{1});
    CHECK(vehicle.participants.front().name == "Engine");

    // A concurrent Start may have accepted this file and stopped before our turn to spawn.
    std::vector<UnregisteredPeerOrigin> history;
    auto start = make_mid_run_peer_start_request(std::move(*prep.prepared), [&] {
        IndividualRevalidationContext ctx;
        ctx.expected_run_id = ctx.current_run_id = "live";
        ctx.vehicle_config = &vehicle;
        ctx.default_base = root;
        ctx.unregistered_history = history;
        return ctx;
    });
    CHECK(start.effective_participant.has_value());
    CHECK(start.effective_participant->required);
    CHECK_EQ(start.effective_participant->network_names.size(), std::size_t{1});
    CHECK(start.effective_participant->network_names.front().name == "Vehicle");
    CHECK(start.before_spawn().ok);
    history.push_back(origin);
    history.front().sha256 = sha256_hex(yaml + "\n");
    const auto stale = start.before_spawn();
    CHECK(!stale.ok);
    CHECK(has_code(stale.findings, "peer-version-mismatch", Severity::Error));
    history.front() = origin;
    history.front().name = "Renamed";
    CHECK(!start.before_spawn().ok);
    history.front() = origin;
    CHECK(start.before_spawn().ok);
    CHECK_EQ(spy.calls, std::size_t{1});

    // A new port reported on the second --describe must not silently take a forced bus.
    {
        auto two_buses = vehicle;
        two_buses.networks.push_back(NetworkConfig{"Second", NetworkKind::Can, 3, true, std::nullopt, {}});
        auto select = req;
        select.run_config = &two_buses;
        select.request_choices = true;
        select.explicit_assignments.clear();
        auto discovery = prepare_mid_run_individual_start(select);
        CHECK(discovery.selection_prerequisite.has_value());
        CHECK(discovery.pending_choices.size() == 1 && discovery.pending_choices.front().candidate_buses.size() == 2);
        const auto one = make_can_ecu_json("Diag", 10, "CAN0", std::nullopt, true, false, true, true);
        auto two = one;
        two.insert(two.find("\"networks\":[") + std::string("\"networks\":[").size(),
                   R"({"name":"Extra","kind":"can","use":"raw","nodes":[]},)");
        write_text(dir / "desc.json", two);
        auto changed = req;
        changed.run_config = &two_buses;
        changed.expected_selection = discovery.selection_prerequisite;
        const auto refused = prepare_mid_run_individual_start(changed);
        CHECK(has_code(refused.findings, "selection-stale", Severity::Error));
        changed.expected_selection.reset();
        const auto automatic = prepare_mid_run_individual_start(changed);
        CHECK(automatic.ready() && automatic.resolved_assignments.size() == 2);
        write_text(dir / "desc.json", one);
    }

    // Restarting the original standalone peer already carries the Run's approved definition.
    req.expected_peer_resolved_path.reset();
    req.expected_peer_sha256.reset();
    req.unregistered_history = history;
    fs::remove(path);
    auto restart = prepare_mid_run_individual_start(req, opts);
    CHECK(restart.ready());
    CHECK(restart.prepared->effective_participant.required);
    CHECK_EQ(spy.calls, std::size_t{2});

    // Replacing a saved path by a link to another accepted definition must not redirect
    // an already approved restart, regardless of the order in which the tools joined.
    const fs::path other = root / "other";
    const fs::path other_exe = copy_helper(other);
    const fs::path other_path = other / "peer.yaml";
    const std::string other_yaml = "vehicle_sil_peer: 1\nname: OtherDiag\ncommand: [./" +
                                   other_exe.filename().string() + ", --out-file, desc.json]\n";
    write_text(other_path, other_yaml);
    write_text(other / "desc.json", make_can_ecu_json("OtherDiag", 10, "CAN0", std::nullopt, true, false, true,
                                                     /*late_join=*/true));
    auto other_req = req;
    other_req.unregistered_peer_path = process::utf8_from_path(other_path);
    other_req.expected_peer_resolved_path = canonical_inputs_path(fs::canonical(other_path));
    other_req.expected_peer_sha256 = sha256_hex(other_yaml);
    auto other_prep = prepare_mid_run_individual_start(other_req, opts);
    CHECK(other_prep.ready());
    history.push_back(*other_prep.prepared->unregistered_origin);
    req.unregistered_history = history;
    const auto check_restart = [&] {
        for (int order = 0; order < 2; ++order)
        {
            std::reverse(history.begin(), history.end());
            auto crossed = req;
            crossed.expected_peer_resolved_path = other_req.expected_peer_resolved_path;
            crossed.expected_peer_sha256 = other_req.expected_peer_sha256;
            const auto calls = spy.calls;
            CHECK(!prepare_mid_run_individual_start(crossed, opts).ready());
            CHECK_EQ(spy.calls, calls);
            auto correct = prepare_mid_run_individual_start(req, opts);
            CHECK(correct.ready());
            CHECK(correct.prepared->effective_participant.name == "Diag");
            CHECK(fs::equivalent(correct.prepared->result.executable, exe));
            CHECK_EQ(spy.calls, calls + 1);
        }
    };
    fs::create_hard_link(other_path, path);
    check_restart();
#ifndef _WIN32
    fs::remove(path);
    fs::create_symlink(other_path, path);
    check_restart();
#endif
}

TEST_CASE(peer_start_initial_inputs_parity_with_control_agent_and_mapped_schema)
{
    const fs::path root = scratch("initial_inputs_parity");
    const fs::path vehicle_dir = root / "vehicle";
    const fs::path ecu_exe = copy_helper(vehicle_dir, "ecu");

    // Describe an ECU covering every required variable type/boundary/mapping:
    //   flag (bool), count (int [-100, 100]), big_i (int [-2^53, 2^53]), full_i (int unbounded),
    //   empty_i (int [0.2, 0.8]), mode (enum {off:0, on:1}), temp_raw (real [0, 200]),
    //   raw_alias (int [0, 10]), out_ro (output real).
    write_text(vehicle_dir / "desc.json",
               "{\"vehicle_sil_ecu\":1,\"vehicle_sil\":\"" + std::string(vehicle_sil::version()) +
                   "\",\"name\":\"Ecu\",\"step_ns\":10000000,"
                   "\"features\":[\"map-network\",\"initial-inputs\"],"
                   "\"networks\":[{\"name\":\"CAN0\",\"kind\":\"can\",\"use\":\"raw\",\"nodes\":[]}],"
                   "\"control\":{\"transport\":\"silkit\",\"wire_version\":" +
                   std::to_string(control::wire::kVersion) +
                   "},\"variables\":["
                   "{\"name\":\"flag\",\"type\":\"bool\",\"causality\":\"input\",\"unit\":\"\",\"min\":null,\"max\":null,\"step\":null,\"description\":\"\",\"items\":[]},"
                   "{\"name\":\"count\",\"type\":\"integer\",\"causality\":\"input\",\"unit\":\"\",\"min\":-100,\"max\":100,\"step\":null,\"description\":\"\",\"items\":[]},"
                   "{\"name\":\"big_i\",\"type\":\"integer\",\"causality\":\"input\",\"unit\":\"\",\"min\":-9007199254740992,\"max\":9007199254740992,\"step\":null,\"description\":\"\",\"items\":[]},"
                   "{\"name\":\"full_i\",\"type\":\"integer\",\"causality\":\"input\",\"unit\":\"\",\"min\":null,\"max\":null,\"step\":null,\"description\":\"\",\"items\":[]},"
                   "{\"name\":\"empty_i\",\"type\":\"integer\",\"causality\":\"input\",\"unit\":\"\",\"min\":0.2,\"max\":0.8,\"step\":null,\"description\":\"\",\"items\":[]},"
                   "{\"name\":\"mode\",\"type\":\"enum\",\"causality\":\"parameter\",\"unit\":\"\",\"min\":null,\"max\":null,\"step\":null,\"description\":\"\",\"items\":[{\"name\":\"off\",\"value\":0},{\"name\":\"on\",\"value\":1}]},"
                   "{\"name\":\"temp_raw\",\"type\":\"real\",\"causality\":\"input\",\"unit\":\"\",\"min\":0,\"max\":200,\"step\":null,\"description\":\"\",\"items\":[]},"
                   "{\"name\":\"raw_alias\",\"type\":\"integer\",\"causality\":\"input\",\"unit\":\"\",\"min\":0,\"max\":10,\"step\":null,\"description\":\"\",\"items\":[]},"
                   "{\"name\":\"out_ro\",\"type\":\"real\",\"causality\":\"output\",\"unit\":\"\",\"min\":null,\"max\":null,\"step\":null,\"description\":\"\",\"items\":[]}"
                   "]}");

    const fs::path veh_cfg = vehicle_dir / "veh.yaml";
    write_text(veh_cfg,
               "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - { name: CAN0, kind: can }\n"
               "participants:\n"
               "  - name: Ecu\n"
               "    command: [./" +
                   ecu_exe.filename().string() +
                   ", --out-file, desc.json]\n"
                   "    enabled: false\n"
                   "    variables:\n"
                   "      temp_c: { from: temp_raw, scale: 0.5, offset: -10 }\n"
                   "      aliased_i: { from: raw_alias }\n");

    // Build an equivalent 06 control::Agent + MappedSchema to verify 02 == 06 on every case.
    bool v_flag = false;
    std::int64_t v_count = 0, v_big = 0, v_full = 0, v_empty = 0, v_mode = 0, v_raw_alias = 0;
    double v_temp_raw = 0.0, v_out_ro = 0.0;
    control::Agent agent;
    agent.input("flag", &v_flag);
    agent.input("count", &v_count, {.min = -100.0, .max = 100.0});
    agent.input("big_i", &v_big, {.min = -9007199254740992.0, .max = 9007199254740992.0});
    agent.input("full_i", &v_full);
    agent.input("empty_i", &v_empty, {.min = 0.2, .max = 0.8});
    agent.input_enum("mode", &v_mode, {{"off", 0}, {"on", 1}}, {.parameter = true});
    agent.input("temp_raw", &v_temp_raw, {.min = 0.0, .max = 200.0});
    agent.input("raw_alias", &v_raw_alias, {.min = 0.0, .max = 10.0});
    agent.output("out_ro", &v_out_ro);
    agent.complete_schema();

    const control::VariableMap vmap = {
        control::VariableMapping{"temp_c", "temp_raw", false, 0.5, -10.0, std::nullopt, std::nullopt},
        control::VariableMapping{"aliased_i", "raw_alias", false, std::nullopt, std::nullopt, std::nullopt, std::nullopt},
    };
    const control::MappedSchema mapped = control::MappedSchema::make(agent.schema(), vmap);

    constexpr std::int64_t kTwoPow53 = 9007199254740992LL;
    constexpr double kNegTwoPow63 = -9223372036854775808.0;
    constexpr double kPosTwoPow63 = 9223372036854775808.0;

    struct ParityCase
    {
        std::string name;
        control::Value value;
        bool expect_ok;
    };
    const std::vector<ParityCase> cases = {
        {"flag", true, true},
        {"flag", std::int64_t{1}, false},
        {"count", std::int64_t{42}, true},
        {"count", 42.0, true},
        {"count", 42.5, false},
        {"count", true, false},
        {"count", std::numeric_limits<double>::quiet_NaN(), false},
        {"count", std::numeric_limits<double>::infinity(), false},
        {"mode", std::int64_t{1}, true},
        {"mode", 1.0, true},
        {"mode", 1.5, false},
        {"mode", std::int64_t{2}, false},
        {"mode", true, false},
        {"big_i", kTwoPow53, true},
        {"big_i", -kTwoPow53, true},
        {"big_i", kTwoPow53 + 1, false},
        {"big_i", static_cast<double>(kTwoPow53), true},
        {"big_i", static_cast<double>(-kTwoPow53), true},
        {"full_i", std::numeric_limits<std::int64_t>::lowest(), true},
        {"full_i", std::numeric_limits<std::int64_t>::max(), true},
        {"full_i", kNegTwoPow63, true},
        {"full_i", kPosTwoPow63, false},
        {"empty_i", std::int64_t{0}, false},
        {"empty_i", 0.0, false},
        {"temp_c", 0.0, true},    // actual = (0 - (-10)) / 0.5 = 20 in [0, 200]
        {"temp_c", 90.0, true},   // actual = 200 (exact upper bound)
        {"temp_c", -10.0, true},  // actual = 0 (exact lower bound)
        {"temp_c", 91.0, false},  // actual = 202 > 200
        {"temp_c", std::numeric_limits<double>::quiet_NaN(), false},
        {"temp_c", std::numeric_limits<double>::infinity(), false},
        {"temp_c", true, false},
        {"aliased_i", 7.0, true},
        {"aliased_i", 11.0, false},
        {"aliased_i", 7.5, false},
        {"out_ro", 1.0, false},
        {"unknown_var", 1.0, false},
    };

    std::uint64_t seq = 1;
    for (const ParityCase& c : cases)
    {
        // 06 verdict: MappedSchema::to_actual() -> Agent::submit()
        bool ok_06 = true;
        control::Write w06{c.name, c.value};
        if (mapped.not_writable(w06.name) != nullptr || mapped.to_actual(w06).has_value())
        {
            ok_06 = false;
        }
        else
        {
            const control::SubmitResult sr = agent.submit(control::Command{seq++, {w06}, std::nullopt});
            ok_06 = (sr.status == control::SubmitStatus::Queued);
            if (ok_06)
            {
                // Drain without stepping (keeping Parameter writable for subsequent cases).
                std::vector<control::CommandResult> ignored;
                (void)agent.drain_results(ignored);
            }
        }

        // 02 verdict: prepare_individual_start()
        IndividualStartRequest req;
        req.vehicle_config_path = process::utf8_from_path(veh_cfg);
        req.registered_name = "Ecu";
        req.initial_inputs = {control::Write{c.name, c.value}};
        const IndividualStartPreparation prep = prepare_individual_start(req);
        const bool ok_02 = prep.ready();

        CHECK_EQ(ok_06, c.expect_ok);
        CHECK_EQ(ok_02, c.expect_ok);
        CHECK_EQ(ok_02, ok_06);
    }

    // Duplicate input rejected; valid mapped writes handed off unmodified (no double rename/scaling).
    {
        IndividualStartRequest dup_req;
        dup_req.vehicle_config_path = process::utf8_from_path(veh_cfg);
        dup_req.registered_name = "Ecu";
        dup_req.initial_inputs = {control::Write{"temp_c", 10.0}, control::Write{"temp_c", 20.0}};
        const auto dup_prep = prepare_individual_start(dup_req);
        CHECK(dup_prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(dup_prep.findings, "initial-input-duplicate", Severity::Error));

        IndividualStartRequest ok_req;
        ok_req.vehicle_config_path = process::utf8_from_path(veh_cfg);
        ok_req.registered_name = "Ecu";
        ok_req.initial_inputs = {control::Write{"temp_c", 15.0}, control::Write{"aliased_i", 5.0}};
        IndividualStartPreparation ok_prep = prepare_individual_start(ok_req);
        CHECK(ok_prep.ready());
        const auto writes = ok_prep.prepared->initial_inputs->take_once();
        CHECK(writes.has_value());
        CHECK_EQ(writes->size(), std::size_t{2});
        CHECK((*writes)[0].name == std::string("temp_c"));
        CHECK(std::get<double>((*writes)[0].value) == 15.0);
        CHECK((*writes)[1].name == std::string("aliased_i"));
        CHECK(std::get<double>((*writes)[1].value) == 5.0);
    }
}

TEST_CASE(peer_start_active_role_bridge_occupant_rejects_before_describe_and_on_revalidate)
{
    const fs::path root = scratch("active_role_bridge");
    const fs::path vehicle_dir = root / "vehicle";
    const fs::path ecu_a_exe = copy_helper(vehicle_dir, "ecu_a");
    const fs::path ecu_d_exe = copy_helper(vehicle_dir, "ecu_d");
    const fs::path bridge_exe = copy_helper(vehicle_dir, "xl_bridge");

    write_text(vehicle_dir / "a_desc.json", make_can_ecu_json("A", 10, "VehicleCAN"));
    write_text(vehicle_dir / "d_desc.json", make_can_ecu_json("D", 10, "CAN0"));
    write_text(vehicle_dir / "bridge_desc.json",
               "{\"vehicle_sil_ecu\":1,\"vehicle_sil\":\"" + std::string(vehicle_sil::version()) +
                   "\",\"name\":\"XlBridge\",\"step_ns\":null,\"features\":[],"
                   "\"networks\":[{\"name\":\"VehicleCAN\",\"kind\":\"can\",\"use\":\"raw\",\"nodes\":[]}]}");

    const fs::path active_bridge_cfg = vehicle_dir / "with_bridge.yaml";
    write_text(active_bridge_cfg,
               "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - { name: VehicleCAN, kind: can }\n"
               "participants:\n"
               "  - name: XlBridge\n"
               "    role: bridge\n"
               "    required: false\n"
               "    command: [./" +
                   bridge_exe.filename().string() +
                   ", --out-file, bridge_desc.json, --network, VehicleCAN, --xl-target, physical, --xl-channel, '1']\n"
                   "  - name: A\n"
                   "    command: [./" +
                   ecu_a_exe.filename().string() +
                   ", --out-file, a_desc.json]\n"
                   "  - name: D\n"
                   "    command: [./" +
                   ecu_d_exe.filename().string() +
                   ", --out-file, d_desc.json]\n"
                   "    enabled: false\n");

    RunRequest batch_req;
    batch_req.host.config = process::utf8_from_path(active_bridge_cfg);
    batch_req.intent.strict = true;
    const Checked batch = check_file(batch_req);
    CHECK(batch.passed());
    CHECK(batch.time_lock.locked);
    CHECK_EQ(batch.time_lock.bridges.size(), std::size_t{1});
    CHECK(batch.outside.empty());

    const ActiveOccupant occ_bridge{batch.config->participants[0], batch.participants[0]};
    const ActiveOccupant occ_a{batch.config->participants[1], batch.participants[1]};
    const std::vector<ActiveOccupant> bridge_and_a{occ_bridge, occ_a};
    const std::vector<ActiveOccupant> only_a{occ_a};

    // 1. Active role: bridge occupant (outside empty) -> rejected BEFORE --describe (0 describes).
    {
        DescribeSpy spy;
        IndividualStartRequest req;
        req.expected_run_id = "run-bridge";
        req.current_run_id = "run-bridge";
        req.run_config = &*batch.config;
        req.run_participant_base = batch.participant_base;
        req.occupants = bridge_and_a;
        req.registered_name = "D";
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, batch.participant_base));
        const IndividualStartPreparation prep = prepare_individual_start(req, opts);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, "external-bus-connected", Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});
    }

    // 2. Bridge inactive during prepare ([A] only -> Ready, 1 describe), then joins occupants
    //    before spawn ([XlBridge, A]) -> revalidate_prepared_individual_start rejects.
    {
        DescribeSpy spy;
        IndividualStartRequest req;
        req.expected_run_id = "run-bridge";
        req.current_run_id = "run-bridge";
        req.run_config = &*batch.config;
        req.run_participant_base = batch.participant_base;
        req.occupants = only_a;
        req.registered_name = "D";
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, batch.participant_base));
        const IndividualStartPreparation prep = prepare_individual_start(req, opts);
        CHECK(prep.ready());
        CHECK_EQ(spy.calls, std::size_t{1});

        IndividualRevalidationContext rev;
        rev.expected_run_id = "run-bridge";
        rev.current_run_id = "run-bridge";
        rev.vehicle_config = &*batch.config;
        rev.default_base = batch.participant_base;
        rev.occupants = only_a;
        CHECK(revalidate_prepared_individual_start(*prep.prepared, rev).ok);

        rev.occupants = bridge_and_a;
        const IndividualRevalidationResult blocked = revalidate_prepared_individual_start(*prep.prepared, rev);
        CHECK(!blocked.ok);
        CHECK(has_code(blocked.findings, "external-bus-connected", Severity::Error));

        // 4. After XlBridge is reaped (removed from occupants), revalidation and a fresh Start succeed.
        rev.occupants = only_a;
        CHECK(revalidate_prepared_individual_start(*prep.prepared, rev).ok);

        DescribeSpy retry_spy;
        IndividualStartOptions retry_opts;
        retry_opts.describe = retry_spy.wrap(describe_by_running(5000ms, batch.participant_base));
        const IndividualStartPreparation retried = prepare_individual_start(req, retry_opts);
        CHECK(retried.ready());
        CHECK_EQ(retry_spy.calls, std::size_t{1});
    }

    // 3. Unstarted role: bridge definition (enabled: false, not in occupants) does NOT block
    //    initial individual Start for D or existing pure-SIL Run Start.
    const fs::path disabled_bridge_cfg = vehicle_dir / "disabled_bridge.yaml";
    write_text(disabled_bridge_cfg,
               "vehicle_sil_simulation: 3\n"
               "networks:\n"
               "  - { name: VehicleCAN, kind: can }\n"
               "participants:\n"
               "  - name: XlBridge\n"
               "    role: bridge\n"
               "    required: false\n"
               "    enabled: false\n"
               "    command: [./" +
                   bridge_exe.filename().string() +
                   ", --out-file, bridge_desc.json, --network, VehicleCAN, --xl-target, physical, --xl-channel, '1']\n"
                   "  - name: A\n"
                   "    command: [./" +
                   ecu_a_exe.filename().string() +
                   ", --out-file, a_desc.json]\n"
                   "  - name: D\n"
                   "    command: [./" +
                   ecu_d_exe.filename().string() +
                   ", --out-file, d_desc.json]\n"
                   "    enabled: false\n");
    {
        DescribeSpy spy;
        IndividualStartRequest initial_req;
        initial_req.vehicle_config_path = process::utf8_from_path(disabled_bridge_cfg);
        initial_req.registered_name = "D";
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, vehicle_dir));
        const IndividualStartPreparation prep = prepare_individual_start(initial_req, opts);
        CHECK(prep.ready());
        CHECK_EQ(spy.calls, std::size_t{1});
        CHECK_EQ(prep.resolved_assignments.size(), std::size_t{1});
        if (prep.resolved_assignments.size() == std::size_t{1})
        {
            CHECK(prep.resolved_assignments[0].executable_port == std::string("CAN0"));
            CHECK(prep.resolved_assignments[0].simulation_bus == std::string("VehicleCAN"));
        }

        IndividualRevalidationContext rev;
        rev.vehicle_config = &*prep.prepared->run_fixed_config;
        rev.default_base = prep.prepared->run_participant_base;
        CHECK(revalidate_prepared_individual_start(*prep.prepared, rev).ok);
    }

    // 5. Existing --connect (`outside` non-empty) rejection stays intact (0 describes & revalidate fail).
    {
        const std::vector<std::string> outside{"VehicleCAN"};
        DescribeSpy spy;
        IndividualStartRequest req;
        req.expected_run_id = "run-bridge";
        req.current_run_id = "run-bridge";
        req.run_config = &*batch.config;
        req.run_participant_base = batch.participant_base;
        req.occupants = only_a;
        req.outside = outside;
        req.registered_name = "D";
        IndividualStartOptions opts;
        opts.describe = spy.wrap(describe_by_running(5000ms, batch.participant_base));
        const IndividualStartPreparation prep = prepare_individual_start(req, opts);
        CHECK(prep.status == IndividualStartStatus::Rejected);
        CHECK(has_code(prep.findings, "external-bus-connected", Severity::Error));
        CHECK_EQ(spy.calls, std::size_t{0});

        req.outside = {};
        const IndividualStartPreparation ready = prepare_individual_start(req);
        CHECK(ready.ready());
        IndividualRevalidationContext rev;
        rev.expected_run_id = "run-bridge";
        rev.current_run_id = "run-bridge";
        rev.vehicle_config = &*batch.config;
        rev.default_base = batch.participant_base;
        rev.occupants = only_a;
        rev.outside = outside;
        const IndividualRevalidationResult blocked = revalidate_prepared_individual_start(*ready.prepared, rev);
        CHECK(!blocked.ok);
        CHECK(has_code(blocked.findings, "external-bus-connected", Severity::Error));
    }
}

TEST_CASE(peer_start_initial_run_entry_validates_interrupts_usage_and_feature_gates_before_spawn)
{
    const fs::path root = scratch("initial_run_entry");
    const fs::path peer_dir = root / "diag";
    const fs::path diag_exe = copy_helper(peer_dir, "diag");
    // Executable without autonomous-batch-start in --describe features must be rejected by
    // run_initial_individual_peer before any child spawn.
    write_text(peer_dir / "desc.json", make_can_ecu_json("Diag", 10, ""));
    write_text(peer_dir / "peer.yaml",
               "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + diag_exe.filename().string() +
                   ", --out-file, desc.json]\n");

    // 1. Pre-requested operator Stop on initial Run: 0 describes, 0 spawns, Stopped(0) without "run-stopping" error.
    {
        DescribeSpy spy;
        runner::StopRequests stops;
        stops.request(runner::stop_source::kStopCommand);
        runner::RunControls controls(stops);
        RunLent lent;
        lent.controls = &controls;

        IndividualStartRequest req;
        req.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        IndividualInitialRunOptions opts;
        opts.prepare.describe = spy.wrap(describe_by_running(5000ms, peer_dir));

        const IndividualInitialRunResult res = run_initial_individual_peer(req, {}, {}, lent, {}, opts);
        CHECK_EQ(spy.calls, std::size_t{0});
        CHECK(res.report.result() == RunResult::Stopped);
        CHECK_EQ(res.report.exit_code(), 0);
        CHECK_EQ(res.report.errors(), std::size_t{0});
        CHECK(controls.phase() == runner::Phase::Ended);
    }

    // 1b. Pre-requested TimeCommands "stop" on lent RunControls (stops.first() == 0): 0 describes, 0 spawns, Stopped(0).
    {
        DescribeSpy spy;
        runner::StopRequests stops;
        runner::RunControls controls(stops);
        CHECK(controls.time().apply(runner::Command::make("stop"), "api").accepted);
        RunLent lent;
        lent.controls = &controls;

        IndividualStartRequest req;
        req.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        IndividualInitialRunOptions opts;
        opts.prepare.describe = spy.wrap(describe_by_running(5000ms, peer_dir));

        const IndividualInitialRunResult res = run_initial_individual_peer(req, {}, {}, lent, {}, opts);
        CHECK_EQ(spy.calls, std::size_t{0});
        CHECK(res.report.result() == RunResult::Stopped);
        CHECK_EQ(res.report.exit_code(), 0);
        CHECK_EQ(res.report.errors(), std::size_t{0});
        CHECK(controls.phase() == runner::Phase::Ended);
    }

    // 2. Conflicting vehicle_config_path vs RunHost::config -> Usage(4) with 0 describes.
    {
        DescribeSpy spy;
        IndividualStartRequest req;
        req.vehicle_config_path = "a.yaml";
        req.registered_name = "Diag";
        RunRequest rreq;
        rreq.host.config = "b.yaml";
        IndividualInitialRunOptions opts;
        opts.prepare.describe = spy.wrap(describe_by_running(5000ms, peer_dir));

        const IndividualInitialRunResult res = run_initial_individual_peer(req, rreq, {}, {}, {}, opts);
        CHECK_EQ(spy.calls, std::size_t{0});
        CHECK(res.report.result() == RunResult::Usage);
        CHECK_EQ(res.report.exit_code(), 4);
    }

    // 3. Executable lacking autonomous-batch-start feature -> Rejected after 1 --describe with 0 spawns.
    {
        DescribeSpy spy;
        IndividualStartRequest req;
        req.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
        IndividualInitialRunOptions opts;
        opts.prepare.describe = spy.wrap(describe_by_running(5000ms, peer_dir));

        const IndividualInitialRunResult res = run_initial_individual_peer(req, {}, {}, {}, {}, opts);
        CHECK_EQ(spy.calls, std::size_t{1});
        CHECK(res.preparation.status == IndividualStartStatus::Rejected);
        CHECK(has_code(res.preparation.findings, "feature-unsupported", Severity::Error));
        CHECK(res.report.result() == RunResult::CheckFailed);
        CHECK_EQ(res.report.exit_code(), 1);
    }

    // 4. Executable advertising autonomous-batch-start without a compatible silkit control link
    //    (control omitted/null, non-silkit transport, or incompatible wire_version) is rejected
    //    before any child spawn (and before SelectionRequired on multi-bus vehicles), even when
    //    initial_inputs is omitted, sampling is default, and allow_scenarios is false.
    {
        const fs::path veh_dir = root / "two_bus_vehicle";
        const fs::path two_bus_cfg = veh_dir / "two_bus.yaml";
        write_text(two_bus_cfg,
                   "vehicle_sil_simulation: 3\n"
                   "networks:\n"
                   "  - { name: BusA, kind: can }\n"
                   "  - { name: BusB, kind: can }\n"
                   "participants:\n"
                   "  - { peer: ../diag/peer.yaml, enabled: false }\n");

        const auto make_autonomous_desc = [](const std::string& control_field) {
            return "{\"vehicle_sil_ecu\":1,\"vehicle_sil\":\"" + std::string(vehicle_sil::version()) +
                   "\",\"name\":\"Diag\",\"step_ns\":10000000,"
                   "\"features\":[\"map-network\",\"sample-every-step\",\"autonomous-batch-start\"],"
                   "\"networks\":[{\"name\":\"CAN0\",\"kind\":\"can\",\"use\":\"raw\",\"nodes\":[]}],"
                   "\"variables\":[]" +
                   control_field + "}";
        };

        const std::vector<std::string> bad_controls = {
            "",
            ",\"control\":null",
            ",\"control\":{\"transport\":\"custom\",\"wire_version\":" +
                std::to_string(control::wire::kVersion) + "}",
            ",\"control\":{\"transport\":\"silkit\",\"wire_version\":" +
                std::to_string(control::wire::kVersion - 1) + "}",
            ",\"control\":{\"transport\":\"silkit\",\"wire_version\":" +
                std::to_string(control::wire::kVersion + 1) + "}",
        };
        for (const std::string& ctrl : bad_controls)
        {
            write_text(peer_dir / "desc.json", make_autonomous_desc(ctrl));

            // Standalone initial run (initial_inputs empty, default sampling, allow_scenarios=false).
            DescribeSpy spy;
            IndividualStartRequest solo_req;
            solo_req.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            IndividualInitialRunOptions opts;
            opts.prepare.describe = spy.wrap(describe_by_running(5000ms, peer_dir));
            const IndividualInitialRunResult solo_res = run_initial_individual_peer(solo_req, {}, {}, {}, {}, opts);
            CHECK_EQ(spy.calls, std::size_t{1});
            CHECK(solo_res.preparation.status == IndividualStartStatus::Rejected);
            CHECK(has_code(solo_res.preparation.findings, "control-link-unsupported", Severity::Error));
            CHECK(solo_res.report.result() == RunResult::CheckFailed);
            CHECK_EQ(solo_res.report.exit_code(), 1);
            CHECK(!solo_res.report.run.has_value());

            // 2-bus vehicle (without explicit bus selection): must reject immediately rather than
            // returning SelectionRequired for an incompatible executable.
            IndividualStartRequest two_bus_req;
            two_bus_req.vehicle_config_path = process::utf8_from_path(two_bus_cfg);
            two_bus_req.registered_name = "Diag";
            const IndividualStartPreparation two_bus_prep = prepare_individual_start(two_bus_req);
            CHECK(two_bus_prep.status == IndividualStartStatus::Rejected);
            CHECK(has_code(two_bus_prep.findings, "control-link-unsupported", Severity::Error));
        }

        // Restoring a compatible silkit control offer (even with empty variables and wire_revision 0,
        // and initial_inputs omitted) succeeds cleanly on standalone preparation and reaches
        // SelectionRequired -> Ready on the 2-bus vehicle.
        write_text(peer_dir / "desc.json",
                   make_autonomous_desc(",\"control\":{\"transport\":\"silkit\",\"wire_version\":" +
                                        std::to_string(control::wire::kVersion) + ",\"wire_revision\":0}"));
        {
            IndividualStartRequest solo_ok;
            solo_ok.unregistered_peer_path = process::utf8_from_path(peer_dir / "peer.yaml");
            const IndividualStartPreparation prep_ok = prepare_individual_start(solo_ok);
            CHECK(prep_ok.ready());

            IndividualStartRequest two_bus_sel;
            two_bus_sel.vehicle_config_path = process::utf8_from_path(two_bus_cfg);
            two_bus_sel.registered_name = "Diag";
            const IndividualStartPreparation prep_sel = prepare_individual_start(two_bus_sel);
            CHECK(prep_sel.status == IndividualStartStatus::SelectionRequired);
            two_bus_sel.expected_selection = prep_sel.selection_prerequisite;
            two_bus_sel.explicit_assignments = {{"CAN0", "BusA"}};
            CHECK(prepare_individual_start(two_bus_sel).ready());
        }
    }
}

TEST_CASE(mid_run_peer_start_helper_requires_late_join_revalidates_and_consumes_initial_inputs_once)
{
    const fs::path root = scratch("mid_run_peer_start_helper");
    const fs::path peer_dir = root / "diag";
    const fs::path exe = copy_helper(peer_dir, "diag");

    config::SimulationConfig run_cfg;
    {
        config::NetworkConfig net;
        net.name = "CAN0";
        net.kind = NetworkKind::Can;
        net.valid = true;
        run_cfg.networks.push_back(std::move(net));

        config::ParticipantConfig p;
        p.name = "Diag";
        p.enabled = false;
        p.required = false;
        p.describe = true;
        p.base_dir = peer_dir;
        p.command = {exe.filename().string(), "--out-file", "desc.json"};
        run_cfg.participants.push_back(std::move(p));
    }

    const auto make_desc = [](std::string_view features_json) {
        return "{\"vehicle_sil_ecu\":1,\"vehicle_sil\":\"" + std::string(vehicle_sil::version()) +
               "\",\"name\":\"Diag\",\"step_ns\":10000000,"
               "\"features\":[" +
               std::string(features_json) +
               "],\"networks\":[{\"name\":\"CAN0\",\"kind\":\"can\",\"use\":\"raw\",\"nodes\":[]}],"
               "\"variables\":[{\"name\":\"target_rpm\",\"type\":\"integer\",\"causality\":\"input\","
               "\"unit\":\"\",\"min\":null,\"max\":null,\"step\":null,\"description\":\"\",\"items\":[]}],"
               "\"control\":{\"transport\":\"silkit\",\"wire_version\":" +
               std::to_string(control::wire::kVersion) + ",\"wire_revision\":0}}";
    };

    // 1. Old binary lacking autonomous-late-join is rejected by prepare_mid_run_individual_start().
    write_text(peer_dir / "desc.json", make_desc("\"map-network\",\"sample-every-step\",\"autonomous-batch-start\""));
    {
        IndividualStartRequest req;
        req.current_manager_id = "mgr-1";
        req.expected_manager_id = "mgr-1";
        req.current_run_id = std::string("run-1");
        req.expected_run_id = std::string("run-1");
        req.run_config = &run_cfg;
        req.run_participant_base = root;
        req.registered_name = "Diag";
        const IndividualStartPreparation rejected = prepare_mid_run_individual_start(req);
        CHECK(!rejected.ready());
        CHECK(rejected.status == IndividualStartStatus::Rejected);
    }

    // 2. Binary advertising autonomous-late-join + initial-inputs prepares cleanly and builds a
    //    runner::PeerStartRequest whose before_spawn calls revalidate_prepared_individual_start()
    //    and whose initial_inputs were consumed once via take_once().
    write_text(peer_dir / "desc.json",
               make_desc("\"map-network\",\"sample-every-step\",\"autonomous-batch-start\","
                         "\"autonomous-late-join\",\"initial-inputs\""));
    {
        IndividualStartRequest req;
        req.current_manager_id = "mgr-1";
        req.expected_manager_id = "mgr-1";
        req.current_run_id = std::string("run-1");
        req.expected_run_id = std::string("run-1");
        req.run_config = &run_cfg;
        req.run_participant_base = root;
        req.registered_name = "Diag";
        req.sample_every_step = true;
        req.initial_inputs = {control::Write{"target_rpm", std::int64_t{1500}}};

        IndividualStartPreparation prep = prepare_mid_run_individual_start(req);
        CHECK(prep.ready());
        CHECK(prep.prepared.has_value());
        CHECK(prep.prepared->initial_inputs.has_value());

        bool run_stopping = false;
        runner::PeerStartRequest runner_req = make_mid_run_peer_start_request(
            std::move(*prep.prepared), [&]() {
                IndividualRevalidationContext ctx;
                ctx.expected_manager_id = "mgr-1";
                ctx.current_manager_id = "mgr-1";
                ctx.expected_run_id = std::string("run-1");
                ctx.current_run_id = std::string("run-1");
                ctx.run_stopping = run_stopping;
                ctx.vehicle_config = &run_cfg;
                ctx.default_base = root;
                return ctx;
            });

        CHECK(runner_req.participant == "Diag");
        CHECK(runner_req.effective_participant.has_value());
        CHECK(!runner_req.effective_participant->required);
        CHECK(runner_req.result.has_value());
        CHECK(!runner_req.working_directory.empty());
        CHECK(runner_req.mapped_variables.has_value());
        CHECK(runner_req.sample_every_step == std::optional<bool>(true));
        CHECK_EQ(runner_req.initial_inputs.size(), std::size_t{1});
        CHECK(runner_req.initial_inputs[0].name == "target_rpm");
        CHECK(static_cast<bool>(runner_req.before_spawn));

        const runner::PeerStartRevalidation ok_reval = runner_req.before_spawn();
        CHECK(ok_reval.ok);

        run_stopping = true;
        const runner::PeerStartRevalidation bad_reval = runner_req.before_spawn();
        CHECK(!bad_reval.ok);
        CHECK(has_code(bad_reval.findings, "run-stopping", Severity::Error));
    }
}

TEST_CASE(mid_run_peer_context_computes_sample_every_step_from_run_plan)
{
    MidRunPeerContext ctx;
    CHECK(!should_sample_every_step_for_peer(ctx, "Aux"));

    // 1. allow_scenarios == true -> always true.
    {
        MidRunPeerContext c = ctx;
        c.allow_scenarios = true;
        CHECK(should_sample_every_step_for_peer(c, "Aux"));
    }

    // 2. sample_every_step_all == true -> always true.
    {
        MidRunPeerContext c = ctx;
        c.sample_every_step_all = true;
        CHECK(should_sample_every_step_for_peer(c, "Aux"));
    }

    // 3. member_sample_every_step[peer] == true -> true for that peer only.
    {
        MidRunPeerContext c = ctx;
        c.member_sample_every_step["Aux"] = true;
        c.member_sample_every_step["Other"] = false;
        CHECK(should_sample_every_step_for_peer(c, "Aux"));
        CHECK(!should_sample_every_step_for_peer(c, "Other"));
    }

    // 4. recorded_variables contains peer ONLY when has_timeline == true.
    {
        MidRunPeerContext c = ctx;
        scenario::RecordedVariable rv;
        rv.participant = "Aux";
        rv.name = "rpm";
        rv.text = "Aux.rpm";
        c.recorded_variables.push_back(rv);
        c.has_timeline = false;
        CHECK(!should_sample_every_step_for_peer(c, "Aux"));
        c.has_timeline = true;
        CHECK(should_sample_every_step_for_peer(c, "Aux"));
        CHECK(!should_sample_every_step_for_peer(c, "Other"));
    }

    // 5. make_mid_run_peer_context copies fields by value from RunPlan.
    runner::RunPlan plan;
    plan.check.config.emplace();
    ParticipantConfig p;
    p.name = "Aux";
    p.enabled = false;
    plan.check.config->participants.push_back(p);
    plan.members.resize(1);
    plan.members[0].sample_every_step = true;
    plan.sample_every_step_all = false;
    plan.allow_scenarios = false;
    plan.timeline = fs::path("out.timeline.json");
    NetworkOutside out_net;
    out_net.network = "CAN0";
    out_net.target = "vcan0";
    out_net.participant = "bridge.CAN0";
    plan.check.outside.push_back(std::move(out_net));

    const MidRunPeerContext from_plan = make_mid_run_peer_context(plan);
    CHECK(from_plan.has_timeline);
    CHECK_EQ(from_plan.outside.size(), std::size_t{1});
    CHECK(from_plan.outside[0] == "CAN0");
    CHECK(should_sample_every_step_for_peer(from_plan, "Aux"));
    CHECK(!should_sample_every_step_for_peer(from_plan, "Other"));
}

TEST_CASE(launch_peer_control_ops_detach_timeout_cancel_admin_and_occupants_lifetime)
{
    using vehicle_sil::runner::detail::ActiveOccupantsTable;
    using vehicle_sil::runner::detail::RunControlsAccess;
    using vehicle_sil::test::scaled_timeout;
    using vehicle_sil::unit::eventually;

    const fs::path root = scratch("launch_peer_control_ops");
    const fs::path peer_dir = root / "diag";
    const fs::path exe = copy_helper(peer_dir, "diag");

    const std::string desc_json =
        "{\"vehicle_sil_ecu\":1,\"vehicle_sil\":\"" + std::string(vehicle_sil::version()) +
        "\",\"name\":\"Diag\",\"step_ns\":10000000,"
        "\"features\":[\"map-network\",\"sample-every-step\",\"autonomous-batch-start\","
        "\"autonomous-late-join\",\"initial-inputs\"],"
        "\"networks\":[{\"name\":\"CAN0\",\"kind\":\"can\",\"use\":\"j1939\","
        "\"nodes\":[{\"address\":16,\"j1939_name\":null,\"arbitrary_address_capable\":false}]}],"
        "\"variables\":[{\"name\":\"target_rpm\",\"type\":\"integer\",\"causality\":\"input\","
        "\"unit\":\"\",\"min\":null,\"max\":null,\"step\":null,\"description\":\"\",\"items\":[]}],"
        "\"control\":{\"transport\":\"silkit\",\"wire_version\":" +
        std::to_string(control::wire::kVersion) + ",\"wire_revision\":0}}";
    write_text(peer_dir / "desc.json", desc_json);

    MidRunPeerContext base_ctx;
    base_ctx.run_id = "run-ops-1";
    base_ctx.run_participant_base = root;
    {
        NetworkConfig net;
        net.name = "CAN0";
        net.kind = NetworkKind::Can;
        net.valid = true;
        base_ctx.run_fixed_config.networks.push_back(std::move(net));

        ParticipantConfig p;
        p.name = "Diag";
        p.enabled = false;
        p.required = false;
        p.describe = true;
        p.base_dir = peer_dir;
        p.command = {exe.filename().string(), "--out-file", "desc.json"};
        base_ctx.run_fixed_config.participants.push_back(std::move(p));
    }

    const auto make_controls = [](vehicle_sil::unit::InProcessRegistry& reg,
                                  std::unique_ptr<SimulationController>& controller,
                                  runner::StopRequests& stops,
                                  std::unique_ptr<runner::RunControls>& controls) {
        controls = std::make_unique<runner::RunControls>(stops);
        controls->set_time_lock({});
        SimulationControllerOptions copts;
        copts.registry_uri = reg.uri;
        copts.required_participants = {"Base"};
        copts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        copts.autonomous_participants = true;
        controller = std::make_unique<SimulationController>(std::move(copts));
        runner::detail::attach_controller(controls->time(), *controller, 10, std::nullopt);
        controls->set_phase(runner::Phase::Running);
        RunControlsAccess::open_peer_op_intake(*controls);
    };

    const DescribeSource fast_describe = [desc_json](const ParticipantConfig&, const fs::path&,
                                                     const std::vector<std::string>&) -> std::optional<DescribeRun> {
        DescribeRun out;
        out.standard_output = desc_json;
        out.exit_code = 0;
        return out;
    };

    // 1. detach() during --describe returns immediately (active_controls_calls == 0 during describe),
    //    and start_peer returns Refused("not-running") with 0 pending starts after --describe returns.
    {
        vehicle_sil::unit::InProcessRegistry reg;
        std::unique_ptr<SimulationController> controller;
        runner::StopRequests stops;
        std::unique_ptr<runner::RunControls> controls;
        make_controls(reg, controller, stops, controls);

        std::mutex mu;
        std::condition_variable cv;
        bool in_describe = false;
        bool release_describe = false;

        IndividualStartOptions prep_opts;
        prep_opts.describe = [&](const ParticipantConfig& p, const fs::path& e,
                                 const std::vector<std::string>& a) -> std::optional<DescribeRun> {
            std::unique_lock lock(mu);
            in_describe = true;
            cv.notify_all();
            cv.wait(lock, [&] { return release_describe; });
            return fast_describe(p, e, a);
        };

        auto occupants = std::make_shared<ActiveOccupantsTable>(1);
        auto ops = make_launch_peer_control_ops(base_ctx, *controls, occupants, prep_opts);

        auto start_fut = std::async(std::launch::async, [&] {
            PeerControlStartRequest req;
            req.peer = "Diag";
            PeerControlCallContext ctx;
            ctx.deadline = std::chrono::steady_clock::now() + scaled_timeout(15s);
            return ops->start_peer(req, ctx);
        });

        CHECK(eventually([&] {
            const std::lock_guard lock(mu);
            return in_describe;
        }, 10s));

        // detach() must return promptly even while --describe is still blocked, then RunControls
        // can safely be destroyed before --describe finishes (zero UAF!).
        auto detach_fut = std::async(std::launch::async, [&] { ops->detach(); });
        CHECK(detach_fut.wait_for(scaled_timeout(5s)) == std::future_status::ready);
        detach_fut.get();
        CHECK(!local_peer_start_available(*ops));

        CHECK(!RunControlsAccess::has_pending_peer_start(*controls));
        CHECK(!controls->peer_op_busy());
        controls->time().detach();
        controls.reset();
        controller.reset();

        {
            const std::lock_guard lock(mu);
            release_describe = true;
            cv.notify_all();
        }
        CHECK(start_fut.wait_for(scaled_timeout(10s)) == std::future_status::ready);
        const PeerControlStartOutcome out = start_fut.get();
        CHECK(out.status == PeerControlStatus::Refused);
        CHECK(out.reason == "not-running");
    }

    // 2. timeout_ms and cancellation during --describe both result in 0 pending starts and
    //    leave peer_op_busy() == false.
    {
        vehicle_sil::unit::InProcessRegistry reg;
        std::unique_ptr<SimulationController> controller;
        runner::StopRequests stops;
        std::unique_ptr<runner::RunControls> controls;
        make_controls(reg, controller, stops, controls);

        std::atomic<bool> cancel_flag{false};
        std::mutex mu;
        std::condition_variable cv;
        bool in_describe = false;
        bool release_describe = false;

        IndividualStartOptions prep_opts;
        prep_opts.describe = [&](const ParticipantConfig& p, const fs::path& e,
                                 const std::vector<std::string>& a) -> std::optional<DescribeRun> {
            std::unique_lock lock(mu);
            in_describe = true;
            cv.notify_all();
            cv.wait(lock, [&] { return release_describe; });
            return fast_describe(p, e, a);
        };

        auto occupants = std::make_shared<ActiveOccupantsTable>(1);
        auto ops = make_launch_peer_control_ops(base_ctx, *controls, occupants, prep_opts);

        // 2a. Timeout expires while --describe is blocked -> TimedOut, 0 pending starts.
        {
            const auto short_deadline = std::chrono::steady_clock::now() + 40ms;
            auto fut = std::async(std::launch::async, [&] {
                PeerControlStartRequest req;
                req.peer = "Diag";
                PeerControlCallContext ctx;
                ctx.deadline = short_deadline;
                return ops->start_peer(req, ctx);
            });
            CHECK(eventually([&] {
                const std::lock_guard lock(mu);
                return in_describe;
            }, 10s));
            CHECK(eventually([&] { return std::chrono::steady_clock::now() >= short_deadline + 10ms; }, 5s));
            {
                const std::lock_guard lock(mu);
                release_describe = true;
                cv.notify_all();
            }
            CHECK(fut.wait_for(scaled_timeout(10s)) == std::future_status::ready);
            CHECK(fut.get().status == PeerControlStatus::TimedOut);
            CHECK(!RunControlsAccess::has_pending_peer_start(*controls));
            CHECK(!controls->peer_op_busy());
        }

        // 2b. Cancel flips true during --describe -> Cancelled, 0 pending starts.
        {
            {
                const std::lock_guard lock(mu);
                in_describe = false;
                release_describe = false;
            }
            cancel_flag.store(false, std::memory_order_release);
            auto fut = std::async(std::launch::async, [&] {
                PeerControlStartRequest req;
                req.peer = "Diag";
                PeerControlCallContext ctx;
                ctx.deadline = std::chrono::steady_clock::now() + scaled_timeout(15s);
                ctx.is_cancelled = [&] { return cancel_flag.load(std::memory_order_acquire); };
                return ops->start_peer(req, ctx);
            });
            CHECK(eventually([&] {
                const std::lock_guard lock(mu);
                return in_describe;
            }, 10s));
            cancel_flag.store(true, std::memory_order_release);
            {
                const std::lock_guard lock(mu);
                release_describe = true;
                cv.notify_all();
            }
            CHECK(fut.wait_for(scaled_timeout(10s)) == std::future_status::ready);
            CHECK(fut.get().status == PeerControlStatus::Cancelled);
            CHECK(!RunControlsAccess::has_pending_peer_start(*controls));
            CHECK(!controls->peer_op_busy());
        }

        ops->detach();
        controls->time().detach();
    }

    // 3. Timeout during on_complete wait -> peer_op_busy fast pre-check skips --describe ->
    //    delayed on_complete + finish_peer_op() -> next start_peer succeeds; plus before_spawn
    //    span lifetime safety against live ActiveOccupantsTable updates!
    {
        vehicle_sil::unit::InProcessRegistry reg;
        std::unique_ptr<SimulationController> controller;
        runner::StopRequests stops;
        std::unique_ptr<runner::RunControls> controls;
        make_controls(reg, controller, stops, controls);

        std::atomic<int> describe_calls{0};
        IndividualStartOptions prep_opts;
        prep_opts.describe = [&](const ParticipantConfig& p, const fs::path& e,
                                 const std::vector<std::string>& a) -> std::optional<DescribeRun> {
            describe_calls.fetch_add(1, std::memory_order_relaxed);
            return fast_describe(p, e, a);
        };

        auto occupants = std::make_shared<ActiveOccupantsTable>(2);
        auto ops = make_launch_peer_control_ops(base_ctx, *controls, occupants, prep_opts);

        CHECK(local_peer_start_available(*ops));
        auto fixed_registry = base_ctx;
        fixed_registry.run_fixed_config.registry_uri = "silkit://127.0.0.1:8500";
        CHECK(!local_peer_start_available(*make_launch_peer_control_ops(fixed_registry, *controls, occupants)));
        ActiveOccupant bridge;
        bridge.effective_participant.role = ParticipantRole::Bridge;
        occupants->set(1, bridge);
        CHECK(!local_peer_start_available(*ops));
        occupants->clear(1);
        CHECK(local_peer_start_available(*ops));

        // 3a. Submit start_peer with short timeout while nobody consumes RunControls pending op.
        {
            PeerControlStartRequest req;
            req.peer = "Diag";
            PeerControlCallContext ctx;
            ctx.deadline = std::chrono::steady_clock::now() + scaled_timeout(200ms);
            const PeerControlStartOutcome out = ops->start_peer(req, ctx);
            CHECK(out.status == PeerControlStatus::TimedOut);
            CHECK_EQ(describe_calls.load(), 1);
            CHECK(controls->peer_op_busy());
        }

        CHECK(local_peer_start_available(*ops));
        // 3b. While busy, a second start_peer fails fast with peer-op-busy and 0 extra describes.
        {
            PeerControlStartRequest req;
            req.peer = "Diag";
            PeerControlCallContext ctx;
            ctx.deadline = std::chrono::steady_clock::now() + scaled_timeout(10s);
            const PeerControlStartOutcome out = ops->start_peer(req, ctx);
            CHECK(out.status == PeerControlStatus::Refused);
            CHECK(out.reason == "peer-op-busy");
            CHECK_EQ(describe_calls.load(), 1);
        }

        // 3c. Take the timed-out pending start, verify before_spawn span reads live occupants
        //     safely (inject conflicting J1939 address 16 on CAN0 after --describe), then run its
        //     delayed on_complete safely and clear peer_op_busy.
        auto taken = RunControlsAccess::take_pending_peer_start(*controls);
        CHECK(taken.has_value());
        CHECK(static_cast<bool>(taken->before_spawn));
        CHECK(taken->before_spawn().ok);

        ActiveOccupant conflict;
        conflict.effective_participant.name = "OtherEcu";
        conflict.effective_participant.enabled = true;
        conflict.result.status = ParticipantStatus::Described;
        conflict.result.ecu = read_description(
            "{\"vehicle_sil_ecu\":1,\"vehicle_sil\":\"" + std::string(vehicle_sil::version()) +
            "\",\"name\":\"OtherEcu\",\"step_ns\":10000000,\"features\":[\"map-network\"],"
            "\"networks\":[{\"name\":\"CAN0\",\"kind\":\"can\",\"use\":\"j1939\","
            "\"nodes\":[{\"address\":16,\"j1939_name\":null,\"arbitrary_address_capable\":false}]}]}");
        occupants->set(1, conflict);
        const runner::PeerStartRevalidation reval = taken->before_spawn();
        CHECK(!reval.ok);
        CHECK(has_code(reval.findings, "address-conflict", Severity::Error));
        occupants->clear(1);

        if (taken->on_complete)
        {
            runner::PeerStartOutcome delayed;
            delayed.completion = runner::PeerStartCompletion::Started;
            delayed.decision.accepted = true;
            delayed.decision.participant = "Diag";
            delayed.connection_id = 55;
            delayed.incarnation = "inc-55";
            taken->on_complete(delayed);
        }
        RunControlsAccess::finish_peer_op(*controls);
        CHECK(!controls->peer_op_busy());

        CHECK(local_peer_start_available(*ops));
        // 3d. Next start_peer succeeds when RunWatch consumes and completes it.
        auto start_fut = std::async(std::launch::async, [&] {
            PeerControlStartRequest req;
            req.peer = "Diag";
            PeerControlCallContext ctx;
            ctx.deadline = std::chrono::steady_clock::now() + scaled_timeout(15s);
            return ops->start_peer(req, ctx);
        });
        CHECK(eventually([&] { return RunControlsAccess::has_pending_peer_start(*controls); }, 10s));
        auto taken2 = RunControlsAccess::take_pending_peer_start(*controls);
        CHECK(taken2.has_value());
        RunControlsAccess::finish_peer_op(*controls);
        runner::PeerStartOutcome done2;
        done2.completion = runner::PeerStartCompletion::Started;
        done2.decision.accepted = true;
        done2.decision.participant = "Diag";
        done2.connection_id = 77;
        done2.incarnation = "inc-77";
        taken2->on_complete(done2);

        CHECK(start_fut.wait_for(scaled_timeout(10s)) == std::future_status::ready);
        const PeerControlStartOutcome ok_out = start_fut.get();
        CHECK(ok_out.status == PeerControlStatus::Ok);
        CHECK(ok_out.peer == "Diag");
        CHECK_EQ(ok_out.connection_id, std::uint64_t{77});
        CHECK(ok_out.incarnation == "inc-77");

        // An approval is for a particular definition. Mismatches must not run
        // --describe, and a timeout must not freeze the approval snapshot.
        auto vehicle = base_ctx;
        vehicle.run_fixed_config.participants.front().name = "Base";
        auto service = make_launch_peer_control_ops(vehicle, *controls, occupants, prep_opts);
        const std::string text = "vehicle_sil_peer: 1\nname: Diag\ncommand: [./" + exe.filename().string() +
                                 ", --out-file, desc.json]\n";
        const auto path = peer_dir / "peer.yaml";
        write_text(path, text);
        PeerControlStartRequest diag{"Diag", {}};
        diag.approved_definition = PeerControlStartRequest::ApprovedDefinition{
            canonical_inputs_path(fs::canonical(path)), sha256_hex(text), {{"CAN0", "CAN0"}}};
        const auto submit = [&] {
            return service->start_peer(diag, {.deadline = std::chrono::steady_clock::now() + scaled_timeout(200ms)});
        };
        const int before = describe_calls.load();
        CHECK(submit().reason == "not-authorized");
        CHECK_EQ(describe_calls.load(), before);
        CHECK(!controls->peer_op_busy());
        diag.approved_definition->authorized = true;
        diag.peer = "OldName";
        CHECK(submit().reason == "peer-version-mismatch");
        diag.peer = "Diag";
        diag.approved_definition->sha256.clear();
        CHECK(submit().reason == "peer-version-mismatch");
        diag.approved_definition->sha256 = sha256_hex(text);
        diag.approved_definition->assignments.clear();
        CHECK(submit().reason == "bus-selection-required");
        CHECK_EQ(describe_calls.load(), before);
        CHECK(!controls->peer_op_busy());
        diag.approved_definition->assignments = {{"CAN0", "CAN0"}};
        PeerPreparation options;
        const auto discover = [&](bool saved) {
            const auto& version = *diag.approved_definition;
            return service->prepare_peer(version.resolved_path, version.sha256, saved,
                                         {.deadline = std::chrono::steady_clock::now() + scaled_timeout(2s)}, options);
        };
        CHECK(discover(true).reason == "peer-version-mismatch");
        CHECK_EQ(describe_calls.load(), before);
        CHECK(discover(false).peer == "Diag");
        CHECK(!options.selection_id.empty());
        CHECK(options.ports.size() == 1 && options.ports.front().executable_port == "CAN0");
        CHECK(options.ports.front().candidate_buses == std::vector<std::string>{"CAN0"});
        CHECK(!controls->peer_op_busy());
        CHECK(occupants->origins().empty());
        diag.approved_definition->selection_id = options.selection_id;
        write_text(path, text + "# edited\n");
        CHECK(submit().reason == "peer-version-mismatch");
        write_text(path, text);
        CHECK(submit().reason == "selection-stale");
        CHECK_EQ(describe_calls.load(), before + 1);
        diag.approved_definition->selection_id.clear();
        CHECK(submit().status == PeerControlStatus::TimedOut);
        CHECK_EQ(describe_calls.load(), before + 2);
        auto pending = RunControlsAccess::take_pending_peer_start(*controls);
        CHECK(pending && pending->unregistered_origin && pending->before_spawn);
        CHECK(pending->before_spawn().ok);
        auto other = *pending->unregistered_origin;
        other.sha256 = sha256_hex(text + "# different\n");
        occupants->remember(std::move(other));
        CHECK(!pending->before_spawn().ok);
        RunControlsAccess::finish_peer_op(*controls);
        CHECK(submit().reason == "peer-version-mismatch");
        CHECK_EQ(describe_calls.load(), before + 2);

        // 3e. Transient peer_op_busy keeps local_peer_start_available and accepted_local_definitions
        //     visible for lost-reply reconciliation, while PreparePeer fails with peer-op-busy
        //     (both before --describe and if busy arrives mid-describe), and global stop still wins
        //     with not-running.
        {
            const std::string saved_text = "vehicle_sil_peer: 1\nname: DiagSaved\ncommand: [./" +
                                           exe.filename().string() + ", --out-file, desc.json]\n";
            const auto saved_path = peer_dir / "peer_saved.yaml";
            write_text(saved_path, saved_text);
            const std::string saved_resolved = canonical_inputs_path(fs::canonical(saved_path));
            const std::string saved_sha = sha256_hex(saved_text);
            const std::string expected_receipt = sha256_hex(saved_resolved + "\n" + saved_sha);

            config::detail::UnregisteredPeerOrigin remembered;
            remembered.name = "DiagSaved";
            remembered.resolved_path = saved_resolved;
            remembered.sha256 = saved_sha;
            remembered.definition = base_ctx.run_fixed_config.participants.front();
            remembered.definition->name = "DiagSaved";
            remembered.definition->command = {"./" + exe.filename().string(), "--out-file", "desc.json"};
            remembered.definition->base_dir = peer_dir;
            occupants->remember(std::move(remembered));

            std::mutex gate_mu;
            std::condition_variable gate_cv;
            bool gate_active = false;
            bool in_describe = false;
            bool release_describe = false;
            std::atomic<int> gated_describes{0};

            IndividualStartOptions gated_opts;
            gated_opts.describe = [&](const ParticipantConfig& p, const fs::path& e,
                                      const std::vector<std::string>& a) -> std::optional<DescribeRun> {
                gated_describes.fetch_add(1, std::memory_order_relaxed);
                {
                    std::unique_lock lock(gate_mu);
                    if (gate_active)
                    {
                        in_describe = true;
                        gate_cv.notify_all();
                        gate_cv.wait(lock, [&] { return release_describe; });
                    }
                }
                std::optional<DescribeRun> out = fast_describe(p, e, a);
                if (out)
                {
                    constexpr std::string_view kDiagName = "\"name\":\"Diag\"";
                    const auto pos = out->standard_output.find(kDiagName);
                    if (pos != std::string::npos)
                    {
                        out->standard_output.replace(pos, kDiagName.size(), "\"name\":\"" + p.name + "\"");
                    }
                }
                return out;
            };
            auto gated_service = make_launch_peer_control_ops(vehicle, *controls, occupants, gated_opts);

            // Already busy: eligibility and accepted receipts stay visible; PreparePeer rejects peer-op-busy with 0 describes.
            runner::PeerStartRequest hold_busy;
            hold_busy.participant = "Diag";
            CHECK(controls->request_peer_start(std::move(hold_busy)).accepted_for_watch);
            CHECK(controls->peer_op_busy());
            CHECK(local_peer_start_available(*gated_service));
            const auto receipts = accepted_local_definitions(*gated_service);
            CHECK(std::find(receipts.begin(), receipts.end(), expected_receipt) != receipts.end());
            PeerPreparation busy_choices;
            const auto busy_prep = gated_service->prepare_peer(
                saved_resolved, saved_sha, true,
                {.deadline = std::chrono::steady_clock::now() + scaled_timeout(2s)}, busy_choices);
            CHECK(busy_prep.status == PeerControlStatus::Refused);
            CHECK(busy_prep.reason == "peer-op-busy");
            CHECK(busy_choices.selection_id.empty());
            CHECK_EQ(gated_describes.load(), 0);
            CHECK(RunControlsAccess::take_pending_peer_start(*controls).has_value());
            RunControlsAccess::finish_peer_op(*controls);
            CHECK(!controls->peer_op_busy());

            // Mid-describe busy race: PreparePeer returns peer-op-busy (not not-running) and stores no selection.
            {
                const std::lock_guard lock(gate_mu);
                gate_active = true;
                in_describe = false;
                release_describe = false;
            }
            PeerPreparation raced_choices;
            auto prep_fut = std::async(std::launch::async, [&] {
                return gated_service->prepare_peer(
                    saved_resolved, saved_sha, true,
                    {.deadline = std::chrono::steady_clock::now() + scaled_timeout(15s)}, raced_choices);
            });
            {
                std::unique_lock lock(gate_mu);
                CHECK(gate_cv.wait_for(lock, scaled_timeout(10s), [&] { return in_describe; }));
            }
            runner::PeerStartRequest mid_busy;
            mid_busy.participant = "Diag";
            CHECK(controls->request_peer_start(std::move(mid_busy)).accepted_for_watch);
            CHECK(controls->peer_op_busy());
            {
                const std::lock_guard lock(gate_mu);
                release_describe = true;
                gate_cv.notify_all();
            }
            CHECK(prep_fut.wait_for(scaled_timeout(10s)) == std::future_status::ready);
            const auto mid_out = prep_fut.get();
            CHECK(mid_out.status == PeerControlStatus::Refused);
            CHECK(mid_out.reason == "peer-op-busy");
            CHECK(raced_choices.selection_id.empty());
            CHECK(RunControlsAccess::take_pending_peer_start(*controls).has_value());
            RunControlsAccess::finish_peer_op(*controls);

            // Normal control after busy clears: PreparePeer succeeds and issues a selection_id.
            {
                const std::lock_guard lock(gate_mu);
                gate_active = false;
            }
            PeerPreparation ok_choices;
            const auto ok_prep = gated_service->prepare_peer(
                saved_resolved, saved_sha, true,
                {.deadline = std::chrono::steady_clock::now() + scaled_timeout(2s)}, ok_choices);
            CHECK(ok_prep.status == PeerControlStatus::Ok);
            CHECK(!ok_choices.selection_id.empty());

            // Contrast: global stop arriving mid-describe still rejects as not-running (not peer-op-busy).
            {
                const std::lock_guard lock(gate_mu);
                gate_active = true;
                in_describe = false;
                release_describe = false;
            }
            PeerPreparation stopped_choices;
            auto stop_prep_fut = std::async(std::launch::async, [&] {
                return gated_service->prepare_peer(
                    saved_resolved, saved_sha, true,
                    {.deadline = std::chrono::steady_clock::now() + scaled_timeout(15s)}, stopped_choices);
            });
            {
                std::unique_lock lock(gate_mu);
                CHECK(gate_cv.wait_for(lock, scaled_timeout(10s), [&] { return in_describe; }));
            }
            stops.request(runner::stop_source::kStopCommand);
            {
                const std::lock_guard lock(gate_mu);
                release_describe = true;
                gate_cv.notify_all();
            }
            CHECK(stop_prep_fut.wait_for(scaled_timeout(10s)) == std::future_status::ready);
            const auto stop_out = stop_prep_fut.get();
            CHECK(stop_out.status == PeerControlStatus::Refused);
            CHECK(stop_out.reason == "not-running");
            CHECK(stopped_choices.selection_id.empty());
            CHECK(!local_peer_start_available(*gated_service));
            gated_service->detach();
        }
        service->detach();
        ops->detach();
        controls->time().detach();
    }

    // 4. stop_peer Admin propagation (allow_run_end -> PermissionDenied/"admin-required", then
    //    allow_run_end == true -> ForcedStop), plus detach() waking waiting stop_peer and safe
    //    delayed on_complete after ops destruction.
    {
        vehicle_sil::unit::InProcessRegistry reg;
        std::unique_ptr<SimulationController> controller;
        runner::StopRequests stops;
        std::unique_ptr<runner::RunControls> controls;
        make_controls(reg, controller, stops, controls);

        auto occupants = std::make_shared<ActiveOccupantsTable>(1);
        auto ops = make_launch_peer_control_ops(base_ctx, *controls, occupants);

        // 4a. Operator (allow_run_end == false) -> PermissionDenied + "admin-required".
        {
            auto stop_fut = std::async(std::launch::async, [&] {
                PeerControlStopRequest req;
                req.peer = "Base";
                req.connection_id = 11;
                req.incarnation = "inc-11";
                req.allow_run_end = false;
                PeerControlCallContext ctx;
                ctx.deadline = std::chrono::steady_clock::now() + scaled_timeout(15s);
                return ops->stop_peer(req, ctx);
            });
            CHECK(eventually([&] { return RunControlsAccess::has_pending_peer_stop(*controls); }, 10s));
            auto req = RunControlsAccess::take_pending_peer_stop(*controls);
            CHECK(req.has_value());
            CHECK(!req->allow_run_end);
            RunControlsAccess::finish_peer_op(*controls);
            runner::detail::notify_peer_stop_rejected(
                std::move(*req), runner::PeerStopRejection::PermissionDenied, "admin role required");
            CHECK(stop_fut.wait_for(scaled_timeout(10s)) == std::future_status::ready);
            const PeerControlStopOutcome res = stop_fut.get();
            CHECK(res.status == PeerControlStatus::PermissionDenied);
            CHECK(res.reason == "admin-required");
        }

        // 4b. Admin (allow_run_end == true) -> ForcedStop propagated with forced == true.
        {
            auto stop_fut = std::async(std::launch::async, [&] {
                PeerControlStopRequest req;
                req.peer = "Base";
                req.connection_id = 11;
                req.incarnation = "inc-11";
                req.allow_run_end = true;
                PeerControlCallContext ctx;
                ctx.deadline = std::chrono::steady_clock::now() + scaled_timeout(15s);
                return ops->stop_peer(req, ctx);
            });
            CHECK(eventually([&] { return RunControlsAccess::has_pending_peer_stop(*controls); }, 10s));
            auto req = RunControlsAccess::take_pending_peer_stop(*controls);
            CHECK(req.has_value());
            CHECK(req->allow_run_end);
            RunControlsAccess::finish_peer_op(*controls);
            runner::PeerStopOutcome out;
            out.completion = runner::PeerStopCompletion::ForcedStop;
            out.decision.accepted = true;
            out.decision.participant = "Base";
            out.decision.connection_id = 11;
            out.decision.incarnation = "inc-11";
            out.forced = true;
            req->on_complete(out);
            CHECK(stop_fut.wait_for(scaled_timeout(10s)) == std::future_status::ready);
            const PeerControlStopOutcome res = stop_fut.get();
            CHECK(res.status == PeerControlStatus::Ok);
            CHECK(res.forced);
            CHECK(res.incarnation == "inc-11");
        }

        // 4c. detach() wakes a waiting stop_peer immediately, and a late on_complete invoked after
        //     ops.reset() does not UAF.
        {
            auto stop_fut = std::async(std::launch::async, [&] {
                PeerControlStopRequest req;
                req.peer = "Base";
                req.connection_id = 12;
                req.allow_run_end = true;
                PeerControlCallContext ctx;
                ctx.deadline = std::chrono::steady_clock::now() + scaled_timeout(15s);
                return ops->stop_peer(req, ctx);
            });
            CHECK(eventually([&] { return RunControlsAccess::has_pending_peer_stop(*controls); }, 10s));
            auto req = RunControlsAccess::take_pending_peer_stop(*controls);
            CHECK(req.has_value());

            ops->detach();
            CHECK(stop_fut.wait_for(scaled_timeout(5s)) == std::future_status::ready);
            const PeerControlStopOutcome res = stop_fut.get();
            CHECK(res.status == PeerControlStatus::Refused);
            CHECK(res.reason == "not-running");

            ops.reset();
            RunControlsAccess::finish_peer_op(*controls);
            runner::PeerStopOutcome late;
            late.completion = runner::PeerStopCompletion::HandedOver;
            late.decision.participant = "Base";
            req->on_complete(late); // Must execute safely on heap PendingPeerOp after ops destroyed.
        }

        controls->time().detach();
    }

    // 5. Fail-closed when occupants table is null: start_peer rejects with "occupancy-unknown"
    //    before --describe (0 describes, 0 pending starts, peer_op_busy stays false).
    {
        vehicle_sil::unit::InProcessRegistry reg;
        std::unique_ptr<SimulationController> controller;
        runner::StopRequests stops;
        std::unique_ptr<runner::RunControls> controls;
        make_controls(reg, controller, stops, controls);

        std::atomic<int> describe_calls{0};
        IndividualStartOptions prep_opts;
        prep_opts.describe = [&](const ParticipantConfig& p, const fs::path& e,
                                 const std::vector<std::string>& a) -> std::optional<DescribeRun> {
            describe_calls.fetch_add(1, std::memory_order_relaxed);
            return fast_describe(p, e, a);
        };

        auto ops = make_launch_peer_control_ops(base_ctx, *controls, /*occupants=*/nullptr, prep_opts);
        PeerControlStartRequest req;
        req.peer = "Diag";
        PeerControlCallContext ctx;
        ctx.deadline = std::chrono::steady_clock::now() + scaled_timeout(10s);
        const PeerControlStartOutcome out = ops->start_peer(req, ctx);
        CHECK(out.status == PeerControlStatus::Refused);
        CHECK(out.reason == "occupancy-unknown");
        CHECK_EQ(describe_calls.load(std::memory_order_relaxed), 0);
        CHECK(!RunControlsAccess::has_pending_peer_start(*controls));
        CHECK(!controls->peer_op_busy());

        ops->detach();
        controls->time().detach();
    }
}

namespace {

struct ExternalCanBridgeFixture
{
    GeneratedBridgeProvenance provenance{};
    ActiveOccupant occupant{};
};

ExternalCanBridgeFixture make_socketcan_bridge_fixture(std::size_t slot, std::string net, std::string target)
{
    const std::string tool = "vehicle_sil_socketcan_bridge";
    const fs::path tool_path = fs::path("/opt/sil/vehicle_sil_socketcan_bridge");
    const std::string part = bridge_participant(net);
    const std::vector<std::string> args = {"--network", net, "--interface", target, "--bitrate", "500000"};

    GeneratedBridgeProvenance prov{slot, net, NetworkKind::Can, part, tool, tool_path, target, args, {}};

    ParticipantConfig bp;
    bp.name = part;
    bp.command = {tool};
    bp.describe = true;
    bp.required = false;
    bp.enabled = true;
    bp.role = ParticipantRole::Bridge;

    ParticipantResult bres;
    bres.status = ParticipantStatus::NotChecked;
    bres.executable = tool_path;

    ActiveGeneratedBridge agb{slot, net, part, tool, tool_path, target, args, {}};
    return ExternalCanBridgeFixture{std::move(prov), ActiveOccupant{std::move(bp), std::move(bres), std::move(agb)}};
}

} // namespace

TEST_CASE(mid_run_peer_context_populates_external_can_bridge_provenance_from_run_plan)
{
    runner::RunPlan plan;

    SimulationConfig pre_bridge;
    pre_bridge.networks = {
        NetworkConfig{"CAN1", NetworkKind::Can, 1, true, std::nullopt, {}},
        NetworkConfig{"CAN2", NetworkKind::Can, 2, true, std::nullopt, {}},
        NetworkConfig{"VirtCAN", NetworkKind::Can, 3, true, std::nullopt, {}},
        NetworkConfig{"Eth1", NetworkKind::Ethernet, 4, true, std::nullopt, {}},
    };
    {
        ParticipantConfig base;
        base.name = "Base";
        base.enabled = true;
        ParticipantConfig diag;
        diag.name = "Diag";
        diag.enabled = false;
        pre_bridge.participants = {std::move(base), std::move(diag)};
    }
    plan.fixed_config = pre_bridge;

    // Post-with_bridges() check.config has synthetic bridge rows at slots 2, 3, 4.
    SimulationConfig with_bridges_cfg = pre_bridge;
    for (const char* bname : {"bridge.CAN1", "bridge.CAN2", "bridge.Eth1"})
    {
        ParticipantConfig bp;
        bp.name = bname;
        bp.role = ParticipantRole::Bridge;
        bp.enabled = true;
        bp.required = false;
        with_bridges_cfg.participants.push_back(std::move(bp));
    }
    plan.check.config = std::move(with_bridges_cfg);
    plan.check.time_lock.locked = true;
    plan.detailed_can = false;

    const auto make_outside = [](std::string net, std::string tool, fs::path tool_path, std::string target,
                                 std::string participant, std::optional<std::vector<std::string>> args,
                                 std::string resolved) {
        NetworkOutside out;
        out.network = std::move(net);
        out.tool = std::move(tool);
        out.tool_path = std::move(tool_path);
        out.target = std::move(target);
        out.participant = std::move(participant);
        out.arguments = std::move(args);
        out.resolved_device = std::move(resolved);
        return out;
    };

    const NetworkOutside out1 = make_outside(
        "CAN1", "vehicle_sil_socketcan_bridge", fs::path("/opt/sil/vehicle_sil_socketcan_bridge"), "vcan0",
        "bridge.CAN1", std::vector<std::string>{"--network", "CAN1", "--interface", "vcan0", "--bitrate", "500000"},
        {});
    const NetworkOutside out2 = make_outside(
        "CAN2", "vehicle_sil_vector_xl_bridge", fs::path("/opt/sil/vehicle_sil_vector_xl_bridge"), "xl:virtual:2",
        "bridge.CAN2", std::nullopt, "xl-virtual-59-1"); // Missing arguments must propagate as empty (fail-closed).
    const NetworkOutside out3 = make_outside(
        "Eth1", "vehicle_sil_ethernet_bridge", fs::path("/opt/sil/vehicle_sil_ethernet_bridge"), "eth0", "bridge.Eth1",
        std::vector<std::string>{"--network", "Eth1", "--backend", "packet", "--interface", "eth0"}, {});

    plan.check.outside = {out1, out2, out3};
    plan.members.resize(5);
    plan.members[2].outside = out1;
    plan.members[3].outside = out2;
    plan.members[4].outside = out3;

    const MidRunPeerContext ctx = make_mid_run_peer_context(plan, "run-ext-can");
    CHECK(ctx.run_id == "run-ext-can");
    CHECK_EQ(ctx.run_fixed_config.participants.size(), std::size_t{2});
    CHECK(ctx.time_lock_realtime);
    CHECK(!ctx.detailed_can);
    CHECK((ctx.outside == std::vector<std::string>{"CAN1", "CAN2", "Eth1"}));
    CHECK_EQ(ctx.generated_bridges.size(), std::size_t{3});

    CHECK_EQ(ctx.generated_bridges[0].slot, std::size_t{2});
    CHECK(ctx.generated_bridges[0].network == "CAN1");
    CHECK(ctx.generated_bridges[0].network_kind == NetworkKind::Can);
    CHECK(ctx.generated_bridges[0].participant == "bridge.CAN1");
    CHECK(ctx.generated_bridges[0].tool == "vehicle_sil_socketcan_bridge");
    CHECK(ctx.generated_bridges[0].tool_path == fs::path("/opt/sil/vehicle_sil_socketcan_bridge"));
    CHECK(ctx.generated_bridges[0].target == "vcan0");
    CHECK(ctx.generated_bridges[0].arguments == *out1.arguments);
    CHECK(ctx.generated_bridges[0].resolved_device.empty());

    CHECK_EQ(ctx.generated_bridges[1].slot, std::size_t{3});
    CHECK(ctx.generated_bridges[1].network == "CAN2");
    CHECK(ctx.generated_bridges[1].network_kind == NetworkKind::Can);
    CHECK(ctx.generated_bridges[1].arguments.empty());
    CHECK(ctx.generated_bridges[1].resolved_device == "xl-virtual-59-1");

    CHECK_EQ(ctx.generated_bridges[2].slot, std::size_t{4});
    CHECK(ctx.generated_bridges[2].network == "Eth1");
    CHECK(ctx.generated_bridges[2].network_kind == NetworkKind::Ethernet);

    // Without fixed_config, run_fixed_config falls back to check.config (containing synthetic bridge
    // rows), so eligibility fails closed even if called on a plan without fixed_config populated.
    runner::RunPlan no_fixed = plan;
    no_fixed.fixed_config.reset();
    no_fixed.check.outside = {out1};
    no_fixed.members.resize(3);
    no_fixed.members[2].outside = out1;
    const MidRunPeerContext no_fixed_ctx = make_mid_run_peer_context(no_fixed, "run-no-fixed");
    const ExternalCanBridgeFixture b1_fix = make_socketcan_bridge_fixture(2, "CAN1", "vcan0");
    const std::vector<ActiveOccupant> occs = {b1_fix.occupant};
    IndividualStartContext cfg_ctx;
    cfg_ctx.vehicle_config = &no_fixed_ctx.run_fixed_config;
    cfg_ctx.has_run = true;
    cfg_ctx.occupants = occs;
    cfg_ctx.outside = no_fixed_ctx.outside;
    cfg_ctx.generated_bridges = no_fixed_ctx.generated_bridges;
    cfg_ctx.time_lock_realtime = no_fixed_ctx.time_lock_realtime;
    cfg_ctx.detailed_can = no_fixed_ctx.detailed_can;
    CHECK(has_code(check_individual_target_eligibility(cfg_ctx, IndividualStartTarget{"Diag"}).findings,
                   "external-bus-connected", Severity::Error));

    plan.detailed_can = true;
    plan.check.time_lock.locked = false;
    const MidRunPeerContext detailed_ctx = make_mid_run_peer_context(plan, "run-detailed");
    CHECK(!detailed_ctx.time_lock_realtime);
    CHECK(detailed_ctx.detailed_can);

    // Real plan_run() output with external CAN bridges populates plan.fixed_config (excluding
    // synthetic bridge rows) and preserves exact generated bridge slot indices in MidRunPeerContext.
    {
        CheckReport checked;
        checked.file = "sim.yaml";
        checked.config = pre_bridge;
        checked.config->networks.pop_back(); // Keep only CAN1, CAN2, VirtCAN
        checked.time_lock = TimeLock{true, {"CAN1", "CAN2"}, {}};
        checked.outside = {out1, make_outside("CAN2", "vehicle_sil_socketcan_bridge",
                                              fs::path("/opt/sil/vehicle_sil_socketcan_bridge"), "vcan1",
                                              "bridge.CAN2",
                                              std::vector<std::string>{"--network", "CAN2", "--interface", "vcan1",
                                                                       "--bitrate", "500000"},
                                              {})};

        ParticipantResult base_res;
        base_res.status = ParticipantStatus::Described;
        base_res.executable = fs::path("/opt/ecus/base");
        base_res.ecu.emplace();
        base_res.ecu->description.name = "Base";
        base_res.ecu->description.step = 10ms;
        base_res.ecu->description.features = {
            std::string(vehicle_sil::ecu_executable::kFeatureAutonomousBatchStart)};
        ParticipantResult diag_res;
        diag_res.status = ParticipantStatus::Disabled;
        checked.participants = {std::move(base_res), std::move(diag_res)};

        const runner::RunPlan planned = runner::plan_run(checked, nullptr, fs::path("/repo"), runner::RunChoices{});
        CHECK(planned.autonomous_batch_start);
        const MidRunPeerContext planned_ctx = make_mid_run_peer_context(planned, "run-planned-can");
        CHECK_EQ(planned_ctx.run_fixed_config.participants.size(), std::size_t{2});
        CHECK_EQ(planned_ctx.generated_bridges.size(), std::size_t{2});
        CHECK_EQ(planned_ctx.generated_bridges[0].slot, std::size_t{2});
        CHECK_EQ(planned_ctx.generated_bridges[1].slot, std::size_t{3});
        CHECK(planned_ctx.time_lock_realtime);
        CHECK(!planned_ctx.detailed_can);
    }
}

TEST_CASE(peer_start_external_can_two_stage_prepare_and_pre_spawn_revalidation)
{
    using vehicle_sil::runner::detail::ActiveOccupantsTable;
    using vehicle_sil::runner::detail::RunControlsAccess;
    using vehicle_sil::test::scaled_timeout;
    using vehicle_sil::unit::eventually;

    const fs::path root = scratch("external_can_two_stage");
    const fs::path diag_dir = root / "diag";
    const fs::path diag_exe = copy_helper(diag_dir, "diag_ecu");
    const fs::path unreg_dir = root / "unreg";
    const fs::path unreg_exe = copy_helper(unreg_dir, "unreg_ecu");

    const std::string diag_desc_json =
        "{\"vehicle_sil_ecu\":1,\"vehicle_sil\":\"" + std::string(vehicle_sil::version()) +
        "\",\"name\":\"Diag\",\"step_ns\":10000000,"
        "\"features\":[\"map-network\",\"autonomous-batch-start\",\"autonomous-late-join\"],"
        "\"networks\":[{\"name\":\"CAN1\",\"kind\":\"can\",\"use\":\"j1939\","
        "\"nodes\":[{\"address\":32,\"j1939_name\":null,\"arbitrary_address_capable\":false}]}],"
        "\"control\":{\"transport\":\"silkit\",\"wire_version\":" +
        std::to_string(control::wire::kVersion) + ",\"wire_revision\":0}}";
    write_text(diag_dir / "desc.json", diag_desc_json);
    write_text(unreg_dir / "desc.json", make_can_ecu_json("Unreg", 10, "CAN1"));
    const std::string unregistered_yaml = "vehicle_sil_peer: 1\nname: Unreg\ncommand: [./" +
                                          unreg_exe.filename().string() + ", --out-file, desc.json]\n";
    write_text(unreg_dir / "peer.yaml", unregistered_yaml);

    SimulationConfig run_cfg;
    run_cfg.networks = {
        NetworkConfig{"CAN1", NetworkKind::Can, 1, true, std::nullopt, {}},
        NetworkConfig{"CAN2", NetworkKind::Can, 2, true, std::nullopt, {}},
        NetworkConfig{"VirtCAN", NetworkKind::Can, 3, true, std::nullopt, {}},
    };
    ParticipantConfig p_base;
    p_base.name = "Base";
    p_base.command = {"./base"};
    p_base.enabled = true;
    p_base.required = true;
    ParticipantConfig p_diag;
    p_diag.name = "Diag";
    p_diag.command = {"./" + diag_exe.filename().string(), "--out-file", "desc.json"};
    p_diag.base_dir = diag_dir;
    p_diag.enabled = false;
    p_diag.required = true;
    run_cfg.participants = {p_base, p_diag};

    const ExternalCanBridgeFixture b1 = make_socketcan_bridge_fixture(2, "CAN1", "vcan0");
    const ExternalCanBridgeFixture b2 = make_socketcan_bridge_fixture(3, "CAN2", "vcan1");

    ActiveOccupant occ_base;
    occ_base.effective_participant = p_base;
    occ_base.result.status = ParticipantStatus::Described;
    occ_base.result.ecu = read_description(make_can_ecu_json("Base", 10, "CAN1", 16));

    const std::vector<std::string> outside = {"CAN1", "CAN2"};
    const std::vector<GeneratedBridgeProvenance> bridges = {b1.provenance, b2.provenance};
    const std::vector<ActiveOccupant> valid_occupants = {occ_base, b1.occupant, b2.occupant};

    // 1. Stage 1 preparation: valid multi-CAN Run succeeds; negative cases fail BEFORE --describe (0 describes).
    IndividualStartRequest base_req;
    base_req.expected_run_id = "run-ext-1";
    base_req.current_run_id = "run-ext-1";
    base_req.run_config = &run_cfg;
    base_req.run_participant_base = root;
    base_req.occupants = valid_occupants;
    base_req.outside = outside;
    base_req.generated_bridges = bridges;
    base_req.time_lock_realtime = true;
    base_req.detailed_can = false;
    base_req.registered_name = "Diag";

    CHECK(prepare_mid_run_individual_start(base_req).ready());

    {
        DescribeSpy spy;
        IndividualStartOptions spy_opts;
        spy_opts.describe = spy.wrap(describe_by_running(5000ms, root));

        const auto expect_zero_describe_rejection = [&](const IndividualStartRequest& bad, std::string_view code) {
            const auto res = prepare_mid_run_individual_start(bad, spy_opts);
            CHECK(res.status == IndividualStartStatus::Rejected);
            CHECK(has_code(res.findings, std::string(code), Severity::Error));
            CHECK_EQ(spy.calls, std::size_t{0});
        };

        const std::vector<ActiveOccupant> missing_b2 = {occ_base, b1.occupant};
        IndividualStartRequest bad = base_req;
        bad.occupants = missing_b2;
        expect_zero_describe_rejection(bad, "external-bus-connected");

        ActiveOccupant prefix_only = b1.occupant;
        prefix_only.generated_bridge.reset();
        const std::vector<ActiveOccupant> forged = {occ_base, prefix_only, b2.occupant};
        bad = base_req;
        bad.occupants = forged;
        expect_zero_describe_rejection(bad, "external-bus-connected");

        bad = base_req;
        bad.detailed_can = true;
        expect_zero_describe_rejection(bad, "external-bus-connected");

        bad = base_req;
        bad.registered_name.clear();
        bad.unregistered_peer_path = process::utf8_from_path(unreg_dir / "peer.yaml");
        expect_zero_describe_rejection(bad, "bus-selection-required");
        bad.explicit_assignments = {{"CAN1", "VirtCAN"}};
        expect_zero_describe_rejection(bad, "peer-version-mismatch");
        bad.expected_peer_resolved_path = canonical_inputs_path(fs::canonical(unreg_dir / "peer.yaml"));
        bad.expected_peer_sha256 = sha256_hex(unregistered_yaml);
        expect_zero_describe_rejection(bad, "ineligible-peer");
    }

    // 2. Stage 2 pre-spawn revalidation via LaunchPeerControlOps + ActiveOccupantsTable:
    //    bridge disappearing, bridge target/executable mismatch, and occupant conflict between
    //    Stage 1 and Stage 2 are all rejected in before_spawn (0 spawns); restoring valid state recovers.
    {
        MidRunPeerContext mid_ctx;
        mid_ctx.run_fixed_config = run_cfg;
        mid_ctx.run_participant_base = root;
        mid_ctx.run_id = "run-ext-1";
        mid_ctx.outside = outside;
        mid_ctx.generated_bridges = bridges;
        mid_ctx.time_lock_realtime = true;
        mid_ctx.detailed_can = false;

        vehicle_sil::unit::InProcessRegistry reg;
        runner::StopRequests stops;
        auto controls = std::make_unique<runner::RunControls>(stops);
        controls->set_time_lock(TimeLock{true, outside, {}});
        SimulationControllerOptions copts;
        copts.registry_uri = reg.uri;
        copts.required_participants = {"Base"};
        copts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        copts.autonomous_participants = true;
        auto controller = std::make_unique<SimulationController>(std::move(copts));
        runner::detail::attach_controller(controls->time(), *controller, 10, std::nullopt);
        controls->set_phase(runner::Phase::Running);
        RunControlsAccess::open_peer_op_intake(*controls);

        auto occupants = std::make_shared<ActiveOccupantsTable>(5);
        occupants->set(0, occ_base);
        occupants->set(2, b1.occupant);
        occupants->set(3, b2.occupant);

        auto ops = make_launch_peer_control_ops(mid_ctx, *controls, occupants);
        CHECK(!local_peer_start_available(*ops));

        const auto run_before_spawn_with_mutation = [&](auto mutate_before_reval) -> runner::PeerStartRevalidation {
            auto start_fut = std::async(std::launch::async, [&] {
                PeerControlStartRequest req;
                req.peer = "Diag";
                PeerControlCallContext call_ctx;
                call_ctx.deadline = std::chrono::steady_clock::now() + scaled_timeout(15s);
                return ops->start_peer(req, call_ctx);
            });
            CHECK(eventually([&] { return RunControlsAccess::has_pending_peer_start(*controls); }, 10s));
            auto pending = RunControlsAccess::take_pending_peer_start(*controls);
            CHECK(pending.has_value());
            CHECK(static_cast<bool>(pending->before_spawn));

            mutate_before_reval();
            runner::PeerStartRevalidation reval = pending->before_spawn();

            RunControlsAccess::finish_peer_op(*controls);
            runner::PeerStartOutcome out;
            if (reval.ok)
            {
                out.completion = runner::PeerStartCompletion::Started;
                out.decision.accepted = true;
                out.decision.participant = "Diag";
                out.connection_id = 1;
                out.incarnation = "inc-1";
            }
            else
            {
                out.completion = runner::PeerStartCompletion::Rejected;
                out.decision.rejection = runner::PeerStartRejection::RevalidationFailed;
                out.decision.detail = reval.detail;
                out.decision.findings = reval.findings;
            }
            pending->on_complete(out);
            CHECK(start_fut.wait_for(scaled_timeout(10s)) == std::future_status::ready);
            CHECK(start_fut.get().status == (reval.ok ? PeerControlStatus::Ok : PeerControlStatus::Refused));
            return reval;
        };

        // 2a. Bridge disappears between Stage 1 and Stage 2 -> rejected (external-bus-connected).
        {
            const auto reval = run_before_spawn_with_mutation([&] { occupants->clear(3); });
            CHECK(!reval.ok);
            CHECK(has_code(reval.findings, "external-bus-connected", Severity::Error));
            occupants->set(3, b2.occupant);
        }

        // 2b. Bridge target / executable mismatch between Stage 1 and Stage 2 -> rejected (external-bus-connected).
        {
            ActiveOccupant changed_b2 = b2.occupant;
            changed_b2.generated_bridge->target = "vcan9";
            const auto reval = run_before_spawn_with_mutation([&] { occupants->set(3, changed_b2); });
            CHECK(!reval.ok);
            CHECK(has_code(reval.findings, "external-bus-connected", Severity::Error));
            occupants->set(3, b2.occupant);

            ActiveOccupant changed_exe = b2.occupant;
            changed_exe.generated_bridge->executable = fs::path("/tmp/fake_bridge");
            changed_exe.result.executable = fs::path("/tmp/fake_bridge");
            const auto reval_exe = run_before_spawn_with_mutation([&] { occupants->set(3, changed_exe); });
            CHECK(!reval_exe.ok);
            CHECK(has_code(reval_exe.findings, "external-bus-connected", Severity::Error));
            occupants->set(3, b2.occupant);
        }

        // 2c. Conflicting J1939 occupant added between Stage 1 and Stage 2 -> rejected (address-conflict).
        {
            ParticipantConfig p_conflict;
            p_conflict.name = "ConflictEcu";
            p_conflict.command = {"./conflict"};
            p_conflict.enabled = true;
            ActiveOccupant occ_conflict;
            occ_conflict.effective_participant = p_conflict;
            occ_conflict.result.status = ParticipantStatus::Described;
            occ_conflict.result.ecu = read_description(make_can_ecu_json("ConflictEcu", 10, "CAN1", 32));

            const auto reval = run_before_spawn_with_mutation([&] { occupants->set(4, occ_conflict); });
            CHECK(!reval.ok);
            CHECK(has_code(reval.findings, "address-conflict", Severity::Error));
            occupants->clear(4);
        }

        // 2d. Bridge moved to a different slot in ActiveOccupantsTable between Stage 1 and Stage 2
        //     must be rejected in before_spawn (0 spawns) even though ActiveGeneratedBridge fields
        //     inside the copied occupant still say slot 3.
        {
            const auto reval = run_before_spawn_with_mutation([&] {
                occupants->clear(3);
                occupants->set(4, b2.occupant);
            });
            CHECK(!reval.ok);
            CHECK(has_code(reval.findings, "external-bus-connected", Severity::Error));
            occupants->clear(4);
            occupants->set(3, b2.occupant);
        }

        // 2e. Restoring valid state recovers in Stage 2.
        CHECK(run_before_spawn_with_mutation([] {}).ok);

        // 2f. Detaching TimeCommands right after final-ECU stop (while phase() is still Running and
        //     stops.requested() is false):
        //     - Stage 2 before_spawn() rejects with run-stopping;
        //     - Subsequent Stage 1 start_peer() returns Refused("not-running") with 0 --describe
        //       calls and 0 pending starts.
        {
            const auto reval_detached = run_before_spawn_with_mutation([&] {
                controls->time().detach("it ended because no virtual ECUs remained running");
            });
            CHECK(!reval_detached.ok);
            CHECK(has_code(reval_detached.findings, "run-stopping", Severity::Error));

            DescribeSpy spy;
            IndividualStartOptions spy_opts;
            spy_opts.describe = spy.wrap(describe_by_running(5000ms, root));
            auto detached_ops = make_launch_peer_control_ops(mid_ctx, *controls, occupants, spy_opts);

            CHECK(controls->phase() == runner::Phase::Running);
            CHECK(!stops.requested());
            CHECK(!controls->peer_op_busy());

            PeerControlStartRequest req;
            req.peer = "Diag";
            PeerControlCallContext call_ctx;
            call_ctx.deadline = std::chrono::steady_clock::now() + scaled_timeout(10s);
            const PeerControlStartOutcome out = detached_ops->start_peer(req, call_ctx);
            CHECK(out.status == PeerControlStatus::Refused);
            CHECK(out.reason == "not-running");
            CHECK_EQ(spy.calls, std::size_t{0});
            CHECK(!RunControlsAccess::has_pending_peer_start(*controls));
            detached_ops->detach();
        }

        ops->detach();
        controls->time().detach();
    }
}
