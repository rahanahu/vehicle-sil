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
import subprocess
import sys
import tempfile
import time
import unittest
import weakref
from unittest import mock

import grpc

from vehicle_sil_control import (
    Control,
    ControlError,
    Launch,
    LaunchError,
    Serve,
    ServeError,
    ServeReply,
    Timeline,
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
from free_port import free_port as _free_port  # noqa: E402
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
    def test_prepare_status_and_clean_exit(self) -> None:
        cfg = _config("serve_prepare_status")
        expected_sha = hashlib.sha256(cfg.read_bytes()).hexdigest()

        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            self.assertEqual(len(runner.instance), 16)
            st0 = runner.status(timeout=scaled(30.0))
            self.assertEqual(st0["launcher_state"], "unprepared")

            prep = runner.prepare(timeout=scaled(30.0))
            self.assertTrue(prep["accepted"])
            self.assertEqual(prep["status"]["launcher_state"], "ready")
            self.assertTrue(prep["status"]["eligibility"]["eligible"])
            self.assertEqual(prep["metadata"]["file_sha256"], expected_sha)
            self.assertEqual(set(prep["metadata"]["participants"]), {"Engine", "Dashboard"})

            st1 = runner.status(timeout=scaled(30.0))
            self.assertEqual(st1["launcher_state"], "ready")

        self.assertEqual(runner.returncode, 0)

    def test_inline_intent_and_oversized_fallback(self) -> None:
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

        after_tmp = set(glob.glob(os.path.join(tempfile.gettempdir(), "vehicle-sil-serve-request-*.json")))
        self.assertEqual(after_tmp - before_tmp, set())

    def test_run_control_auto_binding_and_stale_run_changed(self) -> None:
        cfg = _config("serve_run_binding")
        address = f"127.0.0.1:{_free_port()}"

        with Serve(LAUNCH, cfg, control=True, address=address, startup_timeout=scaled(30.0)) as runner:
            # Ephemeral default address=0 check is covered in other tests; here fixed address verifies run-changed.
            with runner.start(start_paused=True, stop_at_ms=5000, timeout=scaled(60.0)) as run1:
                c1 = run1.control(timeout=scaled(10.0))
                self.assertEqual(c1.run, run1.id)
                c1.sim.wait_paused(timeout=scaled(30.0))
                seq = c1.write({"Engine": {"engine.throttle": 50.0}})
                c1.wait(seq, until="queued", timeout=scaled(30.0))
                c1.sim.step(ms(100))
                c1.sim.wait_paused(timeout=scaled(30.0))
                run1.stop()
                res1 = run1.wait(timeout=scaled(120.0))
                self.assertEqual(res1["result"], "stopped")
                self.assertFalse(run1.launcher_ends)

            try:
                with runner.start(start_paused=True, stop_at_ms=200, timeout=scaled(60.0)) as run2:
                    self.assertNotEqual(run2.id, run1.id)
                    with run2.control(timeout=scaled(10.0)) as c2:
                        self.assertEqual(c2.run, run2.id)
                        c2.sim.wait_paused(timeout=scaled(30.0))
                        self.assertEqual(c1.current_run(), run2.id)
                        for call in (
                            lambda: c1.peers(),
                            lambda: c1.write({"Engine": {"engine.throttle": 10.0}}),
                            lambda: c1.sim.pause(),
                            lambda: c1.sim.stop(),
                        ):
                            with self.assertRaises(ControlError) as ctx:
                                call()
                            self.assertEqual(ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                            self.assertEqual(ctx.exception.reason, "run-changed")

                        c2.sim.resume()
                    res2 = run2.wait(timeout=scaled(120.0))
                    self.assertEqual(res2["result"], "passed")
                    self.assertFalse(run2.launcher_ends)
            finally:
                c1.close()

    def test_stop_modes_force_false_true_and_none(self) -> None:
        cfg = _config("serve_stop_modes")
        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            for force_arg in (False, True, None):
                with runner.start(start_paused=True, timeout=scaled(60.0)) as run:
                    with run.control(timeout=scaled(10.0)) as ctrl:
                        ctrl.sim.wait_paused(timeout=scaled(30.0))
                    run.stop(force=force_arg)
                    if force_arg is False:
                        run.stop(force=False)
                    res = run.wait(timeout=scaled(120.0))
                    self.assertEqual(res["result"], "stopped")
                    self.assertFalse(run.launcher_ends)

    def test_vehicle_sil_trace_fast_fail(self) -> None:
        cfg = _config("serve_trace_fail")
        trace_path = (SCRATCH / "trace_fail.vsiltrace").as_posix()
        t0 = time.monotonic()
        with mock.patch.dict(os.environ, {"VEHICLE_SIL_TRACE": trace_path}):
            with self.assertRaises(ServeError) as ctx:
                Serve(LAUNCH, cfg, stderr=subprocess.PIPE, startup_timeout=scaled(30.0))
        self.assertLess(time.monotonic() - t0, scaled(10.0))
        self.assertIn("VEHICLE_SIL_TRACE", str(ctx.exception))

    def test_early_with_exit_keeps_serve_alive(self) -> None:
        cfg = _config("serve_early_exit")
        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            with runner.start(start_paused=True, timeout=scaled(60.0)) as run1:
                with run1.control(timeout=scaled(10.0)) as c1:
                    c1.sim.wait_paused(timeout=scaled(30.0))

            self.assertIsNotNone(run1.result)
            self.assertEqual(run1.result["result"], "stopped")
            self.assertFalse(run1.launcher_ends)
            self.assertIsNone(runner.returncode)
            self.assertIn(runner.status(timeout=scaled(30.0))["launcher_state"], ("unprepared", "ready"))

            with runner.start(stop_at_ms=200, timeout=scaled(60.0)) as run2:
                self.assertTrue(run2.id.startswith(f"{runner.instance}-"))
                res2 = run2.wait(timeout=scaled(120.0))
                self.assertEqual(res2["result"], "passed")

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
                    c.sim.wait_paused(timeout=scaled(30.0))

                    # Refused during pre-start hold (before step 0).
                    with self.assertRaises(ServeError) as hold_ctx:
                        run.run_scenario(yaml=passing_yaml, timeout=scaled(30.0))
                    self.assertEqual(hold_ctx.exception.reason, "not-set-up")

                    # Enter Free-run (Phase::Running) and verify manual write works.
                    c.sim.resume()
                    run.wait_for_event("phase", phase="running", timeout=scaled(30.0))
                    seq = c.write({"Engine": {"engine.throttle": 30.0}})
                    c.wait(seq, timeout=scaled(30.0))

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
                    seq = c.write({"Engine": {"engine.throttle": 10.0}})
                    c.wait(seq, timeout=scaled(30.0))
                    c.sim.pause()
                    c.sim.wait_paused(timeout=scaled(30.0))
                    c.sim.step(ms(20))
                    c.sim.wait_paused(timeout=scaled(30.0))
                    vals = c.values("Engine")
                    self.assertIsNotNone(vals)
                    assert vals is not None
                    self.assertAlmostEqual(vals.values["engine.throttle"], 10.0, places=3)

                    # Scenario #2: start inline ramp (without from:) while paused so we can deterministically
                    # test Control.write() lock (scenario-running) and duplicate run_scenario (scenario-busy).
                    start2 = run.run_scenario(yaml=ramp_yaml, wait=False, timeout=scaled(30.0))
                    self.assertEqual(start2["event"], "scenario_start")
                    self.assertEqual(start2["scenario_id"], 2)

                    with self.assertRaises(ControlError) as write_lock_ctx:
                        c.write({"Engine": {"engine.throttle": 90.0}})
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
                    seq = c.write({"Engine": {"engine.throttle": 35.0}})
                    c.wait(seq, timeout=scaled(30.0))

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
                    c2.sim.wait_paused(timeout=scaled(30.0))
                    c2.sim.step(ms(20))
                    c2.sim.wait_paused(timeout=scaled(30.0))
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
                    c.sim.wait_paused(timeout=scaled(30.0))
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
                    c_reuse.sim.wait_paused(timeout=scaled(30.0))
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
                c.sim.wait_paused(timeout=scaled(30.0))
                self.assertFalse(tl_launch.exists())  # staged open_timeline() does not create a premature 0-byte file
                with self.assertRaises(LaunchError):
                    launch.timeline()  # must raise LaunchError while run is still active
                c.write_and_apply({"Engine": {"engine.throttle": 45.0}}, step=ms(40))
                c.sim.resume()
            res_l = launch.wait(timeout=scaled(120.0))
            self.assertEqual(res_l["result"], "passed", res_l)
            tl_l = launch.timeline()
            self.assertIsInstance(tl_l, Timeline)
            self.assertGreaterEqual(tl_l.summary()["variables"]["total"], 2)

    def test_serve_reply_simtime_and_write_and_apply_boundaries(self) -> None:
        cfg = _config("serve_ergonomics_boundaries")

        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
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

            # 3. Live gRPC write_and_apply across t=0 pre-Step-0, t=0 post-Step-0, and paused t=P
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
                    t_hold = c.sim.wait_paused(timeout=scaled(30.0))
                    self.assertEqual((t_hold.now, t_hold.paused, t_hold.running), (ms(0), True, False))

                    # Boundary A: t=0 pre-Step-0 with default at="next" and until=ms(0) -> applies at Step 0.
                    op_pre0 = c.write_and_apply({"Engine": {"engine.throttle": 25.0}}, until=ms(0))
                    self.assertTrue(op_pre0.ok)
                    self.assertEqual(op_pre0.target("Engine").applied_at, ms(0))
                    self.assertFalse(op_pre0.target("Engine").late)

                    t_post0 = c.sim.time()
                    self.assertEqual((t_post0.now, t_post0.paused, t_post0.running), (ms(0), True, True))

                    # Boundary B: t=0 post-Step-0:
                    # - until=ms(0) rejects before Write (would not advance past Step 0; time stays at 0 ms).
                    with self.assertRaises(ValueError):
                        c.write_and_apply({"Engine": {"engine.throttle": 30.0}}, until=ms(0))
                    self.assertEqual(c.sim.time().now, ms(0))
                    # - Omitting at (default "next") with step=ms(10) succeeds without ns(1) offset.
                    op_post0 = c.write_and_apply({"Engine": {"engine.throttle": 40.0}}, step=ms(10))
                    self.assertTrue(op_post0.ok)
                    self.assertEqual(op_post0.target("Engine").applied_at, ms(10))
                    self.assertFalse(op_post0.target("Engine").late)
                    self.assertEqual(c.sim.time().now, ms(10))

                    # Boundary C: paused t=P (P = 10 ms):
                    # - at=None with until=ms(30) applies at next step (20 ms) and pauses at 30 ms.
                    op_p = c.write_and_apply({"Engine": {"engine.throttle": 55.0}}, at=None, until=ms(30))
                    self.assertTrue(op_p.ok)
                    self.assertEqual(op_p.target("Engine").applied_at, ms(20))
                    self.assertFalse(op_p.target("Engine").late)
                    self.assertEqual(c.sim.time().now, ms(30))

                    # - Explicit SimTime at=ms(40) with until=ms(40) applies at exact 40 ms.
                    op_exact = c.write_and_apply({"Engine": {"engine.throttle": 65.0}}, at=ms(40), until=ms(40))
                    self.assertTrue(op_exact.ok)
                    self.assertEqual(op_exact.target("Engine").applied_at, ms(40))
                    self.assertEqual(c.sim.time().now, ms(40))

                    # - until=ms(40) at paused t=40 ms rejects before Write (time stays at 40 ms).
                    with self.assertRaises(ValueError):
                        c.write_and_apply({"Engine": {"engine.throttle": 70.0}}, until=ms(40))
                    self.assertEqual(c.sim.time().now, ms(40))

                    # - Strict timestamp at=ms(40) at paused t=40 ms still raises WriteError("late").
                    with self.assertRaises(WriteError) as late_p:
                        c.write_and_apply({"Engine": {"engine.throttle": 70.0}}, at=ms(40), step=ms(10))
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
                    c2.sim.wait_paused(timeout=scaled(30.0))
                    c2.sim.run_until_and_wait(ms(0), timeout=scaled(30.0))
                    self.assertEqual((c2.sim.time().now, c2.sim.time().running), (ms(0), True))
                    with self.assertRaises(WriteError) as late_post0:
                        c2.write_and_apply({"Engine": {"engine.throttle": 30.0}}, at=ms(0), step=ms(10))
                    self.assertEqual(late_post0.exception.reason, "late")
                    c2.sim.resume()
                self.assertEqual(run_late0.wait(timeout=scaled(120.0))["result"], "passed")

        # 4. Launch accepts SimTime stop_at=s(0.1) and write_and_apply at t=0 pre-Step-0 with step=ms(10).
        with Launch(LAUNCH, cfg, start_paused=True, stop_at=s(0.1)) as launch:
            with launch.control(timeout=scaled(10.0)) as c:
                c.sim.wait_paused(timeout=scaled(30.0))
                op = c.write_and_apply({"Engine": {"engine.throttle": 35.0}}, step=ms(10))
                self.assertTrue(op.ok)
                self.assertEqual(op.target("Engine").applied_at, ms(0))
                c.sim.resume()
            res_l = launch.wait(timeout=scaled(120.0))
            self.assertEqual(res_l["result"], "passed", res_l)
            self.assertEqual(res_l["stop_at_ms"], 100)
            self.assertEqual(res_l["timing"]["sim_ms"], 100)


if __name__ == "__main__":
    unittest.main()
