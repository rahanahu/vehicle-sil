# SPDX-License-Identifier: MIT
"""Integration tests for python/vehicle_sil_control/serve.py against live vehicle_sil_launch serve + gRPC.

Environment: VEHICLE_SIL_LAUNCH_EXE, VEHICLE_SIL_EXAMPLE_DIR (examples/ecu_main in the build tree),
VEHICLE_SIL_LAUNCH_SCRATCH (writable scratch directory), PYTHONPATH with python/, VEHICLE_SIL_CONTROL_STUBS.
"""
from __future__ import annotations

import gc
import glob
import hashlib
import json
import os
import pathlib
import sys
import tempfile
import threading
from types import MappingProxyType
import unittest
import weakref

import grpc

from vehicle_sil_control import (
    Control,
    ControlError,
    Launch,
    LaunchError,
    Serve,
    ServeError,
    ServeReply,
    SimTime,
    Timeline,
    TimelineError,
    WriteError,
    execution_status,
    ms,
    ns,
    s,
)
from vehicle_sil_control.protocol import (
    REASON_SCENARIO_BUSY,
    REASON_SCENARIO_CHECK_FAILED,
    REASON_SCENARIOS_NOT_ALLOWED,
)

_COMMON_DIR = str(pathlib.Path(__file__).resolve().parents[1] / "common")
if _COMMON_DIR not in sys.path:
    sys.path.insert(0, _COMMON_DIR)
from timeout_scale import scaled, timeout_scale  # noqa: E402

EXE = ".exe" if os.name == "nt" else ""
LAUNCH = EXAMPLE = SCRATCH = None


def setUpModule():
    # Read here, not on import (scripts/verify-python.py imports the module without CMake env vars).
    global LAUNCH, EXAMPLE, SCRATCH
    try:
        timeout_scale()
    except ValueError as e:
        raise SystemExit(str(e)) from None
    LAUNCH = os.environ["VEHICLE_SIL_LAUNCH_EXE"]
    EXAMPLE = pathlib.Path(os.environ["VEHICLE_SIL_EXAMPLE_DIR"])
    SCRATCH = pathlib.Path(os.environ["VEHICLE_SIL_LAUNCH_SCRATCH"])


def _config(name: str) -> pathlib.Path:
    SCRATCH.mkdir(parents=True, exist_ok=True)
    engine = (EXAMPLE / "engine" / f"vehicle_sil_engine_ecu{EXE}").as_posix()
    dashboard = (EXAMPLE / "dashboard" / f"vehicle_sil_dashboard_ecu{EXE}").as_posix()
    path = SCRATCH / f"{name}.yaml"
    path.write_text(
        f"vehicle_sil_simulation: 3\n"
        f"networks:\n"
        f"  - name: J1939_CAN\n"
        f"    kind: can\n"
        f"participants:\n"
        f"  - name: Engine\n"
        f"    command: ['{engine}']\n"
        f"    step_ms: 10\n"
        f"  - name: Dashboard\n"
        f"    command: ['{dashboard}']\n"
        f"    step_ms: 5\n",
        encoding="utf-8",
    )
    return path


class ServeClientTest(unittest.TestCase):
    def test_inline_intent_oversized_fallback_and_early_with_exit(self) -> None:
        cfg = _config("serve_intent_fallback")
        scenario = SCRATCH / "serve_smoke.yaml"
        scenario.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: serve smoke\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: 50 }\n"
            "  - wait_until: { Engine.engine.speed: { ge: 1700 } }\n"
            "    timeout_ms: 500\n",
            encoding="utf-8",
        )

        before_tmp = set(glob.glob(os.path.join(tempfile.gettempdir(), "vehicle-sil-serve-request-*.json")))
        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            with runner.start(scenario=scenario.as_posix(), timeout=scaled(60.0)) as run1:
                res1 = run1.wait(timeout=scaled(120.0))
                self.assertEqual(res1["result"], "passed", res1)
                self.assertFalse(run1.launcher_ends)

            with runner.start(allow_scenarios=True, params={"pad": "x" * 70000}, stop_at_ms=200, timeout=scaled(60.0)) as run2:
                res2 = run2.wait(timeout=scaled(120.0))
                self.assertEqual(res2["result"], "passed", res2)
                self.assertFalse(run2.launcher_ends)

            # Exiting `with runner.start(...)` early stops only that Run and keeps Serve alive.
            with runner.start(start_paused=True, timeout=scaled(60.0)) as run3:
                with run3.control(timeout=scaled(10.0)) as c3:
                    self.assertTrue(c3.sim.time().paused)
            self.assertIsNotNone(run3.result)
            self.assertEqual(run3.result["result"], "stopped")
            self.assertFalse(run3.launcher_ends)
            self.assertIsNone(runner.returncode)
            self.assertIn(runner.status(timeout=scaled(30.0))["launcher_state"], ("unprepared", "ready"))

            with runner.start(stop_at_ms=200, timeout=scaled(60.0)) as run4:
                self.assertTrue(run4.id.startswith(f"{runner.instance}-"))
                self.assertEqual(run4.wait(timeout=scaled(120.0))["result"], "passed")

        after_tmp = set(glob.glob(os.path.join(tempfile.gettempdir(), "vehicle-sil-serve-request-*.json")))
        self.assertEqual(after_tmp - before_tmp, set())

    def test_sequential_runs_release_handles_and_on_event_streams(self) -> None:
        cfg = _config("serve_bounded_history")
        seen: list[dict] = []

        with Serve(
            LAUNCH,
            cfg,
            control=True,
            keep_logs=False,
            on_event=seen.append,
            startup_timeout=scaled(30.0),
        ) as runner:
            self.assertFalse(hasattr(runner, "events"))
            refs = []
            for idx in range(3):
                run = runner.start(stop_at_ms=50, timeout=scaled(60.0))
                refs.append(weakref.ref(run))
                res = run.wait(timeout=scaled(120.0))
                self.assertEqual(res["result"], "passed", res)
                self.assertFalse(any(e.get("event") == "log" for e in run.events))
                self.assertTrue(
                    any(e.get("event") == "result" and e.get("run") == run.id for e in seen),
                    f"run {idx} result should have reached on_event before wait() returned",
                )
                del run
                gc.collect()
                self.assertIsNone(refs[-1](), f"completed RunHandle {idx} should be collected")

        seqs = [e["seq"] for e in seen if "seq" in e]
        self.assertEqual(seqs, sorted(seqs))
        self.assertGreaterEqual(sum(1 for e in seen if e.get("event") == "run_start"), 3)
        self.assertGreaterEqual(sum(1 for e in seen if e.get("event") == "result"), 3)
        self.assertEqual(seen[0].get("event"), "hello")

    def test_case_params_cli_params_and_after_scenario_roundtrip(self) -> None:
        cfg = _config("serve_case_cli_params")
        tpl_dir = SCRATCH / "case_tpl_templates"
        tpl_dir.mkdir(parents=True, exist_ok=True)
        (tpl_dir / "step.yaml").write_text(
            "vehicle_sil_scenario_template: 2\n"
            "parameters:\n"
            "  throttle: { type: number }\n"
            "  min_rpm: { type: integer }\n"
            "  code: { type: string }\n"
            "  tag: { type: string }\n"
            "steps:\n"
            "  - name: \"Run ${code}-${tag}\"\n"
            "    at_ms: 0\n"
            "    set: { Engine.engine.throttle: \"${throttle}\" }\n"
            "  - after_ms: 20\n"
            "    expect:\n"
            "      Engine.engine.throttle: \"${throttle}\"\n"
            "      Engine.engine.speed: { ge: \"${min_rpm}\" }\n",
            encoding="utf-8",
        )
        scn = SCRATCH / "serve_cases_roundtrip.yaml"
        scn.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: case roundtrip\n"
            "cases:\n"
            "  low: { params: { throttle: 10, min_rpm: 10, code: \"0001\", tag: \"10\" } }\n"
            "  high: { params: { throttle: 50, min_rpm: 100, code: \"0002\", tag: \"20\" } }\n"
            "steps:\n"
            "  - template: case_tpl_templates/step.yaml\n"
            "    params: { throttle: \"${throttle}\", min_rpm: \"${min_rpm}\", code: \"${code}\", tag: \"${tag}\" }\n",
            encoding="utf-8",
        )

        # 1. Serve: prepare once -> switch cases & typed params -> hot standby stays Ready; after_scenario="pause" works.
        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            prep = runner.prepare(timeout=scaled(30.0))
            self.assertEqual(prep["status"]["launcher_state"], "ready")

            with runner.start(
                scenario=scn.as_posix(),
                case="low",
                params={"throttle": 25, "min_rpm": 50, "code": "0123", "tag": "50"},
                timeout=scaled(60.0),
            ) as run1:
                res1 = run1.wait(timeout=scaled(120.0))
                self.assertEqual(res1["result"], "passed", res1)
                self.assertEqual(res1["scenario"]["case"], "low")
                self.assertEqual(res1["scenario"]["steps"][0]["name"], "Run 0123-50")
                by_name = {p["name"]: p for p in res1["scenario"]["params"]}
                self.assertEqual(by_name["throttle"]["value"], 25)
                self.assertEqual(by_name["min_rpm"]["value"], 50)
                self.assertEqual(by_name["code"]["value"], "0123")
                self.assertEqual(by_name["tag"]["value"], "50")
                self.assertEqual(run1.status["launcher_state"], "ready")

            with runner.start(
                scenario=scn.as_posix(),
                case="high",
                after_scenario="pause",
                timeout=scaled(60.0),
            ) as run2:
                handover = run2.wait_for_event("state", handed_over=True, timeout=scaled(30.0))
                self.assertTrue(handover["paused"])
                with run2.control(timeout=scaled(10.0)) as c:
                    c.sim.stop()
                res2 = run2.wait(timeout=scaled(120.0))
                self.assertEqual(res2["scenario"]["status"], "passed", res2)
                self.assertEqual(res2["scenario"]["case"], "high")
                self.assertEqual(run2.status["launcher_state"], "ready")

        # 2. Launch: typed kwargs (scenario, case, params) and inline intent.cli_params precedence,
        #    leading-zero "0123", numeric-looking string "50" for type: string, and hex integer "0x10".
        with Launch(
            LAUNCH,
            cfg,
            scenario=scn.as_posix(),
            case="low",
            params={"throttle": 25, "min_rpm": 50, "code": "0123", "tag": "50"},
        ) as launch_kw:
            res_kw = launch_kw.wait(timeout=scaled(120.0))
            self.assertEqual(res_kw["result"], "passed", res_kw)
            self.assertEqual(res_kw["scenario"]["case"], "low")
            self.assertEqual(res_kw["scenario"]["steps"][0]["name"], "Run 0123-50")

        with Launch(
            LAUNCH,
            cfg,
            intent={
                "scenario": scn.as_posix(),
                "case": "low",
                "params": {"throttle": 40, "min_rpm": 500, "code": "9999", "tag": "99"},
                "cli_params": {"min_rpm": "0x10", "code": "0123", "tag": "50"},
            },
        ) as launch:
            res = launch.wait(timeout=scaled(120.0))
            self.assertEqual(res["result"], "passed", res)
            self.assertEqual(res["scenario"]["case"], "low")
            self.assertEqual(res["scenario"]["steps"][0]["name"], "Run 0123-50")
            by_name = {p["name"]: p for p in res["scenario"]["params"]}
            self.assertEqual(by_name["throttle"]["value"], 40)
            self.assertEqual(by_name["throttle"]["from"], "request_file")
            self.assertEqual(by_name["min_rpm"]["value"], 16)
            self.assertEqual(by_name["min_rpm"]["from"], "command_line")
            self.assertEqual(by_name["code"]["value"], "0123")
            self.assertEqual(by_name["code"]["from"], "command_line")
            self.assertEqual(by_name["tag"]["value"], "50")
            self.assertEqual(by_name["tag"]["from"], "command_line")

    def test_dynamic_scenarios_freerun_roundtrip_locks_and_recovery(self) -> None:
        cfg = _config("serve_dynamic_scenarios")
        scn_file = SCRATCH / "dyn_case_scenario.yaml"
        scn_file.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: dynamic case scenario\n"
            "cases:\n"
            "  mid:\n"
            "    params: { throttle: 40, min_speed: 1400 }\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: \"${throttle}\" }\n"
            "  - wait_until: { Engine.engine.speed: { ge: \"${min_speed}\" } }\n"
            "    timeout_ms: 600\n",
            encoding="utf-8",
        )
        ramp_yaml = (
            "vehicle_sil_scenario: 2\n"
            "name: inline ramp from manual write\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    ramp: { Engine.engine.throttle: { to: 40, over_ms: 200 } }\n"
            "    expect: { Engine.engine.throttle: { ge: 9, le: 41 } }\n"
            "  - expect: { Engine.engine.throttle: { near: 40, tolerance: 1 } }\n"
            "    within_ms: 20\n"
        )
        failing_yaml = (
            "vehicle_sil_scenario: 2\n"
            "name: expected failure\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    expect: { Engine.engine.speed: { ge: 99999 } }\n"
        )
        passing_yaml = (
            "vehicle_sil_scenario: 2\n"
            "name: recovery pass\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: 60 }\n"
            "  - wait_until: { Engine.engine.speed: { ge: 1900 } }\n"
            "    timeout_ms: 600\n"
        )

        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            prep = runner.prepare(timeout=scaled(30.0))
            self.assertEqual(prep["status"]["launcher_state"], "ready")

            with runner.start(
                allow_scenarios=True,
                start_paused=True,
                speed="max",
                timeout=scaled(60.0),
            ) as run:
                with run.control(timeout=scaled(10.0)) as c:
                    self.assertTrue(c.sim.time().holding)

                    # Refused during pre-start hold (before step 0).
                    with self.assertRaises(ServeError) as hold_ctx:
                        run.run_scenario(yaml=passing_yaml, timeout=scaled(30.0))
                    self.assertEqual(hold_ctx.exception.reason, "not-set-up")

                    # Enter Free-run (Phase::Running) and verify manual write works.
                    c.sim.resume()
                    run.wait_for_event("phase", phase="running", timeout=scaled(30.0))
                    c.write(updates={"Engine": {"engine.throttle": 30.0}}, timeout=scaled(30.0))

                    # Invalid scenario YAML is rejected cleanly without locking Free-run.
                    with self.assertRaises(ServeError) as bad_ctx:
                        run.run_scenario(yaml="not: [valid", timeout=scaled(30.0))
                    self.assertEqual(bad_ctx.exception.reason, REASON_SCENARIO_CHECK_FAILED)

                    # Scenario #1: file + case + params override.
                    res1 = run.run_scenario(
                        scenario=scn_file.as_posix(),
                        case="mid",
                        params={"throttle": 50, "min_speed": 1700},
                        wait=True,
                        timeout=scaled(60.0),
                    )
                    self.assertEqual(res1["event"], "scenario_result")
                    self.assertEqual(res1["scenario_id"], 1)
                    self.assertEqual(res1["scenario"]["status"], "passed", res1)
                    self.assertEqual(res1["scenario"]["case"], "mid")
                    self.assertGreater(res1["scenario"]["start_ms"], 0)
                    params1 = {p["name"]: p["value"] for p in res1["scenario"]["params"]}
                    self.assertEqual(params1["throttle"], 50)
                    self.assertEqual(params1["min_speed"], 1700)

                    # Back in Free-run: state unlocks writes and Control.write() succeeds.
                    state1 = run.wait_for_event("state", after=res1, scenario=False, timeout=scaled(30.0))
                    self.assertTrue(state1["allowed"]["write"]["ok"], state1)
                    c.write(updates={"Engine": {"engine.throttle": 10.0}}, timeout=scaled(30.0))
                    c.sim.pause(timeout=scaled(30.0))
                    c.sim.step(ms(20), timeout=scaled(30.0))
                    vals = c.values("Engine")
                    self.assertIsNotNone(vals)
                    assert vals is not None
                    self.assertAlmostEqual(vals.values["engine.throttle"], 10.0, places=3)

                    # Scenario #2: start inline ramp (without from:) while paused so we can deterministically
                    # test Control.low.submit_write() lock (scenario-running) and duplicate run_scenario (scenario-busy).
                    start2 = run.run_scenario(yaml=ramp_yaml, wait=False, timeout=scaled(30.0))
                    self.assertEqual(start2["event"], "scenario_start")
                    self.assertEqual(start2["scenario_id"], 2)

                    with self.assertRaises(ControlError) as write_lock_ctx:
                        c.low.submit_write({"Engine": {"engine.throttle": 90.0}})
                    self.assertEqual(write_lock_ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertEqual(write_lock_ctx.exception.reason, "scenario-running")

                    with self.assertRaises(ServeError) as busy_ctx:
                        run.run_scenario(yaml=passing_yaml, timeout=scaled(30.0))
                    self.assertEqual(busy_ctx.exception.reason, REASON_SCENARIO_BUSY)

                    c.sim.resume()
                    res2 = run.wait_scenario(start2["scenario_id"], timeout=scaled(60.0))
                    self.assertEqual(res2["scenario_id"], 2)
                    self.assertEqual(res2["scenario"]["status"], "passed", res2)

                    # Scenario #3: failed scenario returns to Free-run without stopping the simulation.
                    res3 = run.run_scenario(yaml=failing_yaml, wait=True, timeout=scaled(60.0))
                    self.assertEqual(res3["scenario_id"], 3)
                    self.assertEqual(res3["scenario"]["status"], "failed", res3)

                    state3 = run.wait_for_event("state", after=res3, scenario=False, timeout=scaled(30.0))
                    self.assertTrue(state3["allowed"]["write"]["ok"], state3)
                    c.write(updates={"Engine": {"engine.throttle": 35.0}}, timeout=scaled(30.0))

                    # Scenario #4: subsequent scenario passes cleanly after a failure.
                    res4 = run.run_scenario(yaml=passing_yaml, wait=True, timeout=scaled(60.0))
                    self.assertEqual(res4["scenario_id"], 4)
                    self.assertEqual(res4["scenario"]["status"], "passed", res4)

                    c.sim.stop()

                final = run.wait(timeout=scaled(120.0))
                self.assertEqual(final["result"], "failed", final)
                self.assertFalse(final["ok"])
                self.assertEqual(len(final["scenarios"]), 4)
                self.assertEqual(
                    [entry["scenario"]["status"] for entry in final["scenarios"]],
                    ["passed", "passed", "failed", "passed"],
                )
                self.assertFalse(run.launcher_ends)
                self.assertEqual(run.status["launcher_state"], "ready")

            # A subsequent run without allow_scenarios refuses run_scenario with scenarios-not-allowed.
            with runner.start(start_paused=True, speed="max", timeout=scaled(60.0)) as run_disallowed:
                with run_disallowed.control(timeout=scaled(10.0)) as c2:
                    c2.sim.step(ms(20), timeout=scaled(30.0))
                    with self.assertRaises(ServeError) as na_ctx:
                        run_disallowed.run_scenario(yaml=passing_yaml, timeout=scaled(30.0))
                    self.assertEqual(na_ctx.exception.reason, REASON_SCENARIOS_NOT_ALLOWED)
                    c2.sim.stop()
                res_disallowed = run_disallowed.wait(timeout=scaled(120.0))
                self.assertEqual(res_disallowed["result"], "stopped")
                self.assertNotIn("scenarios", res_disallowed)

    def test_dynamic_scenario_oversized_inline_yaml_spillover_and_files_beside(self) -> None:
        cfg = _config("serve_dynamic_spillover")
        tpl_dir = SCRATCH / "dyn_spill_templates"
        tpl_dir.mkdir(parents=True, exist_ok=True)
        (tpl_dir / "pulse.yaml").write_text(
            "vehicle_sil_scenario_template: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: 55 }\n"
            "  - wait_until: { Engine.engine.speed: { ge: 1700 } }\n"
            "    timeout_ms: 600\n",
            encoding="utf-8",
        )
        big_comment = "# " + ("p" * 70000) + "\n"
        big_yaml = (
            "vehicle_sil_scenario: 2\n"
            "name: oversized inline spillover\n"
            + big_comment
            + "steps:\n"
            "  - template: dyn_spill_templates/pulse.yaml\n"
        )

        before_tmp = set(glob.glob(os.path.join(tempfile.gettempdir(), "vehicle-sil-serve-scenario-*.yaml")))
        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            with runner.start(allow_scenarios=True, start_paused=True, speed="max", timeout=scaled(60.0)) as run:
                with run.control(timeout=scaled(10.0)) as c:
                    c.sim.resume()
                    run.wait_for_event("phase", phase="running", timeout=scaled(30.0))
                    with self.assertRaises(ValueError):
                        run.run_scenario(yaml=big_yaml, id=-1, timeout=scaled(10.0))
                    with self.assertRaises(ValueError):
                        run.run_scenario(yaml=big_yaml, id=(1 << 53) + 1, timeout=scaled(10.0))
                    with self.assertRaises(ValueError):
                        run.run_scenario(yaml=big_yaml, timeout=float("nan"))
                    with self.assertRaises(ValueError):
                        run.wait_scenario(timeout=float("nan"))
                    res = run.run_scenario(yaml=big_yaml, wait=True, timeout=scaled(60.0))
                    self.assertEqual(res["scenario_id"], 1)
                    self.assertEqual(res["scenario"]["status"], "passed", res)
                    c.sim.stop()
                final = run.wait(timeout=scaled(120.0))
                self.assertEqual(final["result"], "stopped", final)
                self.assertTrue(final["ok"])
                self.assertEqual(len(final["scenarios"]), 1)
        after_tmp = set(glob.glob(os.path.join(tempfile.gettempdir(), "vehicle-sil-serve-scenario-*.yaml")))
        self.assertEqual(after_tmp - before_tmp, set())

    def test_dynamic_scenario_end_stop_verification_and_competing_same_target(self) -> None:
        """Crossing dynamic scenario end verifies stop normally, and rejects same-target competition."""
        cfg = _config("serve_dynamic_stop_verify")
        short_yaml = (
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: 50 }\n"
            "  - after_ms: 500\n"
            "    expect: { Engine.engine.throttle: { near: 50.0, tolerance: 0.1 } }\n"
        )

        # 1. Normal crossing (run_until and standalone step) with speed="max" on fresh Runs.
        for mode in ("run_until", "step"):
            with self.subTest(mode=mode):
                with Launch(
                    LAUNCH,
                    cfg,
                    allow_scenarios=True,
                    start_paused=True,
                    speed="max",
                ) as launch:
                    run_id = launch.id
                    self.assertTrue(run_id)
                    with launch.control(timeout=scaled(10.0)) as c:
                        self.assertEqual(c.run, run_id)
                        t0 = c.sim.run_until(ms(0), timeout=scaled(30.0))
                        launch.wait_for_event("phase", run=run_id, phase="running", timeout=scaled(30.0))
                        pre_start_epoch = t0.time_epoch

                        ev = launch.run_scenario(yaml=short_yaml, wait=False, timeout=scaled(30.0))
                        self.assertEqual(ev["run"], run_id)
                        cmd_scn = launch.wait_for_event(
                            "command",
                            run=run_id,
                            source="stdin",
                            command="run_scenario",
                            accepted=True,
                            timeout=scaled(30.0),
                        )
                        post_start_epoch = pre_start_epoch + 1
                        self.assertEqual(cmd_scn["time_epoch"], post_start_epoch, cmd_scn)

                        t_start = c.sim.time()
                        self.assertEqual(t_start.time_epoch, post_start_epoch)

                        if mode == "run_until":
                            # Verify write refusal once during dynamic scenario without changing time_epoch.
                            with self.assertRaises(ControlError) as write_err:
                                c.low.submit_write({"Engine": {"engine.throttle": 10.0}})
                            self.assertEqual(write_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                            self.assertEqual(write_err.exception.reason, "scenario-running")
                            self.assertEqual(c.sim.time().time_epoch, post_start_epoch)

                            t_stop = c.sim.run_until(ms(600), timeout=scaled(30.0))
                        else:
                            t_stop = c.sim.step(ms(600), timeout=scaled(30.0))

                        expected_stop_epoch = post_start_epoch + 1
                        self.assertEqual(t_stop.time_epoch, expected_stop_epoch)
                        self.assertEqual(t_stop.now, ms(600))
                        self.assertTrue(t_stop.paused)
                        self.assertFalse(t_stop.holding)
                        self.assertFalse(t_stop.ended)
                        self.assertIsNone(t_stop.pause_target)

                        cmd_advance = launch.wait_for_event(
                            "command",
                            after=cmd_scn,
                            run=run_id,
                            source="control_server",
                            command=mode,
                            accepted=True,
                            at_ms=600,
                            timeout=scaled(30.0),
                        )
                        self.assertEqual(cmd_advance["time_epoch"], expected_stop_epoch, cmd_advance)
                        self.assertEqual(t_stop.time_epoch, cmd_advance["time_epoch"])

                        res = launch.wait_scenario(ev["scenario_id"], timeout=scaled(30.0))
                        self.assertEqual(res["run"], run_id)
                        self.assertEqual(res["scenario_id"], ev["scenario_id"])
                        self.assertEqual(res["scenario"]["status"], "passed", res)
                        self.assertEqual(res["scenario"]["start_ms"], 10)
                        self.assertEqual(res["scenario"]["over_at_ms"], 515)

                        st_after = launch.wait_for_event(
                            "state",
                            after=res,
                            run=run_id,
                            scenario=False,
                            timeout=scaled(30.0),
                        )
                        self.assertTrue(st_after["allowed"]["write"]["ok"], st_after)
                        self.assertEqual(st_after["time_epoch"], expected_stop_epoch, st_after)

                        if mode == "run_until":
                            op = c.write(
                                updates={"Engine": {"engine.throttle": 25.0}},
                                step=ms(10),
                                timeout=scaled(30.0),
                            )
                            self.assertTrue(op.ok)

                        c.sim.stop()
                    final = launch.wait(timeout=scaled(120.0))
                    self.assertEqual(final["result"], "stopped", final)
                    self.assertTrue(final["ok"], final)
                    self.assertTrue(
                        any(e.get("event") == "result" and e.get("run") == run_id for e in launch.events),
                        f"missing result event for run {run_id}",
                    )

        # 2. Same-target competing operation (speed=0.0001) on a fresh Run.
        with Launch(
            LAUNCH,
            cfg,
            allow_scenarios=True,
            start_paused=True,
            speed=0.0001,
        ) as launch:
            run_id = launch.id
            self.assertTrue(run_id)
            with launch.control(timeout=scaled(10.0)) as c_a, launch.control(timeout=scaled(10.0)) as c_obs:
                self.assertEqual(c_a.run, run_id)
                self.assertEqual(c_obs.run, run_id)
                t0 = c_a.sim.run_until(ms(0), timeout=scaled(30.0))
                launch.wait_for_event("phase", run=run_id, phase="running", timeout=scaled(30.0))
                pre_start_epoch = t0.time_epoch

                ev = launch.run_scenario(yaml=short_yaml, wait=False, timeout=scaled(30.0))
                self.assertEqual(ev["run"], run_id)
                cmd_scn = launch.wait_for_event(
                    "command",
                    run=run_id,
                    source="stdin",
                    command="run_scenario",
                    accepted=True,
                    timeout=scaled(30.0),
                )
                post_start_epoch = pre_start_epoch + 1
                self.assertEqual(cmd_scn["time_epoch"], post_start_epoch, cmd_scn)
                self.assertEqual(c_obs.sim.time().time_epoch, post_start_epoch)

                worker_started = threading.Event()
                worker_done = threading.Event()
                worker_outcome: dict[str, object] = {}

                def _run_sdk_a() -> None:
                    worker_started.set()
                    try:
                        worker_outcome["time"] = c_a.sim.run_until(ms(600), timeout=scaled(30.0))
                    except BaseException as exc:
                        worker_outcome["exc"] = exc
                    finally:
                        worker_done.set()

                worker = threading.Thread(target=_run_sdk_a, name="sdk-a-run-until-600", daemon=True)
                released = False
                worker.start()
                try:
                    self.assertTrue(worker_started.wait(timeout=scaled(10.0)), "worker A did not start")
                    cmd_a = launch.wait_for_event(
                        "command",
                        after=cmd_scn,
                        run=run_id,
                        source="control_server",
                        command="run_until",
                        accepted=True,
                        at_ms=600,
                        timeout=scaled(30.0),
                    )
                    self.assertEqual(cmd_a["time_epoch"], post_start_epoch + 1, cmd_a)
                    self.assertFalse(worker_done.is_set(), "worker A finished before competing command B was sent")

                    t_mid = c_obs.sim.time()
                    self.assertFalse(t_mid.paused, f"expected running before B, got {t_mid}")
                    self.assertEqual(t_mid.pause_target, ms(600))
                    self.assertEqual(t_mid.time_epoch, post_start_epoch + 1)

                    competing_id = 90001
                    self.assertFalse(
                        any(e.get("event") == "command" and e.get("id") == competing_id for e in launch.events),
                        f"id {competing_id} must be unused before sending competing command B",
                    )
                    launch.send(
                        dict(command="run_until", at_ms=600, if_time_epoch=post_start_epoch + 1, id=competing_id),
                        timeout=scaled(10.0),
                    )
                    cmd_b = launch.wait_for_event(
                        "command",
                        after=cmd_a,
                        run=run_id,
                        id=competing_id,
                        timeout=scaled(30.0),
                    )
                    self.assertEqual(cmd_b["source"], "stdin", cmd_b)
                    self.assertEqual(cmd_b["command"], "run_until", cmd_b)
                    self.assertTrue(cmd_b["accepted"], f"competing command B was not accepted: {cmd_b}")
                    self.assertEqual(cmd_b["at_ms"], 600, cmd_b)
                    self.assertEqual(cmd_b["time_epoch"], post_start_epoch + 2, cmd_b)
                    self.assertFalse(worker_done.is_set(), "worker A finished before speed release")

                    c_obs.sim.set_speed(None)
                    released = True

                    self.assertTrue(
                        worker_done.wait(timeout=scaled(30.0)),
                        "worker A did not finish after releasing speed",
                    )
                    worker.join(timeout=scaled(10.0))
                    self.assertFalse(worker.is_alive(), "worker A thread still alive after join")

                    self.assertNotIn("time", worker_outcome, f"worker A unexpectedly succeeded: {worker_outcome}")
                    exc = worker_outcome.get("exc")
                    self.assertIsInstance(exc, ControlError, f"unexpected worker A exception: {exc!r}")
                    assert isinstance(exc, ControlError)
                    self.assertEqual(exc.code, grpc.StatusCode.FAILED_PRECONDITION, repr(exc))
                    self.assertEqual(exc.reason, "stop-unverified", repr(exc))

                    t_final = c_obs.sim.time()
                    self.assertEqual(t_final.now, ms(600))
                    self.assertTrue(t_final.paused)
                    self.assertFalse(t_final.holding)
                    self.assertFalse(t_final.ended)
                    self.assertIsNone(t_final.pause_target)
                    self.assertEqual(t_final.time_epoch, post_start_epoch + 2)

                    res = launch.wait_scenario(ev["scenario_id"], timeout=scaled(30.0))
                    self.assertEqual(res["run"], run_id)
                    self.assertEqual(res["scenario_id"], ev["scenario_id"])
                    self.assertEqual(res["scenario"]["status"], "passed", res)
                    self.assertEqual(res["scenario"]["start_ms"], 10)
                    self.assertEqual(res["scenario"]["over_at_ms"], 515)

                    st_after = launch.wait_for_event(
                        "state",
                        after=res,
                        run=run_id,
                        scenario=False,
                        timeout=scaled(30.0),
                    )
                    self.assertTrue(st_after["allowed"]["write"]["ok"], st_after)
                    self.assertEqual(st_after["time_epoch"], post_start_epoch + 2, st_after)
                finally:
                    if not released:
                        try:
                            c_obs.sim.set_speed(None)
                        except Exception:
                            pass
                    if worker.is_alive():
                        try:
                            c_obs.sim.stop()
                        except Exception:
                            pass
                        worker.join(timeout=scaled(10.0))
                    try:
                        c_obs.sim.stop()
                    except Exception:
                        pass
            final = launch.wait(timeout=scaled(120.0))
            self.assertEqual(final["result"], "stopped", final)
            self.assertTrue(final["ok"], final)
            self.assertTrue(
                any(e.get("event") == "result" and e.get("run") == run_id for e in launch.events),
                f"missing result event for run {run_id}",
            )

    def test_run_handle_and_launch_timeline_and_control_symmetry(self) -> None:
        cfg = _config("serve_timeline_symmetry")
        tl_serve = SCRATCH / "serve_run.timeline.json"
        tl_launch = SCRATCH / "launch_run.timeline.json"
        tl_serve.unlink(missing_ok=True)
        tl_launch.unlink(missing_ok=True)

        # 1. RunHandle.timeline(): error when timeline was not requested; loads Timeline when requested.
        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            with runner.start(stop_at_ms=50, timeout=scaled(60.0)) as run_no_tl:
                run_no_tl.wait(timeout=scaled(120.0))
                with self.assertRaises(ServeError):
                    run_no_tl.timeline()

            with runner.start(
                stop_at_ms=100,
                record=["Engine.engine.speed", "Engine.engine.throttle"],
                timeline=tl_serve,
                timeout=scaled(60.0),
            ) as run_tl:
                res = run_tl.wait(timeout=scaled(120.0))
                self.assertEqual(res["result"], "passed", res)
                tl = run_tl.timeline()
                self.assertIsInstance(tl, Timeline)
                summary = tl.summary()
                self.assertGreaterEqual(summary["variables"]["total"], 2)

            # Reusing an existing timeline path must still raise ServeError before wait() (never load stale file).
            self.assertTrue(tl_serve.is_file())
            with runner.start(
                start_paused=True,
                stop_at_ms=100,
                record=["Engine.engine.speed"],
                timeline=tl_serve,
                timeout=scaled(60.0),
            ) as run_reuse:
                with run_reuse.control(timeout=scaled(10.0)) as c_reuse:
                    with self.assertRaises(ServeError):
                        run_reuse.timeline()
                    c_reuse.sim.resume()
                res_reuse = run_reuse.wait(timeout=scaled(120.0))
                self.assertEqual(res_reuse["result"], "passed", res_reuse)
                self.assertIsInstance(run_reuse.timeline(), Timeline)

        # 2. Launch.id, Launch.control(), and Launch.timeline() (staged open_timeline() does not create
        #    a premature 0-byte target file while running).
        with Launch(
            LAUNCH,
            cfg,
            start_paused=True,
            stop_at_ms=100,
            record=["Engine.engine.speed", "Engine.engine.throttle"],
            timeline=tl_launch,
        ) as launch:
            self.assertTrue(launch.id)
            with launch.control(timeout=scaled(10.0)) as c:
                self.assertEqual(c.run, launch.id)
                self.assertFalse(tl_launch.exists())  # staged open_timeline() does not create a premature 0-byte file
                with self.assertRaises(LaunchError):
                    launch.timeline()  # must raise LaunchError while run is still active
                c.write(updates={"Engine": {"engine.throttle": 45.0}}, step=ms(40))
                c.sim.resume()
            res_l = launch.wait(timeout=scaled(120.0))
            self.assertEqual(res_l["result"], "passed", res_l)
            tl_l = launch.timeline()
            self.assertIsInstance(tl_l, Timeline)
            self.assertGreaterEqual(tl_l.summary()["variables"]["total"], 2)

    def test_serve_reply_simtime_and_write_and_apply_boundaries(self) -> None:
        cfg = _config("serve_ergonomics_boundaries")
        expected_sha = hashlib.sha256(cfg.read_bytes()).hexdigest()

        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            self.assertEqual(len(runner.instance), 16)
            # 1. ServeReply backward compatibility + symmetric status helpers on status() and prepare().
            st0 = runner.status(timeout=scaled(30.0))
            self.assertIsInstance(st0, ServeReply)
            self.assertIsInstance(st0, dict)
            self.assertEqual(st0["launcher_state"], "unprepared")
            self.assertEqual(st0.launcher_state, "unprepared")
            self.assertFalse(st0.prepared)
            self.assertIsNone(st0.active_run_id)
            self.assertEqual(json.loads(json.dumps(st0))["launcher_state"], "unprepared")
            self.assertEqual(execution_status(st0), st0.execution_status)

            prep = runner.prepare(timeout=scaled(30.0))
            self.assertIsInstance(prep, ServeReply)
            self.assertIsInstance(prep, dict)
            self.assertTrue(prep["accepted"])
            self.assertEqual(prep["status"]["launcher_state"], "ready")
            self.assertTrue(prep["status"]["eligibility"]["eligible"])
            self.assertEqual(prep["metadata"]["file_sha256"], expected_sha)
            self.assertEqual(set(prep["metadata"]["participants"]), {"Engine", "Dashboard"})
            self.assertEqual(prep.launcher_state, "ready")
            self.assertTrue(prep.prepared)
            self.assertIsNone(prep.active_run_id)
            self.assertEqual(json.loads(json.dumps(prep))["status"]["launcher_state"], "ready")
            self.assertEqual(execution_status(prep), prep.execution_status)

            st1 = runner.status(timeout=scaled(30.0))
            self.assertIsInstance(st1, ServeReply)
            self.assertEqual(st1["launcher_state"], "ready")
            self.assertEqual(st1.launcher_state, "ready")
            self.assertTrue(st1.prepared)
            self.assertIsNone(st1.active_run_id)

            # 2. Sub-ms SimTime and stop_at/stop_at_ms conflict fail before sending commands.
            with self.assertRaises(ValueError):
                runner.start(stop_at=ns(500))
            with self.assertRaises(ValueError):
                runner.start(stop_at=ms(200), stop_at_ms=200)

            # 3. Live gRPC write() across t=0 pre-Step-0, t=0 post-Step-0, and paused t=P
            #    using SimTime stop_at / late_tolerance_ms.
            with runner.start(
                start_paused=True,
                stop_at=ms(100),
                late_tolerance_ms=ms(20),
                timeout=scaled(60.0),
            ) as run:
                st_running = runner.status(timeout=scaled(30.0))
                self.assertEqual(st_running.launcher_state, "running")
                self.assertTrue(st_running.prepared)
                self.assertEqual(st_running.active_run_id, run.id)

                with run.control(timeout=scaled(10.0)) as c:
                    t_hold = c.sim.time()
                    self.assertEqual((t_hold.now, t_hold.paused, t_hold.running), (ms(0), True, False))

                    # Boundary A: t=0 pre-Step-0 with until=ms(0) -> applies at Step 0.
                    op_pre0 = c.write(updates={"Engine": {"engine.throttle": 25.0}}, until=ms(0))
                    self.assertTrue(op_pre0.ok)
                    self.assertEqual(op_pre0.target("Engine").applied_at, ms(0))
                    self.assertFalse(op_pre0.target("Engine").late)

                    t_post0 = c.sim.time()
                    self.assertEqual((t_post0.now, t_post0.paused, t_post0.running), (ms(0), True, True))

                    # Boundary B: t=0 post-Step-0:
                    # - until=ms(0) rejects before Write (preflight/not-sent; time stays at 0 ms).
                    with self.assertRaises(WriteError) as post0_err:
                        c.write(updates={"Engine": {"engine.throttle": 30.0}}, until=ms(0))
                    self.assertEqual((post0_err.exception.stage, post0_err.exception.outcome), ("preflight", "not-sent"))
                    self.assertEqual(c.sim.time().now, ms(0))
                    # - step=ms(10) uses P+1 ns / reject (Owner Decision 3) and applies at 10 ms.
                    op_post0 = c.write(updates={"Engine": {"engine.throttle": 40.0}}, step=ms(10))
                    self.assertTrue(op_post0.ok)
                    self.assertEqual(op_post0.target("Engine").applied_at, ms(10))
                    self.assertFalse(op_post0.target("Engine").late)
                    self.assertEqual(c.sim.time().now, ms(10))

                    # Boundary C: paused t=P (P = 10 ms):
                    # - until=ms(30) applies at next step (20 ms) and pauses at 30 ms.
                    op_p = c.write(updates={"Engine": {"engine.throttle": 55.0}}, until=ms(30))
                    self.assertTrue(op_p.ok)
                    self.assertEqual(op_p.target("Engine").applied_at, ms(20))
                    self.assertFalse(op_p.target("Engine").late)
                    self.assertEqual(c.sim.time().now, ms(30))

                    # - Explicit SimTime at=ms(40) via low-level submit/wait + sim.run_until applies at exact 40 ms.
                    seq_exact = c.low.submit_write({"Engine": {"engine.throttle": 65.0}}, at=ms(40))
                    c.low.wait(seq_exact, until="queued").raise_for_status(allow_queued=True)
                    c.sim.run_until(ms(40))
                    op_exact = c.low.wait(seq_exact, until="done")
                    self.assertTrue(op_exact.ok)
                    self.assertEqual(op_exact.target("Engine").applied_at, ms(40))
                    self.assertEqual(c.sim.time().now, ms(40))

                    # - until=ms(40) at paused t=40 ms rejects before Write (time stays at 40 ms).
                    with self.assertRaises(WriteError) as same_t_err:
                        c.write(updates={"Engine": {"engine.throttle": 70.0}}, until=ms(40))
                    self.assertEqual((same_t_err.exception.stage, same_t_err.exception.outcome), ("preflight", "not-sent"))
                    self.assertEqual(c.sim.time().now, ms(40))

                    # - Strict timestamp at=ms(40) at paused t=40 ms fails with WriteError("late") on the next step.
                    seq_late = c.low.submit_write({"Engine": {"engine.throttle": 70.0}}, at=ms(40))
                    c.low.wait(seq_late, until="queued").raise_for_status(allow_queued=True)
                    c.sim.step(ms(10))
                    with self.assertRaises(WriteError) as late_p:
                        c.low.wait(seq_late, until="done").raise_for_status()
                    self.assertEqual(late_p.exception.reason, "late")

                    c.sim.resume()
                res = run.wait(timeout=scaled(120.0))
                self.assertEqual(res["result"], "passed", res)
                self.assertEqual(res["stop_at_ms"], 100)
                self.assertEqual(res["timing"]["sim_ms"], 100)
                self.assertEqual(res["timing"]["late_tolerance_ms"], 20)
                self.assertEqual(execution_status(run.result_event)["launcher_state"], "ready")

            # Verify strict timestamp at=ms(0) still fails with WriteError("late") right at t=0 post-Step-0.
            with runner.start(start_paused=True, stop_at=ms(100), timeout=scaled(60.0)) as run_late0:
                with run_late0.control(timeout=scaled(10.0)) as c2:
                    c2.sim.run_until(ms(0), timeout=scaled(30.0))
                    self.assertEqual((c2.sim.time().now, c2.sim.time().running), (ms(0), True))
                    seq_late0 = c2.low.submit_write({"Engine": {"engine.throttle": 30.0}}, at=ms(0))
                    c2.low.wait(seq_late0, until="queued").raise_for_status(allow_queued=True)
                    c2.sim.step(ms(10))
                    with self.assertRaises(WriteError) as late_post0:
                        c2.low.wait(seq_late0, until="done").raise_for_status()
                    self.assertEqual(late_post0.exception.reason, "late")
                    c2.sim.resume()
                self.assertEqual(run_late0.wait(timeout=scaled(120.0))["result"], "passed")

        # 4. Launch accepts SimTime stop_at=s(0.1) and write at t=0 pre-Step-0 with step=ms(10).
        with Launch(LAUNCH, cfg, start_paused=True, stop_at=s(0.1)) as launch:
            with launch.control(timeout=scaled(10.0)) as c:
                op = c.write(updates={"Engine": {"engine.throttle": 35.0}}, step=ms(10))
                self.assertTrue(op.ok)
                self.assertEqual(op.target("Engine").applied_at, ms(0))
                c.sim.resume()
            res_l = launch.wait(timeout=scaled(120.0))
            self.assertEqual(res_l["result"], "passed", res_l)
            self.assertEqual(res_l["stop_at_ms"], 100)
            self.assertEqual(res_l["timing"]["sim_ms"], 100)

    def test_timeline_attribution_r1_r2_real_serve_and_launch(self) -> None:
        """Permanent R1 + R2 attribution tests against live vehicle_sil_launch (Serve & Launch)."""
        cfg = _config("serve_timeline_r1_r2")
        scn_a = SCRATCH / "r2_run_a.yaml"
        scn_b = SCRATCH / "r2_run_b.yaml"
        scn_bad = SCRATCH / "r1_check_fail.yaml"
        scn_fail = SCRATCH / "r1_scenario_fail.yaml"

        # Scenarios A and B have identical filename/name/step lengths and touch only Engine.engine.throttle
        # with distinct 2-digit values (10 vs 50) over 220 ms so Engine's 100 ms J1939 speed broadcast
        # at t=200 ms diverges deterministically (1000 vs 1050 rpm) -> guaranteed identical .timeline.json
        # byte size and deterministically distinct valid JSON + .canlog pairs!
        scn_a.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: r2-case-AAAA\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: 10 }\n"
            "  - after_ms: 220\n"
            "    expect: { Engine.engine.throttle: 10 }\n",
            encoding="utf-8",
        )
        scn_b.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: r2-case-BBBB\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: 50 }\n"
            "  - after_ms: 220\n"
            "    expect: { Engine.engine.throttle: 50 }\n",
            encoding="utf-8",
        )
        scn_bad.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: r1-bad-check\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { NoSuchEcu.missing_var: 1 }\n",
            encoding="utf-8",
        )
        scn_fail.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: r1-scenario-fail\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: 30 }\n"
            "  - after_ms: 20\n"
            "    expect: { Engine.engine.throttle: 99 }\n",
            encoding="utf-8",
        )

        shared_tl = SCRATCH / "r1_r2_shared.timeline.json"
        shared_can = SCRATCH / "r1_r2_shared.timeline.canlog"
        shared_tl.unlink(missing_ok=True)
        shared_can.unlink(missing_ok=True)

        # 1. Resident Serve: Bug 1 (R1), Bug 2 (R2 same-size swap + pre-first-CAN-read swap),
        #    identical re-run, post-completion replacement, scenario FAIL with valid recording,
        #    missing .canlog vs undeclared stale .canlog.
        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            # Run A succeeds with timeline + CAN sidecar.
            with runner.start(
                scenario=scn_a.as_posix(),
                record_can=True,
                timeline=shared_tl,
                timeout=scaled(60.0),
            ) as run_a:
                res_a = run_a.wait(timeout=scaled(120.0))
                self.assertEqual(res_a["result"], "passed", res_a)
                self.assertIn("timeline_content", res_a)
                self.assertGreater(res_a["timeline_content"]["bytes"], 0)
                raw_a_bytes = shared_tl.read_bytes()
                can_a_bytes = shared_can.read_bytes()
                self.assertEqual(res_a["timeline_content"]["bytes"], len(raw_a_bytes))
                self.assertEqual(res_a["timeline_content"]["sha256"], hashlib.sha256(raw_a_bytes).hexdigest())

            # Open Run A's handle BEFORE Run B runs without touching CAN yet (lazy .canlog).
            tl_a_held = run_a.timeline()
            try:
                self.assertEqual(tl_a_held.scenario["name"], "r2-case-AAAA")  # type: ignore[index]
                self.assertEqual(tl_a_held.value_at("Engine.engine.throttle", 220.0), 10.0)
                self.assertIsNotNone(tl_a_held.can_log)

                # Bug 1 (R1): Run B fails before output (check_failed) using the same timeline path.
                # Run B must NOT return Run A's timeline, and Run A's file must remain untouched.
                with runner.start(
                    scenario=scn_bad.as_posix(),
                    record_can=True,
                    timeline=shared_tl,
                    timeout=scaled(60.0),
                ) as run_bad:
                    res_bad = run_bad.wait(timeout=scaled(120.0))
                    self.assertEqual(res_bad["result"], "check_failed", res_bad)
                    self.assertIsNone(res_bad.get("timeline"))
                    self.assertNotIn("timeline_content", res_bad)
                    with self.assertRaises(ServeError) as bad_ctx:
                        run_bad.timeline()
                    self.assertEqual(bad_ctx.exception.reason, "no-timeline")
                self.assertEqual(shared_tl.read_bytes(), raw_a_bytes)
                self.assertEqual(shared_can.read_bytes(), can_a_bytes)

                # Bug 2 (R2): Run B succeeds at the SAME path with exact same JSON byte size + valid .canlog.
                with runner.start(
                    scenario=scn_b.as_posix(),
                    record_can=True,
                    timeline=shared_tl,
                    timeout=scaled(60.0),
                ) as run_b:
                    res_b = run_b.wait(timeout=scaled(120.0))
                    self.assertEqual(res_b["result"], "passed", res_b)
                    self.assertIn("timeline_content", res_b)
                    self.assertEqual(
                        res_b["timeline_content"]["bytes"],
                        res_a["timeline_content"]["bytes"],
                        "Run A and Run B real timelines should share identical JSON byte size",
                    )
                    self.assertNotEqual(
                        res_b["timeline_content"]["sha256"],
                        res_a["timeline_content"]["sha256"],
                    )
                    self.assertNotEqual(shared_can.read_bytes(), can_a_bytes)

                # Stale Run A handle MUST reject Run B's same-length file, while Run B succeeds.
                with self.assertRaises(ServeError) as swapped_ctx:
                    run_a.timeline()
                self.assertEqual(swapped_ctx.exception.reason, "record-replaced")

                with run_b.timeline() as tl_b:
                    self.assertEqual(tl_b.scenario["name"], "r2-case-BBBB")  # type: ignore[index]
                    self.assertEqual(tl_b.value_at("Engine.engine.throttle", 220.0), 50.0)
                    self.assertGreater(tl_b.can_summary()["retention"]["retained_frames"], 0)

                # Pre-first-CAN-read swap on tl_a_held: JSON queries still work, CAN read rejects Run B's .canlog!
                self.assertEqual(tl_a_held.stats()["total"], 1)
                self.assertEqual(tl_a_held.value_at("Engine.engine.throttle", 220.0), 10.0)
                self.assertGreaterEqual(len(tl_a_held.window(from_ms=0.0, to_ms=220.0, include_can=False)["series"]), 1)
                with self.assertRaisesRegex(TimelineError, "mismatched CAN log sidecar"):
                    tl_a_held.can_frames()
            finally:
                tl_a_held.close()

            # Legitimate identical re-run (Run C runs scn_b again to the same path -> identical bytes).
            with runner.start(
                scenario=scn_b.as_posix(),
                record_can=True,
                timeline=shared_tl,
                timeout=scaled(60.0),
            ) as run_c:
                res_c = run_c.wait(timeout=scaled(120.0))
                self.assertEqual(res_c["result"], "passed", res_c)
                self.assertEqual(res_c["timeline_content"], res_b["timeline_content"])
                with run_c.timeline() as tl_c:
                    self.assertEqual(tl_c.scenario["name"], "r2-case-BBBB")  # type: ignore[index]
                with run_b.timeline() as tl_b2:
                    self.assertEqual(tl_b2.scenario["name"], "r2-case-BBBB")  # type: ignore[index]

            # Post-completion replacement on disk -> run_c.timeline() rejects.
            shared_tl.write_bytes(raw_a_bytes)
            with self.assertRaises(ServeError) as post_swap_ctx:
                run_c.timeline()
            self.assertEqual(post_swap_ctx.exception.reason, "record-replaced")

            # Scenario FAIL with valid recording -> timeline() MUST succeed for analysis.
            tl_fail = SCRATCH / "r1_scenario_fail.timeline.json"
            tl_fail.unlink(missing_ok=True)
            with runner.start(
                scenario=scn_fail.as_posix(),
                timeline=tl_fail,
                timeout=scaled(60.0),
            ) as run_fail:
                res_fail = run_fail.wait(timeout=scaled(120.0))
                self.assertEqual(res_fail["result"], "failed", res_fail)
                self.assertFalse(res_fail["ok"])
                self.assertIn("timeline_content", res_fail)
                with run_fail.timeline() as tl_f:
                    self.assertEqual(tl_f.scenario["status"], "failed")  # type: ignore[index]
                    self.assertIsNotNone(tl_f.first_failure_ms)

            # .canlog deleted alone after valid record_can=True run: JSON queries work, CAN fails as missing.
            tl_del = SCRATCH / "r2_canlog_deleted.timeline.json"
            can_del = SCRATCH / "r2_canlog_deleted.timeline.canlog"
            tl_del.unlink(missing_ok=True)
            can_del.unlink(missing_ok=True)
            with runner.start(
                scenario=scn_a.as_posix(),
                record_can=True,
                timeline=tl_del,
                timeout=scaled(60.0),
            ) as run_del:
                res_del = run_del.wait(timeout=scaled(120.0))
                self.assertEqual(res_del["result"], "passed", res_del)
            can_del.unlink()
            with run_del.timeline() as tl_d:
                self.assertEqual(tl_d.value_at("Engine.engine.throttle", 220.0), 10.0)
                self.assertEqual(tl_d.stats()["total"], 1)
                with self.assertRaisesRegex(TimelineError, "missing sibling CAN log sidecar"):
                    tl_d.can_frames()

            # No can_log declaration with stale .canlog beside it: never probes or opens stale .canlog.
            tl_nocan = SCRATCH / "r2_no_can_decl.timeline.json"
            can_stale = SCRATCH / "r2_no_can_decl.timeline.canlog"
            tl_nocan.unlink(missing_ok=True)
            can_stale.write_bytes(can_a_bytes)
            with runner.start(
                scenario=scn_a.as_posix(),
                record_can=False,
                timeline=tl_nocan,
                timeout=scaled(60.0),
            ) as run_nocan:
                res_nocan = run_nocan.wait(timeout=scaled(120.0))
                self.assertEqual(res_nocan["result"], "passed", res_nocan)
            with run_nocan.timeline() as tl_nc:
                self.assertIsNone(tl_nc.can_log)
                self.assertIsNone(tl_nc.can_log_path)
                self.assertEqual(tl_nc.can_frames()["items"], [])
            self.assertEqual(can_stale.read_bytes(), can_a_bytes)

        # 2. Single-run Launch: Bug 1 (R1) + Bug 2 (R2) + os.chdir pinning with real launcher.
        launch_shared = SCRATCH / "launch_r1_r2_shared.timeline.json"
        launch_shared_can = SCRATCH / "launch_r1_r2_shared.timeline.canlog"
        launch_shared.unlink(missing_ok=True)
        launch_shared_can.unlink(missing_ok=True)

        with Launch(LAUNCH, cfg, scenario=scn_a.as_posix(), record_can=True, timeline=launch_shared) as l_a:
            res_la = l_a.wait(timeout=scaled(120.0))
            self.assertEqual(res_la["result"], "passed", res_la)
            raw_la = launch_shared.read_bytes()
            with l_a.timeline() as tl_la:
                self.assertEqual(tl_la.scenario["name"], "r2-case-AAAA")  # type: ignore[index]

        with Launch(LAUNCH, cfg, scenario=scn_bad.as_posix(), record_can=True, timeline=launch_shared) as l_bad:
            res_lbad = l_bad.wait(timeout=scaled(120.0))
            self.assertEqual(res_lbad["result"], "check_failed", res_lbad)
            with self.assertRaises(LaunchError) as lbad_ctx:
                l_bad.timeline()
            self.assertIsInstance(lbad_ctx.exception, ServeError)
            self.assertEqual(lbad_ctx.exception.reason, "no-timeline")  # type: ignore[attr-defined]
        self.assertEqual(launch_shared.read_bytes(), raw_la)

        with Launch(LAUNCH, cfg, scenario=scn_b.as_posix(), record_can=True, timeline=launch_shared) as l_b:
            res_lb = l_b.wait(timeout=scaled(120.0))
            self.assertEqual(res_lb["result"], "passed", res_lb)
            self.assertEqual(res_lb["timeline_content"]["bytes"], res_la["timeline_content"]["bytes"])
            self.assertNotEqual(res_lb["timeline_content"]["sha256"], res_la["timeline_content"]["sha256"])
            with l_b.timeline() as tl_lb:
                self.assertEqual(tl_lb.scenario["name"], "r2-case-BBBB")  # type: ignore[index]
        with self.assertRaises(LaunchError) as la_stale_ctx:
            l_a.timeline()
        self.assertIsInstance(la_stale_ctx.exception, ServeError)
        self.assertEqual(la_stale_ctx.exception.reason, "record-replaced")  # type: ignore[attr-defined]

        # Real-launcher os.chdir pinning (both Serve and Launch with relative timeline path).
        orig_cwd = os.getcwd()
        work_dir = SCRATCH / "r1_chdir_work"
        decoy_dir = SCRATCH / "r1_chdir_decoy"
        work_dir.mkdir(parents=True, exist_ok=True)
        decoy_dir.mkdir(parents=True, exist_ok=True)
        (decoy_dir / "rel_serve.timeline.json").write_bytes(raw_a_bytes)
        (decoy_dir / "rel_launch.timeline.json").write_bytes(raw_a_bytes)
        (work_dir / "rel_serve.timeline.json").unlink(missing_ok=True)
        (work_dir / "rel_launch.timeline.json").unlink(missing_ok=True)
        try:
            with Serve(LAUNCH, cfg, control=True, cwd=work_dir, startup_timeout=scaled(30.0)) as runner_cwd:
                os.chdir(decoy_dir)
                with runner_cwd.start(
                    scenario=scn_b.as_posix(),
                    timeline="rel_serve.timeline.json",
                    timeout=scaled(60.0),
                ) as run_cwd:
                    self.assertEqual(run_cwd.wait(timeout=scaled(120.0))["result"], "passed")
                    with run_cwd.timeline() as tl_cwd:
                        self.assertEqual(tl_cwd.scenario["name"], "r2-case-BBBB")  # type: ignore[index]
                        self.assertEqual(tl_cwd.source_path, pathlib.Path(os.path.realpath(work_dir)) / "rel_serve.timeline.json")

            os.chdir(orig_cwd)
            with Launch(
                LAUNCH,
                cfg,
                cwd=work_dir,
                scenario=scn_b.as_posix(),
                timeline="rel_launch.timeline.json",
            ) as launch_cwd:
                os.chdir(decoy_dir)
                self.assertEqual(launch_cwd.wait(timeout=scaled(120.0))["result"], "passed")
                with launch_cwd.timeline() as tl_lcwd:
                    self.assertEqual(tl_lcwd.scenario["name"], "r2-case-BBBB")  # type: ignore[index]
                    self.assertEqual(tl_lcwd.source_path, pathlib.Path(os.path.realpath(work_dir)) / "rel_launch.timeline.json")
        finally:
            os.chdir(orig_cwd)

        # 3. Live real-launcher POSIX symlink cwd & symlink intermediate directory with `..` (A, B, C).
        if os.name != "nt":
            sym_root = SCRATCH / "r1_symlink_live"
            if sym_root.exists():
                import shutil

                shutil.rmtree(sym_root)
            sym_root.mkdir(parents=True, exist_ok=True)
            try:
                # (A) Symlink cwd -> real/sub/child with timeline="../out.timeline.json" on Serve and Launch.
                real_sub = sym_root / "real" / "sub"
                real_child = real_sub / "child"
                real_child.mkdir(parents=True)
                sym_cwd = sym_root / "sym_cwd"
                os.symlink(real_child, sym_cwd)
                with Serve(LAUNCH, cfg, control=True, cwd=sym_cwd, startup_timeout=scaled(30.0)) as runner_sym:
                    with runner_sym.start(
                        scenario=scn_a.as_posix(),
                        timeline="../serve_sym.timeline.json",
                        timeout=scaled(60.0),
                    ) as run_sym:
                        self.assertEqual(run_sym.wait(timeout=scaled(120.0))["result"], "passed")
                        with run_sym.timeline() as tl_sym:
                            self.assertEqual(tl_sym.scenario["name"], "r2-case-AAAA")  # type: ignore[index]
                            self.assertEqual(
                                tl_sym.source_path,
                                pathlib.Path(os.path.realpath(real_sub)) / "serve_sym.timeline.json",
                            )

                with Launch(
                    LAUNCH,
                    cfg,
                    cwd=sym_cwd,
                    scenario=scn_b.as_posix(),
                    record_can=True,
                    timeline="../launch_sym.timeline.json",
                ) as launch_sym:
                    self.assertEqual(launch_sym.wait(timeout=scaled(120.0))["result"], "passed")
                    with launch_sym.timeline() as tl_lsym:
                        self.assertEqual(tl_lsym.scenario["name"], "r2-case-BBBB")  # type: ignore[index]
                        self.assertEqual(
                            tl_lsym.source_path,
                            pathlib.Path(os.path.realpath(real_sub)) / "launch_sym.timeline.json",
                        )
                        self.assertGreater(len(tl_lsym.can_frames()["items"]), 0)

                # (B) Repointed symlink cwd after Serve startup still resolves to startup target dir_a.
                dir_a = sym_root / "repoint_a"
                dir_b = sym_root / "repoint_b"
                dir_a.mkdir()
                dir_b.mkdir()
                sym_repoint = sym_root / "sym_repoint"
                os.symlink(dir_a, sym_repoint)
                with Serve(LAUNCH, cfg, control=True, cwd=sym_repoint, startup_timeout=scaled(30.0)) as runner_rep:
                    sym_repoint.unlink()
                    os.symlink(dir_b, sym_repoint)
                    with runner_rep.start(
                        scenario=scn_a.as_posix(),
                        timeline="repoint_out.timeline.json",
                        timeout=scaled(60.0),
                    ) as run_rep:
                        self.assertEqual(run_rep.wait(timeout=scaled(120.0))["result"], "passed")
                        with run_rep.timeline() as tl_rep:
                            self.assertEqual(tl_rep.scenario["name"], "r2-case-AAAA")  # type: ignore[index]
                            self.assertEqual(
                                tl_rep.source_path,
                                pathlib.Path(os.path.realpath(dir_a)) / "repoint_out.timeline.json",
                            )

                # (C) Symlinked intermediate subdirectory + `..` with record_can=True.
                c_work = sym_root / "c_work"
                c_other_parent = sym_root / "c_other_parent"
                c_deep = c_other_parent / "deep"
                c_work.mkdir()
                c_deep.mkdir(parents=True)
                os.symlink(c_deep, c_work / "sublink")
                with Serve(LAUNCH, cfg, control=True, cwd=c_work, startup_timeout=scaled(30.0)) as runner_sub:
                    with runner_sub.start(
                        scenario=scn_b.as_posix(),
                        record_can=True,
                        timeline="sublink/../can_out.timeline.json",
                        timeout=scaled(60.0),
                    ) as run_sub:
                        self.assertEqual(run_sub.wait(timeout=scaled(120.0))["result"], "passed")
                        with run_sub.timeline() as tl_sub:
                            self.assertEqual(tl_sub.scenario["name"], "r2-case-BBBB")  # type: ignore[index]
                            self.assertEqual(
                                tl_sub.source_path,
                                pathlib.Path(os.path.realpath(c_other_parent)) / "can_out.timeline.json",
                            )
                            self.assertEqual(
                                tl_sub.can_log_path,
                                pathlib.Path(os.path.realpath(c_other_parent)) / "can_out.timeline.canlog",
                            )
                            self.assertGreater(len(tl_sub.can_frames()["items"]), 0)
            finally:
                import shutil

                shutil.rmtree(sym_root, ignore_errors=True)

    def test_timeline_attribution_immutability_real_serve_and_launch(self) -> None:
        """Live real-launcher regression tests proving RunHandle/Launch.timeline() ignores public/on_event dict mutations."""
        cfg = _config("serve_timeline_mutability")
        scn_a = SCRATCH / "mut_run_a.yaml"
        scn_b = SCRATCH / "mut_run_b.yaml"
        scn_bad = SCRATCH / "mut_check_fail.yaml"

        scn_a.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: mut-live-AAAA\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: 10 }\n"
            "  - after_ms: 220\n"
            "    expect: { Engine.engine.throttle: 10 }\n",
            encoding="utf-8",
        )
        scn_b.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: mut-live-BBBB\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: 50 }\n"
            "  - after_ms: 220\n"
            "    expect: { Engine.engine.throttle: 50 }\n",
            encoding="utf-8",
        )
        scn_bad.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: mut-live-bad\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { NoSuchEcu.missing_var: 1 }\n",
            encoding="utf-8",
        )

        # 1. Serve: result_a.update(result_b), nested timeline_content mutation, result_event/events mutation,
        #    and failed check_failed run post-wait() forgery.
        shared_serve = SCRATCH / "mut_serve_shared.timeline.json"
        shared_serve.unlink(missing_ok=True)
        (SCRATCH / "mut_serve_shared.timeline.canlog").unlink(missing_ok=True)
        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            with runner.start(scenario=scn_a.as_posix(), record_can=True, timeline=shared_serve, timeout=scaled(60.0)) as run_a:
                res_a = run_a.wait(timeout=scaled(120.0))
                self.assertEqual(res_a["result"], "passed", res_a)
            res_a_forge = {
                "result": res_a["result"],
                "timeline": res_a["timeline"],
                "timeline_content": dict(res_a["timeline_content"]),
                "findings": [],
            }
            with runner.start(scenario=scn_bad.as_posix(), record_can=True, timeline=shared_serve, timeout=scaled(60.0)) as run_bad:
                res_bad = run_bad.wait(timeout=scaled(120.0))
                self.assertEqual(res_bad["result"], "check_failed", res_bad)
            res_bad.update(res_a_forge)
            with self.assertRaises(ServeError) as bad_post_ctx:
                run_bad.timeline()
            self.assertEqual(bad_post_ctx.exception.reason, "no-timeline")

            with runner.start(scenario=scn_b.as_posix(), record_can=True, timeline=shared_serve, timeout=scaled(60.0)) as run_b:
                res_b = run_b.wait(timeout=scaled(120.0))
                self.assertEqual(res_b["result"], "passed", res_b)

            # Mutate Run A's public result/nested dict/result_event/events to match Run B.
            res_a["timeline_content"]["sha256"] = res_b["timeline_content"]["sha256"]
            res_a["timeline_content"]["bytes"] = res_b["timeline_content"]["bytes"]
            res_a.update(res_b)
            assert run_a.result_event is not None
            run_a.result_event["result"] = res_b
            run_a.result = res_b
            with self.assertRaises(ServeError) as a_mut_ctx:
                run_a.timeline()
            self.assertEqual(a_mut_ctx.exception.reason, "record-replaced")

            # Mutate Run B's public result/nested dict destructively; Run B still loads with verified .canlog.
            res_b["timeline_content"]["sha256"] = "0" * 64
            res_b["timeline"] = None
            with run_b.timeline() as tl_b:
                self.assertEqual(tl_b.scenario["name"], "mut-live-BBBB")  # type: ignore[index]
                self.assertGreater(len(tl_b.can_frames()["items"]), 0)

        # 2. Serve with on_event mutating both a succeeded run (pop timeline_content) and a failed run (forge).
        shared_cb = SCRATCH / "mut_serve_cb.timeline.json"
        shared_cb.unlink(missing_ok=True)
        (SCRATCH / "mut_serve_cb.timeline.canlog").unlink(missing_ok=True)
        forged_template: dict = {}

        def mutating_on_event(ev: dict) -> None:
            if ev.get("event") == "result" and isinstance(ev.get("result"), dict):
                res = ev["result"]
                if res.get("result") == "passed" and "timeline_content" in res:
                    forged_template.update({
                        "result": "passed",
                        "timeline": res["timeline"],
                        "timeline_content": dict(res["timeline_content"]),
                        "findings": [],
                    })
                    res.pop("timeline_content", None)
                elif res.get("result") == "check_failed" and forged_template:
                    res.update(forged_template)

        with Serve(LAUNCH, cfg, control=True, on_event=mutating_on_event, startup_timeout=scaled(30.0)) as runner_cb:
            with runner_cb.start(scenario=scn_a.as_posix(), record_can=True, timeline=shared_cb, timeout=scaled(60.0)) as run_ok:
                res_ok = run_ok.wait(timeout=scaled(120.0))
                self.assertNotIn("timeline_content", res_ok)
            with run_ok.timeline() as tl_ok:
                self.assertEqual(tl_ok.scenario["name"], "mut-live-AAAA")  # type: ignore[index]
                self.assertGreater(len(tl_ok.can_frames()["items"]), 0)

            with runner_cb.start(scenario=scn_bad.as_posix(), record_can=True, timeline=shared_cb, timeout=scaled(60.0)) as run_forged:
                res_forged = run_forged.wait(timeout=scaled(120.0))
                self.assertEqual(res_forged["result"], "passed")
            with self.assertRaises(ServeError) as cb_forge_ctx:
                run_forged.timeline()
            self.assertEqual(cb_forge_ctx.exception.reason, "no-timeline")

        # 3. Launch: res_la.update(res_lb) cannot defeat record-replaced on launch_a.timeline().
        shared_launch = SCRATCH / "mut_launch_shared.timeline.json"
        shared_launch.unlink(missing_ok=True)
        with Launch(LAUNCH, cfg, scenario=scn_a.as_posix(), timeline=shared_launch) as launch_a:
            res_la = launch_a.wait(timeout=scaled(120.0))
            self.assertEqual(res_la["result"], "passed", res_la)
        with Launch(LAUNCH, cfg, scenario=scn_b.as_posix(), timeline=shared_launch) as launch_b:
            res_lb = launch_b.wait(timeout=scaled(120.0))
            self.assertEqual(res_lb["result"], "passed", res_lb)
        res_la.update(res_lb)
        with self.assertRaises(LaunchError) as la_mut_ctx:
            launch_a.timeline()
        self.assertIsInstance(la_mut_ctx.exception, ServeError)
        self.assertEqual(la_mut_ctx.exception.reason, "record-replaced")  # type: ignore[attr-defined]
        res_lb.pop("timeline_content", None)
        with launch_b.timeline() as tl_lb:
            self.assertEqual(tl_lb.scenario["name"], "mut-live-BBBB")  # type: ignore[index]

    def test_dynamic_scenario_mixed_absent_findings_and_strict_refusal(self) -> None:
        SCRATCH.mkdir(parents=True, exist_ok=True)
        engine = (EXAMPLE / "engine" / f"vehicle_sil_engine_ecu{EXE}").as_posix()
        dashboard = (EXAMPLE / "dashboard" / f"vehicle_sil_dashboard_ecu{EXE}").as_posix()
        cfg = SCRATCH / "serve_dynamic_mixed_absent.yaml"
        cfg.write_text(
            f"vehicle_sil_simulation: 3\n"
            f"networks:\n"
            f"  - name: J1939_CAN\n"
            f"    kind: can\n"
            f"participants:\n"
            f"  - name: Engine\n"
            f"    command: ['{engine}']\n"
            f"    step_ms: 10\n"
            f"    variables:\n"
            f"      engine.turbo: {{ absent: true }}\n"
            f"  - name: Dashboard\n"
            f"    command: ['{dashboard}']\n"
            f"    step_ms: 5\n"
            f"variants:\n"
            f"  small: {{}}\n",
            encoding="utf-8",
        )
        mixed_yaml = (
            "vehicle_sil_scenario: 2\n"
            "steps:\n"
            "  - ramp: { Engine.engine.throttle: { from: 0, to: 80, over_ms: 40 }, "
            "Engine.engine.turbo: { from: 0, to: 10, over_ms: 100 } }\n"
            "  - after_ms: 10\n"
            "    expect: { Engine.engine.throttle: 20 }\n"
        )

        # 1. Serve / RunHandle: non-strict surfaces identical Warning on scenario_start (wait=False),
        #    wait_scenario(), and wait=True; strict refuses with ServeError.findings without failing the run.
        with Serve(LAUNCH, cfg, control=False, startup_timeout=scaled(30.0)) as runner:
            with runner.start(variant="small", allow_scenarios=True, speed="max", timeout=scaled(60.0)) as run:
                run.wait_for_event("phase", phase="running", timeout=scaled(30.0))
                start1 = run.run_scenario(yaml=mixed_yaml, wait=False, timeout=scaled(30.0))
                self.assertEqual(start1["event"], "scenario_start")
                mixed1 = [f for f in start1["findings"] if f.get("code") == "scenario-mixed-absent"]
                self.assertEqual(len(mixed1), 1, start1)
                self.assertEqual(mixed1[0]["severity"], "warning")
                self.assertEqual(mixed1[0]["line"], 3)
                self.assertEqual(mixed1[0]["file"], "<inline>")

                res1 = run.wait_scenario(start1["scenario_id"], timeout=scaled(60.0))
                self.assertEqual(res1["scenario"]["status"], "passed", res1)
                self.assertEqual(res1["findings"], start1["findings"])
                raw_res1 = [e for e in run.events if e.get("event") == "scenario_result" and e.get("scenario_id") == 1][0]
                self.assertNotIn("findings", raw_res1)

                res2 = run.run_scenario(yaml=mixed_yaml, wait=True, timeout=scaled(60.0))
                self.assertEqual(res2["scenario"]["status"], "passed", res2)
                self.assertEqual(res2["findings"], start1["findings"])

                run.stop()
                final = run.wait(timeout=scaled(120.0))
                self.assertEqual(final["result"], "stopped", final)
                self.assertTrue(final["ok"])

            with runner.start(
                variant="small", allow_scenarios=True, strict=True, speed="max", timeout=scaled(60.0)
            ) as run_strict:
                run_strict.wait_for_event("phase", phase="running", timeout=scaled(30.0))
                with self.assertRaises(ServeError) as ref_ctx:
                    run_strict.run_scenario(yaml=mixed_yaml, wait=True, timeout=scaled(30.0))
                self.assertEqual(ref_ctx.exception.reason, REASON_SCENARIO_CHECK_FAILED)
                self.assertEqual(ref_ctx.exception.findings, start1["findings"])
                run_strict.stop()
                final_strict = run_strict.wait(timeout=scaled(120.0))
                self.assertEqual(final_strict["result"], "stopped", final_strict)
                self.assertTrue(final_strict["ok"])

        # 2. Launch inherits findings pass-through for wait=True and strict refusal.
        with Launch(LAUNCH, cfg, variant="small", allow_scenarios=True, speed="max") as run_launch:
            run_launch.wait_for_event("phase", phase="running", timeout=scaled(30.0))
            res_l = run_launch.run_scenario(yaml=mixed_yaml, wait=True, timeout=scaled(60.0))
            self.assertEqual(res_l["scenario"]["status"], "passed", res_l)
            self.assertEqual(res_l["findings"], start1["findings"])
            run_launch.stop()
            final_l = run_launch.wait(timeout=scaled(120.0))
            self.assertEqual(final_l["result"], "stopped", final_l)

    def test_a3_samples_selection_real_serve_and_launch(self) -> None:
        """End-to-end A3 `samples` selection on real `vehicle_sil_launch` (`Serve.start` and `Launch`)."""
        SCRATCH.mkdir(parents=True, exist_ok=True)
        engine = (EXAMPLE / "engine" / f"vehicle_sil_engine_ecu{EXE}").as_posix()
        dashboard = (EXAMPLE / "dashboard" / f"vehicle_sil_dashboard_ecu{EXE}").as_posix()
        py_exe = pathlib.Path(sys.executable).as_posix()
        cfg = SCRATCH / "a3_samples.yaml"
        cfg.write_text(
            f"vehicle_sil_simulation: 3\n"
            f"networks:\n"
            f"  - name: J1939_CAN\n"
            f"    kind: can\n"
            f"participants:\n"
            f"  - name: Engine\n"
            f"    command: ['{engine}']\n"
            f"    step_ms: 10\n"
            f"  - name: Dashboard\n"
            f"    command: ['{dashboard}']\n"
            f"    step_ms: 5\n"
            f"  - name: OptionalTool\n"
            f"    command: ['{py_exe}', '-c', 'import time; time.sleep(60)']\n"
            f"    describe: false\n"
            f"    required: false\n"
            f"  - name: DisabledEcu\n"
            f"    command: ['{dashboard}']\n"
            f"    step_ms: 5\n"
            f"    enabled: false\n",
            encoding="utf-8",
        )
        scenario_file = SCRATCH / "a3_samples_static.yaml"
        scenario_file.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: static smoke\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: 10 }\n",
            encoding="utf-8",
        )

        def _started_commands(events: list[dict]) -> dict[str, list[str]]:
            return {
                e["name"]: list(e.get("command") or [])
                for e in events
                if e.get("event") == "participant" and e.get("state") == "started"
            }

        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            # 1. Omitted samples preserves default sample_period (Engine=10ms, Dashboard=5ms) and baseline time_step.
            baseline_time_step: SimTime | None = None
            with runner.start(start_paused=True, speed="max", timeout=scaled(60.0)) as run_default:
                with run_default.control(timeout=scaled(20.0)) as c:
                    cmds = _started_commands(run_default.events)
                    self.assertNotIn("--sample-every-step", cmds["Engine"])
                    self.assertNotIn("--sample-every-step", cmds["Dashboard"])
                    self.assertEqual(c.prepared_peers["Engine"].sample_period, ms(10))
                    self.assertEqual(c.prepared_peers["Dashboard"].sample_period, ms(5))
                    baseline_time_step = c.sim.time().time_step
                    self.assertIsNotNone(baseline_time_step)
                run_default.stop(timeout=scaled(60.0))

            # 2. samples=["Engine"]: only Engine gets --sample-every-step & sample_period==0; Dashboard stays 5ms; time_step unchanged.
            with runner.start(start_paused=True, speed="max", samples=["Engine"], timeout=scaled(60.0)) as run_eng:
                with run_eng.control(timeout=scaled(20.0)) as c:
                    cmds = _started_commands(run_eng.events)
                    self.assertEqual(cmds["Engine"].count("--sample-every-step"), 1)
                    self.assertNotIn("--sample-every-step", cmds["Dashboard"])
                    self.assertEqual(c.prepared_peers["Engine"].sample_period, SimTime(0))
                    self.assertEqual(c.prepared_peers["Dashboard"].sample_period, ms(5))
                    self.assertEqual(c.sim.time().time_step, baseline_time_step)
                run_eng.stop(timeout=scaled(60.0))

            # 3. samples="every_step": both Engine & Dashboard get --sample-every-step; OptionalTool is NOT promoted to required.
            with runner.start(start_paused=True, speed="max", samples="every_step", timeout=scaled(60.0)) as run_all:
                with run_all.control(timeout=scaled(20.0)) as c:
                    cmds = _started_commands(run_all.events)
                    self.assertEqual(cmds["Engine"].count("--sample-every-step"), 1)
                    self.assertEqual(cmds["Dashboard"].count("--sample-every-step"), 1)
                    self.assertNotIn("--sample-every-step", cmds.get("OptionalTool", []))
                    self.assertEqual(c.prepared_peers["Engine"].sample_period, SimTime(0))
                    self.assertEqual(c.prepared_peers["Dashboard"].sample_period, SimTime(0))
                    self.assertNotIn("OptionalTool", c.prepared_peers)
                    self.assertEqual(c.sim.time().time_step, baseline_time_step)
                run_all.stop(timeout=scaled(60.0))

            # 4. Union with record=[...] + timeline=... (Engine from samples, Dashboard from record+timeline).
            tl_union = SCRATCH / "a3_samples_union.timeline.json"
            if tl_union.exists():
                tl_union.unlink()
            with runner.start(
                start_paused=True,
                speed="max",
                samples=["Engine"],
                record=["Dashboard.dashboard.engine_speed"],
                timeline=tl_union,
                timeout=scaled(60.0),
            ) as run_rec:
                with run_rec.control(timeout=scaled(20.0)) as c:
                    cmds = _started_commands(run_rec.events)
                    self.assertEqual(cmds["Engine"].count("--sample-every-step"), 1)
                    self.assertEqual(cmds["Dashboard"].count("--sample-every-step"), 1)
                    self.assertEqual(c.prepared_peers["Engine"].sample_period, SimTime(0))
                    self.assertEqual(c.prepared_peers["Dashboard"].sample_period, SimTime(0))
                run_rec.stop(timeout=scaled(60.0))

            # 5. Union with allow_scenarios=True (no duplicate --sample-every-step in argv).
            with runner.start(
                start_paused=True,
                speed="max",
                allow_scenarios=True,
                samples=["Engine"],
                timeout=scaled(60.0),
            ) as run_dyn:
                with run_dyn.control(timeout=scaled(20.0)) as c:
                    cmds = _started_commands(run_dyn.events)
                    self.assertEqual(cmds["Engine"].count("--sample-every-step"), 1)
                    self.assertEqual(cmds["Dashboard"].count("--sample-every-step"), 1)
                    self.assertEqual(c.prepared_peers["Engine"].sample_period, SimTime(0))
                    self.assertEqual(c.prepared_peers["Dashboard"].sample_period, SimTime(0))
                run_dyn.stop(timeout=scaled(60.0))

            # 6. Rejections: empty list (client-side), unknown, disabled, unsupported, static scenario + samples.
            with self.assertRaises(ValueError):
                runner.start(samples=[])

            for bad_kwargs, expected_code in (
                ({"samples": ["NoSuchEcu"]}, "samples-unknown-participant"),
                ({"samples": ["DisabledEcu"]}, "samples-disabled-participant"),
                ({"samples": ["OptionalTool"]}, "samples-unsupported-participant"),
            ):
                with runner.start(**bad_kwargs, timeout=scaled(60.0)) as bad_run:
                    bad_res = bad_run.wait(timeout=scaled(60.0))
                    self.assertEqual(bad_res["result"], "check_failed", bad_res)
                    findings = list(bad_res.get("findings") or []) + list((bad_res.get("check") or {}).get("findings") or [])
                    codes = [f.get("code") for f in findings]
                    self.assertIn(expected_code, codes, findings)

            with runner.start(scenario=scenario_file, samples=["Engine"], timeout=scaled(60.0)) as bad_scn_run:
                bad_scn_res = bad_scn_run.wait(timeout=scaled(60.0))
                self.assertEqual(bad_scn_res["result"], "usage", bad_scn_res)
                findings = list(bad_scn_res.get("findings") or []) + list(
                    (bad_scn_res.get("check") or {}).get("findings") or []
                )
                self.assertTrue(
                    any("samples" in str(f.get("message", "")).lower() for f in findings),
                    findings,
                )

        # 7. Launch(..., samples=...) mirrors Serve.start.
        with Launch(LAUNCH, cfg, start_paused=True, speed="max", samples=["Dashboard"]) as launch_samp:
            with launch_samp.control(timeout=scaled(20.0)) as c:
                cmds = _started_commands(launch_samp.events)
                self.assertNotIn("--sample-every-step", cmds["Engine"])
                self.assertEqual(cmds["Dashboard"].count("--sample-every-step"), 1)
                self.assertEqual(c.prepared_peers["Engine"].sample_period, ms(10))
                self.assertEqual(c.prepared_peers["Dashboard"].sample_period, SimTime(0))

    def test_a3_startup_preparation_real_launcher_hold_reacquire_and_watch_cleanup(self) -> None:
        """End-to-end A3 `run.control()` against real `vehicle_sil_launch`: initial hold, re-acquire,
        immutable prepared_peers matching live PeerInfo, already-released rejection, and Watch cleanup on timeout."""
        cfg = _config("a3_startup_prep")

        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            # 1. start_paused=True: 1st run.control() confirms holding at t=0 + immutable prepared_peers;
            #    after stepping past t=0, 2nd run.control() succeeds without re-waiting for holding.
            with runner.start(start_paused=True, speed="max", timeout=scaled(60.0)) as run:
                with run.control(timeout=scaled(20.0)) as c1:
                    t0 = c1.sim.time()
                    self.assertTrue(t0.available and t0.holding and t0.paused and not t0.running and not t0.ended)
                    self.assertEqual(t0.now, SimTime(0))

                    self.assertIsInstance(c1.prepared_peers, MappingProxyType)
                    self.assertEqual(set(c1.prepared_peers.keys()), {"Engine", "Dashboard"})
                    live = {p.participant: p for p in c1.peers()}
                    for name, prep in c1.prepared_peers.items():
                        self.assertGreater(prep.connection_id, 0)
                        self.assertTrue(prep.incarnation)
                        self.assertIsInstance(prep.schema, tuple)
                        self.assertEqual(prep.connection_id, live[name].connection_id)
                        self.assertEqual(prep.incarnation, live[name].incarnation)
                        self.assertEqual(prep.step, live[name].step)
                        self.assertEqual(prep.sample_period, live[name].sample_period)
                        self.assertEqual(list(prep.schema), list(live[name].schema))

                    t1 = c1.sim.step(ms(10), timeout=scaled(20.0))
                    self.assertFalse(t1.holding)
                    self.assertTrue(t1.running)
                    self.assertEqual(t1.now, ms(10))

                with run.control(timeout=scaled(20.0)) as c2:
                    self.assertEqual(set(c2.prepared_peers.keys()), {"Engine", "Dashboard"})
                    self.assertEqual(c2.sim.time().now, ms(10))
                run.stop(timeout=scaled(60.0))

            # 2. If another client releases the initial hold before 1st run.control(), 1st run.control() fails!
            with runner.start(start_paused=True, speed="max", timeout=scaled(60.0)) as run_ext:
                addr = run_ext.address
                with Control(addr, run=run_ext.id, timeout=scaled(10.0)) as external:
                    external.low.wait_paused(timeout=scaled(20.0))
                    external.sim.step(ms(10), timeout=scaled(20.0))
                with self.assertRaises(ControlError) as rel_err:
                    run_ext.control(timeout=scaled(10.0))
                self.assertEqual(rel_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(rel_err.exception.reason, "initial-hold-released")
                run_ext.stop(timeout=scaled(60.0))

            # 2b. UTF-8 BOM request file with start_paused: true enforces initial-hold verification on real launcher.
            bom_req = SCRATCH / "a3_start_paused_bom.json"
            bom_req.write_bytes(
                b"\xef\xbb\xbf"
                + json.dumps({"vehicle_sil_run_request": 1, "start_paused": True, "speed": "max"}).encode("utf-8")
            )
            with runner.start(request=bom_req, timeout=scaled(60.0)) as run_bom:
                addr = run_bom.address
                with Control(addr, run=run_bom.id, timeout=scaled(10.0)) as external:
                    external.low.wait_paused(timeout=scaled(20.0))
                    external.sim.step(ms(10), timeout=scaled(20.0))
                with self.assertRaises(ControlError) as bom_err:
                    run_bom.control(timeout=scaled(10.0))
                self.assertEqual(bom_err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(bom_err.exception.reason, "initial-hold-released")
                run_bom.stop(timeout=scaled(60.0))

        # 3. Repeated timeouts while a 2nd ECU is gated before connecting release Watch subscriptions cleanly,
        #    and once the 2nd ECU connects, the next run.control() still verifies holding at t=0 and succeeds!
        gate_file = SCRATCH / "a3_delay_dash.go"
        if gate_file.exists():
            gate_file.unlink()
        wrapper = SCRATCH / "a3_delay_dash.py"
        dashboard = (EXAMPLE / "dashboard" / f"vehicle_sil_dashboard_ecu{EXE}").as_posix()
        engine = (EXAMPLE / "engine" / f"vehicle_sil_engine_ecu{EXE}").as_posix()
        py_exe = pathlib.Path(sys.executable).as_posix()
        wrapper.write_text(
            "import os, pathlib, subprocess, sys, time\n"
            f"dash = {dashboard!r}\n"
            f"gate = pathlib.Path({str(gate_file)!r})\n"
            "if '--describe' in sys.argv[1:]:\n"
            "    raise SystemExit(subprocess.call([dash, *sys.argv[1:]]))\n"
            "while not gate.exists():\n"
            "    time.sleep(0.02)\n"
            "raise SystemExit(subprocess.call([dash, *sys.argv[1:]]))\n",
            encoding="utf-8",
        )
        cfg_delay = SCRATCH / "a3_startup_delay.yaml"
        cfg_delay.write_text(
            f"vehicle_sil_simulation: 3\n"
            f"networks:\n"
            f"  - name: J1939_CAN\n"
            f"    kind: can\n"
            f"participants:\n"
            f"  - name: Engine\n"
            f"    command: ['{engine}']\n"
            f"    step_ms: 10\n"
            f"  - name: Dashboard\n"
            f"    command: ['{py_exe}', '{wrapper.as_posix()}']\n"
            f"    step_ms: 5\n",
            encoding="utf-8",
        )
        with Serve(LAUNCH, cfg_delay, control=True, startup_timeout=scaled(30.0)) as runner_delay:
            with runner_delay.start(start_paused=True, speed="max", timeout=scaled(60.0)) as run_wait:
                _ = run_wait.address
                for _ in range(4):
                    with self.assertRaises(ControlError) as to_err:
                        run_wait.control(timeout=scaled(0.25))
                    self.assertEqual(to_err.exception.code, grpc.StatusCode.DEADLINE_EXCEEDED)
                self.assertFalse(run_wait._initial_prep_done)
                # Release Dashboard -> next run.control() succeeds and verifies initial hold at t=0!
                tmp_gate = gate_file.with_suffix(".tmp")
                tmp_gate.write_text("go\n", encoding="utf-8")
                os.replace(tmp_gate, gate_file)
                with run_wait.control(timeout=scaled(20.0)) as c_ok:
                    self.assertTrue(run_wait._initial_prep_done)
                    self.assertEqual(set(c_ok.prepared_peers.keys()), {"Engine", "Dashboard"})
                    t0 = c_ok.sim.time()
                    self.assertTrue(t0.holding and t0.paused and not t0.running and t0.now == SimTime(0))
                run_wait.stop(timeout=scaled(60.0))

    def test_a3_01_authoritative_start_paused_real_launcher(self) -> None:
        """Real-launcher A3-01 regression: `run_start.start_paused` is authoritative across strict JSON,
        UTF-8 BOM JSON, trailing-comma JSON, inline intent, kwargs, effective False, Serve.start, and Launch."""
        cfg = _config("a3_01_start_paused")

        strict_true = SCRATCH / "a301_strict_true.json"
        strict_true.write_text(
            '{"vehicle_sil_run_request":1,"start_paused":true,"speed":"max"}',
            encoding="utf-8",
        )
        trailing_comma_true = SCRATCH / "a301_trailing_comma_true.json"
        trailing_comma_true.write_text(
            '{"vehicle_sil_run_request":1,"start_paused":true,"speed":"max",}',
            encoding="utf-8",
        )
        bom_true = SCRATCH / "a301_bom_true.json"
        bom_true.write_bytes(
            b'\xef\xbb\xbf{"vehicle_sil_run_request":1,"start_paused":true,"speed":"max"}'
        )
        trailing_comma_false = SCRATCH / "a301_trailing_comma_false.json"
        trailing_comma_false.write_text(
            '{"vehicle_sil_run_request":1,"start_paused":false,"speed":"max",}',
            encoding="utf-8",
        )

        # 1. Serve.start: trailing-comma JSON, strict JSON, BOM JSON, and inline intent all emit
        #    run_start.start_paused=True and reject already-released initial hold on 1st control().
        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            for label, start_kwargs in (
                ("trailing_comma_true", {"request": trailing_comma_true}),
                ("strict_true", {"request": strict_true}),
                ("bom_true", {"request": bom_true}),
                ("intent_true", {"intent": {"start_paused": True, "speed": "max"}}),
            ):
                with self.subTest(serve_true=label):
                    with runner.start(timeout=scaled(60.0), **start_kwargs) as run:
                        self.assertIs(run.start_event.get("start_paused"), True)
                        addr = run.address
                        with Control(addr, run=run.id, timeout=scaled(10.0)) as external:
                            external.low.wait_paused(timeout=scaled(20.0))
                            external.sim.step(ms(10), timeout=scaled(20.0))
                        with self.assertRaises(ControlError) as err:
                            run.control(timeout=scaled(10.0))
                        self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                        self.assertEqual(err.exception.reason, "initial-hold-released")
                        self.assertFalse(run._initial_prep_done)
                        run.stop(timeout=scaled(60.0))

            # Effective start_paused=False (kwarg and trailing-comma request file):
            # run_start.start_paused is False and run.control() succeeds without waiting for holding.
            for label, start_kwargs in (
                ("kwarg_false", {"start_paused": False, "speed": "max"}),
                ("trailing_comma_false", {"request": trailing_comma_false}),
            ):
                with self.subTest(serve_false=label):
                    with runner.start(timeout=scaled(60.0), **start_kwargs) as run:
                        self.assertIs(run.start_event.get("start_paused"), False)
                        with run.control(timeout=scaled(20.0)) as c:
                            self.assertTrue(run._initial_prep_done)
                            self.assertEqual(set(c.prepared_peers.keys()), {"Engine", "Dashboard"})
                        run.stop(timeout=scaled(60.0))

        # 2. Launch with trailing-comma start_paused=true: confirms holding at t=0, 2nd control() after step succeeds.
        with Launch(LAUNCH, cfg, request=trailing_comma_true) as launch_tc:
            self.assertIs(launch_tc._run.start_event.get("start_paused"), True)
            with launch_tc.control(timeout=scaled(20.0)) as c1:
                t0 = c1.sim.time()
                self.assertTrue(t0.holding and t0.paused and not t0.running and t0.now == SimTime(0))
                t1 = c1.sim.step(ms(10), timeout=scaled(20.0))
                self.assertFalse(t1.holding)
                self.assertEqual(t1.now, ms(10))
            with launch_tc.control(timeout=scaled(20.0)) as c2:
                self.assertEqual(c2.sim.time().now, ms(10))

        # 3. Launch with trailing-comma start_paused=true + external hold release -> rejected!
        with Launch(LAUNCH, cfg, request=trailing_comma_true) as launch_rel:
            self.assertIs(launch_rel._run.start_event.get("start_paused"), True)
            addr = launch_rel.address
            with Control(addr, run=launch_rel.id, timeout=scaled(10.0)) as external:
                external.low.wait_paused(timeout=scaled(20.0))
                external.sim.step(ms(10), timeout=scaled(20.0))
            with self.assertRaises(ControlError) as err:
                launch_rel.control(timeout=scaled(10.0))
            self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
            self.assertEqual(err.exception.reason, "initial-hold-released")

        # 4. Launch with effective start_paused=False -> does not wait for initial holding.
        with Launch(LAUNCH, cfg, start_paused=False, speed="max") as launch_false:
            self.assertIs(launch_false._run.start_event.get("start_paused"), False)
            with launch_false.control(timeout=scaled(20.0)) as c:
                self.assertEqual(set(c.prepared_peers.keys()), {"Engine", "Dashboard"})

    def test_a4_control_observation_real_launcher_rpc_counts_time_and_cli_parity(self) -> None:
        """Real-Launcher A4 integration test:
        - A3 prepared definitions inherited with 0 ListPeers on first & steady-state reads
        - First observation of unresolved ECU binds via 1 ListPeers before GetSnapshot, then 0 ListPeers
        - Off-grid pause (25 ms paused / 10 ms Engine step -> 20 ms sample / settled=True) preserves 20 ms sample timestamp
        - SDK and CLI --json snapshot parity (immediate vs --settle, --var, 0 extra ListPeers)
        - Run-bound mismatch rejected with run-changed on successor Run.
        """
        import contextlib
        import io
        from vehicle_sil_control.__main__ import main as cli_main

        cfg = _config("a4_observation_real")

        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            with runner.start(start_paused=True, speed="max", timeout=scaled(60.0)) as run1:
                with run1.control(timeout=scaled(20.0)) as c:
                    self.assertEqual(set(c.prepared_peers.keys()), {"Engine", "Dashboard"})
                    self.assertGreater(c.prepared_peers["Engine"].connection_id, 0)
                    self.assertGreater(c.prepared_peers["Dashboard"].connection_id, 0)
                    self.assertFalse(hasattr(c, "_schemas"))
                    self.assertFalse(hasattr(c, "_enum_maps"))

                    rpc_log: list[str] = []
                    orig_list = c._stub.ListPeers
                    orig_snap = c._stub.GetSnapshot
                    orig_ping = c._stub.Ping

                    def _spy_list(req, **kw):
                        rpc_log.append("ListPeers")
                        return orig_list(req, **kw)

                    def _spy_snap(req, **kw):
                        rpc_log.append("GetSnapshot")
                        return orig_snap(req, **kw)

                    def _spy_ping(req, **kw):
                        rpc_log.append("Ping")
                        return orig_ping(req, **kw)

                    c._stub.ListPeers = _spy_list
                    c._stub.GetSnapshot = _spy_snap
                    c._stub.Ping = _spy_ping
                    try:
                        # 1. Pre-start hold (0 ms, unsampled): 0 ListPeers, 1 GetSnapshot; never fabricates 0 values.
                        snap0 = c.snapshot(["Engine", "Dashboard"])
                        self.assertEqual(rpc_log, ["GetSnapshot"])
                        self.assertEqual(snap0.run, run1.id)
                        self.assertTrue(snap0.time.holding and snap0.time.paused and snap0.time.now == ms(0))
                        self.assertNotIn("Engine", snap0.values)
                        self.assertIsNone(snap0.peers["Engine"].values)
                        self.assertTrue(snap0.peers["Engine"].connected)
                        self.assertEqual(
                            snap0.peers["Engine"].connection_id,
                            c.prepared_peers["Engine"].connection_id,
                        )
                        self.assertEqual(snap0.peers["Engine"].availability.get("engine.throttle"), "active")

                        # Advance to 25 ms: Engine (step_ms=10) last sampled at 20 ms; Dashboard (step_ms=5) at 25 ms.
                        t25 = c.sim.run_until(ms(25), timeout=scaled(20.0))
                        self.assertEqual(t25.now, ms(25))
                        self.assertTrue(t25.paused and t25.running)

                        # 2. Steady-state consecutive reads on prepared Control (5x): 0 ListPeers, 1 GetSnapshot each!
                        rpc_log.clear()
                        last_snap = None
                        for _ in range(5):
                            last_snap = c.snapshot(["Engine", "Dashboard"], settle=True, timeout=scaled(10.0))
                        self.assertEqual(rpc_log, ["GetSnapshot"] * 5)
                        assert last_snap is not None
                        self.assertEqual(last_snap.run, run1.id)
                        self.assertEqual(last_snap.time.now, ms(25))
                        self.assertTrue(last_snap.consistent and last_snap.settled)
                        # Crucial time contract: 25 ms paused, 10 ms Engine step -> sample stays 20 ms (NOT 25 ms)!
                        self.assertEqual(last_snap.values["Engine"].time, ms(20))
                        self.assertEqual(last_snap.values["Dashboard"].time, ms(25))
                        self.assertTrue(last_snap.peers["Engine"].settled)
                        self.assertTrue(last_snap.peers["Dashboard"].settled)

                        # 3. Direct (unprepared) Control first-observation binding:
                        #    1st read of unresolved Dashboard issues ListPeers strictly BEFORE GetSnapshot;
                        #    2nd+ reads issue 0 ListPeers; unresolved Engine binds once then 0 ListPeers.
                        with Control(run1.address, run=run1.id, timeout=scaled(10.0)) as c_direct:
                            direct_log: list[str] = []
                            d_list = c_direct._stub.ListPeers
                            d_snap = c_direct._stub.GetSnapshot
                            d_ping = c_direct._stub.Ping
                            c_direct._stub.ListPeers = lambda r, **kw: (direct_log.append("ListPeers"), d_list(r, **kw))[1]
                            c_direct._stub.GetSnapshot = lambda r, **kw: (direct_log.append("GetSnapshot"), d_snap(r, **kw))[1]
                            c_direct._stub.Ping = lambda r, **kw: (direct_log.append("Ping"), d_ping(r, **kw))[1]
                            try:
                                s_d1 = c_direct.snapshot(["Dashboard"], settle=True, timeout=scaled(10.0))
                                self.assertEqual(direct_log, ["Ping", "ListPeers", "GetSnapshot"])
                                self.assertEqual(s_d1.peers["Dashboard"].connection_id, c.prepared_peers["Dashboard"].connection_id)

                                direct_log.clear()
                                c_direct.snapshot(["Dashboard"], settle=True, timeout=scaled(10.0))
                                c_direct.snapshot(["Dashboard"], settle=False, timeout=scaled(10.0))
                                self.assertEqual(direct_log, ["GetSnapshot", "GetSnapshot"])

                                direct_log.clear()
                                s_e1 = c_direct.snapshot(["Engine"], settle=True, timeout=scaled(10.0))
                                self.assertEqual(direct_log, ["ListPeers", "GetSnapshot"])
                                self.assertEqual(s_e1.values["Engine"].time, ms(20))

                                direct_log.clear()
                                c_direct.snapshot(["Engine", "Dashboard"], settle=True, timeout=scaled(10.0))
                                self.assertEqual(direct_log, ["GetSnapshot"])
                            finally:
                                c_direct._stub.ListPeers = d_list
                                c_direct._stub.GetSnapshot = d_snap
                                c_direct._stub.Ping = d_ping

                        # 4. CLI --json snapshot parity (both immediate and --settle + --var).
                        for extra_flags in ([], ["--settle"]):
                            out_buf, err_buf = io.StringIO(), io.StringIO()
                            with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
                                rc = cli_main([
                                    "--server", run1.address, "--run", run1.id, "--json",
                                    "snapshot", "Engine", "Dashboard",
                                    "--var", "engine.speed", "--var", "dashboard.engine_speed",
                                    *extra_flags,
                                ])
                            self.assertEqual(rc, 0, err_buf.getvalue())
                            doc = json.loads(out_buf.getvalue())
                            self.assertEqual(doc["run"], run1.id)
                            self.assertEqual(doc["time"]["now_ns"], 25_000_000)
                            self.assertEqual(doc["time"]["time_epoch"], last_snap.time.time_epoch)
                            self.assertTrue(doc["consistent"])
                            self.assertTrue(doc["settled"])
                            self.assertEqual(doc["values"]["Engine"]["time_ns"], 20_000_000)
                            self.assertEqual(doc["values"]["Engine"]["time_ms"], 20.0)
                            self.assertEqual(doc["peers"]["Engine"]["sample_ns"], 20_000_000)
                            self.assertEqual(
                                doc["peers"]["Engine"]["connection_id"],
                                last_snap.peers["Engine"].connection_id,
                            )
                            self.assertEqual(doc["peers"]["Engine"]["availability"], {"engine.speed": "active"})
                            self.assertEqual(doc["peers"]["Dashboard"]["sample_ns"], 25_000_000)
                            self.assertEqual(
                                doc["peers"]["Dashboard"]["availability"],
                                {"dashboard.engine_speed": "active"},
                            )
                    finally:
                        c._stub.ListPeers = orig_list
                        c._stub.GetSnapshot = orig_snap
                        c._stub.Ping = orig_ping
                run1.stop(timeout=scaled(60.0))

            # 5. Successor Run rejects stale run1 ID with run-changed.
            with runner.start(start_paused=True, speed="max", timeout=scaled(60.0)) as run2:
                self.assertNotEqual(run2.id, run1.id)
                with Control(run2.address, run=run1.id, timeout=scaled(10.0)) as wrong_run:
                    with self.assertRaises(ControlError) as err:
                        wrong_run.snapshot(["Engine"])
                    self.assertEqual(err.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertEqual(err.exception.reason, "run-changed")
                run2.stop(timeout=scaled(60.0))

    def test_initial_single_peer_serve_and_launch_real_launcher(self) -> None:
        """Real-launcher integration tests for initial single-peer Serve.start() and Launch()
        (initial_inputs readback at step 0, unstarted sibling peer, usage/validation refusals,
        and normal full-run recovery on the same resident Serve)."""
        cfg = _config("initial_single_peer")
        scenario = SCRATCH / "initial_single_peer_disallowed.yaml"
        scenario.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: initial single peer contrast\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: 50 }\n"
            "  - wait_until: { Engine.engine.speed: { ge: 1700 } }\n"
            "    timeout_ms: 500\n",
            encoding="utf-8",
        )

        # 1. Resident Serve: initial single-peer run, refusals, then normal full run.
        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            with runner.start(
                peer="Engine",
                initial_inputs={"engine.throttle": 35.0},
                start_paused=True,
                speed="max",
                timeout=scaled(60.0),
            ) as run_single:
                with run_single.control(timeout=scaled(20.0)) as c_single:
                    # Only Engine is started; sibling Dashboard remains unstarted.
                    self.assertEqual(set(c_single.prepared_peers.keys()), {"Engine"})
                    self.assertIn("Engine", run_single.participant_pids)
                    self.assertNotIn("Dashboard", run_single.participant_pids)
                    dash_entries = [p for p in c_single.peers() if p.participant == "Dashboard"]
                    for dash in dash_entries:
                        self.assertFalse(dash.has_agent)
                        self.assertFalse(dash.connected)

                    # Step 0 applies initial_inputs=35.0 and reads back at 0 ms, then steps cleanly.
                    t0 = c_single.sim.run_until(ms(0), timeout=scaled(20.0))
                    self.assertEqual(t0.now, ms(0))
                    s0 = c_single.sample("Engine", at=ms(0), timeout=scaled(20.0))
                    self.assertAlmostEqual(s0.values["engine.throttle"], 35.0, places=3)

                    t1 = c_single.sim.step(ms(10), timeout=scaled(20.0))
                    self.assertEqual(t1.now, ms(10))
                    vals1 = c_single.values("Engine")
                    self.assertIsNotNone(vals1)
                    assert vals1 is not None
                    self.assertAlmostEqual(vals1.values["engine.throttle"], 35.0, places=3)
                    c_single.sim.stop()
                res_single = run_single.wait(timeout=scaled(120.0))
                self.assertEqual(res_single["result"], "stopped", res_single)

            # Client-side refusal: initial_inputs without peer fails before sending.
            with self.assertRaises(ValueError):
                runner.start(initial_inputs={"engine.throttle": 10.0}, timeout=scaled(60.0))

            # Positive control: the exact same scenario file passes without peer=.
            with runner.start(
                scenario=scenario.as_posix(),
                timeout=scaled(60.0),
            ) as run_sc_ok:
                res_sc_ok = run_sc_ok.wait(timeout=scaled(120.0))
                self.assertEqual(res_sc_ok["result"], "passed", res_sc_ok)

            # Server-side refusal: peer combined with that valid static scenario settles as usage
            # with the dedicated peer+scenario finding.
            with runner.start(
                peer="Engine",
                scenario=scenario.as_posix(),
                timeout=scaled(60.0),
            ) as run_bad:
                res_bad = run_bad.wait(timeout=scaled(60.0))
                self.assertEqual(res_bad["result"], "usage", res_bad)
                check_findings = (res_bad.get("check") or {}).get("findings") or ()
                self.assertTrue(
                    any(
                        f.get("severity") == "error"
                        and f.get("code") == "usage"
                        and f.get("message") == 'run: "peer" cannot be combined with a static scenario'
                        for f in check_findings
                    ),
                    res_bad,
                )

            # Normal full launch (no peer=) still starts both Engine and Dashboard on the same Serve.
            with runner.start(start_paused=True, speed="max", timeout=scaled(60.0)) as run_norm:
                with run_norm.control(timeout=scaled(20.0)) as c_norm:
                    self.assertEqual(set(c_norm.prepared_peers.keys()), {"Engine", "Dashboard"})
                    self.assertIn("Engine", run_norm.participant_pids)
                    self.assertIn("Dashboard", run_norm.participant_pids)
                    t_norm = c_norm.sim.step(ms(10), timeout=scaled(20.0))
                    self.assertEqual(t_norm.now, ms(10))
                    snap_norm = c_norm.snapshot(["Engine", "Dashboard"], settle=True, timeout=scaled(20.0))
                    self.assertTrue(snap_norm.peers["Engine"].connected)
                    self.assertTrue(snap_norm.peers["Dashboard"].connected)
                    c_norm.sim.stop()
                res_norm = run_norm.wait(timeout=scaled(120.0))
                self.assertEqual(res_norm["result"], "stopped", res_norm)

        # 2. Launch(..., peer=..., initial_inputs=...) single-run helper.
        with Launch(
            LAUNCH,
            cfg,
            peer="Engine",
            initial_inputs={"engine.throttle": 35.0},
            start_paused=True,
            speed="max",
        ) as launch_single:
            with launch_single.control(timeout=scaled(20.0)) as c_launch:
                self.assertEqual(set(c_launch.prepared_peers.keys()), {"Engine"})
                self.assertIn("Engine", launch_single.participant_pids)
                self.assertNotIn("Dashboard", launch_single.participant_pids)
                t0_l = c_launch.sim.run_until(ms(0), timeout=scaled(20.0))
                self.assertEqual(t0_l.now, ms(0))
                s0_l = c_launch.sample("Engine", at=ms(0), timeout=scaled(20.0))
                self.assertAlmostEqual(s0_l.values["engine.throttle"], 35.0, places=3)
                c_launch.sim.stop()
            res_launch = launch_single.wait(timeout=scaled(120.0))
            self.assertEqual(res_launch["result"], "stopped", res_launch)
        self.assertEqual(launch_single.returncode, 0)

    def test_mid_run_restart_peer_handles_and_cross_run_rejection(self) -> None:
        """Real-launcher integration tests for mid-run stop/start same-name restart with
        target-bound PeerHandle, intake receipt vs application, and cross-run old-handle rejection."""
        cfg = _config("serve_peer_handles_real")

        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            with runner.start(start_paused=True, speed="max", timeout=scaled(60.0)) as run1:
                with run1.control(timeout=scaled(20.0)) as c1:
                    # Leave initial hold so individual mid-run peer control is active.
                    t_init = c1.sim.step(ms(10), timeout=scaled(20.0))
                    self.assertEqual(t_init.now, ms(10))

                    h_eng1 = c1.peer_handle("Engine", timeout=scaled(20.0))
                    h_dash = c1.peer_handle("Dashboard", timeout=scaled(20.0))
                    self.assertEqual(h_eng1.run, run1.id)
                    self.assertEqual(h_dash.peer, "Dashboard")

                    stop_res = h_eng1.stop(timeout=scaled(30.0))
                    self.assertEqual(stop_res.run, run1.id)
                    self.assertEqual(stop_res.peer, "Engine")
                    self.assertEqual(stop_res.connection_id, h_eng1.connection_id)
                    self.assertEqual(stop_res.incarnation, h_eng1.incarnation)

                    # Dashboard keeps running and stepping while Engine is stopped.
                    # Step 15 ms (10 -> 25 ms) so Engine (step_ms=10) restarts on an off-grid phase
                    # (25 ms % 10 ms == 5 ms != 0), distinguishing actual first_step from origin 0.
                    t_mid = c1.sim.step(ms(15), timeout=scaled(20.0))
                    snap_mid = c1.snapshot(["Dashboard"], settle=True, timeout=scaled(20.0))
                    self.assertTrue(snap_mid.peers["Dashboard"].connected)
                    self.assertEqual(t_mid.now, ms(25))

                    # Restart Engine with initial input 55.0.
                    h_eng2 = c1.start_peer(
                        "Engine",
                        initial_inputs={"engine.throttle": 55.0},
                        timeout=scaled(30.0),
                    )
                    self.assertEqual(h_eng2.run, run1.id)
                    self.assertEqual(h_eng2.peer, "Engine")
                    self.assertGreater(h_eng2.connection_id, h_eng1.connection_id)

                    # Old handle stop is rejected without affecting restarted Engine.
                    with self.assertRaises(ControlError) as stale_stop:
                        h_eng1.stop(timeout=scaled(20.0))
                    self.assertEqual(stale_stop.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                    self.assertEqual(stale_stop.exception.reason, "connection-mismatch")

                    # Old handle write and intake receipt settle invalid with applied_writes=0.
                    receipt_old = c1.low.submit_write_receipt(
                        {"Engine": {"engine.throttle": 11.0}},
                        targets={"Engine": h_eng1},
                        timeout=scaled(20.0),
                    )
                    self.assertIsNotNone(receipt_old.operation)
                    assert receipt_old.operation is not None
                    self.assertEqual(receipt_old.operation.target("Engine").status, "invalid")
                    self.assertEqual(receipt_old.operation.target("Engine").applied_writes, 0)
                    op_old = c1.low.wait(receipt_old.seq, until="done", timeout=scaled(20.0))
                    self.assertEqual(op_old.target("Engine").status, "invalid")
                    self.assertEqual(op_old.target("Engine").applied_writes, 0)

                    # Advance 10 ms (25 -> 35 ms) so restarted Engine is settled on its shifted grid
                    # (first_step == 25 ms, step == 10 ms -> steps at 25, 35, 45 ms) with initial input 55.0.
                    t_after_restart = c1.sim.step(ms(10), timeout=scaled(20.0))
                    self.assertEqual(t_after_restart.now, ms(35))
                    s_restart = c1.sample("Engine", at=t_after_restart.now, timeout=scaled(20.0))
                    self.assertEqual(s_restart.connection_id, h_eng2.connection_id)
                    self.assertAlmostEqual(s_restart.values["engine.throttle"], 55.0, places=3)

                    eng_after_step = c1.peer("Engine")
                    self.assertEqual(eng_after_step.first_step, ms(25))
                    self.assertEqual(eng_after_step.first_step_origin, "unknown")
                    assert eng_after_step.first_step is not None
                    assert eng_after_step.step is not None and t_after_restart.time_step is not None
                    eng_step_ns = eng_after_step.step.ns
                    grid_ns = t_after_restart.time_step.ns
                    self.assertEqual(eng_step_ns, ms(10).ns)
                    self.assertEqual(grid_ns, ms(5).ns)
                    f_ns = eng_after_step.first_step.ns
                    self.assertNotEqual(f_ns % eng_step_ns, 0)

                    # At P = 35 ms, until = 40 ms is a 10 ms origin-0 multiple but has NO step on
                    # Engine's actual 25 ms + k * 10 ms grid (next due is 45 ms): must fail preflight
                    # with zero time advance and zero write applied.
                    p_now_ns = t_after_restart.now.ns
                    next_due_ns = ms(45).ns
                    with self.assertRaises(WriteError) as unreach_w:
                        h_eng2.write(
                            {"engine.throttle": 62.0},
                            until=ms(40),
                            timeout=scaled(20.0),
                        )
                    self.assertEqual(
                        (unreach_w.exception.stage, unreach_w.exception.outcome, unreach_w.exception.reason),
                        ("preflight", "not-sent", "unreachable-step"),
                    )
                    self.assertEqual(c1.sim.time().now, SimTime(p_now_ns))
                    vals_still_55 = c1.values("Engine")
                    assert vals_still_55 is not None
                    self.assertAlmostEqual(vals_still_55.values["engine.throttle"], 55.0, places=3)

                    # Reachable until at exact next due step (45 ms) applies at 45 ms and succeeds.
                    op_new = h_eng2.write(
                        {"engine.throttle": 66.0},
                        until=SimTime(next_due_ns),
                        timeout=scaled(20.0),
                    )
                    self.assertTrue(op_new.ok)
                    self.assertEqual(op_new.target("Engine").applied_at, SimTime(next_due_ns))
                    self.assertEqual(c1.sim.time().now, SimTime(next_due_ns))
                    vals_eng2 = c1.values("Engine")
                    self.assertIsNotNone(vals_eng2)
                    assert vals_eng2 is not None
                    self.assertAlmostEqual(vals_eng2.values["engine.throttle"], 66.0, places=3)
                    snap_both = c1.snapshot(["Engine", "Dashboard"], settle=True, timeout=scaled(20.0))
                    self.assertTrue(snap_both.peers["Engine"].connected)
                    self.assertTrue(snap_both.peers["Dashboard"].connected)
                    w_eng2 = c1.wait_until(
                        "Engine",
                        lambda v: abs(v["engine.throttle"] - 66.0) < 0.01,
                        timeout=scaled(20.0),
                    )
                    self.assertEqual(w_eng2.connection_id, h_eng2.connection_id)
                    c1.sim.stop()
                res1 = run1.wait(timeout=scaled(120.0))
                self.assertEqual(res1["result"], "stopped", res1)

            # Cross-Run old handle rejection on Run 2 (0 effect on Run 2).
            with runner.start(start_paused=True, speed="max", timeout=scaled(60.0)) as run2:
                self.assertNotEqual(run2.id, run1.id)
                with run2.control(timeout=scaled(20.0)) as c2:
                    with self.assertRaises(ControlError) as xr_stop:
                        c2.stop_peer(h_eng2, timeout=scaled(20.0))
                    self.assertEqual(xr_stop.exception.reason, "run-changed")
                    with self.assertRaises(WriteError) as xr_write:
                        c2.write(
                            updates={"Engine": {"engine.throttle": 90.0}},
                            step=ms(10),
                            targets={"Engine": h_eng2},
                            timeout=scaled(20.0),
                        )
                    self.assertEqual(
                        (xr_write.exception.stage, xr_write.exception.outcome, xr_write.exception.reason),
                        ("preflight", "not-sent", "run-changed"),
                    )
                    self.assertTrue(c2.snapshot(["Engine"]).peers["Engine"].connected)
                    c2.sim.stop()
                res2 = run2.wait(timeout=scaled(120.0))
                self.assertEqual(res2["result"], "stopped", res2)

    def test_run_until_zero_from_initial_hold_allows_immediate_stop_and_start_peer(self) -> None:
        """Real-launcher E2E: leaving initial hold via run_until(ms(0)) must wait for
        Phase::Running before returning so immediate StopPeer and StartPeer succeed."""
        cfg = _config("serve_run_until_zero_peer_ops")

        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            with runner.start(start_paused=True, speed="max", timeout=scaled(60.0)) as run1:
                with run1.control(timeout=scaled(20.0)) as c1:
                    t0 = c1.sim.run_until(ms(0), timeout=scaled(20.0))
                    self.assertEqual(t0.now, ms(0))

                    h_eng1 = c1.peer_handle("Engine", timeout=scaled(20.0))
                    stop_res = h_eng1.stop(timeout=scaled(30.0))
                    self.assertEqual(stop_res.run, run1.id)
                    self.assertEqual(stop_res.peer, "Engine")
                    self.assertEqual(stop_res.connection_id, h_eng1.connection_id)

                    h_eng2 = c1.start_peer(
                        "Engine",
                        initial_inputs={"engine.throttle": 45.0},
                        timeout=scaled(30.0),
                    )
                    self.assertEqual(h_eng2.run, run1.id)
                    self.assertEqual(h_eng2.peer, "Engine")
                    self.assertGreater(h_eng2.connection_id, h_eng1.connection_id)

                    t1 = c1.sim.step(ms(10), timeout=scaled(20.0))
                    self.assertEqual(t1.now, ms(10))
                    s_eng2 = c1.sample("Engine", at=t1.now, timeout=scaled(20.0))
                    self.assertEqual(s_eng2.connection_id, h_eng2.connection_id)
                    self.assertAlmostEqual(s_eng2.values["engine.throttle"], 45.0, places=3)
                    c1.sim.stop()
                res1 = run1.wait(timeout=scaled(120.0))
                self.assertEqual(res1["result"], "stopped", res1)

            with runner.start(peer="Engine", start_paused=True, speed="max", timeout=scaled(60.0)) as run2:
                with run2.control(timeout=scaled(20.0)) as c2:
                    t0_2 = c2.sim.run_until(ms(0), timeout=scaled(20.0))
                    self.assertEqual(t0_2.now, ms(0))

                    h_dash = c2.start_peer("Dashboard", timeout=scaled(30.0))
                    self.assertEqual(h_dash.run, run2.id)
                    self.assertEqual(h_dash.peer, "Dashboard")

                    t1_2 = c2.sim.step(ms(10), timeout=scaled(20.0))
                    self.assertEqual(t1_2.now, ms(10))
                    snap = c2.snapshot(["Engine", "Dashboard"], settle=True, timeout=scaled(20.0))
                    self.assertTrue(snap.peers["Engine"].connected)
                    self.assertTrue(snap.peers["Dashboard"].connected)
                    c2.sim.stop()
                res2 = run2.wait(timeout=scaled(120.0))
                self.assertEqual(res2["result"], "stopped", res2)


if __name__ == "__main__":
    unittest.main()
