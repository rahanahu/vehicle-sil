// SPDX-License-Identifier: MIT
//
// Focused whole-run integration tests for static YAML ECU start/stop lifecycle scenarios:
// 1. owner_engine_restart_and_wait_until:
//    - Owner 8-step Engine+Dashboard stop/restart scenario (initial 50 rpm vs converged 1200 rpm,
//      dashboard.engine_lost, distinct separated timestamps, ecu_stopped gaps on both sampled and
//      written series, zero Engine samples/TX strictly inside stopped interval, zero lingering children)
//    - wait_until positive variant
// 2. stale_value_negatives_and_delayed_exit_wrapper:
//    - Stale old-value negative variants (throttle: 60 / speed: 2000 failing immediately after restart
//      and halting subsequent steps; samples: as_sent negative; no-sample point expect right after Start)
//    - Delayed-exit wrapper where Dashboard.dashboard.engine_lost: true precedes process reap,
//      stop does not finish early, and subsequent after_ms is anchored strictly after stop confirmation
// 3. period_drift_first_step_null_and_incomplete_diagnostics:
//    - Record-only and unsubscribed period drift fail-closed in a real launch run
//    - first_step_ms observed vs null (passive --record-only with drop-first-sample, immediate operator stop)
//    - scenario-first-step-unobserved preserved across CLI findings, run --json, and Timeline JSON
#include "failure_trace.hpp"
#include "launch_late_join_support.hpp"

#include "vehicle_sil/launch/run.hpp"
#include "vehicle_sil/launch/run_sink.hpp"
#include "vehicle_sil/process/child_process.hpp"
#include "vehicle_sil/process/paths.hpp"
#include "vehicle_sil/runner/run_outcome.hpp"

#include <rapidyaml.hpp>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <optional>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::launch_late_join_test;
namespace fs = std::filesystem;

/// Parses JSON text via rapidyaml (JSON is valid YAML 1.2) for structural assertions.
ryml::Tree parse_json(const std::string& json_text, const std::string& label)
{
    require(!json_text.empty(), label + ": empty JSON");
    return ryml::parse_in_arena(ryml::to_csubstr(json_text));
}

std::string node_str(ryml::ConstNodeRef n)
{
    if (n.invalid() || !n.has_val() || n.val_is_null())
    {
        return {};
    }
    return std::string(n.val().str, n.val().len);
}

std::optional<double> node_num(ryml::ConstNodeRef n)
{
    if (n.invalid() || !n.has_val() || n.val_is_null())
    {
        return std::nullopt;
    }
    double out = 0.0;
    n >> out;
    return out;
}

std::optional<std::int64_t> node_i64(ryml::ConstNodeRef n)
{
    if (n.invalid() || !n.has_val() || n.val_is_null())
    {
        return std::nullopt;
    }
    std::int64_t out = 0;
    n >> out;
    return out;
}

void write_engine_dashboard_sim(const fs::path& dir, const std::vector<std::string>& engine_cmd,
                                const fs::path& dashboard_exe)
{
    std::ostringstream oss;
    oss << "vehicle_sil_simulation: 3\n"
        << "networks:\n"
        << "  - name: J1939_CAN\n"
        << "    kind: can\n"
        << "participants:\n"
        << "  - name: Engine\n"
        << "    command: [";
    for (std::size_t i = 0; i < engine_cmd.size(); ++i)
    {
        if (i > 0) oss << ", ";
        oss << yaml_quote(engine_cmd[i]);
    }
    oss << "]\n"
        << "    step_ms: 10\n"
        << "  - name: Dashboard\n"
        << "    command: [" << yaml_quote(process::shown_path(dashboard_exe)) << "]\n"
        << "    step_ms: 5\n";
    write_file_atomic(dir / "sim.yaml", oss.str());
}

ryml::ConstNodeRef find_series_node(ryml::ConstNodeRef root, std::string_view var, std::string_view source)
{
    const ryml::ConstNodeRef arr = root["series"];
    for (const ryml::ConstNodeRef s : arr.children())
    {
        if (node_str(s["variable"]) == var && node_str(s["source"]) == source)
        {
            return s;
        }
    }
    return {};
}

// ============================================================================
// Part 1: Owner 8-step Engine+Dashboard stop/restart + wait_until variant
// ============================================================================
void part_owner_engine_restart_and_wait_until(const fs::path& engine_exe, const fs::path& dashboard_exe,
                                              const fs::path& scratch)
{
    // A. Owner 8-step scenario with timeline + events + CAN recording.
    {
        const TempDir sub_dir(scratch, "owner_restart");
        const fs::path& sub = sub_dir.path;
        write_engine_dashboard_sim(sub, {process::shown_path(engine_exe)}, dashboard_exe);
        const fs::path scn = sub / "engine_restart.yaml";
        write_file_atomic(scn,
                          "vehicle_sil_scenario: 2\n"
                          "name: engine stop and restart\n"
                          "steps:\n"
                          "  - at_ms: 100\n"
                          "    set: { Engine.engine.throttle: 60 }\n"
                          "  - at_ms: 1000\n"
                          "    expect:\n"
                          "      Engine.engine.speed: 2000\n"
                          "      Dashboard.dashboard.engine_speed: 2000\n"
                          "      Dashboard.dashboard.engine_lost: false\n"
                          "  - at_ms: 5000\n"
                          "    stop: Engine\n"
                          "  - expect: { Dashboard.dashboard.engine_lost: true }\n"
                          "    within_ms: 1200\n"
                          "  - after_ms: 3000\n"
                          "    start: Engine\n"
                          "  - expect: { Engine.engine.throttle: 20, Engine.engine.speed: 1200 }\n"
                          "    within_ms: 1400\n"
                          "  - after_ms: 50\n"
                          "    set: { Engine.engine.throttle: 80 }\n"
                          "  - after_ms: 700\n"
                          "    expect:\n"
                          "      Engine.engine.speed: 2400\n"
                          "      Dashboard.dashboard.engine_lost: false\n"
                          "      Dashboard.dashboard.engine_speed: 2400\n");

        launch::RunRequest req = sim_of(sub, /*start_paused=*/false);
        req.intent.scenario = process::shown_path(scn);
        req.intent.record_events = true;
        req.intent.record_can = true;
        const fs::path tl_path = sub / "owner.timeline.json";
        req.host.timeline = process::shown_path(tl_path);

        const launch::RunReport rep = launch::run_file(req);
        require(rep.ok(), "owner_restart failed: " + rep.message() + " findings=" + format_findings(rep.findings));
        require(rep.run && rep.run->scenario.result, "owner_restart: missing scenario result");
        require(rep.run->scenario.result->status == scenario::ScenarioStatus::Passed,
                "owner_restart: expected Passed");
        require(rep.run->scenario.result->steps.size() == 8, "owner_restart: expected 8 steps");
        for (const auto& st : rep.run->scenario.result->steps)
        {
            require(st.status == scenario::StepStatus::Passed, "owner_restart: step did not pass: " + st.text);
        }

        const ryml::Tree tree = parse_json(read_file_text(tl_path), "owner_restart timeline");
        const ryml::ConstNodeRef root = tree.crootref();
        require(node_i64(root["vehicle_sil_timeline"]) == 4, "owner_restart: expected format 4 timeline");

        // Verify peer_generations for Engine (gen 1 @ 0ms, gen 2 with positive first_step_ms & origin "unknown").
        std::optional<double> eng_g1_first, eng_g2_first;
        for (const ryml::ConstNodeRef pg : root["peer_generations"].children())
        {
            if (node_str(pg["participant"]) == "Engine")
            {
                const auto gen = node_i64(pg["generation"]);
                if (gen == 1)
                {
                    eng_g1_first = node_num(pg["first_step_ms"]);
                    require(node_str(pg["first_step_origin"]) == "zero", "Engine gen 1 origin must be zero");
                }
                else if (gen == 2)
                {
                    eng_g2_first = node_num(pg["first_step_ms"]);
                    require(node_str(pg["first_step_origin"]) == "unknown", "Engine gen 2 origin must be unknown");
                }
            }
        }
        require(eng_g1_first == std::optional<double>(0.0), "Engine gen 1 first_step_ms must be 0");
        require(eng_g2_first.has_value() && *eng_g2_first >= 8000.0,
                "Engine gen 2 first_step_ms must be observed >= 8000ms");

        // Verify Runner stop confirmation event timestamp.
        std::optional<double> stop_confirmed_ms;
        for (const ryml::ConstNodeRef ev : root["events"].children())
        {
            if (node_str(ev["participant"]) == "Engine" &&
                node_str(ev["text"]).find("ECU stop confirmed") != std::string::npos)
            {
                stop_confirmed_ms = node_num(ev["at_ms"]);
            }
        }
        require(stop_confirmed_ms.has_value() && *stop_confirmed_ms >= 5000.0,
                "missing Runner ECU stop confirmed event for Engine");

        // Verify separated step timestamps: stop (step 3) -> Dashboard loss (step 4) -> wait >= 3000 -> start (step 5).
        const ryml::ConstNodeRef steps = root["steps"];
        const double stop_req_ms = *node_num(steps[2]["start_ms"]);
        const double stop_end_ms = *node_num(steps[2]["end_ms"]);
        const double loss_end_ms = *node_num(steps[3]["end_ms"]);
        const double start_req_ms = *node_num(steps[4]["start_ms"]);
        require(stop_req_ms == 5000.0, "stop request must be at 5000ms");
        require(stop_end_ms >= *stop_confirmed_ms, "stop step end must be >= stop confirmation");
        require(start_req_ms >= loss_end_ms + 3000.0 - 1e-6, "after_ms: 3000 must anchor after Dashboard loss step");

        // Verify ecu_stopped gap on sampled Engine.engine.speed AND initial gen-2 speed == 50 rpm before 1200 rpm!
        const ryml::ConstNodeRef speed_s = find_series_node(root, "Engine.engine.speed", "sampled");
        require(!speed_s.invalid() && speed_s.has_child("gaps"), "missing sampled gaps for Engine.engine.speed");
        const ryml::ConstNodeRef sg = speed_s["gaps"][0];
        require(node_str(sg["kind"]) == "ecu_stopped", "sampled gap kind must be ecu_stopped");
        require(node_i64(sg["from_generation"]) == 1 && node_i64(sg["to_generation"]) == 2,
                "sampled gap must transition gen 1 -> 2");
        const double s_after = *node_num(sg["after_ms"]);
        const double s_before = *node_num(sg["before_ms"]);
        require(s_after <= *stop_confirmed_ms && s_before >= *eng_g2_first,
                "sampled gap endpoints must bound stopped interval");
        std::optional<double> first_gen2_speed;
        bool saw_1200 = false;
        for (const ryml::ConstNodeRef pt : speed_s["points"].children())
        {
            const double t = *node_num(pt[0]);
            const double val = *node_num(pt[1]);
            // Zero Engine samples strictly inside (stop_confirmed_ms, eng_g2_first).
            require(!(t > *stop_confirmed_ms && t < *eng_g2_first),
                    "unexpected Engine sample strictly inside stopped interval");
            if (t >= *eng_g2_first && !first_gen2_speed.has_value())
            {
                first_gen2_speed = val;
            }
            if (t >= *eng_g2_first && std::abs(val - 1200.0) < 1e-6)
            {
                saw_1200 = true;
            }
        }
        require(first_gen2_speed == std::optional<double>(50.0),
                "gen-2 Engine initial speed must be 50 rpm, not pre-stop 2000 rpm");
        require(saw_1200, "gen-2 Engine must converge to 1200 rpm");

        // Verify ecu_stopped gap on written Engine.engine.throttle.
        const ryml::ConstNodeRef thr_w = find_series_node(root, "Engine.engine.throttle", "written");
        require(!thr_w.invalid() && thr_w.has_child("gaps"), "missing written gaps for Engine.engine.throttle");
        const ryml::ConstNodeRef wg = thr_w["gaps"][0];
        require(node_str(wg["kind"]) == "ecu_stopped", "written gap kind must be ecu_stopped");
        require(*node_num(wg["after_ms"]) == 5000.0, "written gap after_ms must equal stop submission (5000ms)");
        require(node_num(wg["before_ms"]).has_value() && *node_num(wg["before_ms"]) > start_req_ms,
                "written gap before_ms must equal next gen-2 command");
        require(node_i64(wg["from_generation"]) == 1 && node_i64(wg["to_generation"]) == 2,
                "written gap must transition gen 1 -> 2");

        // Verify ZERO Engine CAN TX frames strictly between stop_confirmed_ms and eng_g2_first.
        require(root.has_child("can_frames"), "expected can_frames in timeline");
        std::size_t gen1_tx = 0, gen2_tx = 0;
        for (const ryml::ConstNodeRef fr : root["can_frames"].children())
        {
            const double t = *node_num(fr["at_ms"]);
            const std::uint32_t id = static_cast<std::uint32_t>(*node_i64(fr["id"]));
            const std::uint32_t pgn = (id >> 8) & 0x3FFFFu;
            if (pgn == 0xFF10u)
            {
                require(!(t > *stop_confirmed_ms && t < *eng_g2_first),
                        "unexpected Engine J1939 0xFF10 TX strictly inside stopped interval");
                if (t <= *stop_confirmed_ms) ++gen1_tx;
                if (t >= *eng_g2_first) ++gen2_tx;
            }
        }
        require(gen1_tx > 0 && gen2_tx > 0, "expected Engine J1939 TX in both gen 1 and gen 2");
    }

    // B. wait_until positive variant.
    {
        const TempDir sub_dir(scratch, "owner_wait_until");
        const fs::path& sub = sub_dir.path;
        write_engine_dashboard_sim(sub, {process::shown_path(engine_exe)}, dashboard_exe);
        const fs::path scn = sub / "wait_until.yaml";
        write_file_atomic(scn,
                          "vehicle_sil_scenario: 2\n"
                          "name: engine restart wait_until\n"
                          "steps:\n"
                          "  - at_ms: 100\n"
                          "    set: { Engine.engine.throttle: 60 }\n"
                          "  - at_ms: 1000\n"
                          "    expect: { Engine.engine.speed: 2000, Dashboard.dashboard.engine_lost: false }\n"
                          "  - at_ms: 5000\n"
                          "    stop: Engine\n"
                          "  - wait_until: { Dashboard.dashboard.engine_lost: true }\n"
                          "    timeout_ms: 1200\n"
                          "  - after_ms: 3000\n"
                          "    start: Engine\n"
                          "  - wait_until: { Engine.engine.throttle: 20, Engine.engine.speed: 1200 }\n"
                          "    timeout_ms: 1400\n"
                          "  - after_ms: 50\n"
                          "    set: { Engine.engine.throttle: 80 }\n"
                          "  - wait_until: { Engine.engine.speed: 2400, Dashboard.dashboard.engine_lost: false }\n"
                          "    timeout_ms: 700\n");

        launch::RunRequest req = sim_of(sub, /*start_paused=*/false);
        req.intent.scenario = process::shown_path(scn);
        const fs::path tl_path = sub / "wait_until.timeline.json";
        req.host.timeline = process::shown_path(tl_path);

        const launch::RunReport rep = launch::run_file(req);
        require(rep.ok(), "wait_until variant failed: " + rep.message());
        require(rep.run && rep.run->scenario.result &&
                    rep.run->scenario.result->status == scenario::ScenarioStatus::Passed,
                "wait_until variant must pass");
        const ryml::Tree tree = parse_json(read_file_text(tl_path), "wait_until timeline");
        const ryml::ConstNodeRef root = tree.crootref();
        require(find_series_node(root, "Engine.engine.speed", "sampled").has_child("gaps"),
                "wait_until: expected sampled ecu_stopped gap");
        require(find_series_node(root, "Engine.engine.throttle", "written").has_child("gaps"),
                "wait_until: expected written ecu_stopped gap");
    }
}

// ============================================================================
// Part 2: Stale old-value negatives + delayed-exit wrapper ordering
// ============================================================================
void part_stale_value_negatives_and_delayed_exit_wrapper(const fs::path& self_exe, const fs::path& engine_exe,
                                                         const fs::path& dashboard_exe, const fs::path& scratch)
{
    // A. Stale old-value negative (every_step + as_sent): throttle=60 / speed=2000 must fail immediately after start
    //    and halt subsequent steps (leaving trailing step NotRun).
    for (const std::string mode : {"every_step", "as_sent"})
    {
        const TempDir sub_dir(scratch, "stale_neg_" + mode);
        const fs::path& sub = sub_dir.path;
        write_engine_dashboard_sim(sub, {process::shown_path(engine_exe)}, dashboard_exe);
        const fs::path scn = sub / "stale.yaml";
        write_file_atomic(scn,
                          "vehicle_sil_scenario: 2\n"
                          "samples: " +
                              mode +
                              "\n"
                              "steps:\n"
                              "  - at_ms: 100\n"
                              "    set: { Engine.engine.throttle: 60 }\n"
                              "  - at_ms: 1000\n"
                              "    expect: { Engine.engine.speed: 2000 }\n"
                              "  - at_ms: 2000\n"
                              "    stop: Engine\n"
                              "  - after_ms: 500\n"
                              "    start: Engine\n"
                              "  - expect: { Engine.engine.throttle: 60, Engine.engine.speed: 2000 }\n"
                              "  - after_ms: 100\n"
                              "    set: { Engine.engine.throttle: 80 }\n");
        launch::RunRequest req = sim_of(sub, /*start_paused=*/false);
        req.intent.scenario = process::shown_path(scn);
        const launch::RunReport rep = launch::run_file(req);
        require(!rep.ok(), "stale negative (" + mode + ") must fail");
        require(rep.run && rep.run->scenario.result, "stale negative (" + mode + "): missing result");
        const auto& sr = *rep.run->scenario.result;
        require(sr.status == scenario::ScenarioStatus::Failed, "stale negative (" + mode + "): expected Failed");
        require(sr.steps[4].status == scenario::StepStatus::Failed,
                "stale negative (" + mode + "): stale expect step must fail");
        require(sr.steps[5].status == scenario::StepStatus::NotRun,
                "stale negative (" + mode + "): trailing step after failed stale expect must stay NotRun");
    }

    // B. No-sample point expect right after Start confirmation must never pass on pre-stop cached value.
    {
        const TempDir sub_dir(scratch, "nosample_after_start");
        const fs::path& sub = sub_dir.path;
        write_engine_dashboard_sim(sub, {process::shown_path(engine_exe)}, dashboard_exe);
        const fs::path scn = sub / "nosample.yaml";
        write_file_atomic(scn,
                          "vehicle_sil_scenario: 2\n"
                          "steps:\n"
                          "  - at_ms: 100\n"
                          "    set: { Engine.engine.throttle: 60 }\n"
                          "  - at_ms: 1000\n"
                          "    expect: { Engine.engine.speed: 2000 }\n"
                          "  - at_ms: 2000\n"
                          "    stop: Engine\n"
                          "  - after_ms: 400\n"
                          "    start: Engine\n"
                          "  - expect: { Engine.engine.speed: 2000 }\n");
        launch::RunRequest req = sim_of(sub, /*start_paused=*/false);
        req.intent.scenario = process::shown_path(scn);
        const launch::RunReport rep = launch::run_file(req);
        require(!rep.ok() && rep.run && rep.run->scenario.result &&
                    rep.run->scenario.result->status == scenario::ScenarioStatus::Failed,
                "no-sample point expect for pre-stop value must fail");
    }

    // C. Delayed-exit wrapper: Engine process exits 500ms wall-clock AFTER Engine finishes shutdown at speed 1,
    //    so Dashboard.dashboard.engine_lost becomes true (>300ms) strictly BEFORE process reap completes.
    //    Verify stop does not finish early and after_ms: 500 is anchored strictly after stop confirmation!
    {
        const TempDir sub_dir(scratch, "delayed_exit_wrap");
        const fs::path& sub = sub_dir.path;
        const fs::path wrap_pid_file = sub / "wrap.pid";
        const fs::path release_marker = sub / "release_wrapper.go";
        write_engine_dashboard_sim(
            sub,
            {process::shown_path(self_exe), "--delay-exit-wrap", process::shown_path(release_marker),
             process::shown_path(wrap_pid_file), process::shown_path(engine_exe)},
            dashboard_exe);
        const fs::path scn = sub / "delayed_stop.yaml";
        write_file_atomic(scn,
                          "vehicle_sil_scenario: 2\n"
                          "steps:\n"
                          "  - at_ms: 100\n"
                          "    set: { Engine.engine.throttle: 60 }\n"
                          "  - at_ms: 800\n"
                          "    expect: { Engine.engine.speed: 2000, Dashboard.dashboard.engine_lost: false }\n"
                          "  - at_ms: 1000\n"
                          "    stop: Engine\n"
                          "  - after_ms: 500\n"
                          "    start: Engine\n"
                          "  - expect: { Engine.engine.throttle: 20, Engine.engine.speed: 1200 }\n"
                          "    within_ms: 1400\n");

        launch::RunRequest req = sim_of(sub, /*start_paused=*/false);
        req.intent.scenario = process::shown_path(scn);
        req.intent.record_events = true;
        req.intent.record = {"Dashboard.dashboard.engine_lost"};
        const fs::path tl_path = sub / "delayed.timeline.json";
        req.host.timeline = process::shown_path(tl_path);

        // Event-synchronized release gate: keep the Engine wrapper alive after child exit until
        // Dashboard has genuinely observed engine_lost == true on the Hub, then release atomically.
        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false, {}, /*scenario=*/true, /*allow_scenarios=*/false);
        HubLatch hub_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        launch::RunLent lent;
        lent.controls = &controls;

        std::exception_ptr driver_err;
        JoinGuard driver(
            std::thread([&] {
                try
                {
                    const auto h = hub_latch.wait();
                    eventually(
                        [&] {
                            const auto eng = find_peer_info(*h, "Engine");
                            return (!eng.has_value() || !eng->connected) &&
                                   try_bool_value(*h, "Dashboard", "dashboard.engine_lost") ==
                                       std::optional<bool>(true);
                        },
                        "delayed_exit: waiting for Engine disconnect and Dashboard.dashboard.engine_lost == true");
                    write_file_atomic(release_marker, "release\n");
                }
                catch (...)
                {
                    driver_err = std::current_exception();
                    write_file_atomic(release_marker, "error-cleanup\n");
                    request_global_stop(stops, controls);
                }
            }),
            [&] {
                write_file_atomic(release_marker, "cleanup\n");
                hub_latch.abort("exited");
                request_global_stop(stops, controls);
            });

        const launch::RunReport rep = launch::run_file(req, obs, lent);
        write_file_atomic(release_marker, "done\n");
        hub_latch.abort(rep.message());
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(rep.ok(), "delayed_exit_wrap failed: " + rep.message() + " findings=" + format_findings(rep.findings));

        const ryml::Tree tree = parse_json(read_file_text(tl_path), "delayed_exit timeline");
        const ryml::ConstNodeRef root = tree.crootref();

        std::optional<double> stop_confirmed_ms;
        for (const ryml::ConstNodeRef ev : root["events"].children())
        {
            if (node_str(ev["participant"]) == "Engine" &&
                node_str(ev["text"]).find("ECU stop confirmed") != std::string::npos)
            {
                stop_confirmed_ms = node_num(ev["at_ms"]);
            }
        }
        require(stop_confirmed_ms.has_value(), "delayed_exit: missing Engine stop confirmed event");

        // Find first virtual time where Dashboard.dashboard.engine_lost transitioned to true after 1000ms.
        std::optional<double> dash_lost_ms;
        const ryml::ConstNodeRef lost_s = find_series_node(root, "Dashboard.dashboard.engine_lost", "sampled");
        require(!lost_s.invalid(), "delayed_exit: missing Dashboard.dashboard.engine_lost sampled series");
        for (const ryml::ConstNodeRef pt : lost_s["points"].children())
        {
            const double t = *node_num(pt[0]);
            if (t >= 1000.0 && node_str(pt[1]) == "true")
            {
                dash_lost_ms = t;
                break;
            }
        }
        require(dash_lost_ms.has_value(), "delayed_exit: Dashboard never reported engine_lost=true");
        require(*dash_lost_ms <= *stop_confirmed_ms,
                "delayed_exit: expected Dashboard engine_lost (" + std::to_string(*dash_lost_ms) +
                    "ms) <= stop confirmation (" + std::to_string(*stop_confirmed_ms) + "ms)");

        const ryml::ConstNodeRef steps = root["steps"];
        const double stop_end_ms = *node_num(steps[2]["end_ms"]);
        const double start_req_ms = *node_num(steps[3]["start_ms"]);
        require(stop_end_ms >= *stop_confirmed_ms,
                "delayed_exit: stop step must not finish before stop confirmation");
        require(start_req_ms >= stop_end_ms + 500.0 - 1e-6,
                "delayed_exit: after_ms: 500 must anchor strictly after stop confirmation/step end");

        // Zero lingering wrapper process.
        if (file_exists(wrap_pid_file))
        {
            const long wpid = read_pid_file(wrap_pid_file);
            eventually([&] { return !process_alive(wpid); }, "delayed_exit: wrapper process reap");
        }
    }
}

// ============================================================================
// Part 3: Period drift fail-closed, first_step_ms null, incomplete diagnostics
// ============================================================================
void part_period_drift_first_step_null_and_incomplete_diagnostics(const fs::path& test_ecu, const fs::path& scratch)
{
    // A. Deterministic period-drift test (both record-only and unsubscribed):
    // Rewrite B.behaviour from a write_line callback right when "ECU stop confirmed" is printed for B
    // (before the scenario advances past the stop step to issue start: B)!
    for (const bool record_only : {false, true})
    {
        const TempDir sub_dir(scratch, record_only ? "det_drift_record" : "det_drift_unsub");
        const fs::path& sub = sub_dir.path;
        write_file_atomic(sub / "A.behaviour", "pid\nstep-variables\nstep-ms 10\n");
        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\nstep-ms 10\n");
        write_sim_yaml(sub, test_ecu, {{"A"}, {"B"}}, {}, /*time_step_ms=*/10);

        const fs::path scn = sub / "drift.yaml";
        write_file_atomic(scn,
                          "vehicle_sil_scenario: 2\n"
                          "steps:\n"
                          "  - at_ms: 40\n"
                          "    stop: B\n"
                          "  - after_ms: 40\n"
                          "    start: B\n");
        launch::RunRequest req = sim_of(sub, /*start_paused=*/false);
        req.intent.scenario = process::shown_path(scn);
        req.intent.record_events = true;
        if (record_only)
        {
            req.intent.record = {"B.step_count"};
        }

        struct FlipOnStopSink final : launch::EventStream
        {
            fs::path behaviour_file;
            bool flipped = false;
            explicit FlipOnStopSink(fs::path bf)
              : launch::EventStream([](std::string_view bytes) { return launch::EventWrite{bytes.size()}; }, nullptr),
                behaviour_file(std::move(bf))
            {
            }
            void scenario_step(const scenario::ScenarioStepRun& step) override
            {
                if (!flipped && step.kind == scenario::StepKind::Stop && step.status == scenario::StepStatus::Passed)
                {
                    write_file_atomic(behaviour_file, "pid\nstep-variables\nstep-ms 50\n");
                    flipped = true;
                }
                launch::EventStream::scenario_step(step);
            }
        };
        FlipOnStopSink sink(sub / "B.behaviour");
        launch::RunLent lent;
        lent.events = &sink;
        const launch::RunReport rep = launch::run_file(req, {}, lent);
        require(sink.flipped, "drift: expected Stop step Passed callback to flip B.behaviour");
        require(!rep.ok(), "deterministic period drift must fail closed");
        require(rep.run && rep.run->scenario.result, "drift: missing scenario result");
        require(rep.run->scenario.result->status == scenario::ScenarioStatus::Failed,
                "drift: expected Failed status");
        require(rep.run->scenario.result->steps[1].code == "scenario-peer",
                "drift: start step must fail with scenario-peer, got: " + rep.run->scenario.result->steps[1].code);
    }

    // B. Passive --record-only with drop-first-sample keeps first_step_ms == null without failing an unrelated scenario.
    {
        const TempDir sub_dir(scratch, "passive_first_step_null");
        const fs::path& sub = sub_dir.path;
        write_file_atomic(sub / "A.behaviour", "pid\nstep-variables\nstep-ms 10\n");
        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\nstep-ms 10\ndrop-first-sample\n");
        write_sim_yaml(sub, test_ecu, {{"A"}, {"B"}}, {}, /*time_step_ms=*/10);

        const fs::path scn = sub / "passive_null.yaml";
        write_file_atomic(scn,
                          "vehicle_sil_scenario: 2\n"
                          "steps:\n"
                          "  - at_ms: 40\n"
                          "    expect: { A.step_count: { ge: 2 } }\n"
                          "  - at_ms: 60\n"
                          "    stop: B\n"
                          "  - after_ms: 40\n"
                          "    start: B\n"
                          "  - after_ms: 40\n"
                          "    expect: { A.step_count: { ge: 5 } }\n");
        launch::RunRequest req = sim_of(sub, /*start_paused=*/false);
        req.intent.scenario = process::shown_path(scn);
        req.intent.record = {"B.step_count"};
        const fs::path tl_path = sub / "passive_null.timeline.json";
        req.host.timeline = process::shown_path(tl_path);

        const launch::RunReport rep = launch::run_file(req);
        require(rep.ok(), "passive_null failed: " + rep.message() + " findings=" + format_findings(rep.findings));
        const ryml::Tree tree = parse_json(read_file_text(tl_path), "passive_null timeline");
        const ryml::ConstNodeRef root = tree.crootref();
        bool saw_b_gen2_null = false;
        for (const ryml::ConstNodeRef pg : root["peer_generations"].children())
        {
            if (node_str(pg["participant"]) == "B" && node_i64(pg["generation"]) == 2)
            {
                require(pg["first_step_ms"].val_is_null(),
                        "passive --record-only B gen 2 with drop-first-sample must have first_step_ms: null");
                saw_b_gen2_null = true;
            }
        }
        require(saw_b_gen2_null, "expected B gen 2 peer_generations entry with null first_step_ms");
    }

    // C. scenario-first-step-unobserved preserved across CLI findings, run --json, and Timeline JSON.
    {
        const TempDir sub_dir(scratch, "first_step_unobserved_diag");
        const fs::path& sub = sub_dir.path;
        write_file_atomic(sub / "A.behaviour", "pid\nstep-variables\nstep-ms 10\n");
        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\nstep-ms 10\ndrop-first-sample\n");
        write_sim_yaml(sub, test_ecu, {{"A"}, {"B"}}, {}, /*time_step_ms=*/10);

        const fs::path scn = sub / "unobserved.yaml";
        write_file_atomic(scn,
                          "vehicle_sil_scenario: 2\n"
                          "steps:\n"
                          "  - at_ms: 40\n"
                          "    stop: B\n"
                          "  - after_ms: 30\n"
                          "    start: B\n"
                          "  - after_ms: 40\n"
                          "    expect: { B.step_count: { ge: 1 } }\n");
        launch::RunRequest req = sim_of(sub, /*start_paused=*/false);
        req.intent.scenario = process::shown_path(scn);
        const fs::path tl_path = sub / "unobserved.timeline.json";
        req.host.timeline = process::shown_path(tl_path);

        const launch::RunReport rep = launch::run_file(req);
        require(!rep.ok(), "first_step_unobserved must not pass");
        require(rep.run && rep.run->scenario.result, "missing scenario result");
        const auto& sr = *rep.run->scenario.result;
        require(sr.status == scenario::ScenarioStatus::Incomplete,
                "first_step_unobserved must stay Incomplete");
        require(sr.code == "scenario-first-step-unobserved",
                "expected scenario.code=scenario-first-step-unobserved, got " + sr.code);
        require(sr.steps[2].status == scenario::StepStatus::Unfinished &&
                    sr.steps[2].code == "scenario-first-step-unobserved",
                "expected unfinished step[2] code=scenario-first-step-unobserved");

        // CLI findings
        const bool has_cli_finding = std::any_of(rep.findings.begin(), rep.findings.end(), [](const config::Finding& f) {
            return f.code == "scenario-first-step-unobserved" && f.severity == config::Severity::Error;
        });
        require(has_cli_finding, "missing CLI Error finding scenario-first-step-unobserved");

        // run --json
        const std::string run_json = launch::format_run_json(rep);
        const ryml::Tree rj = parse_json(run_json, "unobserved run --json");
        require(node_str(rj.crootref()["scenario"]["status"]) == "incomplete", "run --json status mismatch");
        require(node_str(rj.crootref()["scenario"]["code"]) == "scenario-first-step-unobserved",
                "run --json missing scenario.code");
        require(node_str(rj.crootref()["scenario"]["steps"][2]["code"]) == "scenario-first-step-unobserved",
                "run --json missing step.code");

        // Timeline JSON
        const ryml::Tree tj = parse_json(read_file_text(tl_path), "unobserved timeline");
        require(node_str(tj.crootref()["scenario"]["status"]) == "incomplete", "timeline status mismatch");
        require(node_str(tj.crootref()["scenario"]["code"]) == "scenario-first-step-unobserved",
                "timeline missing scenario.code");
        require(node_str(tj.crootref()["steps"][2]["code"]) == "scenario-first-step-unobserved",
                "timeline missing step.code");
    }

    // D. Immediate operator cut-short: clean termination, zero lingering processes, no unapproved generations.
    {
        const TempDir sub_dir(scratch, "operator_cut_short");
        const fs::path& sub = sub_dir.path;
        write_file_atomic(sub / "A.behaviour", "pid\nstep-variables\nstep-ms 10\n");
        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\nstep-ms 10\n");
        write_sim_yaml(sub, test_ecu, {{"A"}, {"B"}}, {}, /*time_step_ms=*/10);

        const fs::path scn = sub / "long_wait.yaml";
        write_file_atomic(scn,
                          "vehicle_sil_scenario: 2\n"
                          "steps:\n"
                          "  - at_ms: 50000\n"
                          "    stop: B\n"
                          "  - after_ms: 1000\n"
                          "    start: B\n");
        launch::RunRequest req = sim_of(sub, /*start_paused=*/false);
        req.intent.scenario = process::shown_path(scn);
        req.intent.speed = 1.0;
        const fs::path tl_path = sub / "cut_short.timeline.json";
        req.host.timeline = process::shown_path(tl_path);

        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false, {}, /*scenario=*/true, /*allow_scenarios=*/false);
        HubLatch hub_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        launch::RunLent lent;
        lent.controls = &controls;

        long a_pid = 0, b_pid = 0;
        JoinGuard stopper(std::thread([&] {
            auto h = hub_latch.wait();
            a_pid = read_pid_file(sub / "A.pid");
            b_pid = read_pid_file(sub / "B.pid");
            request_global_stop(stops, controls);
        }));
        const launch::RunReport rep = launch::run_file(req, obs, lent);
        hub_latch.abort("done");
        stopper.join();

        require(rep.run && rep.run->scenario.result &&
                    rep.run->scenario.result->status == scenario::ScenarioStatus::Incomplete,
                "operator cut-short must end Incomplete");
        if (a_pid > 0) eventually([&] { return !process_alive(a_pid); }, "cut_short: A reaped");
        if (b_pid > 0) eventually([&] { return !process_alive(b_pid); }, "cut_short: B reaped");
        const ryml::Tree tj = parse_json(read_file_text(tl_path), "cut_short timeline");
        for (const ryml::ConstNodeRef pg : tj.crootref()["peer_generations"].children())
        {
            require(node_i64(pg["generation"]) == 1, "cut_short: no unapproved generation > 1 may leak");
        }
    }
}

/// Cross-platform delayed-exit wrapper mode:
/// `<self> --delay-exit-wrap <delay_ms> <pid_file> <child_exe> [child_args...]`
/// Passes `--describe` through immediately; on normal runs, waits for child exit and sleeps `<delay_ms>`
/// before exiting so Dashboard loss detection precedes process reap deterministically.
int run_delay_exit_wrapper(int argc, char** argv)
{
    if (argc < 5)
    {
        return 2;
    }
    const fs::path release_marker = process::path_from_utf8(argv[2]);
    const fs::path pid_file = process::path_from_utf8(argv[3]);
    const fs::path child_exe = process::path_from_utf8(argv[4]);
    std::vector<std::string> args;
    bool is_describe = false;
    for (int i = 5; i < argc; ++i)
    {
        args.emplace_back(argv[i]);
        if (args.back() == "--describe")
        {
            is_describe = true;
        }
    }
    if (is_describe)
    {
        const process::Captured cap = process::run_captured(child_exe, args);
        if (!cap.standard_output.empty())
        {
            std::fwrite(cap.standard_output.data(), 1, cap.standard_output.size(), stdout);
            std::fflush(stdout);
        }
        if (!cap.standard_error.empty())
        {
            std::fwrite(cap.standard_error.data(), 1, cap.standard_error.size(), stderr);
            std::fflush(stderr);
        }
        return cap.exit_code.value_or(1);
    }
#ifdef _WIN32
    write_file_atomic(pid_file, std::to_string(::GetCurrentProcessId()) + "\n");
#else
    write_file_atomic(pid_file, std::to_string(::getpid()) + "\n");
#endif
    process::ChildProcess child(child_exe, args, pid_file.parent_path() / "wrap_child.log");
    std::optional<int> code;
    while (!code.has_value())
    {
        code = child.wait_for(20ms);
    }
    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(30s);
    while (!file_exists(release_marker) && std::chrono::steady_clock::now() < deadline)
    {
        std::this_thread::sleep_for(20ms);
    }
    return *code;
}

int run_case(int argc, char** argv)
{
    if (argc >= 2 && std::string_view(argv[1]) == "--delay-exit-wrap")
    {
        return run_delay_exit_wrapper(argc, argv);
    }
    if (argc != 6)
    {
        std::fprintf(stderr, "usage: %s <engine_ecu> <dashboard_ecu> <test_ecu> <scratch_dir> <part>\n", argv[0]);
        return 2;
    }
    const fs::path self_exe = process::path_from_utf8(argv[0]);
    const fs::path engine_exe = process::path_from_utf8(argv[1]);
    const fs::path dashboard_exe = process::path_from_utf8(argv[2]);
    const fs::path test_ecu = process::path_from_utf8(argv[3]);
    const fs::path scratch = process::path_from_utf8(argv[4]);
    const std::string part = argv[5];
    fs::create_directories(scratch);

    try
    {
        if (part == "owner_engine_restart_and_wait_until")
        {
            part_owner_engine_restart_and_wait_until(engine_exe, dashboard_exe, scratch);
        }
        else if (part == "stale_value_negatives_and_delayed_exit_wrapper")
        {
            part_stale_value_negatives_and_delayed_exit_wrapper(self_exe, engine_exe, dashboard_exe, scratch);
        }
        else if (part == "period_drift_first_step_null_and_incomplete_diagnostics")
        {
            part_period_drift_first_step_null_and_incomplete_diagnostics(test_ecu, scratch);
        }
        else
        {
            std::fprintf(stderr, "unknown test part: %s\n", part.c_str());
            return 2;
        }
        return 0;
    }
    catch (const std::exception& e)
    {
        std::fprintf(stderr, "FAIL [%s]: %s\n", part.c_str(), e.what());
        return 1;
    }
}

} // namespace

int main(int argc, char** argv)
{
    if (argc >= 2 && std::string_view(argv[1]) == "--delay-exit-wrap")
    {
        return run_delay_exit_wrapper(argc, argv);
    }
    vehicle_sil::test::FailureTrace capture("launch_scenario_peer_lifecycle", argc > 1 ? argv[argc - 1] : "unknown");
    return capture.finish(run_case(argc, argv));
}
