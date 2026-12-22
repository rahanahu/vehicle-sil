# SPDX-License-Identifier: MIT
"""Unit and subprocess tests for the C2 distributed examples under `examples/launch_control/`.

Stdlib-only (`python3 -S` and `python3 -S -O` safe, zero C++ build required, zero wall-clock sleeps,
POSIX and Windows/MSYS2 safe). Independently pre-declares all expected outcomes without deriving
oracles from product aggregation or diff functions.
"""
from __future__ import annotations

import ast
import hashlib
import json
import os
import pathlib
import stat
import subprocess
import sys
import tempfile
import unittest
from typing import Any

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_PYTHON_DIR = _REPO_ROOT / "python"
_EXAMPLES_DIR = _REPO_ROOT / "examples" / "launch_control"
for _p in (str(_PYTHON_DIR), str(_EXAMPLES_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import _observation_checks as obs_checks  # noqa: E402
import rerun_and_compare as rnc  # noqa: E402
from vehicle_sil_control import Timeline, diff_timelines  # noqa: E402

_CONTINUOUS_SCRIPT = _EXAMPLES_DIR / "continuous_cases.py"
_RERUN_SCRIPT = _EXAMPLES_DIR / "rerun_and_compare.py"
_PARALLEL_SCRIPT = _EXAMPLES_DIR / "parallel_and_control.py"
_CHECKS_SCRIPT = _EXAMPLES_DIR / "_observation_checks.py"


def _subproc_env() -> dict[str, str]:
    env = dict(os.environ)
    existing = env.get("PYTHONPATH", "")
    parts = [str(_PYTHON_DIR)]
    if existing:
        parts.append(existing)
    env["PYTHONPATH"] = os.pathsep.join(parts)
    return env


def _run_py_s(
    script: pathlib.Path,
    args: list[str],
    *,
    optimize: bool = False,
    cwd: pathlib.Path | None = None,
) -> subprocess.CompletedProcess[str]:
    cmd = [sys.executable, "-S"]
    if optimize:
        cmd.append("-O")
    cmd.extend([str(script), *args])
    return subprocess.run(
        cmd,
        cwd=str(cwd) if cwd is not None else None,
        env=_subproc_env(),
        capture_output=True,
        text=True,
        check=False,
    )


def _make_mock_launcher(directory: pathlib.Path, name: str, python_body: str) -> pathlib.Path:
    """Create a cross-platform executable mock launcher (POSIX shebang / Windows .cmd wrapper)."""
    py_path = directory / f"{name}.py"
    py_path.write_text(python_body, encoding="utf-8")
    if os.name == "nt":
        cmd_path = directory / f"{name}.cmd"
        cmd_path.write_text(f'@echo off\r\n"{sys.executable}" -S "{py_path}" %*\r\n', encoding="utf-8")
        return cmd_path
    py_path.chmod(py_path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return py_path


def _make_timeline_dict(
    *,
    recorded_to_ms: float | None = 200.0,
    scenario_status: str = "passed",
    series: list[dict[str, Any]] | None = None,
    variables: list[dict[str, Any]] | None = None,
    dropped: list[dict[str, Any]] | None = None,
    availability_dropped: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    limits: dict[str, Any] = {
        "points_per_series": 100000,
        "points_total": 1000000,
        "dropped": list(dropped or []),
    }
    if availability_dropped:
        limits["availability_dropped"] = list(availability_dropped)
    return {
        "vehicle_sil_timeline": 2,
        "vehicle_sil": "0.14.0",
        "file": "simulation.yaml",
        "variant": None,
        "params": [],
        "time_step_ms": 10,
        "scenario": {
            "file": "scenario.yaml",
            "name": "test",
            "status": scenario_status,
            "over_at_ms": recorded_to_ms,
            "end_ms": None,
        },
        "recorded_to_ms": recorded_to_ms,
        "variables": list(variables or []),
        "steps": [],
        "series": list(series or []),
        "lines": [],
        "findings": [],
        "limits": limits,
    }


def _sampled_series(
    variable: str,
    points: list[list[Any]],
    *,
    last_ms: float = 200.0,
    samples: int = 21,
    availability: list[list[Any]] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    participant = variable.split(".", 1)[0]
    var_decl = {
        "name": variable,
        "participant": participant,
        "type": "double",
        "causality": "output",
        "unit": "",
    }
    s_obj: dict[str, Any] = {
        "variable": variable,
        "source": "sampled",
        "encoding": "changes",
        "first_ms": points[0][0] if points else 0.0,
        "last_ms": last_ms,
        "samples": samples,
        "points": points,
    }
    if availability is not None:
        s_obj["availability"] = availability
    return var_decl, s_obj


def _write_timeline(path: pathlib.Path, doc: dict[str, Any]) -> pathlib.Path:
    path.write_text(json.dumps(doc), encoding="utf-8")
    return path


def _make_hydraulic_timeline(
    path: pathlib.Path,
    *,
    pressure: float | None = 110.0,
    command: float | None = 100.0,
    valve_current: float | None = 0.0,
    pump_speed: float | None = 1800.0,
    scenario_status: str = "failed",
    recorded_to_ms: float = 200.0,
    samples: int = 21,
) -> pathlib.Path:
    variables: list[dict[str, Any]] = []
    series: list[dict[str, Any]] = []
    values_map = {
        "Hydraulic.pressure": pressure,
        "Hydraulic.command": command,
        "Hydraulic.valve_current": valve_current,
        "Hydraulic.pump_speed": pump_speed,
    }
    for var_name, val in values_map.items():
        if val is None:
            continue
        v_decl, s_obj = _sampled_series(
            var_name,
            [[0.0, val]],  # Valid ZOH constant series covering [0, recorded_to_ms]
            last_ms=recorded_to_ms,
            samples=samples,
        )
        variables.append(v_decl)
        series.append(s_obj)
    doc = _make_timeline_dict(
        recorded_to_ms=recorded_to_ms,
        scenario_status=scenario_status,
        variables=variables,
        series=series,
    )
    return _write_timeline(path, doc)


_MOCK_SERVE_LAUNCHER_BODY = """\
#!/usr/bin/env python3
import hashlib
import json
import os
import pathlib
import sys


def _emit(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()


def main():
    cfg_path = pathlib.Path(os.environ["MOCK_SERVE_CONFIG"])
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    log_path = pathlib.Path(os.environ["MOCK_SERVE_LOG"])
    fail_cases = set(cfg.get("fail_cases", []))
    reap_unconfirmed_cases = set(cfg.get("reap_unconfirmed_cases", []))
    launcher_ends_cases = set(cfg.get("launcher_ends_cases", []))
    omit_series_cases = set(cfg.get("omit_series_cases", []))
    exit_code_on_shutdown = int(cfg.get("exit_code_on_shutdown", 0))
    instance_id = cfg.get("instance", "0123456789abcdef")
    idle_state = cfg.get("idle_launcher_state", "ready")
    include_allowed = bool(cfg.get("include_launcher_allowed", False))
    state_by_case = dict(cfg.get("state_by_case", {}))
    run_allowed_by_case = dict(cfg.get("run_allowed_by_case", {}))

    seq = 0
    _emit({
        "event": "hello",
        "seq": seq,
        "t_ms": 0,
        "vehicle_sil_events": 4,
        "vehicle_sil": "0.14.0",
        "pid": os.getpid(),
        "file": sys.argv[-1] if sys.argv else "simulation.yaml",
        "arguments": [],
        "launcher": instance_id,
    })
    seq += 1
    _emit({
        "event": "status",
        "seq": seq,
        "t_ms": 1,
        "id": None,
        "instance": instance_id,
        "status_rev": 0,
        "launcher_state": idle_state,
    })

    run_counter = 0
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        cmd = json.loads(line)
        op = cmd.get("command")
        if op == "shutdown":
            break
        if op == "status":
            seq += 1
            _emit({
                "event": "status",
                "seq": seq,
                "t_ms": seq,
                "id": cmd.get("id"),
                "instance": instance_id,
                "launcher_state": idle_state,
            })
            continue
        if op != "run":
            continue

        run_counter += 1
        run_id = f"{instance_id}-{run_counter}"
        intent = cmd.get("intent") if isinstance(cmd.get("intent"), dict) else {}
        case_name = intent.get("case") if "case" in intent else cmd.get("case")
        timeline_str = intent.get("timeline") if "timeline" in intent else cmd.get("timeline")
        variant_val = intent.get("variant") if "variant" in intent else cmd.get("variant")
        scenario_val = intent.get("scenario") if "scenario" in intent else cmd.get("scenario")

        with log_path.open("a", encoding="utf-8") as lf:
            lf.write(json.dumps({"run": run_id, "case": case_name, "timeline": timeline_str}) + "\\n")
            lf.flush()

        seq += 1
        _emit({
            "event": "run_start",
            "seq": seq,
            "t_ms": seq,
            "run": run_id,
            "id": cmd.get("id"),
        })

        is_fail = case_name in fail_cases
        is_reap_unconfirmed = case_name in reap_unconfirmed_cases
        is_launcher_ends = case_name in launcher_ends_cases
        omit_series = case_name in omit_series_cases

        tl_meta = None
        if timeline_str:
            tl_path = pathlib.Path(timeline_str)
            tl_path.parent.mkdir(parents=True, exist_ok=True)
            variables = []
            series = []
            if not omit_series:
                variables.append({
                    "name": "Engine.engine.speed",
                    "participant": "Engine",
                    "type": "int",
                    "causality": "output",
                    "unit": "rpm",
                })
                series.append({
                    "variable": "Engine.engine.speed",
                    "source": "sampled",
                    "encoding": "changes",
                    "first_ms": 0.0,
                    "last_ms": 200.0,
                    "samples": 21,
                    "points": [[0.0, 1200]],
                })
            doc = {
                "vehicle_sil_timeline": 2,
                "vehicle_sil": "0.14.0",
                "file": "simulation.yaml",
                "variant": variant_val,
                "params": [],
                "time_step_ms": 10,
                "scenario": {
                    "file": scenario_val or "cases.yaml",
                    "name": case_name or "default",
                    "status": "failed" if is_fail else "passed",
                    "over_at_ms": 200.0,
                    "end_ms": None,
                },
                "recorded_to_ms": 200.0,
                "variables": variables,
                "steps": [],
                "series": series,
                "lines": [],
                "findings": [],
                "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
            }
            raw_bytes = json.dumps(doc).encode("utf-8")
            tl_path.write_bytes(raw_bytes)
            tl_meta = {
                "bytes": len(raw_bytes),
                "sha256": hashlib.sha256(raw_bytes).hexdigest(),
            }

        res_payload = {
            "result": "failed" if is_fail else "passed",
            "ok": not is_fail,
            "simulation": "completed",
            "end": "completed",
            "participants": [
                {
                    "name": "Engine",
                    "enabled": True,
                    "manual": False,
                    "ended": "exited",
                    "exit_code": 0,
                    "left_processes": False,
                    "reap_unconfirmed": is_reap_unconfirmed,
                }
            ],
            "reap_unconfirmed": is_reap_unconfirmed,
        }
        if timeline_str and tl_meta is not None:
            res_payload["timeline"] = timeline_str
            res_payload["timeline_content"] = tl_meta

        settled_state = "ended" if is_launcher_ends else state_by_case.get(case_name, idle_state)
        settled_status = {
            "launcher_state": settled_state,
            "active_run_id": None,
            "last_run_id": run_id,
        }
        if include_allowed or case_name in run_allowed_by_case:
            run_ok = run_allowed_by_case.get(case_name, not is_launcher_ends)
            run_entry = {"ok": bool(run_ok)}
            if not run_ok:
                run_entry["reason"] = "blocked"
            settled_status["launcher_allowed"] = {
                "prepare": {"ok": not is_launcher_ends},
                "run": run_entry,
            }

        seq += 1
        _emit({
            "event": "result",
            "seq": seq,
            "t_ms": seq,
            "run": run_id,
            "launcher_ends": is_launcher_ends,
            "status": settled_status,
            "result": res_payload,
        })
        if is_launcher_ends:
            break
    if exit_code_on_shutdown:
        sys.exit(exit_code_on_shutdown)


if __name__ == "__main__":
    main()
"""

_MOCK_RUN_LAUNCHER_BODY = """\
#!/usr/bin/env python3
import json
import os
import pathlib
import sys


def main():
    argv = sys.argv[1:]
    record_log = pathlib.Path(os.environ["MOCK_RUN_LOG"])
    record_log.write_text(
        json.dumps({"argv": argv, "cwd": os.getcwd()}),
        encoding="utf-8",
    )
    tl_path = None
    for i, tok in enumerate(argv):
        if tok == "--timeline" and i + 1 < len(argv):
            tl_path = pathlib.Path(argv[i + 1])
    status = os.environ.get("MOCK_RUN_STATUS", "passed")
    if tl_path is not None and os.environ.get("MOCK_SKIP_TIMELINE", "0") != "1":
        doc = {
            "vehicle_sil_timeline": 2,
            "vehicle_sil": "0.14.0",
            "file": "-sim.yaml",
            "variant": None,
            "params": [],
            "time_step_ms": 10,
            "scenario": {
                "file": "cases.yaml",
                "name": "case-020",
                "status": status,
                "over_at_ms": 200.0,
                "end_ms": None,
            },
            "recorded_to_ms": 200.0,
            "variables": [
                {
                    "name": "Hydraulic.pressure",
                    "participant": "Hydraulic",
                    "type": "double",
                    "causality": "output",
                    "unit": "bar",
                }
            ],
            "steps": [],
            "series": [
                {
                    "variable": "Hydraulic.pressure",
                    "source": "sampled",
                    "encoding": "changes",
                    "first_ms": 0.0,
                    "last_ms": 200.0,
                    "samples": 21,
                    "points": [[0.0, 160.0 if status == "passed" else 110.0]],
                }
            ],
            "lines": [],
            "findings": [],
            "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
        }
        tl_path.write_text(json.dumps(doc), encoding="utf-8")
    out = {
        "result": status,
        "ok": status == "passed",
        "timeline": str(tl_path) if tl_path is not None else None,
        "findings": [],
    }
    sys.stdout.write(json.dumps(out) + "\\n")
    sys.exit(0 if status == "passed" else 1)


if __name__ == "__main__":
    main()
"""


class OfflineAndHygieneTest(unittest.TestCase):
    """Verify `python3 -S` offline isolation and zero reliance on Python `assert` (`-O` safe)."""

    def test_offline_python_s_imports_no_grpc_or_native_can(self) -> None:
        code = (
            "import sys; "
            f"sys.path.insert(0, {str(_PYTHON_DIR)!r}); "
            f"sys.path.insert(0, {str(_EXAMPLES_DIR)!r}); "
            "import _observation_checks, continuous_cases, rerun_and_compare; "
            "bad = [m for m in ('grpc', 'vehicle_sil_control.client', 'vehicle_sil_control._stubs', "
            "'vehicle_sil_control._native_can_log') if m in sys.modules]; "
            "sys.exit(0 if not bad else 2)"
        )
        proc = subprocess.run(
            [sys.executable, "-S", "-c", code],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_offline_help_exits_zero_under_python_s(self) -> None:
        for script in (_CONTINUOUS_SCRIPT, _RERUN_SCRIPT):
            proc = _run_py_s(script, ["--help"])
            self.assertEqual(proc.returncode, 0, f"{script.name}: {proc.stderr}")

    def test_no_assert_statements_in_c2_examples(self) -> None:
        for path in (_CHECKS_SCRIPT, _CONTINUOUS_SCRIPT, _RERUN_SCRIPT, _PARALLEL_SCRIPT):
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            asserts = [node.lineno for node in ast.walk(tree) if isinstance(node, ast.Assert)]
            self.assertEqual(asserts, [], f"{path.name} uses assert on lines {asserts} (stripped by -O)")

    def test_parallel_and_control_scenario_correlation_helper(self) -> None:
        # Parse and verify the correlation logic without importing gRPC.
        src = _PARALLEL_SCRIPT.read_text(encoding="utf-8")
        tree = ast.parse(src, filename=str(_PARALLEL_SCRIPT))
        fn_nodes = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_verify_scenario_event"]
        self.assertEqual(len(fn_nodes), 1)
        ns: dict[str, Any] = {"Any": Any}
        exec(compile(ast.Module(body=fn_nodes, type_ignores=[]), str(_PARALLEL_SCRIPT), "exec"), ns)
        verify = ns["_verify_scenario_event"]

        ok, _ = verify(
            {"run": "r-1", "scenario_id": 2, "scenario": {"status": "passed"}},
            expected_run_id="r-1",
            expected_scenario_id=2,
            expected_status="passed",
        )
        self.assertTrue(ok)
        bad_run, _ = verify(
            {"run": "r-other", "scenario_id": 2, "scenario": {"status": "passed"}},
            expected_run_id="r-1",
            expected_scenario_id=2,
            expected_status="passed",
        )
        self.assertFalse(bad_run)
        bad_sid, _ = verify(
            {"run": "r-1", "scenario_id": 1, "scenario": {"status": "passed"}},
            expected_run_id="r-1",
            expected_scenario_id=2,
            expected_status="passed",
        )
        self.assertFalse(bad_sid)
        bad_status, _ = verify(
            {"run": "r-1", "scenario_id": 2, "scenario": {"status": "failed"}},
            expected_run_id="r-1",
            expected_scenario_id=2,
            expected_status="passed",
        )
        self.assertFalse(bad_status)

    def test_parallel_and_control_yamls_keep_expect_outside_parallel_branches(self) -> None:
        src = _PARALLEL_SCRIPT.read_text(encoding="utf-8")
        tree = ast.parse(src, filename=str(_PARALLEL_SCRIPT))
        constants: dict[str, str] = {}
        for node in tree.body:
            if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
                name = node.targets[0].id
                if name.endswith("_PARALLEL_YAML") and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
                    constants[name] = node.value.value
        self.assertEqual(
            set(constants.keys()),
            {"STATIC_PARALLEL_YAML", "DYNAMIC_FILE_PARALLEL_YAML", "DYNAMIC_INLINE_PARALLEL_YAML"},
        )
        for name, text in constants.items():
            self.assertIn("parallel:", text, name)
            self.assertIn("branches:", text, name)
            # Split at the top-level post-parallel join step (`  - after_ms:`) and verify
            # `expect:` appears only after the parallel block, never inside `branches:`.
            before_join, sep, after_join = text.partition("\n  - after_ms:")
            self.assertTrue(sep, f"{name} should have a post-parallel join step")
            self.assertNotIn("expect:", before_join, f"{name} must not place expect: inside parallel.branches")
            self.assertIn("expect:", after_join, f"{name} should verify expect: after parallel join")

        # Every verify_timeline_observations call in parallel_and_control.py must pass an explicit
        # check_at_ms so multi-rate stops (Dashboard 5 ms vs Engine 10 ms) never flake on recorded_to_ms.
        obs_calls = [
            node
            for node in ast.walk(tree)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id == "verify_timeline_observations"
        ]
        self.assertEqual(len(obs_calls), 2)
        for call in obs_calls:
            kw_names = {kw.arg for kw in call.keywords if kw.arg is not None}
            self.assertIn("check_at_ms", kw_names, f"missing explicit check_at_ms at line {call.lineno}")

    def test_multi_rate_timeline_explicit_check_at_ms_avoids_odd_tick_inconclusive(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_multirate_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            v_thr, s_thr = _sampled_series("Engine.engine.throttle", [[0.0, 40.0]], last_ms=1250.0, samples=126)
            v_spd, s_spd = _sampled_series("Engine.engine.speed", [[0.0, 1500]], last_ms=1250.0, samples=126)
            v_dash, s_dash = _sampled_series(
                "Dashboard.dashboard.engine_speed", [[0.0, 1500]], last_ms=1255.0, samples=252
            )
            tl_path = _write_timeline(
                tmp_dir / "multirate.timeline.json",
                _make_timeline_dict(
                    recorded_to_ms=1255.0,
                    scenario_status="failed",
                    variables=[v_thr, v_spd, v_dash],
                    series=[s_thr, s_spd, s_dash],
                ),
            )
            with Timeline.load(tl_path) as tl:
                # Defaulting to recorded_to_ms (1255.0) is past Engine's last_ms (1250.0) -> INCONCLUSIVE.
                obs_default = obs_checks.verify_timeline_observations(
                    tl, ["Engine.engine.throttle", "Engine.engine.speed"]
                )
                self.assertEqual(obs_default["status"], "INCONCLUSIVE")

                # Explicit check_at_ms on Engine's 10 ms grid (e.g. from follow_over_ms=1255 -> 1240.0) -> PASS.
                obs_grid = obs_checks.verify_timeline_observations(
                    tl,
                    ["Engine.engine.throttle", "Engine.engine.speed"],
                    check_at_ms=1240.0,
                    expectations=[
                        {"variable": "Engine.engine.throttle", "op": "~=", "expected": 40.0, "tolerance": 1.0},
                    ],
                )
                self.assertTrue(obs_grid["ok"], obs_grid)
                self.assertEqual(obs_grid["status"], "PASS")

    def test_confirm_run_reusable_launcher_state_matrix(self) -> None:
        class _FakeRun:
            def __init__(self, *, launcher_ends: Any, status: Any) -> None:
                self.launcher_ends = launcher_ends
                self.status = status

        clean_result = {
            "result": "passed",
            "ok": True,
            "reap_unconfirmed": False,
            "participants": [{"name": "Engine", "reap_unconfirmed": False}],
        }

        # Clean idle states emitted by ExecutionRuntime after a cleanly reaped run:
        # "ready" (after prepare()) and "unprepared" (without prepare()).
        for idle_state in ("ready", "unprepared"):
            for status in (
                {"launcher_state": idle_state, "active_run_id": None},
                {
                    "launcher_state": idle_state,
                    "active_run_id": None,
                    "launcher_allowed": {"prepare": {"ok": True}, "run": {"ok": True}},
                },
            ):
                ok, issues = obs_checks.confirm_run_reusable(
                    _FakeRun(launcher_ends=False, status=status),
                    clean_result,
                )
                self.assertTrue(ok, f"expected {idle_state} reusable, got {issues}")
                self.assertEqual(issues, [])

        # Non-reusable launcher states (including "cold_only", which ExecutionRuntime::start_run
        # refuses and sets launcher_allowed.run.ok=False on).
        for bad_state in ("cold_only", "contaminated", "running", "ending", "preparing", "ended", None, ""):
            for status in (
                {"launcher_state": bad_state, "active_run_id": None},
                {
                    "launcher_state": bad_state,
                    "active_run_id": None,
                    "launcher_allowed": {"prepare": {"ok": False}, "run": {"ok": False, "reason": "blocked"}},
                },
            ):
                ok, issues = obs_checks.confirm_run_reusable(
                    _FakeRun(launcher_ends=False, status=status),
                    clean_result,
                )
                self.assertFalse(ok, f"expected {bad_state!r} rejected")
                self.assertTrue(issues)

        # Even in "ready"/"unprepared", launcher_allowed.run.ok != True must be rejected.
        for idle_state in ("ready", "unprepared"):
            for bad_allowed in (
                {"prepare": {"ok": True}, "run": {"ok": False, "reason": "trace-enabled"}},
                {"prepare": {"ok": True}, "run": {}},
                {"prepare": {"ok": True}},
                None,
            ):
                ok, issues = obs_checks.confirm_run_reusable(
                    _FakeRun(
                        launcher_ends=False,
                        status={
                            "launcher_state": idle_state,
                            "active_run_id": None,
                            "launcher_allowed": bad_allowed,
                        },
                    ),
                    clean_result,
                )
                self.assertFalse(ok, f"expected bad launcher_allowed {bad_allowed!r} rejected")
                self.assertTrue(issues)

        # Lingering active_run_id, missing status, launcher_ends != False, missing result,
        # top-level and per-participant reap_unconfirmed must all be rejected.
        rejected_cases = [
            (_FakeRun(launcher_ends=False, status={"launcher_state": "ready", "active_run_id": "abc-1"}), clean_result),
            (_FakeRun(launcher_ends=False, status=None), clean_result),
            (_FakeRun(launcher_ends=True, status={"launcher_state": "ready", "active_run_id": None}), clean_result),
            (_FakeRun(launcher_ends=None, status={"launcher_state": "ready", "active_run_id": None}), clean_result),
            (_FakeRun(launcher_ends=False, status={"launcher_state": "ready", "active_run_id": None}), None),
            (
                _FakeRun(launcher_ends=False, status={"launcher_state": "ready", "active_run_id": None}),
                {"result": "passed", "ok": True, "reap_unconfirmed": True},
            ),
            (
                _FakeRun(launcher_ends=False, status={"launcher_state": "unprepared", "active_run_id": None}),
                {
                    "result": "passed",
                    "ok": True,
                    "participants": [{"name": "Engine", "reap_unconfirmed": True}],
                },
            ),
        ]
        for fake_run, res_payload in rejected_cases:
            ok, issues = obs_checks.confirm_run_reusable(fake_run, res_payload)
            self.assertFalse(ok, f"expected rejected for {fake_run.status!r} / {res_payload!r}")
            self.assertTrue(issues)


class ContinuousCasesSubprocessTest(unittest.TestCase):
    """End-to-end subprocess tests of `continuous_cases.py` via real `Serve` + mock NDJSON launcher."""

    def _run_batch(
        self,
        tmp_dir: pathlib.Path,
        *,
        out_name: str,
        cases: list[str],
        mock_cfg: dict[str, Any],
        extra_args: list[str] | None = None,
        optimize: bool = False,
    ) -> tuple[subprocess.CompletedProcess[str], dict[str, Any], list[dict[str, Any]]]:
        launcher = _make_mock_launcher(tmp_dir, "mock_serve_launcher", _MOCK_SERVE_LAUNCHER_BODY)
        cfg_file = tmp_dir / f"{out_name}.mock_cfg.json"
        log_file = tmp_dir / f"{out_name}.launch_log.jsonl"
        cfg_file.write_text(json.dumps(mock_cfg), encoding="utf-8")
        if log_file.exists():
            log_file.unlink()
        cases_file = tmp_dir / f"{out_name}.cases.json"
        cases_file.write_text(json.dumps(cases), encoding="utf-8")
        out_dir = tmp_dir / out_name

        env = _subproc_env()
        env["MOCK_SERVE_CONFIG"] = str(cfg_file)
        env["MOCK_SERVE_LOG"] = str(log_file)

        cmd = [sys.executable, "-S"]
        if optimize:
            cmd.append("-O")
        cmd.extend([
            str(_CONTINUOUS_SCRIPT),
            "--launch", str(launcher),
            "simulation.yaml",
            "--scenario", "cases.yaml",
            "--out", str(out_dir),
            "--cases-file", str(cases_file),
            *(extra_args or []),
        ])
        proc = subprocess.run(cmd, env=env, capture_output=True, text=True, check=False)
        results = json.loads((out_dir / "results.json").read_text(encoding="utf-8"))
        launched: list[dict[str, Any]] = []
        if log_file.is_file():
            for line in log_file.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    launched.append(json.loads(line))
        return proc, results, launched

    def test_100_cases_all_pass_and_missing_required_series_counterexample(self) -> None:
        cases = [f"case-{i:03d}" for i in range(1, 101)]
        with tempfile.TemporaryDirectory(prefix="vsil_c2_batch_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            # Positive control (also under -O to prove zero reliance on assert).
            proc, res, launched = self._run_batch(
                tmp_dir,
                out_name="all-pass",
                cases=cases,
                mock_cfg={},
                extra_args=["--require-var", "Engine.engine.speed", "--check-at-ms", "100"],
                optimize=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            self.assertTrue(res["overall"])
            self.assertEqual(res["planned"], 100)
            self.assertEqual(res["executed"], 100)
            self.assertEqual(res["unstarted"], 0)
            self.assertEqual(res["counts"], {"PASS": 100, "FAIL": 0, "ERROR": 0, "INCONCLUSIVE": 0})
            self.assertEqual(len(launched), 100)

            # Counterexample: required series omitted on case-050 -> INCONCLUSIVE & non-zero exit.
            proc_bad, res_bad, launched_bad = self._run_batch(
                tmp_dir,
                out_name="missing-series",
                cases=cases,
                mock_cfg={"omit_series_cases": ["case-050"]},
                extra_args=["--require-var", "Engine.engine.speed", "--check-at-ms", "100"],
            )
            self.assertEqual(proc_bad.returncode, 1)
            self.assertFalse(res_bad["overall"])
            self.assertEqual(res_bad["planned"], 100)
            self.assertEqual(res_bad["executed"], 100)
            self.assertEqual(res_bad["unstarted"], 0)
            self.assertEqual(res_bad["counts"], {"PASS": 99, "FAIL": 0, "ERROR": 0, "INCONCLUSIVE": 1})
            self.assertEqual(len(launched_bad), 100)
            self.assertEqual(res_bad["cases"][49]["case"], "case-050")
            self.assertEqual(res_bad["cases"][49]["status"], "INCONCLUSIVE")

    def test_100_cases_five_failures_continue_and_fail_fast(self) -> None:
        cases = [f"case-{i:03d}" for i in range(1, 101)]
        failing = ["case-020", "case-040", "case-060", "case-080", "case-100"]
        with tempfile.TemporaryDirectory(prefix="vsil_c2_fail_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            # Continue mode (default): 95 PASS, 5 FAIL, 0 unstarted, non-zero exit.
            proc, res, launched = self._run_batch(
                tmp_dir,
                out_name="continue-mode",
                cases=cases,
                mock_cfg={"fail_cases": failing},
            )
            self.assertEqual(proc.returncode, 1)
            self.assertFalse(res["overall"])
            self.assertEqual(res["planned"], 100)
            self.assertEqual(res["executed"], 100)
            self.assertEqual(res["unstarted"], 0)
            self.assertEqual(res["counts"], {"PASS": 95, "FAIL": 5, "ERROR": 0, "INCONCLUSIVE": 0})
            self.assertEqual(len(launched), 100)
            actual_failed = [r["case"] for r in res["cases"] if r["status"] == "FAIL"]
            self.assertEqual(actual_failed, failing)

            # Same input with --fail-fast: 19 PASS, 1 FAIL, 80 unstarted, 0 launches of case-021, non-zero exit.
            proc_ff, res_ff, launched_ff = self._run_batch(
                tmp_dir,
                out_name="fail-fast-mode",
                cases=cases,
                mock_cfg={"fail_cases": failing},
                extra_args=["--fail-fast"],
            )
            self.assertEqual(proc_ff.returncode, 1)
            self.assertFalse(res_ff["overall"])
            self.assertEqual(res_ff["planned"], 100)
            self.assertEqual(res_ff["executed"], 20)
            self.assertEqual(res_ff["unstarted"], 80)
            self.assertEqual(res_ff["counts"], {"PASS": 19, "FAIL": 1, "ERROR": 0, "INCONCLUSIVE": 0})
            launched_names = [entry["case"] for entry in launched_ff]
            self.assertEqual(len(launched_names), 20)
            self.assertNotIn("case-021", launched_names)

    def test_continue_mode_stops_on_case_21_reap_unconfirmed_and_launcher_ends(self) -> None:
        cases = [f"case-{i:03d}" for i in range(1, 101)]
        failing = ["case-020", "case-040", "case-060", "case-080", "case-100"]
        with tempfile.TemporaryDirectory(prefix="vsil_c2_reap_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            # Variant A: Serve detects reap_unconfirmed=True on case-021.
            proc_a, res_a, launched_a = self._run_batch(
                tmp_dir,
                out_name="reap-unconfirmed",
                cases=cases,
                mock_cfg={"fail_cases": failing, "reap_unconfirmed_cases": ["case-021"]},
            )
            self.assertEqual(proc_a.returncode, 1)
            self.assertFalse(res_a["overall"])
            self.assertEqual(res_a["planned"], 100)
            self.assertEqual(res_a["executed"], 21)
            self.assertEqual(res_a["unstarted"], 79)
            self.assertEqual(res_a["counts"], {"PASS": 19, "FAIL": 1, "ERROR": 1, "INCONCLUSIVE": 0})
            self.assertEqual(res_a["cases"][20]["case"], "case-021")
            self.assertEqual(res_a["cases"][20]["status"], "ERROR")
            self.assertFalse(res_a["cases"][20]["reap_confirmed"])
            self.assertNotIn("case-022", [entry["case"] for entry in launched_a])
            self.assertEqual(len(launched_a), 21)

            # Variant B: launcher_ends=True / launcher_state="ended" on case-021.
            proc_b, res_b, launched_b = self._run_batch(
                tmp_dir,
                out_name="launcher-ends",
                cases=cases,
                mock_cfg={"fail_cases": failing, "launcher_ends_cases": ["case-021"]},
            )
            self.assertEqual(proc_b.returncode, 1)
            self.assertFalse(res_b["overall"])
            self.assertEqual(res_b["planned"], 100)
            self.assertEqual(res_b["executed"], 21)
            self.assertEqual(res_b["unstarted"], 79)
            self.assertEqual(res_b["counts"], {"PASS": 19, "FAIL": 1, "ERROR": 1, "INCONCLUSIVE": 0})
            self.assertEqual(res_b["cases"][20]["case"], "case-021")
            self.assertEqual(res_b["cases"][20]["status"], "ERROR")
            self.assertFalse(res_b["cases"][20]["reusable"])
            self.assertNotIn("case-022", [entry["case"] for entry in launched_b])
            self.assertEqual(len(launched_b), 21)

    def test_single_rerun_by_case_name_preserves_original_outputs_and_empty_plan_fails(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_single_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            # Initial 3-case run where case-020 fails.
            proc1, res1, _ = self._run_batch(
                tmp_dir,
                out_name="orig-batch",
                cases=["case-019", "case-020", "case-021"],
                mock_cfg={"fail_cases": ["case-020"], "instance": "aaaa1111aaaa1111"},
            )
            self.assertEqual(proc1.returncode, 1)
            orig_results_path = tmp_dir / "orig-batch" / "results.json"
            orig_tl_path = tmp_dir / "orig-batch" / "case-020.timeline.json"
            orig_results_bytes = orig_results_path.read_bytes()
            orig_tl_bytes = orig_tl_path.read_bytes()
            orig_run_id = res1["cases"][1]["run"]

            # Single rerun of case-020 using --case into a fresh --out directory.
            launcher = _make_mock_launcher(tmp_dir, "mock_serve_launcher", _MOCK_SERVE_LAUNCHER_BODY)
            cfg_file = tmp_dir / "rerun.mock_cfg.json"
            log_file = tmp_dir / "rerun.launch_log.jsonl"
            cfg_file.write_text(json.dumps({"instance": "bbbb2222bbbb2222"}), encoding="utf-8")
            env = _subproc_env()
            env["MOCK_SERVE_CONFIG"] = str(cfg_file)
            env["MOCK_SERVE_LOG"] = str(log_file)
            rerun_out = tmp_dir / "replay-case-020"
            proc2 = subprocess.run(
                [
                    sys.executable, "-S", str(_CONTINUOUS_SCRIPT),
                    "--launch", str(launcher),
                    "simulation.yaml",
                    "--scenario", "cases.yaml",
                    "--case", "case-020",
                    "--out", str(rerun_out),
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc2.returncode, 0, proc2.stderr + proc2.stdout)
            res2 = json.loads((rerun_out / "results.json").read_text(encoding="utf-8"))
            self.assertTrue(res2["overall"])
            self.assertEqual(res2["planned"], 1)
            self.assertEqual(res2["executed"], 1)
            self.assertEqual(res2["unstarted"], 0)
            self.assertEqual(res2["cases"][0]["case"], "case-020")
            self.assertNotEqual(res2["cases"][0]["run"], orig_run_id)
            # Original results and timeline remain byte-for-byte untouched.
            self.assertEqual(orig_results_path.read_bytes(), orig_results_bytes)
            self.assertEqual(orig_tl_path.read_bytes(), orig_tl_bytes)

            # Reusing an existing --out directory must fail without modifying it.
            proc_reuse = subprocess.run(
                [
                    sys.executable, "-S", str(_CONTINUOUS_SCRIPT),
                    "--launch", str(launcher),
                    "simulation.yaml",
                    "--scenario", "cases.yaml",
                    "--case", "case-020",
                    "--out", str(tmp_dir / "orig-batch"),
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_reuse.returncode, 1)
            self.assertEqual(orig_results_path.read_bytes(), orig_results_bytes)

            # Empty planned case list -> non-zero exit (1).
            proc_empty, res_empty, launched_empty = self._run_batch(
                tmp_dir,
                out_name="empty-plan",
                cases=[],
                mock_cfg={},
            )
            self.assertEqual(proc_empty.returncode, 1)
            self.assertFalse(res_empty["overall"])
            self.assertEqual(res_empty["planned"], 0)
            self.assertEqual(len(launched_empty), 0)

            # Non-zero launcher exit on shutdown after cases pass -> overall=False, exit 1.
            proc_rc, res_rc, _ = self._run_batch(
                tmp_dir,
                out_name="nonzero-launcher-exit",
                cases=["case-001"],
                mock_cfg={"exit_code_on_shutdown": 2},
            )
            self.assertEqual(proc_rc.returncode, 1)
            self.assertFalse(res_rc["overall"])
            self.assertEqual(res_rc["launcher_returncode"], 2)

    def test_unprepared_idle_launcher_runs_all_cases_and_blocked_run_allowed_stops_batch(self) -> None:
        cases = ["case-001", "case-002", "case-003"]
        with tempfile.TemporaryDirectory(prefix="vsil_c2_unprepared_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            # Matches real `vehicle_sil_launch serve` without `prepare()`:
            # launcher_state == "unprepared" with launcher_allowed.run.ok == True.
            proc_ok, res_ok, launched_ok = self._run_batch(
                tmp_dir,
                out_name="unprepared-pass",
                cases=cases,
                mock_cfg={"idle_launcher_state": "unprepared", "include_launcher_allowed": True},
                extra_args=["--require-var", "Engine.engine.speed", "--check-at-ms", "100"],
            )
            self.assertEqual(proc_ok.returncode, 0, proc_ok.stderr + proc_ok.stdout)
            self.assertTrue(res_ok["overall"])
            self.assertEqual(res_ok["counts"], {"PASS": 3, "FAIL": 0, "ERROR": 0, "INCONCLUSIVE": 0})
            self.assertEqual(len(launched_ok), 3)

            # If launcher_allowed.run.ok becomes False after case-001, stop immediately before case-002.
            proc_blk, res_blk, launched_blk = self._run_batch(
                tmp_dir,
                out_name="blocked-run-allowed",
                cases=cases,
                mock_cfg={
                    "idle_launcher_state": "unprepared",
                    "include_launcher_allowed": True,
                    "run_allowed_by_case": {"case-001": False},
                },
            )
            self.assertEqual(proc_blk.returncode, 1)
            self.assertFalse(res_blk["overall"])
            self.assertEqual(res_blk["executed"], 1)
            self.assertEqual(res_blk["unstarted"], 2)
            self.assertEqual(res_blk["cases"][0]["status"], "ERROR")
            self.assertEqual(len(launched_blk), 1)


class RerunFromReportSubprocessTest(unittest.TestCase):
    """Verify `rerun_and_compare.py` report selection, argv insertion, cwd, and isolated output."""

    def test_rerun_inserts_extra_flags_after_run_for_new_and_legacy_formats(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_rerun_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            orig_dir = tmp_dir / "original"
            orig_dir.mkdir()
            launcher = _make_mock_launcher(tmp_dir, "mock_run_launcher", _MOCK_RUN_LAUNCHER_BODY)

            report = {
                "result": "failed",
                "runs": [
                    {"variant": "v1", "scenario": "cases.yaml", "case": "case-001", "result": "skipped"},
                    {
                        "variant": "v1",
                        "scenario": "cases.yaml",
                        "case": "case-020",
                        "result": "failed",
                        "rerun_args": ["run", "./-sim.yaml", "--variant=v1", "--scenario=cases.yaml", "--case=case-020"],
                    },
                    {
                        "variant": "v2",
                        "scenario": "cases.yaml",
                        "case": "case-020",
                        "result": "failed",
                        "rerun_args": ["run", "--variant=v2", "--scenario=cases.yaml", "--case=case-020", "--", "-sim.yaml"],
                    },
                ],
            }
            report_path = orig_dir / "report.json"
            report_bytes = json.dumps(report).encode("utf-8")
            report_path.write_bytes(report_bytes)

            for variant, out_name, expect_tail in [
                ("v1", "replay-new", ["./-sim.yaml", "--variant=v1", "--scenario=cases.yaml", "--case=case-020"]),
                ("v2", "replay-legacy", ["--variant=v2", "--scenario=cases.yaml", "--case=case-020", "--", "-sim.yaml"]),
            ]:
                log_path = tmp_dir / f"{out_name}.run_log.json"
                out_dir = tmp_dir / out_name
                env = _subproc_env()
                env["MOCK_RUN_LOG"] = str(log_path)
                env["MOCK_RUN_STATUS"] = "passed"
                proc = subprocess.run(
                    [
                        sys.executable, "-S", str(_RERUN_SCRIPT),
                        "--launch", str(launcher),
                        "--report", str(report_path),
                        "--case", "case-020",
                        "--variant", variant,
                        "--record", "Hydraulic.pressure",
                        "--record-events",
                        "--out", str(out_dir),
                        "--json",
                    ],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
                payload = json.loads(proc.stdout)
                self.assertEqual(payload["verdict"], "PASS")
                recorded = json.loads(log_path.read_text(encoding="utf-8"))
                self.assertEqual(pathlib.Path(recorded["cwd"]).resolve(), orig_dir.resolve())
                self.assertEqual(
                    recorded["argv"],
                    [
                        "run",
                        "--json",
                        "--timeline", str((out_dir / "record.timeline.json").resolve()),
                        "--record", "Hydraulic.pressure",
                        "--record-events",
                        *expect_tail,
                    ],
                )
                self.assertTrue((out_dir / "result.json").is_file())
                self.assertTrue((out_dir / "record.timeline.json").is_file())
                self.assertEqual(report_path.read_bytes(), report_bytes)

            # Ambiguous selection (--case case-020 without --variant) is rejected cleanly.
            with self.assertRaises(ValueError):
                rnc.select_failed_run(report, case="case-020")
            # Non-failed selection (case-001 skipped) is rejected cleanly.
            with self.assertRaises(ValueError):
                rnc.select_failed_run(report, case="case-001")


class R05AndSignatureMatrixTest(unittest.TestCase):
    """Independent-oracle tests for all R05 counterexamples, exact sample proof, and signature matrix."""

    def test_valid_zoh_zero_change_interval_accepted(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_zoh_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            v1, s1 = _sampled_series("Hydraulic.pressure", [[0.0, 160.0]], last_ms=200.0, samples=21)
            v2, s2 = _sampled_series("Hydraulic.command", [[0.0, 100.0]], last_ms=200.0, samples=21)
            doc = _make_timeline_dict(recorded_to_ms=200.0, scenario_status="passed", variables=[v1, v2], series=[s1, s2])
            tl_a = _write_timeline(tmp_dir / "a.timeline.json", doc)
            tl_b = _write_timeline(tmp_dir / "b.timeline.json", doc)

            # Confirm window [50, 100] truly has 0 change-points (pure ZOH hold).
            with Timeline.load(tl_a) as tl:
                w = tl.window(from_ms=50.0, to_ms=100.0, variables=["Hydraulic.pressure"], include_events=False)
                self.assertEqual(w["series"][0]["total"], 0)

            proc = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_a),
                    "--compare-rerun", str(tl_b),
                    "--require-var", "Hydraulic.pressure",
                    "--require-var", "Hydraulic.command",
                    "--from-ms", "50", "--to-ms", "100",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.pressure>=150",
                    "--json",
                ],
                optimize=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            res = json.loads(proc.stdout)
            self.assertEqual(res["verdict"], "PASS")
            self.assertTrue(res["ok"])

    def test_r05_counterexamples_rejected(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_r05_") as tmp:
            tmp_dir = pathlib.Path(tmp)

            # 1. Recording ends before required timestamp (recorded_to_ms=80 < 100).
            tl_short = _make_hydraulic_timeline(
                tmp_dir / "short.timeline.json", pressure=160.0, scenario_status="passed", recorded_to_ms=80.0
            )
            tl_good = _make_hydraulic_timeline(
                tmp_dir / "good.timeline.json", pressure=160.0, scenario_status="passed", recorded_to_ms=200.0
            )
            proc = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_good),
                    "--compare-rerun", str(tl_short),
                    "--require-var", "Hydraulic.pressure",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.pressure>=150",
                    "--json",
                ],
            )
            self.assertEqual(proc.returncode, 1)
            self.assertEqual(json.loads(proc.stdout)["verdict"], "INCONCLUSIVE")

            # 2. Unknown / typo series name (even though diff_timelines returns identical=True).
            self.assertTrue(diff_timelines(tl_good, tl_good, variables=["Hydraulic.presure"])["identical"])
            proc = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_good),
                    "--compare-rerun", str(tl_good),
                    "--require-var", "Hydraulic.presure",
                    "--check-at-ms", "100",
                    "--json",
                ],
            )
            self.assertEqual(proc.returncode, 1)
            self.assertEqual(json.loads(proc.stdout)["verdict"], "INCONCLUSIVE")

            # 3. Both-sided missing sampled series.
            tl_no_vc_a = _make_hydraulic_timeline(
                tmp_dir / "no_vc_a.timeline.json", pressure=160.0, valve_current=None, scenario_status="passed"
            )
            tl_no_vc_b = _make_hydraulic_timeline(
                tmp_dir / "no_vc_b.timeline.json", pressure=160.0, valve_current=None, scenario_status="passed"
            )
            proc = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_no_vc_a),
                    "--compare-rerun", str(tl_no_vc_b),
                    "--require-var", "Hydraulic.valve_current",
                    "--check-at-ms", "100",
                    "--json",
                ],
            )
            self.assertEqual(proc.returncode, 1)
            self.assertEqual(json.loads(proc.stdout)["verdict"], "INCONCLUSIVE")

            # 4. One-sided missing sampled series.
            proc = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_good),
                    "--compare-rerun", str(tl_no_vc_b),
                    "--require-var", "Hydraulic.valve_current",
                    "--check-at-ms", "100",
                    "--json",
                ],
            )
            self.assertEqual(proc.returncode, 1)
            self.assertEqual(json.loads(proc.stdout)["verdict"], "INCONCLUSIVE")

            # 5. Both-sided identical FAIL must NOT be accepted as PASS.
            tl_fail = _make_hydraulic_timeline(
                tmp_dir / "fail.timeline.json", pressure=110.0, scenario_status="failed"
            )
            self.assertTrue(diff_timelines(tl_fail, tl_fail, variables=["Hydraulic.pressure"])["identical"])
            proc = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_fail),
                    "--compare-rerun", str(tl_fail),
                    "--require-var", "Hydraulic.pressure",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.pressure>=150",
                    "--json",
                ],
            )
            self.assertEqual(proc.returncode, 1)
            res_same_fail = json.loads(proc.stdout)
            self.assertFalse(res_same_fail["ok"])
            self.assertEqual(res_same_fail["verdict"], "REPRODUCED_SIGNATURE_FAIL")

            # 6. Both-sided short total sample count (samples=3 < min_samples=10) rejected;
            #    samples=21 >= 10 with 1 change-point accepted.
            tl_few = _make_hydraulic_timeline(
                tmp_dir / "few.timeline.json", pressure=160.0, scenario_status="passed", samples=3
            )
            proc = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_few),
                    "--compare-rerun", str(tl_few),
                    "--require-var", "Hydraulic.pressure",
                    "--min-samples", "Hydraulic.pressure=10",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.pressure>=150",
                    "--json",
                ],
            )
            self.assertEqual(proc.returncode, 1)
            self.assertEqual(json.loads(proc.stdout)["verdict"], "INCONCLUSIVE")

            proc_ok = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_good),
                    "--compare-rerun", str(tl_good),
                    "--require-var", "Hydraulic.pressure",
                    "--min-samples", "Hydraulic.pressure=10",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.pressure>=150",
                    "--json",
                ],
            )
            self.assertEqual(proc_ok.returncode, 0, proc_ok.stderr + proc_ok.stdout)
            self.assertEqual(json.loads(proc_ok.stdout)["verdict"], "PASS")

            # 7. Empty required variable set -> REJECTED.
            proc_empty = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_good),
                    "--compare-rerun", str(tl_good),
                    "--check-at-ms", "100",
                    "--json",
                ],
            )
            self.assertEqual(proc_empty.returncode, 1)
            self.assertEqual(json.loads(proc_empty.stdout)["verdict"], "INCONCLUSIVE")

            # 8. Dropped gap overlapping checked window -> REJECTED.
            v_drop, s_drop = _sampled_series("Hydraulic.pressure", [[0.0, 160.0]], last_ms=200.0, samples=21)
            tl_dropped = _write_timeline(
                tmp_dir / "dropped.timeline.json",
                _make_timeline_dict(
                    recorded_to_ms=200.0,
                    scenario_status="passed",
                    variables=[v_drop],
                    series=[s_drop],
                    dropped=[{
                        "variable": "Hydraulic.pressure",
                        "source": "sampled",
                        "dropped": 4,
                        "dropped_from_ms": 80.0,
                        "dropped_before_ms": 120.0,
                    }],
                ),
            )
            proc_drop = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_good),
                    "--compare-rerun", str(tl_dropped),
                    "--require-var", "Hydraulic.pressure",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.pressure>=150",
                    "--json",
                ],
            )
            self.assertEqual(proc_drop.returncode, 1)
            self.assertEqual(json.loads(proc_drop.stdout)["verdict"], "INCONCLUSIVE")

    def test_availability_checked_only_for_declared_active_series(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_avail_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            # Series with held value=160 at 100 ms, but BOTH sides are inactive at 100 ms.
            v_inact, s_inact = _sampled_series(
                "Receiver.rx.pressure",
                [[0.0, 160.0]],
                last_ms=200.0,
                samples=21,
                availability=[{"at_ms": 0.0, "state": "inactive"}],
            )
            # Ordinary series with NO availability metadata at all.
            v_ord, s_ord = _sampled_series(
                "Hydraulic.command",
                [[0.0, 100.0]],
                last_ms=200.0,
                samples=21,
            )
            tl_inactive = _write_timeline(
                tmp_dir / "inactive.timeline.json",
                _make_timeline_dict(
                    recorded_to_ms=200.0,
                    scenario_status="passed",
                    variables=[v_inact, v_ord],
                    series=[s_inact, s_ord],
                ),
            )

            # Both sides inactive on a --require-active-var -> REJECTED despite held value 160!
            proc_bad = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_inactive),
                    "--compare-rerun", str(tl_inactive),
                    "--require-var", "Receiver.rx.pressure",
                    "--require-var", "Hydraulic.command",
                    "--require-active-var", "Receiver.rx.pressure",
                    "--check-at-ms", "100",
                    "--expect", "Receiver.rx.pressure>=150",
                    "--json",
                ],
            )
            self.assertEqual(proc_bad.returncode, 1)
            self.assertEqual(json.loads(proc_bad.stdout)["verdict"], "INCONCLUSIVE")

            # Active on Receiver.rx.pressure, NO availability on ordinary Hydraulic.command -> ACCEPTED!
            v_act, s_act = _sampled_series(
                "Receiver.rx.pressure",
                [[0.0, 160.0]],
                last_ms=200.0,
                samples=21,
                availability=[{"at_ms": 0.0, "state": "inactive"}, {"at_ms": 50.0, "state": "active"}],
            )
            tl_active = _write_timeline(
                tmp_dir / "active.timeline.json",
                _make_timeline_dict(
                    recorded_to_ms=200.0,
                    scenario_status="passed",
                    variables=[v_act, v_ord],
                    series=[s_act, s_ord],
                ),
            )
            proc_ok = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_active),
                    "--compare-rerun", str(tl_active),
                    "--require-var", "Receiver.rx.pressure",
                    "--require-var", "Hydraulic.command",
                    "--require-active-var", "Receiver.rx.pressure",
                    "--check-at-ms", "100",
                    "--expect", "Receiver.rx.pressure>=150",
                    "--json",
                ],
            )
            self.assertEqual(proc_ok.returncode, 0, proc_ok.stderr + proc_ok.stdout)
            self.assertEqual(json.loads(proc_ok.stdout)["verdict"], "PASS")

            # Availability dropped gap overlapping checked window -> REJECTED.
            tl_av_drop = _write_timeline(
                tmp_dir / "avail_drop.timeline.json",
                _make_timeline_dict(
                    recorded_to_ms=200.0,
                    scenario_status="passed",
                    variables=[v_act, v_ord],
                    series=[s_act, s_ord],
                    availability_dropped=[{
                        "variable": "Receiver.rx.pressure",
                        "dropped": 2,
                        "dropped_from_ms": 80.0,
                        "dropped_before_ms": 120.0,
                    }],
                ),
            )
            proc_av_drop = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_active),
                    "--compare-rerun", str(tl_av_drop),
                    "--require-var", "Receiver.rx.pressure",
                    "--require-active-var", "Receiver.rx.pressure",
                    "--check-at-ms", "100",
                    "--expect", "Receiver.rx.pressure>=150",
                    "--json",
                ],
            )
            self.assertEqual(proc_av_drop.returncode, 1)
            self.assertEqual(json.loads(proc_av_drop.stdout)["verdict"], "INCONCLUSIVE")

    def test_exact_sample_proof_accepts_valid_and_rejects_cross_run_and_missing(self) -> None:
        proof_a = {
            "run": "run-A",
            "peer": "Hydraulic",
            "incarnation": "inc-A",
            "connection_id": 1,
            "sequence": 11,
            "time_ns": 100_000_000,
            "values": {"pressure": 160.0, "command": 100.0},
        }
        proof_b = {
            "run": "run-B",
            "peer": "Hydraulic",
            "incarnation": "inc-B",
            "connection_id": 2,
            "sequence": 11,
            "time_ns": 100_000_000,
            "values": {"pressure": 160.0, "command": 100.0},
        }

        # Direct unit checks.
        self.assertTrue(
            obs_checks.verify_sample_evidence(
                proof_a,
                expected_run="run-A",
                expected_peer="Hydraulic",
                expected_time_ns=100_000_000,
                expected_values={"pressure": 160.0, "command": 100.0},
            )["ok"]
        )
        # Cross-Run reuse (Run A's proof supplied for Run B) -> REJECTED.
        cross = obs_checks.verify_sample_evidence(
            proof_a,
            expected_run="run-B",
            expected_peer="Hydraulic",
            expected_time_ns=100_000_000,
        )
        self.assertFalse(cross["ok"])
        self.assertTrue(any("cross_run_evidence" in item for item in cross["issues"]))
        # Missing proof -> REJECTED.
        self.assertFalse(
            obs_checks.verify_sample_evidence(None, expected_run="run-B", expected_peer="Hydraulic")["ok"]
        )
        # Bool sequence -> REJECTED.
        bad_seq = dict(proof_b, sequence=True)
        self.assertFalse(
            obs_checks.verify_sample_evidence(bad_seq, expected_run="run-B", expected_peer="Hydraulic")["ok"]
        )

        # CLI subprocess checks with distinct Run A / Run B proofs vs cross-Run reuse.
        with tempfile.TemporaryDirectory(prefix="vsil_c2_proof_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            tl_ok = _make_hydraulic_timeline(tmp_dir / "ok.timeline.json", pressure=160.0, scenario_status="passed")
            pa_file = tmp_dir / "proof_a.json"
            pb_file = tmp_dir / "proof_b.json"
            pa_file.write_text(json.dumps(proof_a), encoding="utf-8")
            pb_file.write_text(json.dumps(proof_b), encoding="utf-8")

            # Valid distinct proofs -> PASS (exit 0).
            proc_valid = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_ok),
                    "--compare-rerun", str(tl_ok),
                    "--require-var", "Hydraulic.pressure",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.pressure>=150",
                    "--original-sample-proof", str(pa_file),
                    "--original-run-id", "run-A",
                    "--original-peer", "Hydraulic",
                    "--rerun-sample-proof", str(pb_file),
                    "--rerun-run-id", "run-B",
                    "--rerun-peer", "Hydraulic",
                    "--expected-sample-time-ns", "100000000",
                    "--json",
                ],
            )
            self.assertEqual(proc_valid.returncode, 0, proc_valid.stderr + proc_valid.stdout)
            self.assertEqual(json.loads(proc_valid.stdout)["verdict"], "PASS")

            # Cross-Run proof reuse (proof_a reused as rerun proof for run-B) -> INCONCLUSIVE (exit 1).
            proc_cross = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_ok),
                    "--compare-rerun", str(tl_ok),
                    "--require-var", "Hydraulic.pressure",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.pressure>=150",
                    "--original-sample-proof", str(pa_file),
                    "--original-run-id", "run-A",
                    "--original-peer", "Hydraulic",
                    "--rerun-sample-proof", str(pa_file),
                    "--rerun-run-id", "run-B",
                    "--rerun-peer", "Hydraulic",
                    "--expected-sample-time-ns", "100000000",
                    "--json",
                ],
            )
            self.assertEqual(proc_cross.returncode, 1)
            self.assertEqual(json.loads(proc_cross.stdout)["verdict"], "INCONCLUSIVE")

            # Missing rerun proof when rerun-run-id is required -> INCONCLUSIVE (exit 1).
            proc_missing = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_ok),
                    "--compare-rerun", str(tl_ok),
                    "--require-var", "Hydraulic.pressure",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.pressure>=150",
                    "--rerun-run-id", "run-B",
                    "--rerun-peer", "Hydraulic",
                    "--json",
                ],
            )
            self.assertEqual(proc_missing.returncode, 1)
            self.assertEqual(json.loads(proc_missing.stdout)["verdict"], "INCONCLUSIVE")

    def test_hydraulic_100ms_cause_signature_matrix(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_matrix_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            orig_fail = _make_hydraulic_timeline(
                tmp_dir / "orig_fail.timeline.json",
                pressure=110.0, command=100.0, valve_current=0.0, pump_speed=1800.0,
                scenario_status="failed",
            )
            same_fault = _make_hydraulic_timeline(
                tmp_dir / "same_fault.timeline.json",
                pressure=110.0, command=100.0, valve_current=0.0, pump_speed=1800.0,
                scenario_status="failed",
            )
            diff_fault = _make_hydraulic_timeline(
                tmp_dir / "diff_fault.timeline.json",
                pressure=110.0, command=100.0, valve_current=20.0, pump_speed=900.0,
                scenario_status="failed",
            )
            fixed_run = _make_hydraulic_timeline(
                tmp_dir / "fixed_run.timeline.json",
                pressure=160.0, command=100.0, valve_current=20.0, pump_speed=1800.0,
                scenario_status="passed",
            )
            missing_vc = _make_hydraulic_timeline(
                tmp_dir / "missing_vc.timeline.json",
                pressure=110.0, command=100.0, valve_current=None, pump_speed=1800.0,
                scenario_status="failed",
            )

            common_flags = [
                "--require-var", "Hydraulic.pressure",
                "--require-var", "Hydraulic.command",
                "--require-var", "Hydraulic.valve_current",
                "--require-var", "Hydraulic.pump_speed",
                "--check-at-ms", "100",
                "--expect", "Hydraulic.pressure>=150",
                "--signature-var", "Hydraulic.command",
                "--signature-var", "Hydraulic.valve_current",
                "--signature-var", "Hydraulic.pump_speed",
                "--json",
            ]

            # 1. Same fault -> REPRODUCED_SIGNATURE_FAIL (non-PASS, exit 1).
            p1 = _run_py_s(_RERUN_SCRIPT, ["--compare-original", str(orig_fail), "--compare-rerun", str(same_fault), *common_flags])
            self.assertEqual(p1.returncode, 1)
            j1 = json.loads(p1.stdout)
            self.assertEqual(j1["verdict"], "REPRODUCED_SIGNATURE_FAIL")
            self.assertFalse(j1["ok"])
            self.assertTrue(j1["comparison"]["signature_comparison"]["matched"])

            # 2. Different fault, same pressure -> DIFFERENT_SIGNATURE_FAIL (non-PASS, exit 1).
            p2 = _run_py_s(_RERUN_SCRIPT, ["--compare-original", str(orig_fail), "--compare-rerun", str(diff_fault), *common_flags])
            self.assertEqual(p2.returncode, 1)
            j2 = json.loads(p2.stdout)
            self.assertEqual(j2["verdict"], "DIFFERENT_SIGNATURE_FAIL")
            self.assertFalse(j2["ok"])
            self.assertFalse(j2["comparison"]["signature_comparison"]["matched"])
            diff_vars = {d["variable"] for d in j2["comparison"]["signature_comparison"]["differences"]}
            self.assertEqual(diff_vars, {"Hydraulic.valve_current", "Hydraulic.pump_speed"})

            # 3. Fixed run -> PASS (exit 0).
            p3 = _run_py_s(_RERUN_SCRIPT, ["--compare-original", str(orig_fail), "--compare-rerun", str(fixed_run), *common_flags])
            self.assertEqual(p3.returncode, 0, p3.stderr + p3.stdout)
            j3 = json.loads(p3.stdout)
            self.assertEqual(j3["verdict"], "PASS")
            self.assertTrue(j3["ok"])

            # 4. Missing valve_current -> INCONCLUSIVE (exit 1).
            p4 = _run_py_s(_RERUN_SCRIPT, ["--compare-original", str(orig_fail), "--compare-rerun", str(missing_vc), *common_flags])
            self.assertEqual(p4.returncode, 1)
            j4 = json.loads(p4.stdout)
            self.assertEqual(j4["verdict"], "INCONCLUSIVE")
            self.assertFalse(j4["ok"])

            # 5. Free-run timelines (scenario=None) with no --expect and no --rerun-result -> INCONCLUSIVE (exit 1).
            v_p, s_p = _sampled_series("Hydraulic.pressure", [[0.0, 160.0]], last_ms=200.0, samples=21)
            free_doc = _make_timeline_dict(recorded_to_ms=200.0, variables=[v_p], series=[s_p])
            free_doc["scenario"] = None
            tl_free = _write_timeline(tmp_dir / "free.timeline.json", free_doc)
            p5 = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_free),
                    "--compare-rerun", str(tl_free),
                    "--require-var", "Hydraulic.pressure",
                    "--check-at-ms", "100",
                    "--json",
                ],
            )
            self.assertEqual(p5.returncode, 1)
            j5 = json.loads(p5.stdout)
            self.assertEqual(j5["verdict"], "INCONCLUSIVE")
            self.assertFalse(j5["ok"])


class AdversarialRegressionTest(unittest.TestCase):
    """Permanent regression tests for review/challenge findings 1-6 (python3 -S and -O safe)."""

    def test_01_sample_proof_rejects_duplicate_run_id_empty_values_and_wrong_values(self) -> None:
        base_a = {
            "run": "run-1",
            "peer": "Hydraulic",
            "incarnation": "inc-1",
            "connection_id": 1,
            "sequence": 11,
            "time_ns": 100_000_000,
            "values": {"pressure": 160.0, "command": 100.0},
        }
        # Unit checks on verify_sample_evidence.
        empty_chk = obs_checks.verify_sample_evidence(
            dict(base_a, values={}),
            expected_run="run-1",
            expected_peer="Hydraulic",
        )
        self.assertFalse(empty_chk["ok"])
        self.assertTrue(any("invalid_values" in issue for issue in empty_chk["issues"]))

        null_only_chk = obs_checks.verify_sample_evidence(
            dict(base_a, values={"pressure": None}),
            expected_run="run-1",
            expected_peer="Hydraulic",
        )
        self.assertFalse(null_only_chk["ok"])

        wrong_exp_chk = obs_checks.verify_sample_evidence(
            dict(base_a, values={"pressure": -9999.0}),
            expected_run="run-1",
            expected_peer="Hydraulic",
            required_value_keys=["pressure"],
            expectations=[obs_checks.parse_expectation("Hydraulic.pressure>=150")],
        )
        self.assertFalse(wrong_exp_chk["ok"])
        self.assertTrue(any("expectation_failed" in issue for issue in wrong_exp_chk["issues"]))

        # Unrelated peer expectation does not falsely reject a valid Hydraulic proof.
        other_peer_chk = obs_checks.verify_sample_evidence(
            base_a,
            expected_run="run-1",
            expected_peer="Hydraulic",
            required_value_keys=["pressure"],
            expectations=[
                obs_checks.parse_expectation("Hydraulic.pressure>=150"),
                obs_checks.parse_expectation("Dashboard.speed>=500"),
            ],
        )
        self.assertTrue(other_peer_chk["ok"], other_peer_chk)

        with tempfile.TemporaryDirectory(prefix="vsil_c2_proof_reg_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            tl_pass = _make_hydraulic_timeline(
                tmp_dir / "pass.timeline.json", pressure=160.0, scenario_status="passed"
            )
            tl_fail = _make_hydraulic_timeline(
                tmp_dir / "fail.timeline.json", pressure=110.0, scenario_status="failed"
            )
            p_run1 = tmp_dir / "p_run1.json"
            p_run1.write_text(json.dumps(base_a), encoding="utf-8")
            p_run1_empty = tmp_dir / "p_run1_empty.json"
            p_run1_empty.write_text(json.dumps(dict(base_a, values={})), encoding="utf-8")
            p_run2_bad = tmp_dir / "p_run2_bad.json"
            p_run2_bad.write_text(
                json.dumps(dict(base_a, run="run-2", incarnation="inc-2", values={"pressure": -9999.0})),
                encoding="utf-8",
            )
            p_run2_missing_key = tmp_dir / "p_run2_missing_key.json"
            p_run2_missing_key.write_text(
                json.dumps(dict(base_a, run="run-2", incarnation="inc-2", values={"command": 100.0})),
                encoding="utf-8",
            )
            p_run1_fail = tmp_dir / "p_run1_fail.json"
            p_run1_fail.write_text(
                json.dumps(dict(base_a, run="run-1", values={"pressure": 110.0, "command": 100.0})),
                encoding="utf-8",
            )
            p_run2_ok = tmp_dir / "p_run2_ok.json"
            p_run2_ok.write_text(
                json.dumps(dict(base_a, run="run-2", incarnation="inc-2", values={"pressure": 160.0, "command": 100.0})),
                encoding="utf-8",
            )

            # 1a. Equal Run IDs across original and rerun (--original-run-id run-1 --rerun-run-id run-1) -> INCONCLUSIVE.
            proc_same = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_pass),
                    "--compare-rerun", str(tl_pass),
                    "--require-var", "Hydraulic.pressure",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.pressure>=150",
                    "--original-sample-proof", str(p_run1),
                    "--original-run-id", "run-1",
                    "--original-peer", "Hydraulic",
                    "--rerun-sample-proof", str(p_run1),
                    "--rerun-run-id", "run-1",
                    "--rerun-peer", "Hydraulic",
                    "--json",
                ],
                optimize=True,
            )
            self.assertEqual(proc_same.returncode, 1)
            j_same = json.loads(proc_same.stdout)
            self.assertEqual(j_same["verdict"], "INCONCLUSIVE")
            self.assertFalse(j_same["ok"])
            self.assertIn("cross_run", j_same["comparison"]["sample_proofs"])

            # 1b. Empty values={} on original proof + wrong value (-9999) on rerun proof -> INCONCLUSIVE.
            proc_bad_vals = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_pass),
                    "--compare-rerun", str(tl_pass),
                    "--require-var", "Hydraulic.pressure",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.pressure>=150",
                    "--original-sample-proof", str(p_run1_empty),
                    "--original-run-id", "run-1",
                    "--original-peer", "Hydraulic",
                    "--rerun-sample-proof", str(p_run2_bad),
                    "--rerun-run-id", "run-2",
                    "--rerun-peer", "Hydraulic",
                    "--json",
                ],
                optimize=True,
            )
            self.assertEqual(proc_bad_vals.returncode, 1)
            j_bad = json.loads(proc_bad_vals.stdout)
            self.assertEqual(j_bad["verdict"], "INCONCLUSIVE")
            self.assertFalse(j_bad["comparison"]["sample_proofs"]["original"]["ok"])
            self.assertFalse(j_bad["comparison"]["sample_proofs"]["rerun"]["ok"])

            # 1c. Missing required key on rerun proof (even without --expect) -> INCONCLUSIVE.
            proc_missing_key = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_pass),
                    "--compare-rerun", str(tl_pass),
                    "--require-var", "Hydraulic.pressure",
                    "--check-at-ms", "100",
                    "--original-sample-proof", str(p_run1),
                    "--original-run-id", "run-1",
                    "--original-peer", "Hydraulic",
                    "--rerun-sample-proof", str(p_run2_missing_key),
                    "--rerun-run-id", "run-2",
                    "--rerun-peer", "Hydraulic",
                    "--json",
                ],
            )
            self.assertEqual(proc_missing_key.returncode, 1)
            self.assertEqual(json.loads(proc_missing_key.stdout)["verdict"], "INCONCLUSIVE")

            # 1d. Positive control: failed original proof (pressure=110) + fixed rerun proof (pressure=160) -> PASS.
            proc_fixed = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_fail),
                    "--compare-rerun", str(tl_pass),
                    "--require-var", "Hydraulic.pressure",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.pressure>=150",
                    "--original-sample-proof", str(p_run1_fail),
                    "--original-run-id", "run-1",
                    "--original-peer", "Hydraulic",
                    "--rerun-sample-proof", str(p_run2_ok),
                    "--rerun-run-id", "run-2",
                    "--rerun-peer", "Hydraulic",
                    "--json",
                ],
                optimize=True,
            )
            self.assertEqual(proc_fixed.returncode, 0, proc_fixed.stderr + proc_fixed.stdout)
            self.assertEqual(json.loads(proc_fixed.stdout)["verdict"], "PASS")

    def test_02_failed_scenario_status_never_overridden_by_expect(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_scn_override_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            tl_fail_a = _make_hydraulic_timeline(
                tmp_dir / "fail_a.timeline.json", pressure=110.0, command=100.0, scenario_status="failed"
            )
            tl_fail_b = _make_hydraulic_timeline(
                tmp_dir / "fail_b.timeline.json", pressure=110.0, command=100.0, scenario_status="failed"
            )
            tl_stopped = _make_hydraulic_timeline(
                tmp_dir / "stopped.timeline.json", pressure=160.0, command=100.0, scenario_status="stopped"
            )

            # Passing --expect Hydraulic.command==100 MUST NOT upgrade scenario.status=="failed" to PASS.
            proc = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_fail_a),
                    "--compare-rerun", str(tl_fail_b),
                    "--require-var", "Hydraulic.command",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.command==100",
                    "--json",
                ],
                optimize=True,
            )
            self.assertEqual(proc.returncode, 1)
            payload = json.loads(proc.stdout)
            self.assertFalse(payload["ok"])
            self.assertEqual(payload["verdict"], "REPRODUCED_SIGNATURE_FAIL")
            self.assertEqual(payload["comparison"]["original_outcome"], "failed")
            self.assertEqual(payload["comparison"]["rerun_outcome"], "failed")

            # Explicit --rerun-result passed on a scenario.status=="failed" timeline must also NOT upgrade to PASS.
            proc_exp = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_fail_a),
                    "--compare-rerun", str(tl_fail_b),
                    "--require-var", "Hydraulic.command",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.command==100",
                    "--original-result", "failed",
                    "--rerun-result", "passed",
                    "--json",
                ],
            )
            self.assertEqual(proc_exp.returncode, 1)
            self.assertEqual(json.loads(proc_exp.stdout)["verdict"], "REPRODUCED_SIGNATURE_FAIL")

            # Non-passed scenario.status=="stopped" with passing --expect -> INCONCLUSIVE (never PASS).
            proc_stop = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_fail_a),
                    "--compare-rerun", str(tl_stopped),
                    "--require-var", "Hydraulic.command",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.command==100",
                    "--json",
                ],
            )
            self.assertEqual(proc_stop.returncode, 1)
            self.assertEqual(json.loads(proc_stop.stdout)["verdict"], "INCONCLUSIVE")

    def test_03_combined_report_and_compare_gates_all_rerun_launcher_errors(self) -> None:
        fault_launcher_body = """\
#!/usr/bin/env python3
import json
import os
import pathlib
import sys


def main():
    argv = sys.argv[1:]
    tl_path = None
    for i, tok in enumerate(argv):
        if tok == "--timeline" and i + 1 < len(argv):
            tl_path = pathlib.Path(argv[i + 1])
    mode = os.environ["MOCK_FAULT_MODE"]
    if tl_path is not None and mode != "missing_timeline":
        doc = {
            "vehicle_sil_timeline": 2,
            "vehicle_sil": "0.14.0",
            "file": "sim.yaml",
            "variant": None,
            "params": [],
            "time_step_ms": 10,
            "scenario": {
                "file": "cases.yaml",
                "name": "case-020",
                "status": "passed",
                "over_at_ms": 200.0,
                "end_ms": None,
            },
            "recorded_to_ms": 200.0,
            "variables": [
                {
                    "name": "Hydraulic.pressure",
                    "participant": "Hydraulic",
                    "type": "double",
                    "causality": "output",
                    "unit": "bar",
                }
            ],
            "steps": [],
            "series": [
                {
                    "variable": "Hydraulic.pressure",
                    "source": "sampled",
                    "encoding": "changes",
                    "first_ms": 0.0,
                    "last_ms": 200.0,
                    "samples": 21,
                    "points": [[0.0, 160.0]],
                }
            ],
            "lines": [],
            "findings": [],
            "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
        }
        tl_path.write_text(json.dumps(doc), encoding="utf-8")

    if mode == "parse_error":
        sys.stdout.write("NOT JSON AT ALL\\n")
        sys.exit(2)
    if mode == "timeline_write_error":
        sys.stdout.write(json.dumps({
            "result": "passed",
            "ok": False,
            "findings": [{"code": "timeline-write", "message": "disk full"}],
        }) + "\\n")
        sys.exit(1)
    if mode == "missing_timeline":
        sys.stdout.write(json.dumps({"result": "passed", "ok": True, "findings": []}) + "\\n")
        sys.exit(0)
    if mode == "result_error":
        sys.stdout.write(json.dumps({"result": "error", "ok": False, "findings": []}) + "\\n")
        sys.exit(1)
    if mode == "passed_not_ok_rc1":
        sys.stdout.write(json.dumps({"result": "passed", "ok": False, "findings": []}) + "\\n")
        sys.exit(1)
    if mode == "passed_not_ok_rc0":
        sys.stdout.write(json.dumps({"result": "passed", "ok": False, "findings": []}) + "\\n")
        sys.exit(0)
    if mode == "interrupted":
        sys.stdout.write(json.dumps({"result": "interrupted", "ok": False, "findings": []}) + "\\n")
        sys.exit(1)
    if mode == "clean_pass":
        sys.stdout.write(json.dumps({"result": "passed", "ok": True, "findings": []}) + "\\n")
        sys.exit(0)
    sys.exit(99)


if __name__ == "__main__":
    main()
"""
        with tempfile.TemporaryDirectory(prefix="vsil_c2_comb_err_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            launcher = _make_mock_launcher(tmp_dir, "mock_fault_launcher", fault_launcher_body)
            orig_tl = _make_hydraulic_timeline(
                tmp_dir / "orig_fail.timeline.json", pressure=110.0, scenario_status="failed"
            )
            report_path = tmp_dir / "report.json"
            report_path.write_text(
                json.dumps({
                    "result": "failed",
                    "runs": [{
                        "case": "case-020",
                        "variant": None,
                        "scenario": "cases.yaml",
                        "result": "failed",
                        "rerun_args": ["run", "sim.yaml", "--scenario=cases.yaml", "--case=case-020"],
                    }],
                }),
                encoding="utf-8",
            )

            expected_modes = [
                ("parse_error", 1, "ERROR"),
                ("timeline_write_error", 1, "ERROR"),
                ("missing_timeline", 1, "ERROR"),
                ("result_error", 1, "INCONCLUSIVE"),
                ("passed_not_ok_rc1", 1, "INCONCLUSIVE"),
                ("passed_not_ok_rc0", 1, "INCONCLUSIVE"),
                ("interrupted", 1, "INCONCLUSIVE"),
                ("clean_pass", 0, "PASS"),
            ]
            for mode, exp_rc, exp_verdict in expected_modes:
                env = _subproc_env()
                env["MOCK_FAULT_MODE"] = mode
                out_dir = tmp_dir / f"out-{mode}"
                proc = subprocess.run(
                    [
                        sys.executable, "-S", "-O", str(_RERUN_SCRIPT),
                        "--launch", str(launcher),
                        "--report", str(report_path),
                        "--case", "case-020",
                        "--out", str(out_dir),
                        "--compare-original", str(orig_tl),
                        "--require-var", "Hydraulic.pressure",
                        "--check-at-ms", "100",
                        "--expect", "Hydraulic.pressure>=150",
                        "--json",
                    ],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, exp_rc, f"mode={mode}: {proc.stdout}\n{proc.stderr}")
                payload = json.loads(proc.stdout)
                self.assertEqual(payload["verdict"], exp_verdict, f"mode={mode}: {payload}")
                self.assertEqual(payload["ok"], exp_rc == 0, f"mode={mode}: {payload}")
                if exp_verdict == "INCONCLUSIVE":
                    self.assertEqual(payload["comparison"]["rerun_outcome"], "error", f"mode={mode}")

    def test_04_unknown_or_error_original_outcome_never_passes_and_diff_detected(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_orig_out_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            tl_pass_160 = _make_hydraulic_timeline(
                tmp_dir / "pass160.timeline.json", pressure=160.0, scenario_status="passed"
            )
            tl_pass_170 = _make_hydraulic_timeline(
                tmp_dir / "pass170.timeline.json", pressure=170.0, scenario_status="passed"
            )
            v_p, s_p = _sampled_series("Hydraulic.pressure", [[0.0, 160.0]], last_ms=200.0, samples=21)
            free_doc = _make_timeline_dict(recorded_to_ms=200.0, variables=[v_p], series=[s_p])
            free_doc["scenario"] = None
            tl_free = _write_timeline(tmp_dir / "free.timeline.json", free_doc)

            # 4a. --original-result error --rerun-result passed -> INCONCLUSIVE (never PASS).
            p_err = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_pass_160),
                    "--compare-rerun", str(tl_pass_170),
                    "--require-var", "Hydraulic.pressure",
                    "--check-at-ms", "100",
                    "--original-result", "error",
                    "--rerun-result", "passed",
                    "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_err.returncode, 1)
            j_err = json.loads(p_err.stdout)
            self.assertEqual(j_err["verdict"], "INCONCLUSIVE")
            self.assertFalse(j_err["ok"])

            # 4b. scenario: null original (unknown outcome) + --rerun-result passed -> INCONCLUSIVE.
            p_unk = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_free),
                    "--compare-rerun", str(tl_pass_170),
                    "--require-var", "Hydraulic.pressure",
                    "--check-at-ms", "100",
                    "--rerun-result", "passed",
                    "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_unk.returncode, 1)
            j_unk = json.loads(p_unk.stdout)
            self.assertEqual(j_unk["verdict"], "INCONCLUSIVE")
            self.assertFalse(j_unk["ok"])

            # 4c. Both runs passed expectations, but traces differ -> DIFF_DETECTED (exit 1).
            p_diff = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_pass_160),
                    "--compare-rerun", str(tl_pass_170),
                    "--require-var", "Hydraulic.pressure",
                    "--check-at-ms", "100",
                    "--expect", "Hydraulic.pressure>=150",
                    "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_diff.returncode, 1)
            j_diff = json.loads(p_diff.stdout)
            self.assertEqual(j_diff["verdict"], "DIFF_DETECTED")
            self.assertFalse(j_diff["ok"])

    def test_05_cli_observation_flags_without_require_var_and_orphan_time_flags(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_cli_obs_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            serve_launcher = _make_mock_launcher(tmp_dir, "mock_serve_launcher", _MOCK_SERVE_LAUNCHER_BODY)
            cfg_file = tmp_dir / "cfg.json"
            log_file = tmp_dir / "launch.jsonl"
            cfg_file.write_text(json.dumps({}), encoding="utf-8")
            env = _subproc_env()
            env["MOCK_SERVE_CONFIG"] = str(cfg_file)
            env["MOCK_SERVE_LOG"] = str(log_file)

            # 5a. continuous_cases.py with --expect alone (no --require-var) -> PASS (exit 0).
            out_exp = tmp_dir / "cont-expect-only"
            p_cont_exp = subprocess.run(
                [
                    sys.executable, "-S", "-O", str(_CONTINUOUS_SCRIPT),
                    "--launch", str(serve_launcher),
                    "simulation.yaml",
                    "--scenario", "cases.yaml",
                    "--case", "c1",
                    "--expect", "Engine.engine.speed>=100",
                    "--out", str(out_exp),
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_cont_exp.returncode, 0, p_cont_exp.stderr + p_cont_exp.stdout)
            res_exp = json.loads((out_exp / "results.json").read_text(encoding="utf-8"))
            self.assertTrue(res_exp["overall"])
            self.assertEqual(res_exp["cases"][0]["observations"]["status"], "PASS")

            # 5b. continuous_cases.py with --min-samples alone -> PASS (exit 0).
            out_ms = tmp_dir / "cont-min-samples-only"
            p_cont_ms = subprocess.run(
                [
                    sys.executable, "-S", str(_CONTINUOUS_SCRIPT),
                    "--launch", str(serve_launcher),
                    "simulation.yaml",
                    "--scenario", "cases.yaml",
                    "--case", "c1",
                    "--min-samples", "Engine.engine.speed=10",
                    "--out", str(out_ms),
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_cont_ms.returncode, 0, p_cont_ms.stderr + p_cont_ms.stdout)

            # 5c. continuous_cases.py with --check-at-ms / --from-ms / --to-ms alone -> fail fast exit 1, 0 launches.
            log_file.unlink(missing_ok=True)
            for idx, time_flag in enumerate([["--check-at-ms", "999999"], ["--from-ms", "50"], ["--to-ms", "100"]]):
                out_bad = tmp_dir / f"cont-orphan-{idx}"
                p_bad = subprocess.run(
                    [
                        sys.executable, "-S", "-O", str(_CONTINUOUS_SCRIPT),
                        "--launch", str(serve_launcher),
                        "simulation.yaml",
                        "--scenario", "cases.yaml",
                        "--case", "c1",
                        *time_flag,
                        "--out", str(out_bad),
                    ],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(p_bad.returncode, 1, f"time_flag={time_flag}")
                self.assertFalse(out_bad.exists(), f"time_flag={time_flag} should fail before mkdir")
            self.assertFalse(log_file.exists(), "orphan time flags must not launch Serve")

            # 5d. rerun_and_compare.py rerun-only with --expect alone -> PASS (exit 0).
            run_launcher = _make_mock_launcher(tmp_dir, "mock_run_launcher", _MOCK_RUN_LAUNCHER_BODY)
            report_path = tmp_dir / "report.json"
            report_path.write_text(
                json.dumps({
                    "result": "failed",
                    "runs": [{
                        "case": "case-020",
                        "variant": None,
                        "scenario": "cases.yaml",
                        "result": "failed",
                        "rerun_args": ["run", "sim.yaml", "--scenario=cases.yaml", "--case=case-020"],
                    }],
                }),
                encoding="utf-8",
            )
            run_log = tmp_dir / "run_log.json"
            env_run = _subproc_env()
            env_run["MOCK_RUN_LOG"] = str(run_log)
            env_run["MOCK_RUN_STATUS"] = "passed"
            out_rnc = tmp_dir / "rnc-expect-only"
            p_rnc_exp = subprocess.run(
                [
                    sys.executable, "-S", "-O", str(_RERUN_SCRIPT),
                    "--launch", str(run_launcher),
                    "--report", str(report_path),
                    "--case", "case-020",
                    "--expect", "Hydraulic.pressure>=150",
                    "--out", str(out_rnc),
                    "--json",
                ],
                env=env_run,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_rnc_exp.returncode, 0, p_rnc_exp.stderr + p_rnc_exp.stdout)
            j_rnc = json.loads(p_rnc_exp.stdout)
            self.assertEqual(j_rnc["verdict"], "PASS")
            self.assertEqual(j_rnc["observations"]["status"], "PASS")

            # 5e. rerun_and_compare.py compare mode with --expect alone (no --require-var) -> PASS (exit 0).
            tl_ok = _make_hydraulic_timeline(tmp_dir / "ok.timeline.json", pressure=160.0, scenario_status="passed")
            p_cmp_exp = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_ok),
                    "--compare-rerun", str(tl_ok),
                    "--expect", "Hydraulic.pressure>=150",
                    "--check-at-ms", "100",
                    "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_cmp_exp.returncode, 0, p_cmp_exp.stderr + p_cmp_exp.stdout)
            self.assertEqual(json.loads(p_cmp_exp.stdout)["verdict"], "PASS")

            # 5f. rerun_and_compare.py rerun-only with orphan --check-at-ms / --from-ms / --to-ms -> exit 1, 0 launches.
            run_log.unlink(missing_ok=True)
            for idx, time_flag in enumerate([["--check-at-ms", "999999"], ["--from-ms", "50"], ["--to-ms", "100"]]):
                out_rnc_bad = tmp_dir / f"rnc-orphan-{idx}"
                p_rnc_bad = subprocess.run(
                    [
                        sys.executable, "-S", "-O", str(_RERUN_SCRIPT),
                        "--launch", str(run_launcher),
                        "--report", str(report_path),
                        "--case", "case-020",
                        *time_flag,
                        "--out", str(out_rnc_bad),
                        "--json",
                    ],
                    env=env_run,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(p_rnc_bad.returncode, 1, f"time_flag={time_flag}")
                self.assertEqual(json.loads(p_rnc_bad.stdout)["verdict"], "INCONCLUSIVE")
                self.assertFalse(out_rnc_bad.exists())
            self.assertFalse(run_log.exists(), "orphan time flags must not launch rerun")

    def test_06_spaced_participants_values_equal_and_timestamp_validation(self) -> None:
        # 6a. R04 spaced participant names in parse_expectation & parse_min_samples.
        exp_spaced = obs_checks.parse_expectation("Engine ECU.engine.speed>=1200")
        self.assertEqual(exp_spaced["variable"], "Engine ECU.engine.speed")
        self.assertEqual(exp_spaced["op"], ">=")
        self.assertEqual(exp_spaced["expected"], 1200)

        exp_near = obs_checks.parse_expectation("Hydraulic Unit.valve pressure ~= 150 +- 5")
        self.assertEqual(exp_near["variable"], "Hydraulic Unit.valve pressure")
        self.assertEqual(exp_near["op"], "~=")
        self.assertEqual(exp_near["expected"], 150)
        self.assertEqual(exp_near["tolerance"], 5)

        self.assertEqual(
            obs_checks.parse_min_samples("Engine ECU.engine.speed=10"),
            ("Engine ECU.engine.speed", 10),
        )
        with self.assertRaises(ValueError):
            obs_checks.parse_expectation("   >= 1200")

        # 6b. values_equal rejects non-finite values and non-finite / negative / bool atol without raising.
        self.assertFalse(obs_checks.values_equal(float("inf"), float("inf")))
        self.assertFalse(obs_checks.values_equal(float("-inf"), float("-inf")))
        self.assertFalse(obs_checks.values_equal(float("nan"), float("nan")))
        self.assertFalse(obs_checks.values_equal(1.0, float("inf")))
        self.assertFalse(obs_checks.values_equal(1.0, 1.0, atol=float("nan")))
        self.assertFalse(obs_checks.values_equal(1.0, 1.0, atol=float("inf")))
        self.assertFalse(obs_checks.values_equal(1.0, 1.0, atol=-1e-6))
        self.assertFalse(obs_checks.values_equal(1.0, 1.0, atol=True))
        self.assertTrue(obs_checks.values_equal(1.0, 1.0 + 1e-10, atol=1e-9))

        # 6c. verify_timeline_observations handles spaced participant & rejects invalid timestamps as INCONCLUSIVE.
        with tempfile.TemporaryDirectory(prefix="vsil_c2_val_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            v_sp, s_sp = _sampled_series("Engine ECU.engine.speed", [[0.0, 1500]], last_ms=200.0, samples=21)
            tl_path = _write_timeline(
                tmp_dir / "spaced.timeline.json",
                _make_timeline_dict(recorded_to_ms=200.0, scenario_status="passed", variables=[v_sp], series=[s_sp]),
            )
            with Timeline.load(tl_path) as tl:
                ok_obs = obs_checks.verify_timeline_observations(
                    tl,
                    ["Engine ECU.engine.speed"],
                    check_at_ms=100.0,
                    expectations=[exp_spaced],
                )
                self.assertTrue(ok_obs["ok"], ok_obs)
                self.assertEqual(ok_obs["status"], "PASS")

                for bad_time in (float("nan"), float("inf"), float("-inf"), -1.0, True, "100"):
                    res_t = obs_checks.verify_timeline_observations(
                        tl, ["Engine ECU.engine.speed"], check_at_ms=bad_time
                    )
                    self.assertEqual(res_t["status"], "INCONCLUSIVE", f"check_at_ms={bad_time!r}")
                    self.assertFalse(res_t["ok"])

                    res_from = obs_checks.verify_timeline_observations(
                        tl, ["Engine ECU.engine.speed"], from_ms=bad_time, to_ms=100.0
                    )
                    self.assertEqual(res_from["status"], "INCONCLUSIVE", f"from_ms={bad_time!r}")

                    res_to = obs_checks.verify_timeline_observations(
                        tl, ["Engine ECU.engine.speed"], from_ms=0.0, to_ms=bad_time
                    )
                    self.assertEqual(res_to["status"], "INCONCLUSIVE", f"to_ms={bad_time!r}")

                    bad_exp = dict(exp_spaced, at_ms=bad_time)
                    res_exp = obs_checks.verify_timeline_observations(
                        tl, ["Engine ECU.engine.speed"], check_at_ms=100.0, expectations=[bad_exp]
                    )
                    self.assertEqual(res_exp["status"], "INCONCLUSIVE", f"exp.at_ms={bad_time!r}")

                res_inv_range = obs_checks.verify_timeline_observations(
                    tl, ["Engine ECU.engine.speed"], from_ms=150.0, to_ms=50.0
                )
                self.assertEqual(res_inv_range["status"], "INCONCLUSIVE")


if __name__ == "__main__":
    unittest.main()
