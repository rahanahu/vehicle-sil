# SPDX-License-Identifier: MIT
"""Permanent real-process C2 integration tests against built vehicle_sil_launch and real ECUs.

Covers every real-process row of the C2 integration contract using real built binaries
(`vehicle_sil_launch`, `vehicle_sil_launch_test_ecu`, and `examples/ecu_main` ECUs) with
independent pre-declared oracles:

  1. 100-case real Launcher + real ECU continuous suite (`examples/launch_control/continuous_cases.py`):
     all-PASS + missing-required-series counterexample, 5-FAIL continue mode, `--fail-fast`
     (0 launches of case #21), and single `--case` rerun into a fresh `--out` preserving originals.
  2. Real `examples/launch_control/rerun_and_compare.py` from real `vehicle_sil_launch test --json`
     with a leading-dash relative config filename (`-sim-c2.yaml` -> `./-sim-c2.yaml`) + R05 checks.
  3. Real Timeline attribution R1 & R2 with real `vehicle_sil_launch` + real `.canlog` sidecar
     (reuse, pre-output failure, overwrite, JSON-only / CAN-only / both swaps, lazy CAN read,
     public dict mutation resistance, and the exact-identical-bytes limit).
  4. Real B4 compound operation AB1 (10 ms period, 405 setter rows: X 102, Y 301, switch 1,
     complete 1, join 3000 ms, follow-up 3100 ms) in static, dynamic file, and dynamic inline
     modes verified against the independent `run_test_ecu` setter log, plus variant absent-skip
     vs intentional `only:` exclusion.
  5. Real A5 & A6 integration on A6-merged `main` (`start_paused` initial hold vs executed step 0,
     Step-0 `write(until=ms(0))`, normal `write`, `sample`, `step_until`, `wait_until`) plus
     end-to-end execution of `examples/launch_control/parallel_and_control.py`.
  6. Real dynamic scenario failure modes (pre-start refusal with 0 writes, post-send unknown
     timeout while paused, executed FAIL -> exclusion release -> manual A5 gRPC `write` + `sample`
     -> follow-up PASS in the same Run -> overall Run remains `failed`, followed by fresh Run
     isolation).

Environment (supplied by CTest in tests/control_server/CMakeLists.txt):
  VEHICLE_SIL_LAUNCH_EXE, VEHICLE_SIL_EXAMPLE_DIR, VEHICLE_SIL_RUN_TEST_ECU,
  VEHICLE_SIL_LAUNCH_SCRATCH, VEHICLE_SIL_REPOSITORY, PYTHONPATH, VEHICLE_SIL_CONTROL_STUBS,
  and optionally VEHICLE_SIL_CAN_LOG_LIB and VEHICLE_SIL_TEST_TIMEOUT_SCALE_DEFAULT.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import pathlib
import shutil
import subprocess
import sys
import unittest
from typing import Any

import grpc

from vehicle_sil_control import (
    ControlError,
    Launch,
    LaunchError,
    Sample,
    Serve,
    ServeError,
    Timeline,
    TimelineError,
    ms,
    s,
)

_COMMON_DIR = str(pathlib.Path(__file__).resolve().parents[1] / "common")
if _COMMON_DIR not in sys.path:
    sys.path.insert(0, _COMMON_DIR)
from timeout_scale import scaled, timeout_scale  # noqa: E402

EXE = ".exe" if os.name == "nt" else ""
LAUNCH: str = ""
EXAMPLE: pathlib.Path = pathlib.Path()
TEST_ECU: pathlib.Path = pathlib.Path()
SCRATCH: pathlib.Path = pathlib.Path()
REPO_ROOT: pathlib.Path = pathlib.Path()
EXAMPLES_DIR: pathlib.Path = pathlib.Path()


def setUpModule() -> None:
    # Read environment lazily here (never on import, because verify-python.py imports test modules).
    global LAUNCH, EXAMPLE, TEST_ECU, SCRATCH, REPO_ROOT, EXAMPLES_DIR
    try:
        timeout_scale()
    except ValueError as exc:
        raise SystemExit(str(exc)) from None
    LAUNCH = str(pathlib.Path(os.environ["VEHICLE_SIL_LAUNCH_EXE"]).resolve())
    EXAMPLE = pathlib.Path(os.environ["VEHICLE_SIL_EXAMPLE_DIR"]).resolve()
    TEST_ECU = pathlib.Path(os.environ["VEHICLE_SIL_RUN_TEST_ECU"]).resolve()
    SCRATCH = pathlib.Path(os.environ["VEHICLE_SIL_LAUNCH_SCRATCH"]).resolve()
    REPO_ROOT = pathlib.Path(
        os.environ.get("VEHICLE_SIL_REPOSITORY", str(pathlib.Path(__file__).resolve().parents[2]))
    ).resolve()
    EXAMPLES_DIR = REPO_ROOT / "examples" / "launch_control"
    SCRATCH.mkdir(parents=True, exist_ok=True)


def _fresh_dir(name: str) -> pathlib.Path:
    path = SCRATCH / name
    shutil.rmtree(path, ignore_errors=True)
    path.mkdir(parents=True, exist_ok=True)
    return path


def _offline_python_env() -> dict[str, str]:
    env = os.environ.copy()
    env["PYTHONPATH"] = str(REPO_ROOT / "python")
    env.pop("VEHICLE_SIL_CONTROL_STUBS", None)
    return env


def _control_python_env() -> dict[str, str]:
    env = os.environ.copy()
    env["PYTHONPATH"] = str(REPO_ROOT / "python")
    return env


def _write_test_ecu_sim(
    work_dir: pathlib.Path,
    *,
    filename: str = "sim.yaml",
    participants: dict[str, tuple[str, int]],
    extra_yaml: str = "",
) -> pathlib.Path:
    ecu_exe = TEST_ECU.as_posix()
    lines = [
        "vehicle_sil_simulation: 3",
        "networks: []",
        "time_step_ms: 10",
        "participants:",
    ]
    for name, (behaviour, step_ms) in participants.items():
        (work_dir / f"{name}.behaviour").write_text(f"{behaviour}\n", encoding="utf-8")
        lines.append(f"  - name: {name}")
        lines.append(f"    command: ['{ecu_exe}']")
        lines.append(f"    step_ms: {step_ms}")
    text = "\n".join(lines) + "\n" + extra_yaml
    cfg = work_dir / filename
    cfg.write_text(text, encoding="utf-8")
    return cfg


def _write_ecu_main_sim(work_dir: pathlib.Path, name: str = "ecu_main_sim.yaml") -> pathlib.Path:
    engine = (EXAMPLE / "engine" / f"vehicle_sil_engine_ecu{EXE}").as_posix()
    dashboard = (EXAMPLE / "dashboard" / f"vehicle_sil_dashboard_ecu{EXE}").as_posix()
    cfg = work_dir / name
    cfg.write_text(
        "vehicle_sil_simulation: 3\n"
        "networks:\n"
        "  - name: J1939_CAN\n"
        "    kind: can\n"
        "participants:\n"
        f"  - name: Engine\n    command: ['{engine}']\n    step_ms: 10\n"
        f"  - name: Dashboard\n    command: ['{dashboard}']\n    step_ms: 5\n",
        encoding="utf-8",
    )
    return cfg


def _build_100_case_scenario(failing_indices: set[int]) -> tuple[list[str], str]:
    case_names = [f"case-{i:03d}" for i in range(1, 101)]
    lines = [
        "vehicle_sil_scenario: 2",
        "name: c2_100_cases",
        "params:",
        "  target_level: 25",
        "  expect_level: 25",
        "cases:",
    ]
    for i, name in enumerate(case_names, start=1):
        # Keep target_level in [20, 69] (avoiding 13, which run_test_ecu scenario-variables refuses).
        target = 20 + (i % 50)
        expect = 99 if i in failing_indices else target
        lines.append(f"  {name}: {{ params: {{ target_level: {target}, expect_level: {expect} }} }}")
    lines.extend([
        "steps:",
        "  - at_ms: 0",
        '    set: { Unit.level: "${target_level}" }',
        "  - after_ms: 10",
        '    expect: { Unit.level: "${expect_level}" }',
    ])
    return case_names, "\n".join(lines) + "\n"


# Exact AB1 compound-operation YAML (10 ms period):
# - Branch 1: Joystick.X 0..100 over 1000 ms (101 writes), Joystick.Y 0..80 over 3000 ms (301 writes)
# - Branch 2: Body.switch at 500 ms (1 write), Joystick.X reset to 0 at 1500 ms (1 write)
# - Join at 3000 ms, follow-up Body.complete at 3100 ms (1 write) -> total 405 setter rows.
AB1_YAML = """\
vehicle_sil_scenario: 2
name: boom and arm
steps:
  - parallel:
      branches:
        - steps:
            - ramp:
                Joystick.X: { from: 0, to: 100, over_ms: 1000 }
                Joystick.Y: { from: 0, to: 80, over_ms: 3000 }
        - steps:
            - after_ms: 500
              set: { Body.switch: true }
            - after_ms: 1000
              set: { Joystick.X: 0 }
  - after_ms: 100
    set: { Body.complete: true }
"""


def _expected_ab1_oracle() -> dict[str, list[tuple[int, float]]]:
    """Independent pre-declared arithmetic oracle for AB1 (405 setter rows)."""
    exp_x = [(t, t / 10.0) for t in range(0, 1001, 10)] + [(1500, 0.0)]
    exp_y = [(t, t * 80.0 / 3000.0) for t in range(0, 3001, 10)]
    return {
        "Joystick.X": exp_x,
        "Joystick.Y": exp_y,
        "Body.switch": [(500, 1.0)],
        "Body.complete": [(3100, 1.0)],
    }


def _read_write_logs(work_dir: pathlib.Path, ecus: tuple[str, ...]) -> list[tuple[int, str, float]]:
    rows: list[tuple[int, str, float]] = []
    for name in ecus:
        log_path = work_dir / f"{name}.writes.csv"
        if not log_path.is_file():
            continue
        for raw_line in log_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line:
                continue
            ns_s, var_s, val_s = line.split(",", 2)
            rows.append((int(ns_s), f"{name}.{var_s}", float(val_s)))
    return rows


class C2RealProcessIntegrationTest(unittest.TestCase):
    def _assert_ab1_writes(
        self,
        rows: list[tuple[int, str, float]],
        *,
        origin_ms: int,
        what: str,
    ) -> None:
        oracle = _expected_ab1_oracle()
        got: dict[str, list[tuple[int, float]]] = {}
        for ts_ns, var, value in rows:
            self.assertEqual(ts_ns % 1_000_000, 0, f"{what}: non-ms timestamp {ts_ns}")
            ts_ms = ts_ns // 1_000_000
            if origin_ms <= ts_ms <= origin_ms + 3100:
                got.setdefault(var, []).append((ts_ms - origin_ms, value))

        self.assertEqual(set(got.keys()), set(oracle.keys()), f"{what}: variable keys mismatch")
        total = sum(len(v) for v in got.values())
        self.assertEqual(total, 405, f"{what}: expected 405 writes, got {total}")
        for var, expected_list in oracle.items():
            actual_list = got[var]
            self.assertEqual(
                len(actual_list),
                len(expected_list),
                f"{what}: {var} count mismatch: got {len(actual_list)} want {len(expected_list)}",
            )
            for idx, ((act_t, act_v), (exp_t, exp_v)) in enumerate(zip(actual_list, expected_list)):
                self.assertEqual(act_t, exp_t, f"{what}: {var}[{idx}] time mismatch")
                self.assertTrue(
                    math.isclose(act_v, exp_v, rel_tol=0.0, abs_tol=1e-6),
                    f"{what}: {var}[{idx}] at {act_t} ms got {act_v!r} want {exp_v!r}",
                )

    def test_01_continuous_cases_100_all_pass_and_missing_series_counterexample(self) -> None:
        work = _fresh_dir("c2_100_all_pass")
        cfg = _write_test_ecu_sim(work, participants={"Unit": ("scenario-variables", 10)})
        cases, scn_yaml = _build_100_case_scenario(failing_indices=set())
        scn = work / "cases_all_pass.yaml"
        scn.write_text(scn_yaml, encoding="utf-8")
        cases_file = work / "cases.json"
        cases_file.write_text(json.dumps(cases), encoding="utf-8")

        out_pass = work / "out_100_pass"
        script = EXAMPLES_DIR / "continuous_cases.py"
        proc = subprocess.run(
            [
                sys.executable,
                "-S",
                str(script),
                "--launch",
                LAUNCH,
                str(cfg),
                "--scenario",
                str(scn),
                "--cases-file",
                str(cases_file),
                "--speed",
                "max",
                "--record",
                "Unit.level",
                "--record",
                "Unit.ticks",
                "--require-var",
                "Unit.level",
                "--require-var",
                "Unit.ticks",
                "--check-at-ms",
                "10",
                "--expect",
                "Unit.level>=20",
                "--cwd",
                str(work),
                "--run-timeout",
                f"{scaled(60.0):.1f}",
                "--out",
                str(out_pass),
            ],
            capture_output=True,
            text=True,
            env=_offline_python_env(),
            timeout=scaled(240.0),
            check=False,
        )
        self.assertEqual(proc.returncode, 0, f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
        summary = json.loads((out_pass / "results.json").read_text(encoding="utf-8"))
        self.assertTrue(summary["overall"], summary)
        self.assertEqual(summary["planned"], 100)
        self.assertEqual(summary["executed"], 100)
        self.assertEqual(summary["unstarted"], 0)
        self.assertEqual(summary["counts"], {"PASS": 100, "FAIL": 0, "ERROR": 0, "INCONCLUSIVE": 0})
        self.assertEqual(summary["launcher_returncode"], 0)
        run_ids = [row["run"] for row in summary["cases"]]
        self.assertEqual(len(set(run_ids)), 100, "each case must have a distinct Run ID")
        self.assertTrue(all(row["status"] == "PASS" and row["reap_confirmed"] is True for row in summary["cases"]))

        # Counterexample: required series `Unit.ticks` is NOT recorded (omitted from --record and scenario)
        # -> continuous_cases.py must reject PASS and exit non-zero with INCONCLUSIVE.
        out_missing = work / "out_missing_series"
        proc_miss = subprocess.run(
            [
                sys.executable,
                "-S",
                str(script),
                "--launch",
                LAUNCH,
                str(cfg),
                "--scenario",
                str(scn),
                "--case",
                "case-001",
                "--case",
                "case-002",
                "--speed",
                "max",
                "--record",
                "Unit.level",
                "--require-var",
                "Unit.level",
                "--require-var",
                "Unit.ticks",
                "--check-at-ms",
                "10",
                "--cwd",
                str(work),
                "--run-timeout",
                f"{scaled(60.0):.1f}",
                "--out",
                str(out_missing),
            ],
            capture_output=True,
            text=True,
            env=_offline_python_env(),
            timeout=scaled(120.0),
            check=False,
        )
        self.assertNotEqual(proc_miss.returncode, 0, f"missing required series must fail:\n{proc_miss.stdout}")
        miss_summary = json.loads((out_missing / "results.json").read_text(encoding="utf-8"))
        self.assertFalse(miss_summary["overall"])
        self.assertEqual(miss_summary["counts"], {"PASS": 0, "FAIL": 0, "ERROR": 0, "INCONCLUSIVE": 2})
        self.assertTrue(
            any("missing_sampled_series: Unit.ticks" in issue for issue in miss_summary["cases"][0]["observations"]["missing_issues"]),
            miss_summary["cases"][0],
        )

    def test_02_continuous_cases_100_five_failures_continue_fail_fast_and_single_rerun(self) -> None:
        work = _fresh_dir("c2_100_five_fail")
        cfg = _write_test_ecu_sim(work, participants={"Unit": ("scenario-variables", 10)})
        failing_indices = {20, 40, 60, 80, 100}
        expected_failed = ["case-020", "case-040", "case-060", "case-080", "case-100"]
        cases, scn_yaml = _build_100_case_scenario(failing_indices=failing_indices)
        scn = work / "cases_five_fail.yaml"
        scn.write_text(scn_yaml, encoding="utf-8")
        cases_file = work / "cases.json"
        cases_file.write_text(json.dumps(cases), encoding="utf-8")
        script = EXAMPLES_DIR / "continuous_cases.py"

        # (a) Continue mode: 95 PASS, 5 FAIL, 0 unstarted, non-zero exit.
        out_cont = work / "out_continue"
        proc_cont = subprocess.run(
            [
                sys.executable,
                "-S",
                str(script),
                "--launch",
                LAUNCH,
                str(cfg),
                "--scenario",
                str(scn),
                "--cases-file",
                str(cases_file),
                "--speed",
                "max",
                "--record",
                "Unit.level",
                "--cwd",
                str(work),
                "--run-timeout",
                f"{scaled(60.0):.1f}",
                "--out",
                str(out_cont),
            ],
            capture_output=True,
            text=True,
            env=_offline_python_env(),
            timeout=scaled(240.0),
            check=False,
        )
        self.assertEqual(proc_cont.returncode, 1, f"stdout:\n{proc_cont.stdout}\nstderr:\n{proc_cont.stderr}")
        cont_results_path = out_cont / "results.json"
        orig_results_bytes = cont_results_path.read_bytes()
        cont = json.loads(orig_results_bytes.decode("utf-8"))
        self.assertFalse(cont["overall"])
        self.assertEqual(cont["planned"], 100)
        self.assertEqual(cont["executed"], 100)
        self.assertEqual(cont["unstarted"], 0)
        self.assertEqual(cont["counts"], {"PASS": 95, "FAIL": 5, "ERROR": 0, "INCONCLUSIVE": 0})
        actual_failed = [row["case"] for row in cont["cases"] if row["status"] == "FAIL"]
        self.assertEqual(actual_failed, expected_failed)

        orig_case20_row = cont["cases"][19]
        self.assertEqual(orig_case20_row["case"], "case-020")
        orig_case20_tl_path = pathlib.Path(orig_case20_row["timeline"])
        orig_case20_tl_bytes = orig_case20_tl_path.read_bytes()

        # (b) --fail-fast on the exact same 100-case input: 19 PASS, 1 FAIL, 80 unstarted, 0 launches of case-021.
        out_ff = work / "out_fail_fast"
        proc_ff = subprocess.run(
            [
                sys.executable,
                "-S",
                str(script),
                "--launch",
                LAUNCH,
                str(cfg),
                "--scenario",
                str(scn),
                "--cases-file",
                str(cases_file),
                "--fail-fast",
                "--speed",
                "max",
                "--record",
                "Unit.level",
                "--cwd",
                str(work),
                "--run-timeout",
                f"{scaled(60.0):.1f}",
                "--out",
                str(out_ff),
            ],
            capture_output=True,
            text=True,
            env=_offline_python_env(),
            timeout=scaled(180.0),
            check=False,
        )
        self.assertEqual(proc_ff.returncode, 1, f"stdout:\n{proc_ff.stdout}\nstderr:\n{proc_ff.stderr}")
        ff = json.loads((out_ff / "results.json").read_text(encoding="utf-8"))
        self.assertFalse(ff["overall"])
        self.assertEqual(ff["planned"], 100)
        self.assertEqual(ff["executed"], 20)
        self.assertEqual(ff["unstarted"], 80)
        self.assertEqual(ff["counts"], {"PASS": 19, "FAIL": 1, "ERROR": 0, "INCONCLUSIVE": 0})
        self.assertEqual([row["case"] for row in ff["cases"]], [f"case-{i:03d}" for i in range(1, 21)])
        self.assertFalse((out_ff / "case-021.timeline.json").exists(), "case-021 must never be launched")
        self.assertEqual(len(list(out_ff.glob("*.timeline.json"))), 20)

        # (c) Single rerun of #20 via --case into a fresh output dir: planned=1, distinct Run ID,
        # original results.json and case-020 recording preserved untouched.
        out_replay = work / "out_replay_case_020"
        proc_replay = subprocess.run(
            [
                sys.executable,
                "-S",
                str(script),
                "--launch",
                LAUNCH,
                str(cfg),
                "--scenario",
                str(scn),
                "--case",
                "case-020",
                "--speed",
                "max",
                "--record",
                "Unit.level",
                "--cwd",
                str(work),
                "--run-timeout",
                f"{scaled(60.0):.1f}",
                "--out",
                str(out_replay),
            ],
            capture_output=True,
            text=True,
            env=_offline_python_env(),
            timeout=scaled(120.0),
            check=False,
        )
        self.assertEqual(proc_replay.returncode, 1, f"stdout:\n{proc_replay.stdout}\nstderr:\n{proc_replay.stderr}")
        replay = json.loads((out_replay / "results.json").read_text(encoding="utf-8"))
        self.assertEqual(replay["planned"], 1)
        self.assertEqual(replay["executed"], 1)
        self.assertEqual(replay["unstarted"], 0)
        self.assertEqual(replay["counts"], {"PASS": 0, "FAIL": 1, "ERROR": 0, "INCONCLUSIVE": 0})
        self.assertEqual(replay["cases"][0]["case"], "case-020")
        self.assertNotEqual(replay["cases"][0]["run"], orig_case20_row["run"])
        self.assertEqual(cont_results_path.read_bytes(), orig_results_bytes)
        self.assertEqual(orig_case20_tl_path.read_bytes(), orig_case20_tl_bytes)

    def test_03_rerun_and_compare_real_test_json_leading_dash_and_r05(self) -> None:
        work = _fresh_dir("c2_rerun_compare_dash")
        # Leading-dash relative simulation config filename (tests commit 4dacc4a8 end-to-end).
        _write_test_ecu_sim(work, filename="-sim-c2.yaml", participants={"Unit": ("scenario-variables", 10)})
        scn_dir = work / "scenarios"
        scn_dir.mkdir(parents=True, exist_ok=True)
        (scn_dir / "a_pass.yaml").write_text(
            "vehicle_sil_scenario: 2\n"
            "name: a_pass\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Unit.level: 40 }\n"
            "  - after_ms: 20\n"
            "    expect: { Unit.level: 40 }\n",
            encoding="utf-8",
        )
        (scn_dir / "b_fail.yaml").write_text(
            "vehicle_sil_scenario: 2\n"
            "name: b_fail\n"
            "cases:\n"
            "  target_fail: { params: { lvl: 40, exp: 99 } }\n"
            "  other_pass: { params: { lvl: 40, exp: 40 } }\n"
            "steps:\n"
            "  - at_ms: 0\n"
            '    set: { Unit.level: "${lvl}" }\n'
            "  - after_ms: 20\n"
            '    expect: { Unit.level: "${exp}" }\n',
            encoding="utf-8",
        )

        # 1. Run REAL `vehicle_sil_launch test --json -- -sim-c2.yaml scenarios`.
        test_proc = subprocess.run(
            [LAUNCH, "test", "--json", "--", "-sim-c2.yaml", "scenarios"],
            cwd=str(work),
            capture_output=True,
            text=True,
            timeout=scaled(120.0),
            check=False,
        )
        self.assertEqual(test_proc.returncode, 1, f"expected 1 failed case:\n{test_proc.stdout}\n{test_proc.stderr}")
        report_path = work / "report.json"
        report_path.write_text(test_proc.stdout, encoding="utf-8")
        report_bytes = report_path.read_bytes()
        report = json.loads(test_proc.stdout)

        failed_entries = [r for r in report["runs"] if r.get("result") == "failed"]
        self.assertEqual(len(failed_entries), 1, report["runs"])
        failed_entry = failed_entries[0]
        self.assertEqual(failed_entry["case"], "target_fail")
        self.assertEqual(failed_entry["rerun_args"][:2], ["run", "./-sim-c2.yaml"])
        self.assertNotIn("--", failed_entry["rerun_args"])

        # Record baseline original timeline for b_fail/target_fail (for --compare-original).
        orig_tl = work / "orig_fail.timeline.json"
        base_run = subprocess.run(
            [
                LAUNCH,
                "run",
                "./-sim-c2.yaml",
                "--speed",
                "max",
                "--scenario",
                "scenarios/b_fail.yaml",
                "--case",
                "target_fail",
                "--record",
                "Unit.level",
                "--record",
                "Unit.ticks",
                "--timeline",
                str(orig_tl),
                "--json",
            ],
            cwd=str(work),
            capture_output=True,
            text=True,
            timeout=scaled(120.0),
            check=False,
        )
        self.assertEqual(base_run.returncode, 1, base_run.stdout + base_run.stderr)
        self.assertTrue(orig_tl.is_file())

        # 2. Run REAL `examples/launch_control/rerun_and_compare.py` under `python -S` to rerun
        #    `target_fail` into a fresh directory and compare against `orig_tl` with R05 checks.
        script = EXAMPLES_DIR / "rerun_and_compare.py"
        replay_dir = work / "replay_target_fail"
        proc_repro = subprocess.run(
            [
                sys.executable,
                "-S",
                str(script),
                "--launch",
                LAUNCH,
                "--report",
                str(report_path),
                "--cwd",
                str(work),
                "--case",
                "target_fail",
                "--record",
                "Unit.level",
                "--record",
                "Unit.ticks",
                "--out",
                str(replay_dir),
                "--compare-original",
                str(orig_tl),
                "--original-result",
                "failed",
                "--require-var",
                "Unit.level",
                "--require-var",
                "Unit.ticks",
                "--signature-var",
                "Unit.level",
                "--check-at-ms",
                "20",
                "--json",
            ],
            capture_output=True,
            text=True,
            env=_offline_python_env(),
            timeout=scaled(120.0),
            check=False,
        )
        self.assertEqual(proc_repro.returncode, 1, f"stdout:\n{proc_repro.stdout}\nstderr:\n{proc_repro.stderr}")
        repro = json.loads(proc_repro.stdout)
        self.assertEqual(repro["verdict"], "REPRODUCED_SIGNATURE_FAIL")
        self.assertFalse(repro["ok"])
        self.assertTrue(repro["rerun"]["timeline_exists"])
        self.assertFalse(repro["rerun"]["timeline_write_error"])
        self.assertEqual(repro["rerun"]["run_result"], "failed")
        self.assertTrue(repro["comparison"]["signature_comparison"]["matched"])
        self.assertEqual(report_path.read_bytes(), report_bytes, "original report must stay untouched")

        # 3. Record a real fixed PASS timeline (other_pass) and compare -> PASS (exit 0).
        fixed_tl = work / "fixed_pass.timeline.json"
        fixed_run = subprocess.run(
            [
                LAUNCH,
                "run",
                "./-sim-c2.yaml",
                "--speed",
                "max",
                "--scenario",
                "scenarios/b_fail.yaml",
                "--case",
                "other_pass",
                "--record",
                "Unit.level",
                "--record",
                "Unit.ticks",
                "--timeline",
                str(fixed_tl),
                "--json",
            ],
            cwd=str(work),
            capture_output=True,
            text=True,
            timeout=scaled(120.0),
            check=False,
        )
        self.assertEqual(fixed_run.returncode, 0, fixed_run.stdout + fixed_run.stderr)

        proc_pass = subprocess.run(
            [
                sys.executable,
                "-S",
                str(script),
                "--compare-original",
                str(orig_tl),
                "--compare-rerun",
                str(fixed_tl),
                "--original-result",
                "failed",
                "--rerun-result",
                "passed",
                "--require-var",
                "Unit.level",
                "--require-var",
                "Unit.ticks",
                "--check-at-ms",
                "20",
                "--expect",
                "Unit.level==40",
                "--json",
            ],
            capture_output=True,
            text=True,
            env=_offline_python_env(),
            timeout=scaled(60.0),
            check=False,
        )
        self.assertEqual(proc_pass.returncode, 0, f"stdout:\n{proc_pass.stdout}\nstderr:\n{proc_pass.stderr}")
        self.assertEqual(json.loads(proc_pass.stdout)["verdict"], "PASS")

        # 4. R05 counterexample: missing required variable -> INCONCLUSIVE (exit 1).
        proc_inconc = subprocess.run(
            [
                sys.executable,
                "-S",
                str(script),
                "--compare-original",
                str(orig_tl),
                "--compare-rerun",
                str(fixed_tl),
                "--original-result",
                "failed",
                "--rerun-result",
                "passed",
                "--require-var",
                "Unit.level",
                "--require-var",
                "Unit.missing_sensor",
                "--check-at-ms",
                "20",
                "--json",
            ],
            capture_output=True,
            text=True,
            env=_offline_python_env(),
            timeout=scaled(60.0),
            check=False,
        )
        self.assertEqual(proc_inconc.returncode, 1)
        self.assertEqual(json.loads(proc_inconc.stdout)["verdict"], "INCONCLUSIVE")

        # 5. Different signature failure: record a failing run with a different Unit.level (60 vs 40).
        diff_scn = work / "diff_fail.yaml"
        diff_scn.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: diff_fail\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Unit.level: 60 }\n"
            "  - after_ms: 20\n"
            "    expect: { Unit.level: 99 }\n",
            encoding="utf-8",
        )
        diff_tl = work / "diff_fail.timeline.json"
        diff_run = subprocess.run(
            [
                LAUNCH,
                "run",
                "./-sim-c2.yaml",
                "--speed",
                "max",
                "--scenario",
                str(diff_scn),
                "--record",
                "Unit.level",
                "--record",
                "Unit.ticks",
                "--timeline",
                str(diff_tl),
                "--json",
            ],
            cwd=str(work),
            capture_output=True,
            text=True,
            timeout=scaled(120.0),
            check=False,
        )
        self.assertEqual(diff_run.returncode, 1, diff_run.stdout + diff_run.stderr)

        proc_diff = subprocess.run(
            [
                sys.executable,
                "-S",
                str(script),
                "--compare-original",
                str(orig_tl),
                "--compare-rerun",
                str(diff_tl),
                "--original-result",
                "failed",
                "--rerun-result",
                "failed",
                "--require-var",
                "Unit.level",
                "--signature-var",
                "Unit.level",
                "--check-at-ms",
                "20",
                "--json",
            ],
            capture_output=True,
            text=True,
            env=_offline_python_env(),
            timeout=scaled(60.0),
            check=False,
        )
        self.assertEqual(proc_diff.returncode, 1)
        diff_payload = json.loads(proc_diff.stdout)
        self.assertEqual(diff_payload["verdict"], "DIFFERENT_SIGNATURE_FAIL")
        self.assertFalse(diff_payload["comparison"]["signature_comparison"]["matched"])

    def test_04_timeline_attribution_r1_r2_real_launcher_and_canlog(self) -> None:
        work = _fresh_dir("c2_r1_r2_canlog")
        cfg = _write_ecu_main_sim(work)
        scn_a = work / "r2_a.yaml"
        scn_b = work / "r2_b.yaml"
        scn_bad = work / "r1_bad.yaml"

        # Same length names & 2-digit throttle (10 vs 50) over 220 ms -> identical JSON byte size
        # with deterministically distinct JSON sha256 and distinct J1939 .canlog sidecar frames.
        scn_a.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: c2-attr-AAAA\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: 10 }\n"
            "  - after_ms: 220\n"
            "    expect: { Engine.engine.throttle: 10 }\n",
            encoding="utf-8",
        )
        scn_b.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: c2-attr-BBBB\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Engine.engine.throttle: 50 }\n"
            "  - after_ms: 220\n"
            "    expect: { Engine.engine.throttle: 50 }\n",
            encoding="utf-8",
        )
        scn_bad.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: c2-attr-BAD\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { MissingEcu.missing_var: 1 }\n",
            encoding="utf-8",
        )

        shared_tl = work / "shared.timeline.json"
        shared_can = work / "shared.timeline.canlog"

        with Serve(LAUNCH, cfg, control=True, startup_timeout=scaled(30.0)) as runner:
            # 1. Run A writes JSON + real .canlog sidecar.
            with runner.start(
                scenario=scn_a.as_posix(),
                record_can=True,
                timeline=shared_tl,
                timeout=scaled(60.0),
            ) as run_a:
                res_a = run_a.wait(timeout=scaled(120.0))
                self.assertEqual(res_a["result"], "passed", res_a)
                json_a = shared_tl.read_bytes()
                can_a = shared_can.read_bytes()
                self.assertEqual(res_a["timeline_content"]["bytes"], len(json_a))
                self.assertEqual(res_a["timeline_content"]["sha256"], hashlib.sha256(json_a).hexdigest())
                self.assertGreater(len(can_a), 0)

            # Open Run A's handle lazily (do NOT touch CAN yet).
            tl_a_lazy = run_a.timeline()
            try:
                self.assertEqual(tl_a_lazy.value_at("Engine.engine.throttle", 220.0), 10.0)
                self.assertIsNotNone(tl_a_lazy.can_log)

                # 2. Next Run fails before writing output (check_failed) at the SAME path:
                #    must NOT return Run A's timeline, and files stay untouched.
                with runner.start(
                    scenario=scn_bad.as_posix(),
                    record_can=True,
                    timeline=shared_tl,
                    timeout=scaled(60.0),
                ) as run_bad:
                    res_bad = run_bad.wait(timeout=scaled(120.0))
                    self.assertEqual(res_bad["result"], "check_failed", res_bad)
                    with self.assertRaises(ServeError) as bad_ctx:
                        run_bad.timeline()
                    self.assertEqual(bad_ctx.exception.reason, "no-timeline")
                self.assertEqual(shared_tl.read_bytes(), json_a)
                self.assertEqual(shared_can.read_bytes(), can_a)

                # 3. Normal overwrite by subsequent Run B (same JSON byte size, different sha256 + .canlog).
                with runner.start(
                    scenario=scn_b.as_posix(),
                    record_can=True,
                    timeline=shared_tl,
                    timeout=scaled(60.0),
                ) as run_b:
                    res_b = run_b.wait(timeout=scaled(120.0))
                    self.assertEqual(res_b["result"], "passed", res_b)
                    json_b = shared_tl.read_bytes()
                    can_b = shared_can.read_bytes()
                    self.assertEqual(len(json_b), len(json_a))
                    self.assertNotEqual(res_b["timeline_content"]["sha256"], res_a["timeline_content"]["sha256"])
                    self.assertNotEqual(can_b, can_a)

                # Prior handle rejects overwritten file.
                with self.assertRaises(ServeError) as over_ctx:
                    run_a.timeline()
                self.assertEqual(over_ctx.exception.reason, "record-replaced")

                # Run B reads its own JSON + real CAN frames.
                with run_b.timeline() as tl_b:
                    self.assertEqual(tl_b.value_at("Engine.engine.throttle", 220.0), 50.0)
                    frames_b = tl_b.can_frames()
                    self.assertGreater(len(frames_b["items"]), 0)
                    self.assertGreater(tl_b.can_summary()["retention"]["retained_frames"], 0)

                # 4. Lazy CAN read on tl_a_lazy (opened before Run B overwrote .canlog) actually
                #    executes and rejects Run B's swapped sidecar!
                self.assertEqual(tl_a_lazy.value_at("Engine.engine.throttle", 220.0), 10.0)
                with self.assertRaisesRegex(TimelineError, "mismatched CAN log sidecar"):
                    tl_a_lazy.can_frames()
            finally:
                tl_a_lazy.close()

            # 5. JSON-only swap (Run A's JSON + Run B's .canlog) -> run_b.timeline() rejects.
            shared_tl.write_bytes(json_a)
            shared_can.write_bytes(can_b)
            with self.assertRaises(ServeError) as jswap_ctx:
                run_b.timeline()
            self.assertEqual(jswap_ctx.exception.reason, "record-replaced")

            # 6. CAN-only swap (Run B's JSON + Run A's .canlog) -> JSON loads, lazy CAN read rejects.
            shared_tl.write_bytes(json_b)
            shared_can.write_bytes(can_a)
            with run_b.timeline() as tl_can_swapped:
                self.assertEqual(tl_can_swapped.value_at("Engine.engine.throttle", 220.0), 50.0)
                with self.assertRaisesRegex(TimelineError, "mismatched CAN log sidecar"):
                    tl_can_swapped.can_frames()

            # 7. Both swapped (Run A's JSON + Run A's .canlog) -> run_b.timeline() rejects.
            shared_tl.write_bytes(json_a)
            shared_can.write_bytes(can_a)
            with self.assertRaises(ServeError) as bswap_ctx:
                run_b.timeline()
            self.assertEqual(bswap_ctx.exception.reason, "record-replaced")

            # Restore Run B's bytes for mutation checks.
            shared_tl.write_bytes(json_b)
            shared_can.write_bytes(can_b)

            # 8. Mutating public `result` dicts does NOT forge attribution.
            res_bad.update({
                "result": "passed",
                "timeline": res_b["timeline"],
                "timeline_content": dict(res_b["timeline_content"]),
                "findings": [],
            })
            with self.assertRaises(ServeError) as forged_bad:
                run_bad.timeline()
            self.assertEqual(forged_bad.exception.reason, "no-timeline")

            res_a["timeline_content"]["sha256"] = res_b["timeline_content"]["sha256"]
            res_a["timeline_content"]["bytes"] = res_b["timeline_content"]["bytes"]
            res_a.update(res_b)
            with self.assertRaises(ServeError) as forged_a:
                run_a.timeline()
            self.assertEqual(forged_a.exception.reason, "record-replaced")

            # 9. Exact-identical-bytes limit: deterministic identical rerun (Run C == Run B bytes)
            #    shares identical content digest, so content-addressed attribution accepts both handles.
            with runner.start(
                scenario=scn_b.as_posix(),
                record_can=True,
                timeline=shared_tl,
                timeout=scaled(60.0),
            ) as run_c:
                res_c = run_c.wait(timeout=scaled(120.0))
                self.assertEqual(res_c["result"], "passed", res_c)
                self.assertEqual(res_c["timeline_content"], res_b["timeline_content"])
                with run_c.timeline() as tl_c, run_b.timeline() as tl_b_same:
                    self.assertEqual(tl_c.value_at("Engine.engine.throttle", 220.0), 50.0)
                    self.assertEqual(tl_b_same.value_at("Engine.engine.throttle", 220.0), 50.0)
                    self.assertGreater(len(tl_c.can_frames()["items"]), 0)

    def test_05_b4_ab1_405_writes_static_dynamic_and_variant_skip_vs_only(self) -> None:
        # 1. Static AB1 (405 setter rows).
        work_static = _fresh_dir("c2_b4_ab1_static")
        _write_test_ecu_sim(
            work_static,
            participants={
                "Joystick": ("parallel-variables log-writes step-ms 10", 10),
                "Body": ("parallel-variables log-writes step-ms 10", 10),
            },
        )
        ab1_file = work_static / "ab1.yaml"
        ab1_file.write_text(AB1_YAML, encoding="utf-8")

        static_proc = subprocess.run(
            [LAUNCH, "run", "sim.yaml", "--scenario", "ab1.yaml", "--speed", "max", "--json"],
            cwd=str(work_static),
            capture_output=True,
            text=True,
            timeout=scaled(120.0),
            check=False,
        )
        self.assertEqual(static_proc.returncode, 0, static_proc.stdout + static_proc.stderr)
        static_res = json.loads(static_proc.stdout)
        self.assertEqual(static_res["result"], "passed")
        self.assertEqual(static_res["scenario"]["status"], "passed")
        pg_static = static_res["scenario"]["parallel_groups"][0]
        self.assertEqual(pg_static["origin_ms"], 0)
        self.assertEqual(pg_static["join_ms"], 3000)

        static_rows = _read_write_logs(work_static, ("Joystick", "Body"))
        self._assert_ab1_writes(static_rows, origin_ms=0, what="AB1 static")

        # 2 & 3. Dynamic file + dynamic inline AB1 via Serve (verifying start_ms phase + 405 rows each).
        work_dyn = _fresh_dir("c2_b4_ab1_dynamic")
        cfg_dyn = _write_test_ecu_sim(
            work_dyn,
            participants={
                "Joystick": ("parallel-variables log-writes step-ms 10", 10),
                "Body": ("parallel-variables log-writes step-ms 10", 10),
            },
        )
        dyn_file = work_dyn / "ab1.yaml"
        dyn_file.write_text(AB1_YAML, encoding="utf-8")

        with Serve(LAUNCH, cfg_dyn, cwd=work_dyn, startup_timeout=scaled(30.0)) as runner:
            with runner.start(allow_scenarios=True, speed="max", timeout=scaled(60.0)) as run:
                run.wait_for_event("phase", phase="running", timeout=scaled(30.0))

                # Dynamic file AB1.
                ev_file = run.run_scenario(scenario=dyn_file, wait=True, timeout=scaled(120.0))
                scn_file = ev_file["scenario"]
                self.assertEqual(scn_file["status"], "passed", ev_file)
                origin_file = scn_file["start_ms"]
                self.assertEqual(origin_file % 10, 0, f"dynamic file start_ms {origin_file} not on 10 ms grid")
                self.assertEqual(scn_file["parallel_groups"][0]["origin_ms"], origin_file)
                self.assertEqual(scn_file["parallel_groups"][0]["join_ms"], origin_file + 3000)

                # Dynamic inline AB1.
                ev_inline = run.run_scenario(yaml=AB1_YAML, wait=True, timeout=scaled(120.0))
                scn_inline = ev_inline["scenario"]
                self.assertEqual(scn_inline["status"], "passed", ev_inline)
                self.assertEqual(scn_inline["file"], "<inline>")
                origin_inline = scn_inline["start_ms"]
                self.assertEqual(origin_inline % 10, 0, f"dynamic inline start_ms {origin_inline} not on 10 ms grid")
                self.assertGreater(origin_inline, origin_file + 3100)
                self.assertEqual(scn_inline["parallel_groups"][0]["origin_ms"], origin_inline)
                self.assertEqual(scn_inline["parallel_groups"][0]["join_ms"], origin_inline + 3000)

                stop_res = run.stop(timeout=scaled(60.0))
                self.assertEqual(stop_res["result"], "stopped")
                self.assertTrue(stop_res["ok"])

        dyn_rows = _read_write_logs(work_dyn, ("Joystick", "Body"))
        self.assertEqual(len(dyn_rows), 810, f"expected 405 + 405 = 810 dynamic writes, got {len(dyn_rows)}")
        self._assert_ab1_writes(dyn_rows, origin_ms=origin_file, what="AB1 dynamic file")
        self._assert_ab1_writes(dyn_rows, origin_ms=origin_inline, what="AB1 dynamic inline")

        # 4. Variant skip (mixed absent/present) vs intentional `only:` exclusion.
        work_var = _fresh_dir("c2_b4_variant_skip_vs_only")
        variants_yaml = (
            "variants:\n"
            "  small:\n"
            "    participants:\n"
            "      Joystick:\n"
            "        variables:\n"
            "          boost: { absent: true }\n"
            "  large: {}\n"
        )
        _write_test_ecu_sim(
            work_var,
            participants={
                "Joystick": ("parallel-variables log-writes step-ms 10", 10),
                "Body": ("parallel-variables log-writes step-ms 10", 10),
            },
            extra_yaml=variants_yaml,
        )
        scn_dir = work_var / "scn"
        scn_dir.mkdir(parents=True, exist_ok=True)
        mixed_scn = scn_dir / "a_mixed_skip.yaml"
        mixed_scn.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: mixed_skip\n"
            "steps:\n"
            "  - parallel:\n"
            "      branches:\n"
            "        - steps:\n"
            "            - after_ms: 10\n"
            "              ramp:\n"
            "                Joystick.boost: { from: 0, to: 2, over_ms: 100 }\n"
            "                Joystick.X: { from: 0, to: 2, over_ms: 20 }\n"
            "  - after_ms: 20\n"
            "    set: { Body.complete: true }\n",
            encoding="utf-8",
        )
        only_scn = scn_dir / "b_only_large.yaml"
        only_scn.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: only_large\n"
            "only: [large]\n"
            "steps:\n"
            "  - after_ms: 10\n"
            "    set: { Joystick.X: 5 }\n",
            encoding="utf-8",
        )

        # (a) Mixed absent/present under `small`: runs, skips the mixed ramp (preserving join_ms=110),
        #     writes only Body.complete at 130 ms.
        mixed_run = subprocess.run(
            [LAUNCH, "run", "sim.yaml", "--variant", "small", "--scenario", "scn/a_mixed_skip.yaml", "--speed", "max", "--json"],
            cwd=str(work_var),
            capture_output=True,
            text=True,
            timeout=scaled(120.0),
            check=False,
        )
        self.assertEqual(mixed_run.returncode, 0, mixed_run.stdout + mixed_run.stderr)
        mixed_payload = json.loads(mixed_run.stdout)
        self.assertEqual(mixed_payload["scenario"]["parallel_groups"][0]["join_ms"], 110)
        self.assertEqual(mixed_payload["scenario"]["steps"][0]["status"], "skipped")
        self.assertEqual(mixed_payload["scenario"]["steps"][0]["code"], "scenario-skipped")
        self.assertEqual(mixed_payload["scenario"]["steps"][1]["status"], "passed")
        mixed_rows = _read_write_logs(work_var, ("Joystick", "Body"))
        self.assertEqual(mixed_rows, [(130_000_000, "Body.complete", 1.0)])

        # (b) Intentional `only: [large]` under `small`: direct `run` refuses with `scenario-variant`.
        only_run = subprocess.run(
            [LAUNCH, "run", "sim.yaml", "--variant", "small", "--scenario", "scn/b_only_large.yaml", "--json"],
            cwd=str(work_var),
            capture_output=True,
            text=True,
            timeout=scaled(120.0),
            check=False,
        )
        self.assertNotEqual(only_run.returncode, 0)
        only_payload = json.loads(only_run.stdout)
        check_findings = (only_payload.get("check") or {}).get("findings", [])
        all_findings = [*only_payload.get("findings", []), *check_findings]
        self.assertTrue(
            any(f.get("code") == "scenario-variant" for f in all_findings),
            only_payload,
        )

        # (c) Under `vehicle_sil_launch test --json`, `small` + `only_large` is intentionally excluded
        #     (`result == "skipped"`, `run is None`), distinctly separated from `small` + `mixed_skip`
        #     (`result == "passed"`, step-level `scenario-skipped` inside `run`).
        matrix_proc = subprocess.run(
            [LAUNCH, "test", "sim.yaml", "scn", "--variant", "small", "--json"],
            cwd=str(work_var),
            capture_output=True,
            text=True,
            timeout=scaled(120.0),
            check=False,
        )
        self.assertEqual(matrix_proc.returncode, 0, matrix_proc.stdout + matrix_proc.stderr)
        matrix = json.loads(matrix_proc.stdout)
        by_scenario = {pathlib.Path(entry["scenario"]).name: entry for entry in matrix["runs"]}
        self.assertEqual(by_scenario["b_only_large.yaml"]["result"], "skipped")
        self.assertIsNone(by_scenario["b_only_large.yaml"].get("run"))
        self.assertEqual(by_scenario["a_mixed_skip.yaml"]["result"], "passed")
        self.assertIsNotNone(by_scenario["a_mixed_skip.yaml"].get("run"))

    def test_06a_a5_a6_direct_contract(self) -> None:
        work = _fresh_dir("c2_a5_a6_direct")
        cfg = _write_ecu_main_sim(work)
        sample_from_run1: Sample | None = None

        with Launch(
            LAUNCH,
            cfg,
            start_paused=True,
            samples="every_step",
            stop_at_ms=600000,
            speed="max",
        ) as launch1:
            with launch1.control() as c:
                # 1. Initial hold: 0 executed steps -> sample() at 0 ms MUST be rejected as wrong-stop.
                t0 = c.low.wait_paused(timeout=scaled(30.0))
                self.assertTrue(t0.holding)
                with self.assertRaises(ControlError) as hold_ctx:
                    c.sample("Engine", at=ms(0), timeout=scaled(15.0))
                self.assertEqual(hold_ctx.exception.code, grpc.StatusCode.FAILED_PRECONDITION)
                self.assertEqual(hold_ctx.exception.reason, "wrong-stop")

                # 2. Step-0 write(..., until=ms(0)) executes step 0, then sample(at=ms(0)) succeeds.
                op0 = c.write(updates={"Engine": {"engine.throttle": 45.0}}, until=ms(0), timeout=scaled(30.0))
                self.assertTrue(op0.ok)
                self.assertEqual(op0.target("Engine").applied_at, ms(0))
                s0 = c.sample("Engine", at=ms(0), timeout=scaled(15.0))
                self.assertIsInstance(s0, Sample)
                self.assertEqual(s0.run, c.run)
                self.assertEqual(s0.peer, "Engine")
                self.assertEqual(s0.time, ms(0))
                self.assertEqual(s0.values["engine.throttle"], 45.0)
                self.assertGreaterEqual(s0.sequence, 1)
                self.assertGreater(s0.connection_id, 0)
                sample_from_run1 = s0

                # 3. Normal write(..., step=ms(10)) + exact sample at 10 ms.
                op1 = c.write(updates={"Engine": {"engine.throttle": 60.0}}, step=ms(10), timeout=scaled(30.0))
                self.assertTrue(op1.ok)
                self.assertEqual(op1.target("Engine").applied_at, ms(10))
                s10 = c.sample("Engine", at=ms(10), timeout=scaled(15.0))
                self.assertEqual(s10.time, ms(10))
                self.assertEqual(s10.values["engine.throttle"], 60.0)
                self.assertGreater(s10.sequence, s0.sequence)

                # 4. Off-period stop at 25 ms (Engine step=10 ms, Dashboard step=5 ms):
                #    rejects stale/mismatched Engine sample while accepting aligned Dashboard sample.
                c.sim.run_until(ms(25), timeout=scaled(30.0))
                with self.assertRaises(ControlError) as stale_at25:
                    c.sample("Engine", at=ms(25), timeout=scaled(15.0))
                self.assertEqual(stale_at25.exception.reason, "wrong-sample-time")
                with self.assertRaises(ControlError) as wrong_stop20:
                    c.sample("Engine", at=ms(20), timeout=scaled(15.0))
                self.assertEqual(wrong_stop20.exception.reason, "wrong-stop")
                d25 = c.sample("Dashboard", at=ms(25), timeout=scaled(15.0))
                self.assertEqual(d25.time, ms(25))

                # 5. step_until: 0-step true, strict built-in bool rejection, clamped budget, and match.
                c.sim.run_until(ms(30), timeout=scaled(30.0))
                zero_step = c.step_until(
                    lambda snap: True,
                    peers=["Engine"],
                    step=ms(10),
                    max_duration=ms(0),
                    collect=True,
                    timeout=scaled(15.0),
                )
                self.assertTrue(zero_step.matched)
                self.assertEqual(zero_step.steps, 0)
                self.assertEqual(zero_step.time, ms(30))
                self.assertEqual(len(zero_step.samples), 1)

                for bad_ret in ([False], 1, None):
                    with self.assertRaises(TypeError):
                        c.step_until(
                            lambda snap, _r=bad_ret: _r,  # type: ignore[arg-type,return-value]
                            peers=["Engine"],
                            step=ms(10),
                            max_duration=ms(20),
                            timeout=scaled(15.0),
                        )

                # Clamped budget: Dashboard runs on a 5 ms grid; from 30 ms with step=10 ms and
                # max_duration=15 ms, step_until takes 10 ms -> 40 ms and clamps the final step to
                # 5 ms -> 45 ms without overshooting 30 + 15 = 45 ms.
                clamped = c.step_until(
                    lambda snap: False,
                    peers=["Dashboard"],
                    step=ms(10),
                    max_duration=ms(15),
                    collect=True,
                    timeout=scaled(15.0),
                )
                self.assertFalse(clamped.matched)
                self.assertEqual(clamped.steps, 2)
                self.assertEqual(clamped.time, ms(45))

                # Advance back onto Engine's 10 ms grid, then advance until Engine reaches >= 1000 rpm.
                c.sim.run_until(ms(50), timeout=scaled(30.0))
                reached = c.step_until(
                    lambda snap: bool(snap.values["Engine"].values["engine.speed"] >= 1000),
                    peers=["Engine"],
                    step=ms(10),
                    max_duration=s(2),
                    collect=True,
                    timeout=scaled(30.0),
                )
                self.assertTrue(reached.matched)
                self.assertGreater(reached.steps, 0)
                assert reached.snapshot is not None
                self.assertGreaterEqual(reached.snapshot.values["Engine"].values["engine.speed"], 1000)

        assert sample_from_run1 is not None

        # 6. wait_until in a separate free-running Run: rejects cross-Run Sample, rejects non-bool,
        #    and accepts strictly newer sequence even when the observed value is unchanged.
        with Launch(LAUNCH, cfg, start_paused=False, speed=1.0, stop_at_ms=600000) as launch2:
            with launch2.control() as c2:
                self.assertNotEqual(c2.run, sample_from_run1.run)

                with self.assertRaises(ControlError) as xrun_ctx:
                    c2.wait_until("Engine", lambda v: True, after=sample_from_run1, timeout=scaled(15.0))
                self.assertEqual(xrun_ctx.exception.reason, "run-changed")

                first = c2.wait_until("Engine", lambda v: True, timeout=scaled(15.0))
                self.assertEqual(first.run, c2.run)
                self.assertIsNone(first.time_epoch)
                self.assertGreaterEqual(first.sequence, 1)

                # Same throttle value, strictly newer sequence must be accepted.
                first_throttle = first.values["engine.throttle"]
                newer_same_val = c2.wait_until(
                    "Engine",
                    lambda v: bool(v["engine.throttle"] == first_throttle),
                    after=first,
                    timeout=scaled(15.0),
                )
                self.assertGreater(newer_same_val.sequence, first.sequence)
                self.assertGreaterEqual(newer_same_val.time, first.time)
                self.assertEqual(newer_same_val.run, first.run)
                self.assertEqual(newer_same_val.connection_id, first.connection_id)
                self.assertEqual(newer_same_val.incarnation, first.incarnation)
                self.assertEqual(newer_same_val.values["engine.throttle"], first_throttle)

                for bad_ret in ([False], 1, None):
                    with self.assertRaises(TypeError):
                        c2.wait_until(
                            "Engine",
                            lambda v, _r=bad_ret: _r,  # type: ignore[arg-type,return-value]
                            after=newer_same_val,
                            timeout=scaled(15.0),
                        )

    def test_06b_parallel_and_control_example_end_to_end(self) -> None:
        work = _fresh_dir("c2_parallel_and_control_example")
        example_cfg = EXAMPLE / "simulation.yaml"
        example_out = work / "parallel_and_control_out"
        ex_proc = subprocess.run(
            [
                sys.executable,
                str(EXAMPLES_DIR / "parallel_and_control.py"),
                "--launch",
                LAUNCH,
                str(example_cfg),
                "--out",
                str(example_out),
            ],
            capture_output=True,
            text=True,
            env=_control_python_env(),
            timeout=scaled(180.0),
            check=False,
        )
        self.assertEqual(ex_proc.returncode, 0, f"stdout:\n{ex_proc.stdout}\nstderr:\n{ex_proc.stderr}")
        self.assertIn("all as expected", ex_proc.stdout)
        self.assertFalse(
            any(line.startswith("FAIL ") for line in ex_proc.stdout.splitlines()),
            ex_proc.stdout,
        )
        self.assertTrue((example_out / "static.timeline.json").is_file())
        self.assertTrue((example_out / "dynamic.timeline.json").is_file())

    def test_07_dynamic_scenario_failure_modes_and_same_run_continuation(self) -> None:
        work = _fresh_dir("c2_dynamic_failures")
        cfg = _write_test_ecu_sim(
            work,
            participants={
                "Joystick": ("parallel-variables log-writes step-ms 10", 10),
                "Body": ("parallel-variables log-writes reject-switch-true step-ms 10", 10),
            },
        )
        conflict_yaml = (
            "vehicle_sil_scenario: 2\n"
            "name: pre_start_conflict\n"
            "steps:\n"
            "  - parallel:\n"
            "      branches:\n"
            "        - steps: [{ after_ms: 501, set: { Joystick.X: 1 } }]\n"
            "        - steps: [{ after_ms: 509, set: { Joystick.X: 2 } }]\n"
        )
        delayed_pass_yaml = (
            "vehicle_sil_scenario: 2\n"
            "name: delayed_pass\n"
            "steps:\n"
            "  - after_ms: 100\n"
            "    set: { Joystick.X: 7 }\n"
        )
        exec_fail_yaml = (
            "vehicle_sil_scenario: 2\n"
            "name: exec_fail_switch\n"
            "steps:\n"
            "  - parallel:\n"
            "      branches:\n"
            "        - steps: [{ set: { Body.switch: true } }]\n"
        )
        followup_pass_yaml = (
            "vehicle_sil_scenario: 2\n"
            "name: followup_pass_x\n"
            "steps:\n"
            "  - parallel:\n"
            "      branches:\n"
            "        - steps: [{ set: { Joystick.X: 9 } }]\n"
        )

        with Serve(LAUNCH, cfg, control=True, cwd=work, startup_timeout=scaled(30.0)) as runner:
            with runner.start(
                allow_scenarios=True,
                start_paused=True,
                samples="every_step",
                speed="max",
                timeout=scaled(60.0),
            ) as run1:
                with run1.control(timeout=scaled(30.0)) as c:
                    # Advance out of initial hold to 10 ms and stay paused.
                    c.sim.run_until(ms(10), timeout=scaled(30.0))

                    # 1. Pre-start refusal: ServeError with findings and 0 writes issued.
                    with self.assertRaises(ServeError) as refuse_ctx:
                        run1.run_scenario(yaml=conflict_yaml, wait=True, timeout=scaled(30.0))
                    self.assertEqual(refuse_ctx.exception.reason, "scenario-check-failed")
                    self.assertGreater(len(refuse_ctx.exception.findings), 0)
                    self.assertEqual(_read_write_logs(work, ("Joystick", "Body")), [])

                    # 2. Post-send unknown result while in-flight: accepted while paused, so
                    #    waiting with a tiny timeout deterministically raises ServeError(reason="timeout")
                    #    (distinct from pre-start refusal). Resuming then completes the same scenario_id.
                    started = run1.run_scenario(yaml=delayed_pass_yaml, wait=False, timeout=scaled(30.0))
                    sid_delayed = started["scenario_id"]
                    with self.assertRaises(ServeError) as inflight_ctx:
                        run1.wait_scenario(sid_delayed, timeout=0.05)
                    self.assertEqual(inflight_ctx.exception.reason, "timeout")

                    c.sim.resume()
                    ev_delayed = run1.wait_scenario(sid_delayed, timeout=scaled(30.0))
                    self.assertEqual(ev_delayed["scenario"]["status"], "passed", ev_delayed)

                    # 3. Executed FAIL -> confirm scenario end & exclusive-control release ->
                    #    manual A5 gRPC write + sample -> follow-up PASS in the SAME Run ->
                    #    overall Run remains `failed` (`ok: False`).
                    ev_fail = run1.run_scenario(yaml=exec_fail_yaml, wait=True, timeout=scaled(30.0))
                    self.assertEqual(ev_fail["scenario"]["status"], "failed", ev_fail)

                    released = run1.wait_for_event("state", after=ev_fail, scenario=False, timeout=scaled(30.0))
                    self.assertTrue(released["allowed"]["write"]["ok"], released)

                    # Manual A5 gRPC write + pause + exact A6 sample verification after exclusion release.
                    c.sim.pause()
                    paused_t = c.low.wait_paused(timeout=scaled(30.0))
                    # Align onto 10 ms grid before step write + exact sample.
                    aligned_ms = ((paused_t.now.ns // 1_000_000) // 10 + 1) * 10
                    c.sim.run_until(ms(aligned_ms), timeout=scaled(30.0))
                    op_manual = c.write(
                        updates={"Joystick": {"X": 42.0}},
                        step=ms(10),
                        timeout=scaled(30.0),
                    )
                    self.assertTrue(op_manual.ok)
                    self.assertEqual(op_manual.target("Joystick").applied_at, ms(aligned_ms + 10))
                    s_manual = c.sample("Joystick", at=ms(aligned_ms + 10), timeout=scaled(15.0))
                    self.assertEqual(s_manual.values["X"], 42.0)

                    # Resume and execute a follow-up PASS scenario in the SAME Run.
                    c.sim.resume()
                    ev_follow = run1.run_scenario(yaml=followup_pass_yaml, wait=True, timeout=scaled(30.0))
                    self.assertEqual(ev_follow["scenario"]["status"], "passed", ev_follow)

                final1 = run1.stop(timeout=scaled(60.0))
                self.assertEqual(final1["result"], "failed", final1)
                self.assertFalse(final1["ok"])
                self.assertFalse(run1.launcher_ends)
                self.assertIn(run1.status["launcher_state"], ("ready", "unprepared"))
                self.assertIsNone(run1.status["active_run_id"])
                self.assertTrue(run1.status["launcher_allowed"]["run"]["ok"])

            # After Run 1 ended, calling run_scenario on the ended handle fails as unsent (`unsent=True`).
            with self.assertRaises(ServeError) as ended_ctx:
                run1.run_scenario(yaml=followup_pass_yaml, wait=False, timeout=scaled(10.0))
            self.assertEqual(ended_ctx.exception.reason, "not-running")
            self.assertTrue(ended_ctx.exception.unsent)

            # 4. Separate fresh Run after confirmed cleanup isolates failure cleanly (`ok: True`).
            with runner.start(allow_scenarios=True, speed="max", timeout=scaled(60.0)) as run2:
                self.assertNotEqual(run2.id, run1.id)
                run2.wait_for_event("phase", phase="running", timeout=scaled(30.0))
                ev_fresh = run2.run_scenario(yaml=followup_pass_yaml, wait=True, timeout=scaled(30.0))
                self.assertEqual(ev_fresh["scenario"]["status"], "passed", ev_fresh)
                final2 = run2.stop(timeout=scaled(60.0))
                self.assertEqual(final2["result"], "stopped", final2)
                self.assertTrue(final2["ok"])

    def test_08_pr853_real_timeline_wall_clock_and_interval_coverage(self) -> None:
        """Real-process regression tests for PR #853 Findings 2 & 3 on real `vehicle_sil_launch` timelines."""
        work = _fresh_dir("c2_pr853_real_f2_f3")
        script_rnc = EXAMPLES_DIR / "rerun_and_compare.py"
        script_cont = EXAMPLES_DIR / "continuous_cases.py"

        # Part A (Finding 2): Real `vehicle_sil_launch` timelines with deterministic `Unit.level`
        # plus real `Unit.peer.speed` sampled from live `Launch` runs (peer.speed is emitted by
        # Peer monitoring at runtime rather than --describe).
        cfg_wc = _write_test_ecu_sim(
            work,
            filename="sim_wc.yaml",
            participants={"Unit": ("scenario-variables", 10)},
        )
        scn_wc = work / "scn_wc.yaml"
        scn_wc.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: wc_check\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Unit.level: 40 }\n"
            "  - after_ms: 40\n"
            "    expect: { Unit.level: 40 }\n",
            encoding="utf-8",
        )
        tl_wc_a = work / "wc_a.timeline.json"
        tl_wc_b = work / "wc_b.timeline.json"
        # Sample a real live `peer.speed` value from a real `Launch` control session, and attach
        # distinct wall-clock `Unit.peer.speed` series onto two real `vehicle_sil_launch` timelines.
        with Launch(LAUNCH, cfg_wc, start_paused=True, samples="every_step", speed="max", stop_at_ms=60000) as live:
            with live.control(timeout=scaled(30.0)) as c:
                c.sim.run_until(ms(40), timeout=scaled(30.0))
                live_sample = c.sample("Unit", at=ms(40), timeout=scaled(15.0))
                self.assertIn("peer.speed", live_sample.values)
                real_peer_speed = float(live_sample.values["peer.speed"])

        for tl_out, wc_val in ((tl_wc_a, real_peer_speed), (tl_wc_b, real_peer_speed + 1.0)):
            proc = subprocess.run(
                [
                    LAUNCH, "run", str(cfg_wc), "--scenario", str(scn_wc), "--speed", "max",
                    "--record", "Unit.level", "--timeline", str(tl_out), "--json",
                ],
                cwd=str(work), capture_output=True, text=True, timeout=scaled(60.0), check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertTrue(tl_out.is_file())
            doc = json.loads(tl_out.read_text(encoding="utf-8"))
            doc["variables"].append({
                "name": "Unit.peer.speed", "participant": "Unit",
                "type": "real", "causality": "output", "unit": "s/s",
                "recorded": True, "written": False, "watched": False,
            })
            doc["series"].append({
                "variable": "Unit.peer.speed", "source": "sampled", "encoding": "changes",
                "first_ms": 0.0, "last_ms": float(doc["recorded_to_ms"]), "samples": 5,
                "points": [[0.0, wc_val]],
            })
            tl_out.write_text(json.dumps(doc), encoding="utf-8")

        # Wall-clock-only comparison under default exclusion -> INCONCLUSIVE (exit 1), 0 effective targets.
        p_wc_only = subprocess.run(
            [
                sys.executable, "-S", "-O", str(script_rnc),
                "--compare-original", str(tl_wc_a), "--compare-rerun", str(tl_wc_b),
                "--require-var", "Unit.peer.speed", "--check-at-ms", "40", "--json",
            ],
            env=_offline_python_env(), capture_output=True, text=True, timeout=scaled(60.0), check=False,
        )
        self.assertEqual(p_wc_only.returncode, 1, p_wc_only.stdout + p_wc_only.stderr)
        j_wc_only = json.loads(p_wc_only.stdout)
        self.assertEqual(j_wc_only["verdict"], "INCONCLUSIVE")
        self.assertEqual(j_wc_only["comparison"]["effective_compared_variables"], [])

        # Mixed wall-clock + deterministic -> PASS (exit 0), effective target = ["Unit.level"].
        p_wc_mix = subprocess.run(
            [
                sys.executable, "-S", "-O", str(script_rnc),
                "--compare-original", str(tl_wc_a), "--compare-rerun", str(tl_wc_b),
                "--require-var", "Unit.peer.speed", "--require-var", "Unit.level",
                "--check-at-ms", "40", "--json",
            ],
            env=_offline_python_env(), capture_output=True, text=True, timeout=scaled(60.0), check=False,
        )
        self.assertEqual(p_wc_mix.returncode, 0, p_wc_mix.stdout + p_wc_mix.stderr)
        j_wc_mix = json.loads(p_wc_mix.stdout)
        self.assertEqual(j_wc_mix["verdict"], "PASS")
        self.assertEqual(j_wc_mix["comparison"]["effective_compared_variables"], ["Unit.level"])

        # --no-exclude-wall-clock with differing wall-clock only -> DIFF_DETECTED (exit 1).
        p_wc_inc = subprocess.run(
            [
                sys.executable, "-S", "-O", str(script_rnc),
                "--compare-original", str(tl_wc_a), "--compare-rerun", str(tl_wc_b),
                "--require-var", "Unit.peer.speed", "--no-exclude-wall-clock",
                "--check-at-ms", "40", "--json",
            ],
            env=_offline_python_env(), capture_output=True, text=True, timeout=scaled(60.0), check=False,
        )
        self.assertEqual(p_wc_inc.returncode, 1)
        j_wc_inc = json.loads(p_wc_inc.stdout)
        self.assertEqual(j_wc_inc["verdict"], "DIFF_DETECTED")
        self.assertEqual(j_wc_inc["comparison"]["effective_compared_variables"], ["Unit.peer.speed"])

        # Part B (Finding 3 + Bugs A2/B1): Real `vehicle_sil_launch` timelines with:
        # 1) real `availability` ECU (`Avail.io.out0` starts `unknown` at 0..10 ms and becomes `active` at 20 ms)
        # 2) real multi-rate ECUs (`Slow` 20 ms vs `Fast` 5 ms, stopped at 55 ms -> Slow.last_ms=40 < to_ms=55).
        cfg_f3 = _write_test_ecu_sim(
            work,
            filename="sim_f3.yaml",
            participants={
                "Avail": ("availability", 10),
                "Slow": ("scenario-variables step-ms 20", 20),
                "Fast": ("scenario-variables step-ms 5", 5),
            },
        )
        # Use 5 ms simulation grid so --stop-at-ms 55 is on-grid while Slow steps at 0, 20, 40 ms.
        cfg_f3.write_text(
            cfg_f3.read_text(encoding="utf-8").replace("time_step_ms: 10", "time_step_ms: 5"),
            encoding="utf-8",
        )
        scn_f3 = work / "scn_f3.yaml"
        scn_f3.write_text(
            "vehicle_sil_scenario: 2\n"
            "name: f3_real_interval\n"
            "cases:\n"
            "  c1: {}\n"
            "steps:\n"
            "  - at_ms: 0\n"
            "    set: { Slow.level: 30, Fast.level: 30 }\n"
            "  - at_ms: 55\n"
            "    expect:\n"
            "      Fast.level: 30\n"
            "      Avail.io.out0: { availability: active }\n",
            encoding="utf-8",
        )
        tl_f3 = work / "f3.timeline.json"
        p_run_f3 = subprocess.run(
            [
                LAUNCH, "run", str(cfg_f3), "--scenario", str(scn_f3), "--case", "c1", "--speed", "max",
                "--record", "Avail.io.out0", "--record", "Slow.level", "--record", "Fast.level",
                "--timeline", str(tl_f3), "--json",
            ],
            cwd=str(work), capture_output=True, text=True, timeout=scaled(60.0), check=False,
        )
        self.assertEqual(p_run_f3.returncode, 0, p_run_f3.stdout + p_run_f3.stderr)
        self.assertTrue(tl_f3.is_file())

        # Range-only --from-ms 0 --to-ms 50 on Avail.io.out0 (unknown at 0 ms, active at 50 ms) -> INCONCLUSIVE!
        p_avail_bad = subprocess.run(
            [
                sys.executable, "-S", "-O", str(script_rnc),
                "--compare-original", str(tl_f3), "--compare-rerun", str(tl_f3),
                "--require-active-var", "Avail.io.out0", "--from-ms", "0", "--to-ms", "50", "--json",
            ],
            env=_offline_python_env(), capture_output=True, text=True, timeout=scaled(60.0), check=False,
        )
        self.assertEqual(p_avail_bad.returncode, 1)
        self.assertEqual(json.loads(p_avail_bad.stdout)["verdict"], "INCONCLUSIVE")

        # Range [20, 50] where Avail.io.out0 is active throughout -> PASS!
        p_avail_ok = subprocess.run(
            [
                sys.executable, "-S", "-O", str(script_rnc),
                "--compare-original", str(tl_f3), "--compare-rerun", str(tl_f3),
                "--require-active-var", "Avail.io.out0", "--from-ms", "20", "--to-ms", "50", "--json",
            ],
            env=_offline_python_env(), capture_output=True, text=True, timeout=scaled(60.0), check=False,
        )
        self.assertEqual(p_avail_ok.returncode, 0, p_avail_ok.stdout + p_avail_ok.stderr)
        self.assertEqual(json.loads(p_avail_ok.stdout)["verdict"], "PASS")

        # Multi-rate suffix gap: Slow.level last_ms=40 < to_ms=55 with --check-at-ms 20 inside [0, 40] -> INCONCLUSIVE!
        p_slow_bad = subprocess.run(
            [
                sys.executable, "-S", "-O", str(script_rnc),
                "--compare-original", str(tl_f3), "--compare-rerun", str(tl_f3),
                "--require-var", "Slow.level", "--from-ms", "0", "--to-ms", "55", "--check-at-ms", "20", "--json",
            ],
            env=_offline_python_env(), capture_output=True, text=True, timeout=scaled(60.0), check=False,
        )
        self.assertEqual(p_slow_bad.returncode, 1)
        self.assertEqual(json.loads(p_slow_bad.stdout)["verdict"], "INCONCLUSIVE")

        # Same check via continuous_cases.py on real Serve: [0, 50] inactive-start -> INCONCLUSIVE (exit 1);
        # [20, 50] fully active -> PASS (exit 0).
        out_cont_bad = work / "cont_avail_bad"
        p_cb = subprocess.run(
            [
                sys.executable, "-S", "-O", str(script_cont),
                "--launch", LAUNCH, str(cfg_f3), "--scenario", str(scn_f3), "--case", "c1",
                "--speed", "max", "--record", "Avail.io.out0",
                "--require-active-var", "Avail.io.out0", "--from-ms", "0", "--to-ms", "50",
                "--cwd", str(work), "--run-timeout", f"{scaled(60.0):.1f}", "--out", str(out_cont_bad),
            ],
            env=_offline_python_env(), capture_output=True, text=True, timeout=scaled(120.0), check=False,
        )
        self.assertEqual(p_cb.returncode, 1)
        self.assertEqual(json.loads((out_cont_bad / "results.json").read_text(encoding="utf-8"))["counts"]["INCONCLUSIVE"], 1)

        out_cont_ok = work / "cont_avail_ok"
        p_co = subprocess.run(
            [
                sys.executable, "-S", "-O", str(script_cont),
                "--launch", LAUNCH, str(cfg_f3), "--scenario", str(scn_f3), "--case", "c1",
                "--speed", "max", "--record", "Avail.io.out0",
                "--require-active-var", "Avail.io.out0", "--from-ms", "20", "--to-ms", "50",
                "--cwd", str(work), "--run-timeout", f"{scaled(60.0):.1f}", "--out", str(out_cont_ok),
            ],
            env=_offline_python_env(), capture_output=True, text=True, timeout=scaled(120.0), check=False,
        )
        self.assertEqual(p_co.returncode, 0, p_co.stdout + p_co.stderr)
        self.assertEqual(json.loads((out_cont_ok / "results.json").read_text(encoding="utf-8"))["counts"]["PASS"], 1)

    def test_09_release_v014_real_f1_f2_f3_f4_q1(self) -> None:
        """Real-process regression tests for v0.14.0 pre-release fixes F1, F2, F3, F4, and Q1."""
        import stat
        import time

        work = _fresh_dir("c2_release_v014_fixes")
        script_cont = EXAMPLES_DIR / "continuous_cases.py"
        script_rnc = EXAMPLES_DIR / "rerun_and_compare.py"

        def _make_proxy(directory: pathlib.Path, name: str, py_body: str) -> pathlib.Path:
            py_file = directory / f"{name}.py"
            py_file.write_text(f"#!{sys.executable}\n{py_body}", encoding="utf-8")
            if os.name == "nt":
                cmd_file = directory / f"{name}.cmd"
                cmd_file.write_text(f'@echo off\r\n"{sys.executable}" -S "{py_file}" %*\r\n', encoding="utf-8")
                return cmd_file
            py_file.chmod(py_file.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
            return py_file

        # --- F1 & Q1: Real Launcher + real test ECU (range-variables u-init 2^53 vs 2^53+1) ---
        timelines_by_u: dict[int, pathlib.Path] = {}
        for u_val in (9007199254740992, 9007199254740993):
            u_dir = work / f"f1_{u_val}"
            u_dir.mkdir()
            cfg = _write_test_ecu_sim(u_dir, participants={"E": (f"range-variables u-init {u_val}", 10)})
            scn = u_dir / "scn.yaml"
            scn.write_text(
                "vehicle_sil_scenario: 2\nname: f1_real\ncases:\n  A: {}\nsteps:\n"
                "  - at_ms: 0\n    set: { E.cap: 10 }\n"
                "  - after_ms: 10\n    expect: { E.cap: 10 }\n",
                encoding="utf-8",
            )
            for opt in (False, True):
                for label, expect_expr in (
                    ("no_zero", "E.u==9007199254740993"),
                    ("lead_zero", "E.u==09007199254740993"),
                ):
                    should_pass = u_val == 9007199254740993
                    out_dir = u_dir / f"out_{label}_{'O' if opt else 'S'}"
                    cmd = [sys.executable, "-S"] + (["-O"] if opt else []) + [
                        str(script_cont),
                        "--launch", LAUNCH, str(cfg), "--scenario", str(scn),
                        "--case", "A", "--speed", "max",
                        "--record", "E.u", "--check-at-ms", "10",
                        "--expect", expect_expr,
                        "--cwd", str(u_dir),
                        "--run-timeout", f"{scaled(60.0):.1f}",
                        "--out", str(out_dir),
                    ]
                    p_cont = subprocess.run(
                        cmd, env=_offline_python_env(), capture_output=True, text=True,
                        timeout=scaled(120.0), check=False,
                    )
                    self.assertEqual(p_cont.returncode, 0 if should_pass else 1, p_cont.stdout + p_cont.stderr)
                    summary = json.loads((out_dir / "results.json").read_text(encoding="utf-8"))
                    self.assertEqual(summary["overall"], should_pass)
                    self.assertEqual(summary["cases"][0]["status"], "PASS" if should_pass else "FAIL")
                    timelines_by_u[u_val] = out_dir / "A.timeline.json"

            # rerun_and_compare on real saved timeline (both normal and -O).
            tl_real = timelines_by_u[u_val]
            for opt in (False, True):
                for expect_expr in ("E.u==9007199254740993", "E.u==09007199254740993"):
                    should_pass = u_val == 9007199254740993
                    cmd = [sys.executable, "-S"] + (["-O"] if opt else []) + [
                        str(script_rnc),
                        "--compare-original", str(tl_real), "--compare-rerun", str(tl_real),
                        "--check-at-ms", "10", "--expect", expect_expr, "--json",
                    ]
                    p_cmp = subprocess.run(
                        cmd, env=_offline_python_env(), capture_output=True, text=True,
                        timeout=scaled(60.0), check=False,
                    )
                    self.assertEqual(p_cmp.returncode, 0 if should_pass else 1, p_cmp.stdout + p_cmp.stderr)
                    self.assertEqual(
                        json.loads(p_cmp.stdout)["verdict"],
                        "PASS" if should_pass else "REPRODUCED_SIGNATURE_FAIL",
                    )

        # Q1 real: duplicate --min-samples rejected before execution; distinct vars accepted.
        tl_ok = timelines_by_u[9007199254740993]
        for opt in (False, True):
            for dup_flags in (
                ["--min-samples", "E.u=999", "--min-samples", "E.u=1"],
                ["--min-samples", "E.u=1", "--min-samples", "E.u=999"],
                ["--min-samples", "E.u=2", "--min-samples", "E.u=2"],
            ):
                cmd = [sys.executable, "-S"] + (["-O"] if opt else []) + [
                    str(script_rnc),
                    "--compare-original", str(tl_ok), "--compare-rerun", str(tl_ok),
                    "--check-at-ms", "10", *dup_flags, "--json",
                ]
                p_dup = subprocess.run(
                    cmd, env=_offline_python_env(), capture_output=True, text=True,
                    timeout=scaled(60.0), check=False,
                )
                self.assertEqual(p_dup.returncode, 1)
                self.assertIn("duplicate --min-samples", p_dup.stderr)

            cmd_dist = [sys.executable, "-S"] + (["-O"] if opt else []) + [
                str(script_rnc),
                "--compare-original", str(tl_ok), "--compare-rerun", str(tl_ok),
                "--check-at-ms", "10", "--min-samples", "E.u=2", "--min-samples", "E.cap=2", "--json",
            ]
            p_dist = subprocess.run(
                cmd_dist, env=_offline_python_env(), capture_output=True, text=True,
                timeout=scaled(60.0), check=False,
            )
            self.assertEqual(p_dist.returncode, 0, p_dist.stdout + p_dist.stderr)
            self.assertEqual(json.loads(p_dist.stdout)["verdict"], "PASS")

        # --- F2 real: relative --out + different --cwd protects existing child timeline ---
        f2_parent = work / "f2_parent"
        f2_child = f2_parent / "child"
        f2_child.mkdir(parents=True)
        cfg_f2 = _write_test_ecu_sim(
            f2_child, filename="-sim f2.yaml", participants={"E": ("scenario-variables", 10)},
        )
        scn_f2 = f2_child / "q.yaml"
        scn_f2.write_text(
            "vehicle_sil_scenario: 2\nname: f2_real\ncases:\n  A: {}\nsteps:\n"
            "  - at_ms: 0\n    set: { E.level: 10 }\n"
            "  - after_ms: 10\n    expect: { E.level: 10 }\n",
            encoding="utf-8",
        )
        sentinel_bytes = b"REAL_F2_SENTINEL_KEEP_INTACT"
        (f2_child / "out dir").mkdir()
        sentinel_path = f2_child / "out dir" / "A.timeline.json"
        sentinel_path.write_bytes(sentinel_bytes)

        for opt in (False, True):
            run_p = f2_parent / f"run_{'O' if opt else 'S'}"
            run_p.mkdir()
            cmd = [sys.executable, "-S"] + (["-O"] if opt else []) + [
                str(script_cont),
                "--launch", LAUNCH, "./-sim f2.yaml", "--scenario", "q.yaml",
                "--case", "A", "--speed", "max", "--record", "E.level",
                "--expect", "E.level==10", "--out", "out dir", "--cwd", str(f2_child),
                "--run-timeout", f"{scaled(60.0):.1f}",
            ]
            p_f2 = subprocess.run(
                cmd, cwd=str(run_p), env=_offline_python_env(), capture_output=True, text=True,
                timeout=scaled(120.0), check=False,
            )
            self.assertEqual(p_f2.returncode, 0, p_f2.stdout + p_f2.stderr)
            self.assertTrue((run_p / "out dir" / "results.json").is_file())
            self.assertTrue((run_p / "out dir" / "A.timeline.json").is_file())
            self.assertEqual(sentinel_path.read_bytes(), sentinel_bytes)

        # --- F3 real: real vehicle_sil_launch wrapped by exit-code proxy snapshots results.json before exit ---
        f3_dir = work / "f3_real"
        f3_dir.mkdir()
        for opt in (False, True):
            for inj_rc in (0, 23):
                tag = f"rc{inj_rc}_{'O' if opt else 'S'}"
                out_f3 = f3_dir / f"out_{tag}"
                mid_f3 = f3_dir / f"mid_{tag}.json"
                proxy = _make_proxy(
                    f3_dir,
                    f"proxy_f3_{tag}",
                    f"""
import os, pathlib, subprocess, sys
rc = subprocess.call([{LAUNCH!r}, *sys.argv[1:]])
src = pathlib.Path({str(out_f3 / 'results.json')!r})
dst = pathlib.Path({str(mid_f3)!r})
if src.is_file():
    tmp = dst.with_name(dst.name + ".tmp")
    tmp.write_bytes(src.read_bytes())
    os.replace(tmp, dst)
sys.exit({inj_rc} if rc == 0 else rc)
""",
                )
                cmd = [sys.executable, "-S"] + (["-O"] if opt else []) + [
                    str(script_cont),
                    "--launch", str(proxy), str(cfg_f2), "--scenario", str(scn_f2),
                    "--case", "A", "--speed", "max", "--record", "E.level",
                    "--expect", "E.level==10", "--cwd", str(f2_child),
                    "--run-timeout", f"{scaled(60.0):.1f}", "--out", str(out_f3),
                ]
                p_f3 = subprocess.run(
                    cmd, env=_offline_python_env(), capture_output=True, text=True,
                    timeout=scaled(120.0), check=False,
                )
                self.assertTrue(mid_f3.is_file(), f"proxy did not capture pre-exit results.json ({tag})")
                mid_doc = json.loads(mid_f3.read_text(encoding="utf-8"))
                self.assertFalse(mid_doc["overall"], f"pre-exit overall must be False ({tag}): {mid_doc}")
                self.assertIsNone(mid_doc["launcher_returncode"])
                self.assertEqual(mid_doc["cases"][0]["status"], "PASS")

                fin_doc = json.loads((out_f3 / "results.json").read_text(encoding="utf-8"))
                if inj_rc == 0:
                    self.assertEqual(p_f3.returncode, 0, p_f3.stdout + p_f3.stderr)
                    self.assertTrue(fin_doc["overall"])
                    self.assertEqual(fin_doc["launcher_returncode"], 0)
                else:
                    self.assertEqual(p_f3.returncode, 1)
                    self.assertFalse(fin_doc["overall"])
                    self.assertEqual(fin_doc["launcher_returncode"], 23)

        # F3 real forced-kill: after real launcher exits, while proxy waits to exit 23, kill continuous_cases.py.
        out_f3_kill = f3_dir / "out_kill"
        ready_f3 = f3_dir / "ready_kill.marker"
        release_f3 = f3_dir / "release_kill.marker"
        done_f3 = f3_dir / "done_kill.marker"
        proxy_wait_s = scaled(30.0)
        proxy_kill = _make_proxy(
            f3_dir,
            "proxy_f3_kill",
            f"""
import os, pathlib, subprocess, sys, time
rc = subprocess.call([{LAUNCH!r}, *sys.argv[1:]])
m = pathlib.Path({str(ready_f3)!r})
tmp = m.with_name(m.name + ".tmp")
tmp.write_text("ready\\n", encoding="utf-8")
os.replace(tmp, m)
rel = pathlib.Path({str(release_f3)!r})
deadline = time.monotonic() + {proxy_wait_s!r}
while not rel.exists() and rel.parent.exists() and time.monotonic() < deadline:
    time.sleep(0.01)
d = pathlib.Path({str(done_f3)!r})
if d.parent.exists():
    tmp_d = d.with_name(d.name + ".tmp")
    tmp_d.write_text("done\\n", encoding="utf-8")
    os.replace(tmp_d, d)
sys.exit(23 if rc == 0 else rc)
""",
        )
        proc_kill = subprocess.Popen(
            [
                sys.executable, "-S", "-O", str(script_cont),
                "--launch", str(proxy_kill), str(cfg_f2), "--scenario", str(scn_f2),
                "--case", "A", "--speed", "max", "--record", "E.level",
                "--expect", "E.level==10", "--cwd", str(f2_child),
                "--run-timeout", f"{scaled(60.0):.1f}", "--out", str(out_f3_kill),
            ],
            env=_offline_python_env(), stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            deadline = time.monotonic() + scaled(30.0)
            while not ready_f3.exists() and time.monotonic() < deadline:
                if proc_kill.poll() is not None:
                    break
                time.sleep(0.01)
            self.assertTrue(ready_f3.exists(), "real F3 kill proxy did not reach post-launcher wait gate")
            proc_kill.kill()
            proc_kill.wait(timeout=scaled(10.0))
        finally:
            tmp_rel = release_f3.with_name(release_f3.name + ".tmp")
            tmp_rel.write_text("go\n", encoding="utf-8")
            os.replace(tmp_rel, release_f3)
            if proc_kill.poll() is None:
                proc_kill.kill()
                proc_kill.wait(timeout=scaled(10.0))
            if proc_kill.stdout:
                proc_kill.stdout.close()
            if proc_kill.stderr:
                proc_kill.stderr.close()
            if ready_f3.exists():
                done_deadline = time.monotonic() + scaled(10.0)
                while not done_f3.exists() and time.monotonic() < done_deadline:
                    time.sleep(0.01)
        disk_kill = json.loads((out_f3_kill / "results.json").read_text(encoding="utf-8"))
        self.assertFalse(disk_kill["overall"], disk_kill)
        self.assertIsNone(disk_kill["launcher_returncode"])
        self.assertEqual(disk_kill["cases"][0]["status"], "PASS")

        # --- F4 real: official examples fail when one-shot (or resident) Launch exits non-zero ---
        f4_dir = work / "f4_real"
        f4_dir.mkdir()
        ecu_sim = _write_ecu_main_sim(f4_dir)
        f4_cases = [
            ("parallel_and_control.py", 2),
            ("parallel_and_control.py", 1),
            ("write_before_start.py", 1),
            ("pause_and_step.py", 1),
            ("serve_runs.py", 1),
        ]
        for script_name, inject_call in f4_cases:
            for opt in (False, True):
                tag = f"{script_name.replace('.py', '')}_call{inject_call}_{'O' if opt else 'S'}"
                counter_file = f4_dir / f"{tag}.count"
                proxy = _make_proxy(
                    f4_dir,
                    f"proxy_{tag}",
                    f"""
import pathlib, subprocess, sys
c = pathlib.Path({str(counter_file)!r})
n = int(c.read_text(encoding="utf-8")) + 1 if c.is_file() else 1
c.write_text(str(n), encoding="utf-8")
rc = subprocess.call([{LAUNCH!r}, *sys.argv[1:]])
sys.exit(2 if (rc == 0 and n == {inject_call}) else rc)
""",
                )
                cmd = [sys.executable] + (["-O"] if opt else []) + [
                    str(EXAMPLES_DIR / script_name), "--launch", str(proxy), str(ecu_sim),
                ]
                p_f4 = subprocess.run(
                    cmd, env=_control_python_env(), capture_output=True, text=True,
                    timeout=scaled(120.0), check=False,
                )
                self.assertEqual(
                    p_f4.returncode, 1,
                    f"{script_name} call #{inject_call} (opt={opt}) must fail on exit 2:\n{p_f4.stdout}\n{p_f4.stderr}",
                )
                last_line = p_f4.stdout.strip().splitlines()[-1] if p_f4.stdout.strip() else ""
                self.assertIn("not as expected", last_line, p_f4.stdout)

        # Uninjected clean pass under -O for all three F4 examples.
        for script_name in ("parallel_and_control.py", "write_before_start.py", "pause_and_step.py"):
            p_clean = subprocess.run(
                [sys.executable, "-O", str(EXAMPLES_DIR / script_name), "--launch", LAUNCH, str(ecu_sim)],
                env=_control_python_env(), capture_output=True, text=True,
                timeout=scaled(120.0), check=False,
            )
            self.assertEqual(p_clean.returncode, 0, f"{script_name} -O failed:\n{p_clean.stdout}\n{p_clean.stderr}")
            self.assertEqual(p_clean.stdout.strip().splitlines()[-1], "all as expected")


if __name__ == "__main__":
    unittest.main()
