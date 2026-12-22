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
import math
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
import continuous_cases as cont_cases  # noqa: E402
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
import math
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
    extra_values = dict(cfg.get("extra_values", {}))
    snapshot_results_from = cfg.get("snapshot_results_from")
    snapshot_results_to = cfg.get("snapshot_results_to")
    eof_ready_marker = cfg.get("eof_ready_marker")
    eof_release_marker = cfg.get("eof_release_marker")
    eof_done_marker = cfg.get("eof_done_marker")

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
                for extra_var, extra_val in extra_values.items():
                    participant = extra_var.split(".", 1)[0]
                    variables.append({
                        "name": extra_var,
                        "participant": participant,
                        "type": "int" if isinstance(extra_val, int) and not isinstance(extra_val, bool) else "real",
                        "causality": "output",
                        "unit": "",
                    })
                    series.append({
                        "variable": extra_var,
                        "source": "sampled",
                        "encoding": "changes",
                        "first_ms": 0.0,
                        "last_ms": 200.0,
                        "samples": 21,
                        "points": [[0.0, extra_val]],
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
    if snapshot_results_from and snapshot_results_to:
        src = pathlib.Path(snapshot_results_from)
        dst = pathlib.Path(snapshot_results_to)
        if src.is_file():
            tmp_dst = dst.with_name(dst.name + ".tmp")
            tmp_dst.write_bytes(src.read_bytes())
            os.replace(tmp_dst, dst)
    if eof_ready_marker:
        marker = pathlib.Path(eof_ready_marker)
        tmp_m = marker.with_name(marker.name + ".tmp")
        tmp_m.write_text("ready\\n", encoding="utf-8")
        os.replace(tmp_m, marker)
    if eof_release_marker:
        import time
        rel = pathlib.Path(eof_release_marker)
        deadline = time.monotonic() + 30.0
        while not rel.exists() and rel.parent.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
    if eof_done_marker:
        done_m = pathlib.Path(eof_done_marker)
        if done_m.parent.exists():
            tmp_d = done_m.with_name(done_m.name + ".tmp")
            tmp_d.write_text("done\\n", encoding="utf-8")
            os.replace(tmp_d, done_m)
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
                ("result_error", 1, "ERROR"),
                ("passed_not_ok_rc1", 1, "ERROR"),
                ("passed_not_ok_rc0", 1, "ERROR"),
                ("interrupted", 1, "ERROR"),
                ("clean_pass", 0, "PASS"),
            ]
            for opt in (False, True):
                for mode, exp_rc, exp_verdict in expected_modes:
                    env = _subproc_env()
                    env["MOCK_FAULT_MODE"] = mode
                    out_dir = tmp_dir / f"out-{mode}-{'O' if opt else 'S'}"
                    cmd = [sys.executable, "-S"]
                    if opt:
                        cmd.append("-O")
                    cmd.extend([
                        str(_RERUN_SCRIPT),
                        "--launch", str(launcher),
                        "--report", str(report_path),
                        "--case", "case-020",
                        "--out", str(out_dir),
                        "--compare-original", str(orig_tl),
                        "--require-var", "Hydraulic.pressure",
                        "--check-at-ms", "100",
                        "--expect", "Hydraulic.pressure>=150",
                        "--json",
                    ])
                    proc = subprocess.run(
                        cmd,
                        env=env,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertEqual(proc.returncode, exp_rc, f"mode={mode}, opt={opt}: {proc.stdout}\n{proc.stderr}")
                    payload = json.loads(proc.stdout)
                    self.assertEqual(payload["verdict"], exp_verdict, f"mode={mode}, opt={opt}: {payload}")
                    self.assertEqual(payload["ok"], exp_rc == 0, f"mode={mode}, opt={opt}: {payload}")
                    if exp_verdict == "ERROR":
                        self.assertNotIn("provide --expect or --rerun-result", payload.get("note", ""))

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

            # 4a. --original-result error / --rerun-result error -> ERROR (never PASS or INCONCLUSIVE).
            for opt in (False, True):
                for orig_tl_path, rerun_tl_path, res_flags in (
                    (tl_pass_160, tl_pass_170, ["--original-result", "error", "--rerun-result", "passed"]),
                    (tl_pass_160, tl_pass_170, ["--original-result", "passed", "--rerun-result", "error"]),
                    (tl_pass_160, tl_pass_170, ["--original-result", "error", "--rerun-result", "error"]),
                    (tl_free, tl_pass_170, ["--rerun-result", "error"]),
                    (tl_pass_160, tl_free, ["--original-result", "error"]),
                ):
                    p_err = _run_py_s(
                        _RERUN_SCRIPT,
                        [
                            "--compare-original", str(orig_tl_path),
                            "--compare-rerun", str(rerun_tl_path),
                            "--require-var", "Hydraulic.pressure",
                            "--check-at-ms", "100",
                            *res_flags,
                            "--json",
                        ],
                        optimize=opt,
                    )
                    self.assertEqual(p_err.returncode, 1, f"flags={res_flags}, opt={opt}: {p_err.stdout}\n{p_err.stderr}")
                    j_err = json.loads(p_err.stdout)
                    self.assertEqual(j_err["verdict"], "ERROR", f"flags={res_flags}, opt={opt}: {j_err}")
                    self.assertFalse(j_err["ok"])
                    self.assertNotIn("provide --expect", j_err["comparison"]["note"])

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


class PR853ReviewFixesRegressionTest(unittest.TestCase):
    """Permanent regression tests for PR #853 Findings 1-4, cross-cutting bugs A-J & L, and positive controls."""

    def test_finding1_strict_sample_proof_coverage_timeline_crosscheck_and_dotted_keys(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_f1_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            v_p, s_p = _sampled_series("Hydraulic.pressure", [[0.0, 15.0]], last_ms=200.0, samples=21)
            v_e, s_e = _sampled_series("Engine.engine.speed", [[0.0, 1200.0]], last_ms=200.0, samples=21)
            tl_hyd = _write_timeline(
                tmp_dir / "hyd.timeline.json",
                _make_timeline_dict(recorded_to_ms=200.0, scenario_status="passed", variables=[v_p, v_e], series=[s_p, s_e]),
            )

            hyd_a = tmp_dir / "hyd_a.json"
            hyd_b = tmp_dir / "hyd_b.json"
            eng_a = tmp_dir / "eng_a.json"
            eng_b = tmp_dir / "eng_b.json"
            eng_bare_a = tmp_dir / "eng_bare_a.json"
            eng_bare_b = tmp_dir / "eng_bare_b.json"
            fab_b = tmp_dir / "fab_b.json"

            hyd_a.write_text(json.dumps({
                "run": "run-1", "peer": "Hydraulic", "incarnation": "i1",
                "connection_id": 1, "sequence": 11, "time_ns": 100_000_000, "values": {"pressure": 15.0},
            }), encoding="utf-8")
            hyd_b.write_text(json.dumps({
                "run": "run-2", "peer": "Hydraulic", "incarnation": "i2",
                "connection_id": 2, "sequence": 11, "time_ns": 100_000_000, "values": {"pressure": 15.0},
            }), encoding="utf-8")
            eng_a.write_text(json.dumps({
                "run": "run-1", "peer": "Engine", "incarnation": "i1",
                "connection_id": 1, "sequence": 11, "time_ns": 100_000_000, "values": {"Engine.engine.speed": 1200.0},
            }), encoding="utf-8")
            eng_b.write_text(json.dumps({
                "run": "run-2", "peer": "Engine", "incarnation": "i2",
                "connection_id": 2, "sequence": 11, "time_ns": 100_000_000, "values": {"Engine.engine.speed": 1200.0},
            }), encoding="utf-8")
            eng_bare_a.write_text(json.dumps({
                "run": "run-1", "peer": "Engine", "incarnation": "i1",
                "connection_id": 1, "sequence": 11, "time_ns": 100_000_000, "values": {"engine.speed": 1200.0},
            }), encoding="utf-8")
            eng_bare_b.write_text(json.dumps({
                "run": "run-2", "peer": "Engine", "incarnation": "i2",
                "connection_id": 2, "sequence": 11, "time_ns": 100_000_000, "values": {"engine.speed": 1200.0},
            }), encoding="utf-8")
            fab_b.write_text(json.dumps({
                "run": "run-2", "peer": "Hydraulic", "incarnation": "i2",
                "connection_id": 2, "sequence": 11, "time_ns": 100_000_000, "values": {"pressure": 999.0},
            }), encoding="utf-8")

            base = [
                "--compare-original", str(tl_hyd), "--compare-rerun", str(tl_hyd),
                "--require-var", "Hydraulic.pressure", "--expect", "Hydraulic.pressure==15",
                "--check-at-ms", "100", "--json",
            ]

            # (i) --expected-sample-time-ns with NO proofs on either side -> INCONCLUSIVE (exit 1).
            for opt in (False, True):
                p_none = _run_py_s(_RERUN_SCRIPT, [*base, "--expected-sample-time-ns", "100000000"], optimize=opt)
                self.assertEqual(p_none.returncode, 1)
                j_none = json.loads(p_none.stdout)
                self.assertEqual(j_none["verdict"], "INCONCLUSIVE")
                self.assertFalse(j_none["ok"])
                self.assertFalse(j_none["comparison"]["sample_proofs"]["original"]["ok"])
                self.assertFalse(j_none["comparison"]["sample_proofs"]["rerun"]["ok"])

            # (ii) Only original proof provided -> INCONCLUSIVE (exit 1), even without --expected-sample-time-ns.
            for extra in (
                ["--original-sample-proof", str(hyd_a), "--original-run-id", "run-1", "--original-peer", "Hydraulic", "--expected-sample-time-ns", "100000000"],
                ["--original-sample-proof", str(hyd_a), "--original-run-id", "run-1", "--original-peer", "Hydraulic"],
            ):
                p_one = _run_py_s(_RERUN_SCRIPT, [*base, *extra], optimize=True)
                self.assertEqual(p_one.returncode, 1)
                self.assertEqual(json.loads(p_one.stdout)["verdict"], "INCONCLUSIVE")

            # (iii) Positive control: BOTH valid Hydraulic proofs -> PASS (exit 0).
            p_both = _run_py_s(
                _RERUN_SCRIPT,
                [
                    *base,
                    "--original-sample-proof", str(hyd_a), "--original-run-id", "run-1", "--original-peer", "Hydraulic",
                    "--rerun-sample-proof", str(hyd_b), "--rerun-run-id", "run-2", "--rerun-peer", "Hydraulic",
                    "--expected-sample-time-ns", "100000000",
                ],
                optimize=True,
            )
            self.assertEqual(p_both.returncode, 0, p_both.stdout + p_both.stderr)
            self.assertEqual(json.loads(p_both.stdout)["verdict"], "PASS")

            # (iv) Unrelated Engine proofs for required Hydraulic.pressure -> INCONCLUSIVE (empty_proof_coverage).
            p_unrel = _run_py_s(
                _RERUN_SCRIPT,
                [
                    *base,
                    "--original-sample-proof", str(eng_a), "--original-run-id", "run-1", "--original-peer", "Engine",
                    "--rerun-sample-proof", str(eng_b), "--rerun-run-id", "run-2", "--rerun-peer", "Engine",
                    "--expected-sample-time-ns", "100000000",
                ],
                optimize=True,
            )
            self.assertEqual(p_unrel.returncode, 1)
            j_unrel = json.loads(p_unrel.stdout)
            self.assertEqual(j_unrel["verdict"], "INCONCLUSIVE")
            self.assertTrue(any("empty_proof_coverage" in i for i in j_unrel["comparison"]["sample_proofs"]["original"]["issues"]))

            # (Bug L) Multi-ECU required variables with single-peer Hydraulic proof -> INCONCLUSIVE (incomplete_proof_coverage).
            p_multi = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_hyd), "--compare-rerun", str(tl_hyd),
                    "--require-var", "Hydraulic.pressure", "--require-var", "Engine.engine.speed",
                    "--check-at-ms", "100",
                    "--original-sample-proof", str(hyd_a), "--original-run-id", "run-1", "--original-peer", "Hydraulic",
                    "--rerun-sample-proof", str(hyd_b), "--rerun-run-id", "run-2", "--rerun-peer", "Hydraulic",
                    "--expected-sample-time-ns", "100000000", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_multi.returncode, 1)
            j_multi = json.loads(p_multi.stdout)
            self.assertEqual(j_multi["verdict"], "INCONCLUSIVE")
            self.assertTrue(any("incomplete_proof_coverage" in i for i in j_multi["comparison"]["sample_proofs"]["original"]["issues"]))

            # (Bug E) Dotted ECU variable `Engine.engine.speed` accepted with BOTH qualified & bare dotted keys.
            for pa, pb in ((eng_a, eng_b), (eng_bare_a, eng_bare_b)):
                p_dot = _run_py_s(
                    _RERUN_SCRIPT,
                    [
                        "--compare-original", str(tl_hyd), "--compare-rerun", str(tl_hyd),
                        "--require-var", "Engine.engine.speed", "--expect", "Engine.engine.speed==1200",
                        "--check-at-ms", "100",
                        "--original-sample-proof", str(pa), "--original-run-id", "run-1", "--original-peer", "Engine",
                        "--rerun-sample-proof", str(pb), "--rerun-run-id", "run-2", "--rerun-peer", "Engine",
                        "--expected-sample-time-ns", "100000000", "--json",
                    ],
                    optimize=True,
                )
                self.assertEqual(p_dot.returncode, 0, p_dot.stdout + p_dot.stderr)
                self.assertEqual(json.loads(p_dot.stdout)["verdict"], "PASS")

            # (Bug F) Fabricated proof contradicting its own timeline (999 vs 15, even without --expect) -> INCONCLUSIVE.
            p_fab = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_hyd), "--compare-rerun", str(tl_hyd),
                    "--require-var", "Hydraulic.pressure", "--check-at-ms", "100",
                    "--original-sample-proof", str(hyd_a), "--original-run-id", "run-1", "--original-peer", "Hydraulic",
                    "--rerun-sample-proof", str(fab_b), "--rerun-run-id", "run-2", "--rerun-peer", "Hydraulic",
                    "--expected-sample-time-ns", "100000000", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_fab.returncode, 1)
            j_fab = json.loads(p_fab.stdout)
            self.assertEqual(j_fab["verdict"], "INCONCLUSIVE")
            self.assertTrue(any("value_mismatch" in i for i in j_fab["comparison"]["sample_proofs"]["rerun"]["issues"]))

            # (Bug J2) verify_sample_evidence filters expectations by at_ms.
            proof_100 = json.loads(hyd_a.read_text(encoding="utf-8"))
            chk_j2 = obs_checks.verify_sample_evidence(
                proof_100,
                expected_run="run-1", expected_peer="Hydraulic", expected_time_ns=100_000_000,
                expectations=[
                    {"variable": "Hydraulic.pressure", "op": ">=", "expected": 200, "at_ms": 200},
                    {"variable": "Hydraulic.pressure", "op": "==", "expected": 15, "at_ms": 100},
                ],
            )
            self.assertTrue(chk_j2["ok"], chk_j2)
            chk_j2_fail = obs_checks.verify_sample_evidence(
                proof_100,
                expected_run="run-1", expected_peer="Hydraulic", expected_time_ns=100_000_000,
                expectations=[{"variable": "Hydraulic.pressure", "op": ">=", "expected": 200, "at_ms": 100}],
            )
            self.assertFalse(chk_j2_fail["ok"])

            # Positive control: WITHOUT strict proof flags, ordinary comparison does NOT require sample proofs.
            p_plain = _run_py_s(_RERUN_SCRIPT, base, optimize=True)
            self.assertEqual(p_plain.returncode, 0, p_plain.stdout + p_plain.stderr)
            self.assertEqual(json.loads(p_plain.stdout)["verdict"], "PASS")

    def test_bugs_d1_d2_report_rejects_sample_proofs_and_unsupported_flags(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_d12_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            launcher = _make_mock_launcher(tmp_dir, "mock_run_launcher", _MOCK_RUN_LAUNCHER_BODY)
            report_path = tmp_dir / "report.json"
            report_path.write_text(json.dumps({
                "result": "failed",
                "runs": [{
                    "case": "case-020", "variant": None, "scenario": "cases.yaml", "result": "failed",
                    "rerun_args": ["run", "sim.yaml", "--scenario=cases.yaml", "--case=case-020"],
                }],
            }), encoding="utf-8")
            run_log = tmp_dir / "run_log.json"
            env = _subproc_env()
            env["MOCK_RUN_LOG"] = str(run_log)
            env["MOCK_RUN_STATUS"] = "passed"

            orig_tl = _make_hydraulic_timeline(tmp_dir / "orig.timeline.json", pressure=160.0, scenario_status="passed")
            orig_proof = tmp_dir / "orig_proof.json"
            orig_proof.write_text(json.dumps({
                "run": "run-1", "peer": "Hydraulic", "incarnation": "i1",
                "connection_id": 1, "sequence": 10, "time_ns": 100_000_000, "values": {"pressure": 160.0},
            }), encoding="utf-8")
            good_proof = tmp_dir / "good_proof.json"
            good_proof.write_text(json.dumps({
                "run": "run-2", "peer": "Hydraulic", "incarnation": "i2",
                "connection_id": 2, "sequence": 11, "time_ns": 100_000_000, "values": {"pressure": 160.0},
            }), encoding="utf-8")
            bad_proof = tmp_dir / "bad_proof.json"
            bad_proof.write_text(json.dumps({
                "run": "wrong-run", "peer": "Engine", "incarnation": "i2",
                "connection_id": 0, "sequence": 0, "time_ns": 50_000_000, "values": {},
            }), encoding="utf-8")
            dummy_tl = tmp_dir / "other.timeline.json"
            dummy_tl.write_text("{}", encoding="utf-8")

            report_bytes_before = report_path.read_bytes()
            proof_bytes_before = {p: p.read_bytes() for p in (orig_proof, good_proof, bad_proof)}
            obs_flags = ["--require-var", "Hydraulic.pressure", "--check-at-ms", "100"]
            all_rerun_proof_flags = [
                "--rerun-sample-proof", str(good_proof), "--rerun-run-id", "run-2",
                "--rerun-peer", "Hydraulic", "--expected-sample-time-ns", "100000000",
            ]
            all_orig_proof_flags = [
                "--original-sample-proof", str(orig_proof), "--original-run-id", "run-1",
                "--original-peer", "Hydraulic",
            ]

            rejected_cases = [
                # Each of the 7 strict sample-proof options individually with --report.
                ("indiv_orig_proof", ["--original-sample-proof", str(orig_proof)]),
                ("indiv_orig_run_id", ["--original-run-id", "run-1"]),
                ("indiv_orig_peer", ["--original-peer", "Hydraulic"]),
                ("indiv_rerun_proof", ["--rerun-sample-proof", str(good_proof)]),
                ("indiv_rerun_run_id", ["--rerun-run-id", "run-2"]),
                ("indiv_rerun_peer", ["--rerun-peer", "Hydraulic"]),
                ("indiv_exp_time_ns", ["--expected-sample-time-ns", "100000000"]),
                # New rerun (--report) + pre-generated sample proof (even with --require-var / --expect / bad path).
                ("report_plus_rerun_proof", [*obs_flags, *all_rerun_proof_flags, "--json"]),
                ("report_plus_expect_and_proof", ["--expect", "Hydraulic.pressure>=150", *all_rerun_proof_flags, "--json"]),
                ("report_plus_missing_proof_file", [*obs_flags, "--rerun-sample-proof", str(tmp_dir / "missing.json")]),
                # New rerun + compare (--report + --compare-original) + sample proofs.
                ("report_compare_plus_proofs", ["--compare-original", str(orig_tl), *obs_flags, *all_orig_proof_flags, *all_rerun_proof_flags, "--json"]),
                ("report_compare_plus_orig_proof", ["--compare-original", str(orig_tl), *obs_flags, "--original-sample-proof", str(orig_proof)]),
                ("report_compare_plus_rerun_proof", ["--compare-original", str(orig_tl), *obs_flags, "--rerun-sample-proof", str(good_proof)]),
                # Other comparison-only flags rejected with --report.
                ("compare_rerun", ["--compare-rerun", str(dummy_tl)]),
                ("orig_result", ["--original-result", "failed"]),
                ("rerun_result", ["--rerun-result", "failed"]),
                ("signature_var", ["--signature-var", "Hydraulic.pressure"]),
            ]
            for opt in (False, True):
                for label, extra in rejected_cases:
                    with self.subTest(opt=opt, case=label):
                        out_dir = tmp_dir / f"out-rej-{label}-{'O' if opt else 'S'}"
                        cmd = [sys.executable, "-S"]
                        if opt:
                            cmd.append("-O")
                        cmd.extend([
                            str(_RERUN_SCRIPT),
                            "--launch", str(launcher), "--report", str(report_path), "--case", "case-020",
                            "--out", str(out_dir), *extra,
                        ])
                        proc = subprocess.run(cmd, env=env, capture_output=True, text=True, check=False)
                        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                        self.assertIn("error:", proc.stderr)
                        self.assertFalse(out_dir.exists(), f"{label} must fail before mkdir")
                        self.assertFalse(run_log.exists(), f"{label} must perform zero launcher invocations")
            self.assertEqual(report_path.read_bytes(), report_bytes_before)
            for p, raw in proof_bytes_before.items():
                self.assertEqual(p.read_bytes(), raw)

            # Valid mode 1: normal --report rerun (no proof flags) -> PASS (exit 0).
            p_rerun = subprocess.run(
                [
                    sys.executable, "-S", "-O", str(_RERUN_SCRIPT),
                    "--launch", str(launcher), "--report", str(report_path), "--case", "case-020",
                    "--out", str(tmp_dir / "out-valid-rerun"), *obs_flags, "--json",
                ],
                env=env, capture_output=True, text=True, check=False,
            )
            self.assertEqual(p_rerun.returncode, 0, p_rerun.stdout + p_rerun.stderr)
            self.assertEqual(json.loads(p_rerun.stdout)["verdict"], "PASS")

            # Valid mode 2: normal --report + --compare-original (no proof flags) -> PASS (exit 0).
            p_rep_cmp = subprocess.run(
                [
                    sys.executable, "-S", "-O", str(_RERUN_SCRIPT),
                    "--launch", str(launcher), "--report", str(report_path), "--case", "case-020",
                    "--compare-original", str(orig_tl),
                    "--out", str(tmp_dir / "out-valid-report-cmp"), *obs_flags, "--json",
                ],
                env=env, capture_output=True, text=True, check=False,
            )
            self.assertEqual(p_rep_cmp.returncode, 0, p_rep_cmp.stdout + p_rep_cmp.stderr)
            self.assertEqual(json.loads(p_rep_cmp.stdout)["verdict"], "PASS")

            # Valid mode 3: saved-timeline comparison with valid sample proofs -> PASS (exit 0).
            p_cmp_ok = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(orig_tl), "--compare-rerun", str(orig_tl),
                    *obs_flags, *all_orig_proof_flags, *all_rerun_proof_flags, "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_cmp_ok.returncode, 0, p_cmp_ok.stdout + p_cmp_ok.stderr)
            self.assertEqual(json.loads(p_cmp_ok.stdout)["verdict"], "PASS")

            # Valid mode 4 (negative): saved-timeline comparison with invalid sample proof -> rejected (exit 1).
            p_cmp_bad = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(orig_tl), "--compare-rerun", str(orig_tl),
                    *obs_flags, *all_orig_proof_flags,
                    "--rerun-sample-proof", str(bad_proof), "--rerun-run-id", "run-2",
                    "--rerun-peer", "Hydraulic", "--expected-sample-time-ns", "100000000", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_cmp_bad.returncode, 1, p_cmp_bad.stdout + p_cmp_bad.stderr)
            j_cmp_bad = json.loads(p_cmp_bad.stdout)
            self.assertEqual(j_cmp_bad["verdict"], "INCONCLUSIVE")
            self.assertFalse(j_cmp_bad["comparison"]["sample_proofs"]["rerun"]["ok"])

    def test_finding2_zero_effective_comparison_targets_and_positive_controls(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_f2_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            v_wc1, s_wc1 = _sampled_series("Engine ECU.peer.speed", [[0.0, 1.0]], last_ms=200.0, samples=21)
            v_wc2, s_wc2 = _sampled_series("Engine ECU.peer.speed", [[0.0, 2.0]], last_ms=200.0, samples=21)
            v_det, s_det = _sampled_series("Engine ECU.speed", [[0.0, 1500.0]], last_ms=200.0, samples=21)
            v_b1, s_b1 = _sampled_series("Aux.temp", [[0.0, 10.0]], last_ms=200.0, samples=21)
            v_b2, s_b2 = _sampled_series("Aux.temp", [[0.0, 20.0]], last_ms=200.0, samples=21)

            tl_a = _write_timeline(
                tmp_dir / "a.timeline.json",
                _make_timeline_dict(recorded_to_ms=200.0, scenario_status="passed", variables=[v_wc1, v_det, v_b1], series=[s_wc1, s_det, s_b1]),
            )
            tl_b = _write_timeline(
                tmp_dir / "b.timeline.json",
                _make_timeline_dict(recorded_to_ms=200.0, scenario_status="passed", variables=[v_wc2, v_det, v_b2], series=[s_wc2, s_det, s_b2]),
            )

            # Wall-clock only under default exclusion -> INCONCLUSIVE (exit 1), 0 effective targets.
            for pair in ((tl_a, tl_b), (tl_a, tl_a)):
                p_wc = _run_py_s(
                    _RERUN_SCRIPT,
                    [
                        "--compare-original", str(pair[0]), "--compare-rerun", str(pair[1]),
                        "--require-var", "Engine ECU.peer.speed", "--check-at-ms", "100", "--json",
                    ],
                    optimize=True,
                )
                self.assertEqual(p_wc.returncode, 1)
                j_wc = json.loads(p_wc.stdout)
                self.assertEqual(j_wc["verdict"], "INCONCLUSIVE")
                self.assertFalse(j_wc["ok"])
                self.assertEqual(j_wc["comparison"]["effective_compared_variables"], [])

            # Positive control 1: wall-clock + deterministic mix (deterministic matches) -> PASS.
            p_mix = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_a), "--compare-rerun", str(tl_b),
                    "--require-var", "Engine ECU.peer.speed", "--require-var", "Engine ECU.speed",
                    "--check-at-ms", "100", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_mix.returncode, 0, p_mix.stdout + p_mix.stderr)
            j_mix = json.loads(p_mix.stdout)
            self.assertEqual(j_mix["verdict"], "PASS")
            self.assertEqual(j_mix["comparison"]["effective_compared_variables"], ["Engine ECU.speed"])

            # Positive control 2: deterministic only -> PASS.
            p_det = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_a), "--compare-rerun", str(tl_b),
                    "--require-var", "Engine ECU.speed", "--check-at-ms", "100", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_det.returncode, 0, p_det.stdout + p_det.stderr)
            self.assertEqual(json.loads(p_det.stdout)["verdict"], "PASS")

            # Positive control 3: --no-exclude-wall-clock with wall-clock only -> DIFF_DETECTED (differing) / PASS (equal).
            p_wc_diff = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_a), "--compare-rerun", str(tl_b),
                    "--require-var", "Engine ECU.peer.speed", "--no-exclude-wall-clock", "--check-at-ms", "100", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_wc_diff.returncode, 1)
            j_wcd = json.loads(p_wc_diff.stdout)
            self.assertEqual(j_wcd["verdict"], "DIFF_DETECTED")
            self.assertEqual(j_wcd["comparison"]["effective_compared_variables"], ["Engine ECU.peer.speed"])

            p_wc_eq = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_a), "--compare-rerun", str(tl_a),
                    "--require-var", "Engine ECU.peer.speed", "--no-exclude-wall-clock", "--check-at-ms", "100", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_wc_eq.returncode, 0, p_wc_eq.stdout + p_wc_eq.stderr)
            self.assertEqual(json.loads(p_wc_eq.stdout)["verdict"], "PASS")

            # (Bug J1) Python API compare_timelines_with_checks includes expectation-only variables in diff_vars.
            res_j1 = rnc.compare_timelines_with_checks(
                tl_a, tl_b,
                required=["Engine ECU.speed"],
                expectations=[{"variable": "Aux.temp", "op": ">=", "expected": 0}],
                check_at_ms=100.0,
            )
            self.assertEqual(res_j1["verdict"], "DIFF_DETECTED")
            self.assertIn("Aux.temp", res_j1["effective_compared_variables"])

    def test_finding3_interval_coverage_active_availability_and_gaps(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_f3_") as tmp:
            tmp_dir = pathlib.Path(tmp)

            # Exact Finding 3: first_ms=90 > from_ms=50, --from-ms 50 --to-ms 100 (range-only).
            v_late, s_late = _sampled_series("Engine.speed", [[90.0, 1000.0]], last_ms=200.0, samples=12)
            tl_late = _write_timeline(
                tmp_dir / "late.timeline.json",
                _make_timeline_dict(recorded_to_ms=200.0, scenario_status="passed", variables=[v_late], series=[s_late]),
            )
            p_f3 = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_late), "--compare-rerun", str(tl_late),
                    "--require-var", "Engine.speed", "--from-ms", "50", "--to-ms", "100", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_f3.returncode, 1)
            j_f3 = json.loads(p_f3.stdout)
            self.assertEqual(j_f3["verdict"], "INCONCLUSIVE")
            self.assertTrue(any("unobservable_interval_start" in i for i in j_f3["comparison"]["original"]["missing_issues"]))

            # Bug B1: first_ms=55, last_ms=70 with --check-at-ms 60 inside [50, 100] -> INCONCLUSIVE.
            v_b1, s_b1 = _sampled_series("Engine.speed", [[55.0, 1000.0]], last_ms=70.0, samples=3)
            tl_b1 = _write_timeline(
                tmp_dir / "b1.timeline.json",
                _make_timeline_dict(recorded_to_ms=200.0, scenario_status="passed", variables=[v_b1], series=[s_b1]),
            )
            p_b1 = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_b1), "--compare-rerun", str(tl_b1),
                    "--require-var", "Engine.speed", "--from-ms", "50", "--to-ms", "100", "--check-at-ms", "60", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_b1.returncode, 1)
            j_b1 = json.loads(p_b1.stdout)
            self.assertEqual(j_b1["verdict"], "INCONCLUSIVE")
            issues_b1 = j_b1["comparison"]["original"]["missing_issues"]
            self.assertTrue(any("unobservable_interval_start" in i for i in issues_b1))
            self.assertTrue(any("unobservable_interval_end" in i for i in issues_b1))

            # Bug B2: mid-interval null hidden behind >1 change-points (limit=1 would miss it!) -> INCONCLUSIVE.
            v_b2, s_b2 = _sampled_series(
                "Engine.speed", [[0.0, 1000.0], [60.0, 1100.0], [70.0, None], [90.0, 1000.0]], last_ms=200.0, samples=21
            )
            tl_b2 = _write_timeline(
                tmp_dir / "b2.timeline.json",
                _make_timeline_dict(recorded_to_ms=200.0, scenario_status="passed", variables=[v_b2], series=[s_b2]),
            )
            p_b2 = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_b2), "--compare-rerun", str(tl_b2),
                    "--require-var", "Engine.speed", "--from-ms", "50", "--to-ms", "100",
                    "--check-at-ms", "50", "--check-at-ms", "100", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_b2.returncode, 1)
            j_b2 = json.loads(p_b2.stdout)
            self.assertEqual(j_b2["verdict"], "INCONCLUSIVE")
            self.assertIn("null_value_in_interval: Engine.speed at 70 ms", j_b2["comparison"]["original"]["missing_issues"])

            # Bug A1: mid-interval availability drop hidden behind limit=1 -> INCONCLUSIVE.
            v_a1, s_a1 = _sampled_series(
                "Engine.speed", [[0.0, 1000.0]], last_ms=200.0, samples=21,
                availability=[
                    {"at_ms": 0.0, "state": "active"},
                    {"at_ms": 60.0, "state": "active"},
                    {"at_ms": 70.0, "state": "inactive"},
                    {"at_ms": 90.0, "state": "active"},
                ],
            )
            tl_a1 = _write_timeline(
                tmp_dir / "a1.timeline.json",
                _make_timeline_dict(recorded_to_ms=200.0, scenario_status="passed", variables=[v_a1], series=[s_a1]),
            )
            p_a1 = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_a1), "--compare-rerun", str(tl_a1),
                    "--require-active-var", "Engine.speed", "--from-ms", "50", "--to-ms", "100",
                    "--check-at-ms", "50", "--check-at-ms", "100", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_a1.returncode, 1)
            j_a1 = json.loads(p_a1.stdout)
            self.assertEqual(j_a1["verdict"], "INCONCLUSIVE")
            self.assertIn(
                "availability_not_active_in_interval: Engine.speed at 70 ms (availability='inactive')",
                j_a1["comparison"]["original"]["missing_issues"],
            )

            # Bug A2: start-inactive availability with range-only --from-ms 50 --to-ms 100 -> INCONCLUSIVE.
            v_a2, s_a2 = _sampled_series(
                "Engine.speed", [[0.0, 1000.0]], last_ms=200.0, samples=21,
                availability=[{"at_ms": 0.0, "state": "inactive"}, {"at_ms": 90.0, "state": "active"}],
            )
            tl_a2 = _write_timeline(
                tmp_dir / "a2.timeline.json",
                _make_timeline_dict(recorded_to_ms=200.0, scenario_status="passed", variables=[v_a2], series=[s_a2]),
            )
            p_a2 = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_a2), "--compare-rerun", str(tl_a2),
                    "--require-active-var", "Engine.speed", "--from-ms", "50", "--to-ms", "100", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_a2.returncode, 1)
            self.assertEqual(json.loads(p_a2.stdout)["verdict"], "INCONCLUSIVE")

            # Bug C: out-of-range --check-at-ms 150 inside dropped_gaps=[140, 160) with exact point [150, 1000] -> INCONCLUSIVE.
            v_c, s_c = _sampled_series("Engine.speed", [[0.0, 1000.0], [150.0, 1000.0]], last_ms=200.0, samples=21)
            tl_c = _write_timeline(
                tmp_dir / "c.timeline.json",
                _make_timeline_dict(
                    recorded_to_ms=200.0, scenario_status="passed", variables=[v_c], series=[s_c],
                    dropped=[{"variable": "Engine.speed", "source": "sampled", "dropped": 2, "dropped_from_ms": 140.0, "dropped_before_ms": 160.0}],
                ),
            )
            p_c = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_c), "--compare-rerun", str(tl_c),
                    "--require-var", "Engine.speed", "--from-ms", "50", "--to-ms", "100", "--check-at-ms", "150", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_c.returncode, 1)
            self.assertEqual(json.loads(p_c.stdout)["verdict"], "INCONCLUSIVE")

            # Positive control (Class 8): gaps strictly outside [50, 100] and outside out-of-range check_at_ms=150 -> PASS.
            v_ok, s_ok = _sampled_series(
                "Engine.speed", [[0.0, 1000.0], [40.0, 1000.0], [130.0, 1000.0]], last_ms=200.0, samples=21,
                availability=[{"at_ms": 0.0, "state": "active"}],
            )
            tl_ok_gaps = _write_timeline(
                tmp_dir / "ok_gaps.timeline.json",
                _make_timeline_dict(
                    recorded_to_ms=200.0, scenario_status="passed", variables=[v_ok], series=[s_ok],
                    dropped=[
                        {"variable": "Engine.speed", "source": "sampled", "dropped": 1, "dropped_from_ms": 10.0, "dropped_before_ms": 20.0},
                        {"variable": "Engine.speed", "source": "sampled", "dropped": 1, "dropped_from_ms": 110.0, "dropped_before_ms": 120.0},
                        {"variable": "Engine.speed", "source": "sampled", "dropped": 1, "dropped_from_ms": 160.0, "dropped_before_ms": 170.0},
                    ],
                ),
            )
            p_ok_gaps = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_ok_gaps), "--compare-rerun", str(tl_ok_gaps),
                    "--require-active-var", "Engine.speed", "--from-ms", "50", "--to-ms", "100", "--check-at-ms", "150", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_ok_gaps.returncode, 0, p_ok_gaps.stdout + p_ok_gaps.stderr)
            self.assertEqual(json.loads(p_ok_gaps.stdout)["verdict"], "PASS")

            # Also verify Finding 3 & Bug A1 through continuous_cases.py via mock Serve launcher!
            custom_serve = _MOCK_SERVE_LAUNCHER_BODY.replace(
                '"first_ms": 0.0,\n                    "last_ms": 200.0,\n                    "samples": 21,\n                    "points": [[0.0, 1200]],',
                '"first_ms": 90.0,\n                    "last_ms": 200.0,\n                    "samples": 12,\n                    "points": [[90.0, 1200]],',
            )
            late_launcher = _make_mock_launcher(tmp_dir, "mock_serve_late", custom_serve)
            cfg_file = tmp_dir / "late_cfg.json"
            log_file = tmp_dir / "late_log.jsonl"
            cfg_file.write_text("{}", encoding="utf-8")
            env_s = _subproc_env()
            env_s["MOCK_SERVE_CONFIG"] = str(cfg_file)
            env_s["MOCK_SERVE_LOG"] = str(log_file)
            out_cont = tmp_dir / "cont-f3"
            p_cont = subprocess.run(
                [
                    sys.executable, "-S", "-O", str(_CONTINUOUS_SCRIPT),
                    "--launch", str(late_launcher), "simulation.yaml", "--scenario", "cases.yaml",
                    "--case", "c1", "--require-var", "Engine.engine.speed",
                    "--from-ms", "50", "--to-ms", "100", "--out", str(out_cont),
                ],
                env=env_s, capture_output=True, text=True, check=False,
            )
            self.assertEqual(p_cont.returncode, 1)
            res_cont = json.loads((out_cont / "results.json").read_text(encoding="utf-8"))
            self.assertEqual(res_cont["counts"]["INCONCLUSIVE"], 1)

    def test_finding4_lossless_timestamp_keys(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_f4_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            # 1000000 ms (orig=5, rerun=0) vs 1000001 ms (orig=0, rerun=0) — previously collided on "1e+06"!
            v_o, s_o = _sampled_series(
                "Engine.speed",
                [[0.0, 0.0], [1000000.0, 5.0], [1000001.0, 0.0], [10000000.0, 7.0], [10000001.0, 0.0]],
                last_ms=10000010.0, samples=10000011,
            )
            v_r, s_r = _sampled_series(
                "Engine.speed",
                [[0.0, 0.0], [1000000.0, 0.0], [1000001.0, 0.0], [10000000.0, 0.0], [10000001.0, 0.0]],
                last_ms=10000010.0, samples=10000011,
            )
            tl_o = _write_timeline(
                tmp_dir / "o.timeline.json",
                _make_timeline_dict(recorded_to_ms=10000010.0, scenario_status="failed", variables=[v_o], series=[s_o]),
            )
            tl_r = _write_timeline(
                tmp_dir / "r.timeline.json",
                _make_timeline_dict(recorded_to_ms=10000010.0, scenario_status="failed", variables=[v_r], series=[s_r]),
            )

            p_f4 = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_o), "--compare-rerun", str(tl_r),
                    "--require-var", "Engine.speed",
                    "--check-at-ms", "1000000", "--check-at-ms", "1000001",
                    "--check-at-ms", "10000000", "--check-at-ms", "10000001", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_f4.returncode, 1)
            j_f4 = json.loads(p_f4.stdout)
            self.assertEqual(j_f4["verdict"], "DIFFERENT_SIGNATURE_FAIL")
            self.assertFalse(j_f4["comparison"]["signature_comparison"]["matched"])
            orig_vals = j_f4["comparison"]["original"]["values"]
            self.assertEqual(orig_vals["1000000"]["Engine.speed"], 5.0)
            self.assertEqual(orig_vals["1000001"]["Engine.speed"], 0.0)
            self.assertEqual(orig_vals["10000000"]["Engine.speed"], 7.0)
            self.assertEqual(orig_vals["10000001"]["Engine.speed"], 0.0)

            # Fractional, reversed, duplicate, normal short times, and -0.0 normalization.
            p_frac = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_r), "--compare-rerun", str(tl_r),
                    "--require-var", "Engine.speed",
                    "--check-at-ms", "100.5", "--check-at-ms", "12.25", "--check-at-ms", "100.5",
                    "--check-at-ms", "0", "--check-at-ms", "1000000.25", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_frac.returncode, 1)  # both failed -> REPRODUCED_SIGNATURE_FAIL
            j_frac = json.loads(p_frac.stdout)
            self.assertEqual(j_frac["verdict"], "REPRODUCED_SIGNATURE_FAIL")
            self.assertEqual(j_frac["comparison"]["original"]["checked_times_ms"], [100.5, 12.25, 0.0, 1000000.25])
            self.assertEqual(list(j_frac["comparison"]["original"]["values"].keys()), ["100.5", "12.25", "0", "1000000.25"])

            self.assertEqual(obs_checks.format_time_key(-0.0), "0")
            norm_zero = obs_checks._valid_time_ms(-0.0)
            self.assertEqual(norm_zero, 0.0)
            self.assertGreater(math.copysign(1.0, norm_zero), 0.0)

    def test_bugs_g_h1_h2_i1_and_p3_cross_cutting_fixes(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_xcut_") as tmp:
            tmp_dir = pathlib.Path(tmp)

            # Bug G: orig passed + rerun failed with matching values -> REGRESSION_FAIL (never REPRODUCED_SIGNATURE_FAIL).
            tl_pass = _make_hydraulic_timeline(tmp_dir / "pass.timeline.json", pressure=160.0, scenario_status="passed")
            tl_fail = _make_hydraulic_timeline(tmp_dir / "fail.timeline.json", pressure=160.0, scenario_status="failed")
            p_g = _run_py_s(
                _RERUN_SCRIPT,
                [
                    "--compare-original", str(tl_pass), "--compare-rerun", str(tl_fail),
                    "--require-var", "Hydraulic.pressure", "--check-at-ms", "100", "--json",
                ],
                optimize=True,
            )
            self.assertEqual(p_g.returncode, 1)
            j_g = json.loads(p_g.stdout)
            self.assertEqual(j_g["verdict"], "REGRESSION_FAIL")
            self.assertFalse(j_g["ok"])

            # Bugs H1 & H2: rerun-only launcher error beats INCONCLUSIVE (H1) and reap_unconfirmed -> ERROR (H2).
            h_launcher_body = """\
#!/usr/bin/env python3
import json, os, pathlib, sys
argv = sys.argv[1:]
tl_path = pathlib.Path(argv[argv.index("--timeline") + 1])
mode = os.environ["H_MODE"]
tl_path.write_text(json.dumps({
    "vehicle_sil_timeline": 2, "vehicle_sil": "0.14.0", "file": "sim.yaml", "variant": None,
    "params": [], "time_step_ms": 10,
    "scenario": {"file": "cases.yaml", "name": "c", "status": "failed", "over_at_ms": 50.0 if mode == "h1" else 200.0, "end_ms": None},
    "recorded_to_ms": 50.0 if mode == "h1" else 200.0,
    "variables": [{"name": "Hydraulic.pressure", "participant": "Hydraulic", "type": "double", "causality": "output", "unit": "bar"}],
    "steps": [],
    "series": [{"variable": "Hydraulic.pressure", "source": "sampled", "encoding": "changes", "first_ms": 0.0, "last_ms": 50.0 if mode == "h1" else 200.0, "samples": 6, "points": [[0.0, 110.0]]}],
    "lines": [], "findings": [], "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
}), encoding="utf-8")
if mode == "h1":
    sys.stdout.write(json.dumps({"result": "error", "ok": False, "findings": []}) + "\\n")
    sys.exit(2)
if mode == "h2_top":
    sys.stdout.write(json.dumps({"result": "failed", "ok": False, "reap_unconfirmed": True, "findings": []}) + "\\n")
    sys.exit(6)
if mode == "h2_part":
    sys.stdout.write(json.dumps({"result": "failed", "ok": False, "participants": [{"name": "Hydraulic", "reap_unconfirmed": True}], "findings": []}) + "\\n")
    sys.exit(1)
"""
            h_launcher = _make_mock_launcher(tmp_dir, "mock_h_launcher", h_launcher_body)
            report_path = tmp_dir / "h_report.json"
            report_path.write_text(json.dumps({
                "result": "failed",
                "runs": [{
                    "case": "c", "variant": None, "scenario": "cases.yaml", "result": "failed",
                    "rerun_args": ["run", "sim.yaml", "--scenario=cases.yaml", "--case=c"],
                }],
            }), encoding="utf-8")

            for mode, extra in (
                ("h1", []),
                ("h1", ["--compare-original", str(tl_fail)]),
                ("h2_top", []),
                ("h2_part", []),
                ("h2_top", ["--compare-original", str(tl_fail)]),
            ):
                env_h = _subproc_env()
                env_h["H_MODE"] = mode
                out_h = tmp_dir / f"out-{mode}-{len(extra)}"
                p_h = subprocess.run(
                    [
                        sys.executable, "-S", "-O", str(_RERUN_SCRIPT),
                        "--launch", str(h_launcher), "--report", str(report_path), "--case", "c",
                        "--out", str(out_h), "--require-var", "Hydraulic.pressure", "--check-at-ms", "100",
                        *extra, "--json",
                    ],
                    env=env_h, capture_output=True, text=True, check=False,
                )
                self.assertEqual(p_h.returncode, 1, f"mode={mode}")
                j_h = json.loads(p_h.stdout)
                self.assertEqual(j_h["verdict"], "ERROR", f"mode={mode}, extra={extra}: {j_h}")

            # Bug I1: casefold dedup, Windows reserved device stems, and DEL (\x7f) sanitization.
            used: set[str] = set()
            paths = [
                cont_cases._timeline_path_for_case(tmp_dir, idx, name, used)
                for idx, name in enumerate(["CaseA", "casea", "CON", "nul.txt", "COM1", "bad\x7fname"])
            ]
            names_cf = [p.name.casefold() for p in paths]
            self.assertEqual(len(set(names_cf)), len(paths), f"case-insensitive collision: {paths}")
            for p in paths:
                base_stem = p.name.split(".", 1)[0].casefold()
                self.assertNotIn(base_stem, {"con", "prn", "aux", "nul", "com1", "lpt1"})
                self.assertNotIn("\x7f", p.name)

            # P3: space-padded R04 variable names preserved in parse_expectation & parse_min_samples.
            self.assertEqual(obs_checks.parse_expectation(" Engine .speed>=10")["variable"], " Engine .speed")
            self.assertEqual(obs_checks.parse_min_samples(" Engine .speed=10"), (" Engine .speed", 10))

    def test_g2_unobservable_sample_proof_times_and_huge_time_ns_guard(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_g2_proof_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            v_p, s_p = _sampled_series("Hydraulic.pressure", [[0.0, 160.0]], last_ms=200.0, samples=21)
            tl_200 = _write_timeline(
                tmp_dir / "tl200.timeline.json",
                _make_timeline_dict(recorded_to_ms=200.0, scenario_status="passed", variables=[v_p], series=[s_p]),
            )
            v_late, s_late = _sampled_series("Hydraulic.pressure", [[10.0, 160.0]], last_ms=200.0, samples=20)
            tl_late = _write_timeline(
                tmp_dir / "tl_late.timeline.json",
                _make_timeline_dict(recorded_to_ms=200.0, scenario_status="passed", variables=[v_late], series=[s_late]),
            )
            v_gap, s_gap = _sampled_series(
                "Hydraulic.pressure", [[0.0, 160.0], [50.0, 160.0]], last_ms=200.0, samples=21
            )
            tl_gap = _write_timeline(
                tmp_dir / "tl_gap.timeline.json",
                _make_timeline_dict(
                    recorded_to_ms=200.0, scenario_status="passed", variables=[v_gap], series=[s_gap],
                    dropped=[{"variable": "Hydraulic.pressure", "source": "sampled", "dropped": 2, "dropped_from_ms": 40.0, "dropped_before_ms": 50.0}],
                ),
            )
            # Probe N: exact recorded point at 45 ms inside dropped_gaps=[40, 50) must still be unobservable!
            v_gap_pt, s_gap_pt = _sampled_series(
                "Hydraulic.pressure", [[0.0, 160.0], [45.0, 9999.0], [50.0, 160.0]], last_ms=200.0, samples=21
            )
            tl_gap_pt = _write_timeline(
                tmp_dir / "tl_gap_pt.timeline.json",
                _make_timeline_dict(
                    recorded_to_ms=200.0, scenario_status="passed", variables=[v_gap_pt], series=[s_gap_pt],
                    dropped=[{"variable": "Hydraulic.pressure", "source": "sampled", "dropped": 2, "dropped_from_ms": 40.0, "dropped_before_ms": 50.0}],
                ),
            )

            def _write_proof(name: str, run: str, time_ns: int, value: float = 9999.0) -> pathlib.Path:
                p = tmp_dir / f"{name}.json"
                p.write_text(json.dumps({
                    "run": run, "peer": "Hydraulic", "incarnation": f"inc-{run}",
                    "connection_id": 1 if run == "r1" else 2, "sequence": 11,
                    "time_ns": time_ns, "values": {"pressure": value},
                }), encoding="utf-8")
                return p

            # 1a. Past recorded_to_ms (500 ms on 200 ms timeline), before first_ms (5 ms on first_ms=10),
            #     and inside dropped_gaps [40, 50) (both without and with an exact point at 45 ms) -> INCONCLUSIVE.
            unobs_cases = [
                ("past_with_exp", tl_200, 500_000_000, True),
                ("past_no_exp", tl_200, 500_000_000, False),
                ("before_first", tl_late, 5_000_000, True),
                ("in_gap", tl_gap, 45_000_000, True),
                ("in_gap_exact_point", tl_gap_pt, 45_000_000, True),
            ]
            for opt in (False, True):
                for label, tl_path, t_ns, pass_exp_time in unobs_cases:
                    pa = _write_proof(f"{label}_a", "r1", t_ns, 9999.0)
                    pb = _write_proof(f"{label}_b", "r2", t_ns, 9999.0)
                    args = [
                        "--compare-original", str(tl_path), "--compare-rerun", str(tl_path),
                        "--require-var", "Hydraulic.pressure", "--check-at-ms", "100",
                        "--expect", "Hydraulic.pressure>=150",
                        "--original-sample-proof", str(pa), "--original-run-id", "r1", "--original-peer", "Hydraulic",
                        "--rerun-sample-proof", str(pb), "--rerun-run-id", "r2", "--rerun-peer", "Hydraulic",
                        "--json",
                    ]
                    if pass_exp_time:
                        args.extend(["--expected-sample-time-ns", str(t_ns)])
                    proc = _run_py_s(_RERUN_SCRIPT, args, optimize=opt)
                    self.assertEqual(proc.returncode, 1, f"{label} opt={opt}: {proc.stdout}\n{proc.stderr}")
                    payload = json.loads(proc.stdout)
                    self.assertEqual(payload["verdict"], "INCONCLUSIVE", f"{label} opt={opt}: {payload}")
                    self.assertFalse(payload["ok"])
                    for side in ("original", "rerun"):
                        self.assertFalse(payload["comparison"]["sample_proofs"][side]["ok"])
                        self.assertTrue(
                            any("unobservable_proof_time" in issue for issue in payload["comparison"]["sample_proofs"][side]["issues"]),
                            f"{label} {side}: {payload['comparison']['sample_proofs'][side]}",
                        )

            # 1b. Huge time_ns (10**400 and 10**315) must return invalid_time_ns cleanly (zero OverflowError traceback).
            for huge_ns in (10**400, 10**315):
                direct = obs_checks.verify_sample_evidence(
                    {
                        "run": "r1", "peer": "Hydraulic", "incarnation": "i1",
                        "connection_id": 1, "sequence": 1, "time_ns": huge_ns, "values": {"pressure": 160.0},
                    },
                    expected_run="r1", expected_peer="Hydraulic",
                )
                self.assertFalse(direct["ok"])
                self.assertTrue(any("invalid_time_ns" in issue for issue in direct["issues"]), direct)

                direct_exp = obs_checks.verify_sample_evidence(
                    {
                        "run": "r1", "peer": "Hydraulic", "incarnation": "i1",
                        "connection_id": 1, "sequence": 1, "time_ns": 100_000_000, "values": {"pressure": 160.0},
                    },
                    expected_run="r1", expected_peer="Hydraulic", expected_time_ns=huge_ns,
                )
                self.assertFalse(direct_exp["ok"])
                self.assertTrue(any("invalid_expected_time_ns" in issue for issue in direct_exp["issues"]), direct_exp)

            pa_huge = _write_proof("huge_a", "r1", 10**400, 160.0)
            pb_huge = _write_proof("huge_b", "r2", 10**400, 160.0)
            for opt in (False, True):
                p_huge = _run_py_s(
                    _RERUN_SCRIPT,
                    [
                        "--compare-original", str(tl_200), "--compare-rerun", str(tl_200),
                        "--require-var", "Hydraulic.pressure", "--check-at-ms", "100",
                        "--original-sample-proof", str(pa_huge), "--original-run-id", "r1", "--original-peer", "Hydraulic",
                        "--rerun-sample-proof", str(pb_huge), "--rerun-run-id", "r2", "--rerun-peer", "Hydraulic",
                        "--json",
                    ],
                    optimize=opt,
                )
                self.assertEqual(p_huge.returncode, 1)
                self.assertNotIn("Traceback", p_huge.stderr)
                self.assertNotIn("OverflowError", p_huge.stderr)
                j_huge = json.loads(p_huge.stdout)
                self.assertEqual(j_huge["verdict"], "INCONCLUSIVE")
                self.assertTrue(any("invalid_time_ns" in i for i in j_huge["comparison"]["sample_proofs"]["original"]["issues"]))

            # 1c. Positive controls: observable time_ns=0 and time_ns=100_000_000 outside dropped_gaps=[40, 50) -> PASS.
            for label, tl_ok, t_ns in (("t0", tl_200, 0), ("after_gap", tl_gap, 100_000_000)):
                pa_ok = _write_proof(f"ok_{label}_a", "r1", t_ns, 160.0)
                pb_ok = _write_proof(f"ok_{label}_b", "r2", t_ns, 160.0)
                p_ok = _run_py_s(
                    _RERUN_SCRIPT,
                    [
                        "--compare-original", str(tl_ok), "--compare-rerun", str(tl_ok),
                        "--require-var", "Hydraulic.pressure", "--check-at-ms", "100",
                        "--expect", "Hydraulic.pressure>=150",
                        "--original-sample-proof", str(pa_ok), "--original-run-id", "r1", "--original-peer", "Hydraulic",
                        "--rerun-sample-proof", str(pb_ok), "--rerun-run-id", "r2", "--rerun-peer", "Hydraulic",
                        "--expected-sample-time-ns", str(t_ns), "--json",
                    ],
                    optimize=True,
                )
                self.assertEqual(p_ok.returncode, 0, f"{label}: {p_ok.stdout}\n{p_ok.stderr}")
                self.assertEqual(json.loads(p_ok.stdout)["verdict"], "PASS")

    def test_g2_rerun_only_rejects_rerun_result(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_g2_cli_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            launcher = _make_mock_launcher(tmp_dir, "mock_run_launcher", _MOCK_RUN_LAUNCHER_BODY)
            report_path = tmp_dir / "report.json"
            report_path.write_text(json.dumps({
                "result": "failed",
                "runs": [{
                    "case": "case-020", "variant": None, "scenario": "cases.yaml", "result": "failed",
                    "rerun_args": ["run", "sim.yaml", "--scenario=cases.yaml", "--case=case-020"],
                }],
            }), encoding="utf-8")
            run_log = tmp_dir / "run_log.json"
            env = _subproc_env()
            env["MOCK_RUN_LOG"] = str(run_log)
            env["MOCK_RUN_STATUS"] = "passed"

            for opt in (False, True):
                for val in ("failed", "error", "passed"):
                    with self.subTest(opt=opt, rerun_result=val):
                        out_dir = tmp_dir / f"out-rej-{val}-{'O' if opt else 'S'}"
                        cmd = [sys.executable, "-S"]
                        if opt:
                            cmd.append("-O")
                        cmd.extend([
                            str(_RERUN_SCRIPT),
                            "--launch", str(launcher), "--report", str(report_path), "--case", "case-020",
                            "--out", str(out_dir), "--rerun-result", val, "--json",
                        ])
                        proc = subprocess.run(cmd, env=env, capture_output=True, text=True, check=False)
                        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                        self.assertFalse(out_dir.exists(), f"--rerun-result {val} must fail before mkdir")
            self.assertFalse(run_log.exists(), "rejected rerun-only invocations must perform zero launches")

            # Positive control: rerun-only with --expect (derives required var, no proof flags) -> PASS.
            p_ok = subprocess.run(
                [
                    sys.executable, "-S", "-O", str(_RERUN_SCRIPT),
                    "--launch", str(launcher), "--report", str(report_path), "--case", "case-020",
                    "--out", str(tmp_dir / "out-exp-ok"),
                    "--expect", "Hydraulic.pressure>=150", "--json",
                ],
                env=env, capture_output=True, text=True, check=False,
            )
            self.assertEqual(p_ok.returncode, 0, p_ok.stdout + p_ok.stderr)
            self.assertEqual(json.loads(p_ok.stdout)["verdict"], "PASS")

    def test_g2_wall_clock_excluded_from_default_failed_signature_comparison(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_g2_sig_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            v_wc1, s_wc1 = _sampled_series("Engine ECU.peer.speed", [[0.0, 1.2]], last_ms=200.0, samples=21)
            v_wc2, s_wc2 = _sampled_series("Engine ECU.peer.speed", [[0.0, 4.8]], last_ms=200.0, samples=21)
            v_p, s_p = _sampled_series("Hydraulic.pressure", [[0.0, 110.0]], last_ms=200.0, samples=21)
            tl_a = _write_timeline(
                tmp_dir / "fail_a.timeline.json",
                _make_timeline_dict(recorded_to_ms=200.0, scenario_status="failed", variables=[v_wc1, v_p], series=[s_wc1, s_p]),
            )
            tl_b = _write_timeline(
                tmp_dir / "fail_b.timeline.json",
                _make_timeline_dict(recorded_to_ms=200.0, scenario_status="failed", variables=[v_wc2, v_p], series=[s_wc2, s_p]),
            )

            # Default exclusion: differing wall-clock metric must NOT leak into default failure signature comparison.
            for opt in (False, True):
                p_def = _run_py_s(
                    _RERUN_SCRIPT,
                    [
                        "--compare-original", str(tl_a), "--compare-rerun", str(tl_b),
                        "--require-var", "Engine ECU.peer.speed",
                        "--require-var", "Hydraulic.pressure",
                        "--check-at-ms", "100",
                        "--expect", "Hydraulic.pressure>=150",
                        "--json",
                    ],
                    optimize=opt,
                )
                self.assertEqual(p_def.returncode, 1, p_def.stdout + p_def.stderr)
                j_def = json.loads(p_def.stdout)
                self.assertEqual(j_def["verdict"], "REPRODUCED_SIGNATURE_FAIL", j_def)
                self.assertFalse(j_def["ok"])
                self.assertEqual(j_def["comparison"]["signature_comparison"]["variables"], ["Hydraulic.pressure"])
                self.assertTrue(j_def["comparison"]["signature_comparison"]["matched"])
                self.assertEqual(j_def["comparison"]["signature_comparison"]["differences"], [])

            # Opt-in --no-exclude-wall-clock or explicit --signature-var includes wall-clock metric -> DIFFERENT_SIGNATURE_FAIL.
            for extra in (["--no-exclude-wall-clock"], ["--signature-var", "Engine ECU.peer.speed"]):
                p_inc = _run_py_s(
                    _RERUN_SCRIPT,
                    [
                        "--compare-original", str(tl_a), "--compare-rerun", str(tl_b),
                        "--require-var", "Engine ECU.peer.speed",
                        "--require-var", "Hydraulic.pressure",
                        "--check-at-ms", "100",
                        "--expect", "Hydraulic.pressure>=150",
                        *extra,
                        "--json",
                    ],
                    optimize=True,
                )
                self.assertEqual(p_inc.returncode, 1)
                j_inc = json.loads(p_inc.stdout)
                self.assertEqual(j_inc["verdict"], "DIFFERENT_SIGNATURE_FAIL", f"extra={extra}: {j_inc}")
                self.assertFalse(j_inc["comparison"]["signature_comparison"]["matched"])
                self.assertEqual(
                    {d["variable"] for d in j_inc["comparison"]["signature_comparison"]["differences"]},
                    {"Engine ECU.peer.speed"},
                )


class ReleaseV014PreReleaseFixesTest(unittest.TestCase):
    """Permanent regression tests for v0.14.0 pre-release fixes F1, F2, F3, and Q1."""

    def test_f1_leading_zero_decimal_integers_preserve_exact_precision(self) -> None:
        # Direct parse_scalar coverage: +/-2^53 neighbors, leading zeros, explicit radices, floats,
        # bools, strings, non-finite rejection, and huge-digit int rejection without float fallback.
        exact_int_cases = [
            ("0", 0),
            ("000", 0),
            ("010", 10),
            ("+010", 10),
            ("-010", -10),
            ("0_10", 10),
            ("9007199254740991", 9007199254740991),
            ("09007199254740991", 9007199254740991),
            ("9007199254740992", 9007199254740992),
            ("09007199254740992", 9007199254740992),
            ("9007199254740993", 9007199254740993),
            ("09007199254740993", 9007199254740993),
            ("+09007199254740993", 9007199254740993),
            ("-09007199254740993", -9007199254740993),
            ("0009007199254740993", 9007199254740993),
            ("0_9007199254740993", 9007199254740993),
            ("0x10", 16),
            ("0x20000000000001", 9007199254740993),
            ("-0x20000000000001", -9007199254740993),
            ("0o10", 8),
            ("0b101", 5),
        ]
        for raw, expected in exact_int_cases:
            with self.subTest(raw=raw):
                parsed = obs_checks.parse_scalar(raw)
                self.assertIs(type(parsed), int, f"{raw!r} must parse as int, got {type(parsed).__name__}")
                self.assertEqual(parsed, expected)

        # Floats, scientific notation, booleans, and strings remain intact.
        for raw, expected in (("1.5", 1.5), ("010.5", 10.5), ("1e16", 1e16), ("010e0", 10.0), ("-0.0", -0.0)):
            parsed = obs_checks.parse_scalar(raw)
            self.assertIs(type(parsed), float)
            self.assertEqual(parsed, expected)
        self.assertIs(obs_checks.parse_scalar("true"), True)
        self.assertIs(obs_checks.parse_scalar("FALSE"), False)
        self.assertEqual(obs_checks.parse_scalar("drive"), "drive")

        # Non-finite numbers and over-limit integers raise ValueError (never silently cast to float).
        for bad in ("nan", "inf", "-inf", "1e999", "0" + "9" * 5000):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    obs_checks.parse_scalar(bad)

        # Tolerance near-checks with leading-zero large integers stay exact.
        exp_zero_tol = obs_checks.parse_expectation("E.u~=09007199254740993+-00")
        exp_one_tol = obs_checks.parse_expectation("E.u~=09007199254740993+-01")
        self.assertFalse(obs_checks.evaluate_expectation(9007199254740992, exp_zero_tol))
        self.assertTrue(obs_checks.evaluate_expectation(9007199254740993, exp_zero_tol))
        self.assertTrue(obs_checks.evaluate_expectation(9007199254740992, exp_one_tol))

        # Subprocess verification for BOTH rerun_and_compare.py and continuous_cases.py under -S and -S -O.
        with tempfile.TemporaryDirectory(prefix="vsil_c2_f1_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            launcher = _make_mock_launcher(tmp_dir, "mock_f1_launcher", _MOCK_SERVE_LAUNCHER_BODY)
            cases_file = tmp_dir / "cases.json"
            cases_file.write_text(json.dumps(["A"]), encoding="utf-8")

            matrix = [
                (9007199254740992, "E.u==09007199254740993", False),
                (9007199254740992, "E.u==9007199254740993", False),
                (9007199254740993, "E.u==09007199254740993", True),
                (9007199254740993, "E.u==9007199254740993", True),
                (-9007199254740992, "E.u==-09007199254740993", False),
                (-9007199254740993, "E.u==-09007199254740993", True),
            ]
            for idx, (observed, expect_expr, should_pass) in enumerate(matrix):
                v_u, s_u = _sampled_series("E.u", [[0.0, observed]], last_ms=100.0, samples=11)
                tl_a = _write_timeline(
                    tmp_dir / f"tl_{idx}_a.timeline.json",
                    _make_timeline_dict(recorded_to_ms=100.0, scenario_status="passed", variables=[v_u], series=[s_u]),
                )
                tl_b = _write_timeline(
                    tmp_dir / f"tl_{idx}_b.timeline.json",
                    _make_timeline_dict(recorded_to_ms=100.0, scenario_status="passed", variables=[v_u], series=[s_u]),
                )
                for opt in (False, True):
                    p_cmp = _run_py_s(
                        _RERUN_SCRIPT,
                        [
                            "--compare-original", str(tl_a),
                            "--compare-rerun", str(tl_b),
                            "--check-at-ms", "10",
                            "--expect", expect_expr,
                            "--json",
                        ],
                        optimize=opt,
                    )
                    j_cmp = json.loads(p_cmp.stdout)
                    self.assertEqual(p_cmp.returncode, 0 if should_pass else 1, (observed, expect_expr, opt, j_cmp))
                    self.assertEqual(
                        j_cmp["verdict"],
                        "PASS" if should_pass else "REPRODUCED_SIGNATURE_FAIL",
                        (observed, expect_expr, opt, j_cmp),
                    )

                    cfg_file = tmp_dir / f"cfg_{idx}_{opt}.json"
                    log_file = tmp_dir / f"log_{idx}_{opt}.jsonl"
                    cfg_file.write_text(json.dumps({"extra_values": {"E.u": observed}}), encoding="utf-8")
                    out_dir = tmp_dir / f"out_{idx}_{'O' if opt else 'S'}"
                    env = _subproc_env()
                    env["MOCK_SERVE_CONFIG"] = str(cfg_file)
                    env["MOCK_SERVE_LOG"] = str(log_file)
                    cmd = [sys.executable, "-S"] + (["-O"] if opt else []) + [
                        str(_CONTINUOUS_SCRIPT),
                        "--launch", str(launcher),
                        "simulation.yaml",
                        "--scenario", "cases.yaml",
                        "--cases-file", str(cases_file),
                        "--check-at-ms", "10",
                        "--expect", expect_expr,
                        "--out", str(out_dir),
                    ]
                    p_cont = subprocess.run(cmd, env=env, capture_output=True, text=True, check=False)
                    self.assertEqual(p_cont.returncode, 0 if should_pass else 1, p_cont.stdout + p_cont.stderr)
                    summary = json.loads((out_dir / "results.json").read_text(encoding="utf-8"))
                    self.assertEqual(summary["overall"], should_pass)
                    self.assertEqual(summary["cases"][0]["status"], "PASS" if should_pass else "FAIL")

    def test_f2_relative_out_with_different_cwd_preserves_child_files(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil_c2_f2_") as tmp:
            root = pathlib.Path(tmp)
            parent_dir = root / "parent"
            child_dir = parent_dir / "child"
            child_dir.mkdir(parents=True)
            launcher = _make_mock_launcher(root, "mock_f2_launcher", _MOCK_SERVE_LAUNCHER_BODY)
            cfg_file = root / "mock_cfg.json"
            log_file = root / "mock_log.jsonl"
            cfg_file.write_text(json.dumps({}), encoding="utf-8")

            sentinel_bytes = b"EXISTING_CHILD_RECORD_DO_NOT_OVERWRITE_12345"
            sentinel_dir = child_dir / "結果 a"
            sentinel_dir.mkdir()
            sentinel_file = sentinel_dir / "A.timeline.json"
            sentinel_file.write_bytes(sentinel_bytes)

            for opt in (False, True):
                suffix = "O" if opt else "S"
                env = _subproc_env()
                env["MOCK_SERVE_CONFIG"] = str(cfg_file)
                env["MOCK_SERVE_LOG"] = str(log_file)
                base_cmd = [sys.executable, "-S"] + (["-O"] if opt else []) + [
                    str(_CONTINUOUS_SCRIPT),
                    "--launch", str(launcher),
                    "simulation.yaml",
                    "--scenario", "cases.yaml",
                    "--case", "A",
                    "--require-var", "Engine.engine.speed",
                    "--check-at-ms", "10",
                ]

                # 1. Existing sentinel in child/'結果 a'/A.timeline.json with relative --out '結果 a' & --cwd child.
                run_parent = parent_dir / f"p_existing_{suffix}"
                run_parent.mkdir()
                p_exist = subprocess.run(
                    [*base_cmd, "--out", "結果 a", "--cwd", str(child_dir)],
                    cwd=str(run_parent), env=env, capture_output=True, text=True, check=False,
                )
                self.assertEqual(p_exist.returncode, 0, p_exist.stdout + p_exist.stderr)
                expected_out = (run_parent / "結果 a").resolve()
                self.assertTrue((expected_out / "results.json").is_file())
                self.assertTrue((expected_out / "A.timeline.json").is_file())
                self.assertEqual(sentinel_file.read_bytes(), sentinel_bytes, "existing child file must stay untouched")
                res_exist = json.loads((expected_out / "results.json").read_text(encoding="utf-8"))
                self.assertEqual(pathlib.Path(res_exist["out"]), expected_out)
                self.assertEqual(pathlib.Path(res_exist["cases"][0]["timeline"]), expected_out / "A.timeline.json")

                # 2. Separate cwd with no matching directory in child -> child directory must NOT be created.
                rel_name = f"結果 sep {suffix}"
                p_sep = subprocess.run(
                    [*base_cmd, "--out", rel_name, "--cwd", str(child_dir)],
                    cwd=str(run_parent), env=env, capture_output=True, text=True, check=False,
                )
                self.assertEqual(p_sep.returncode, 0, p_sep.stdout + p_sep.stderr)
                self.assertTrue((run_parent / rel_name / "results.json").is_file())
                self.assertTrue((run_parent / rel_name / "A.timeline.json").is_file())
                self.assertFalse((child_dir / rel_name).exists())

                # 3. Same cwd (no --cwd) -> both files in parent's relative output dir.
                same_name = f"結果 same {suffix}"
                p_same = subprocess.run(
                    [*base_cmd, "--out", same_name],
                    cwd=str(run_parent), env=env, capture_output=True, text=True, check=False,
                )
                self.assertEqual(p_same.returncode, 0, p_same.stdout + p_same.stderr)
                self.assertTrue((run_parent / same_name / "results.json").is_file())
                self.assertTrue((run_parent / same_name / "A.timeline.json").is_file())

    def test_f3_overall_stays_false_until_resident_launcher_exit_zero_confirmed(self) -> None:
        # Unit invariants on _build_summary.
        pass_row = {"case": "A", "status": "PASS", "reap_confirmed": True, "reusable": True}
        for bad_rc in (None, False, 1, 2, 7, 23):
            with self.subTest(launcher_returncode=bad_rc):
                s = cont_cases._build_summary(
                    planned_cases=["A"], rows=[pass_row], fail_fast=False,
                    out_dir=pathlib.Path("/tmp/out"), variant=None, scenario="s.yaml",
                    launcher_returncode=bad_rc,
                )
                self.assertFalse(s["overall"], f"launcher_returncode={bad_rc!r} must not yield overall=True")

        s_ok = cont_cases._build_summary(
            planned_cases=["A"], rows=[pass_row], fail_fast=False,
            out_dir=pathlib.Path("/tmp/out"), variant=None, scenario="s.yaml",
            launcher_returncode=0,
        )
        self.assertTrue(s_ok["overall"])
        self.assertFalse(
            cont_cases._build_summary(
                planned_cases=["A"], rows=[pass_row], fail_fast=False,
                out_dir=pathlib.Path("/tmp/out"), variant=None, scenario="s.yaml",
                launcher_returncode=0, fatal_error="close failed",
            )["overall"]
        )

        # Deterministic EOF-synchronized subprocess checks (exit 0, exit 7, and mid-exit termination).
        with tempfile.TemporaryDirectory(prefix="vsil_c2_f3_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            launcher = _make_mock_launcher(tmp_dir, "mock_f3_launcher", _MOCK_SERVE_LAUNCHER_BODY)

            for opt in (False, True):
                for inj_rc in (0, 7):
                    tag = f"rc{inj_rc}_{'O' if opt else 'S'}"
                    out_dir = tmp_dir / f"out_{tag}"
                    mid_snap = tmp_dir / f"mid_{tag}.json"
                    cfg_file = tmp_dir / f"cfg_{tag}.json"
                    log_file = tmp_dir / f"log_{tag}.jsonl"
                    cfg_file.write_text(json.dumps({
                        "exit_code_on_shutdown": inj_rc,
                        "snapshot_results_from": str(out_dir / "results.json"),
                        "snapshot_results_to": str(mid_snap),
                    }), encoding="utf-8")
                    env = _subproc_env()
                    env["MOCK_SERVE_CONFIG"] = str(cfg_file)
                    env["MOCK_SERVE_LOG"] = str(log_file)
                    cmd = [sys.executable, "-S"] + (["-O"] if opt else []) + [
                        str(_CONTINUOUS_SCRIPT),
                        "--launch", str(launcher),
                        "simulation.yaml",
                        "--scenario", "cases.yaml",
                        "--case", "A",
                        "--out", str(out_dir),
                    ]
                    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, check=False)
                    self.assertTrue(mid_snap.is_file(), "mock launcher must observe results.json on stdin EOF")
                    mid = json.loads(mid_snap.read_text(encoding="utf-8"))
                    self.assertFalse(mid["overall"], f"pre-exit overall must be False (inj_rc={inj_rc}): {mid}")
                    self.assertIsNone(mid["launcher_returncode"])
                    self.assertEqual(mid["cases"][0]["status"], "PASS")
                    self.assertEqual(mid["counts"]["PASS"], 1)

                    final = json.loads((out_dir / "results.json").read_text(encoding="utf-8"))
                    if inj_rc == 0:
                        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                        self.assertTrue(final["overall"])
                        self.assertEqual(final["launcher_returncode"], 0)
                    else:
                        self.assertEqual(proc.returncode, 1)
                        self.assertFalse(final["overall"])
                        self.assertEqual(final["launcher_returncode"], inj_rc)

            # Terminating continuous_cases.py while resident launcher has not exited leaves overall=False on disk.
            out_term = tmp_dir / "out_term"
            ready_marker = tmp_dir / "eof_ready.marker"
            release_marker = tmp_dir / "eof_release.marker"
            done_marker = tmp_dir / "eof_done.marker"
            cfg_term = tmp_dir / "cfg_term.json"
            log_term = tmp_dir / "log_term.jsonl"
            cfg_term.write_text(json.dumps({
                "exit_code_on_shutdown": 23,
                "eof_ready_marker": str(ready_marker),
                "eof_release_marker": str(release_marker),
                "eof_done_marker": str(done_marker),
            }), encoding="utf-8")
            env_t = _subproc_env()
            env_t["MOCK_SERVE_CONFIG"] = str(cfg_term)
            env_t["MOCK_SERVE_LOG"] = str(log_term)
            proc_t = subprocess.Popen(
                [
                    sys.executable, "-S", "-O", str(_CONTINUOUS_SCRIPT),
                    "--launch", str(launcher), "simulation.yaml",
                    "--scenario", "cases.yaml", "--case", "A", "--out", str(out_term),
                ],
                env=env_t, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            try:
                import time
                deadline = time.monotonic() + 20.0
                while not ready_marker.exists() and time.monotonic() < deadline:
                    if proc_t.poll() is not None:
                        break
                    time.sleep(0.01)
                self.assertTrue(ready_marker.exists(), "mock launcher did not reach EOF wait gate")
                proc_t.kill()
                proc_t.wait(timeout=10.0)
            finally:
                tmp_rel = release_marker.with_name(release_marker.name + ".tmp")
                tmp_rel.write_text("go\n", encoding="utf-8")
                os.replace(tmp_rel, release_marker)
                if proc_t.poll() is None:
                    proc_t.kill()
                    proc_t.wait(timeout=10.0)
                if proc_t.stdout:
                    proc_t.stdout.close()
                if proc_t.stderr:
                    proc_t.stderr.close()
                if ready_marker.exists():
                    import time
                    done_deadline = time.monotonic() + 10.0
                    while not done_marker.exists() and time.monotonic() < done_deadline:
                        time.sleep(0.01)

            disk_after_kill = json.loads((out_term / "results.json").read_text(encoding="utf-8"))
            self.assertFalse(disk_after_kill["overall"], disk_after_kill)
            self.assertIsNone(disk_after_kill["launcher_returncode"])
            self.assertEqual(disk_after_kill["cases"][0]["status"], "PASS")

    def test_q1_duplicate_min_samples_rejected_before_execution(self) -> None:
        # Unit checks on parse_observation_args.
        class _Args:
            def __init__(self, ms_list: list[str]) -> None:
                self.require_var: list[str] = []
                self.require_active_var: list[str] = []
                self.check_at_ms: list[float] = []
                self.from_ms = None
                self.to_ms = None
                self.min_samples = ms_list
                self.expect: list[str] = []

        for dup in (
            ["E.u=999", "E.u=1"],
            ["E.u=1", "E.u=999"],
            ["E.u=2", "E.u=2"],
        ):
            with self.subTest(dup=dup):
                with self.assertRaisesRegex(ValueError, "duplicate --min-samples"):
                    obs_checks.parse_observation_args(_Args(dup))

        ok_parsed = obs_checks.parse_observation_args(_Args(["E.u=2", "E.v=3"]))
        self.assertEqual(ok_parsed["min_samples"], {"E.u": 2, "E.v": 3})

        # Subprocess checks on BOTH rerun_and_compare.py and continuous_cases.py under -S and -S -O.
        with tempfile.TemporaryDirectory(prefix="vsil_c2_q1_") as tmp:
            tmp_dir = pathlib.Path(tmp)
            v_u, s_u = _sampled_series("E.u", [[0.0, 1]], last_ms=100.0, samples=2)
            v_v, s_v = _sampled_series("E.v", [[0.0, 2]], last_ms=100.0, samples=3)
            tl_path = _write_timeline(
                tmp_dir / "q1.timeline.json",
                _make_timeline_dict(recorded_to_ms=100.0, scenario_status="passed", variables=[v_u, v_v], series=[s_u, s_v]),
            )
            launcher = _make_mock_launcher(tmp_dir, "mock_q1_launcher", _MOCK_SERVE_LAUNCHER_BODY)
            cfg_file = tmp_dir / "cfg.json"
            log_file = tmp_dir / "log.jsonl"
            cfg_file.write_text(json.dumps({"extra_values": {"E.u": 1, "E.v": 2}}), encoding="utf-8")
            env = _subproc_env()
            env["MOCK_SERVE_CONFIG"] = str(cfg_file)
            env["MOCK_SERVE_LOG"] = str(log_file)

            dup_variants = (
                ("diff_999_1", ["--min-samples", "E.u=999", "--min-samples", "E.u=1"]),
                ("diff_1_999", ["--min-samples", "E.u=1", "--min-samples", "E.u=999"]),
                ("same_2_2", ["--min-samples", "E.u=2", "--min-samples", "E.u=2"]),
            )
            report_path = tmp_dir / "report.json"
            report_path.write_text(
                json.dumps({
                    "runs": [{
                        "case": "A", "result": "failed",
                        "rerun_args": ["run", "simulation.yaml", "--scenario", "cases.yaml", "--case", "A"],
                    }],
                }),
                encoding="utf-8",
            )
            for opt in (False, True):
                for label, extra in dup_variants:
                    # rerun_and_compare comparison mode
                    p_cmp = _run_py_s(
                        _RERUN_SCRIPT,
                        ["--compare-original", str(tl_path), "--compare-rerun", str(tl_path), "--check-at-ms", "10", *extra, "--json"],
                        optimize=opt,
                    )
                    self.assertEqual(p_cmp.returncode, 1, (label, opt, p_cmp.stdout, p_cmp.stderr))
                    self.assertIn("duplicate --min-samples", p_cmp.stderr)

                    # rerun_and_compare --report mode must fail BEFORE creating --out or launching.
                    out_rnc_rej = tmp_dir / f"rnc_rej_{label}_{'O' if opt else 'S'}"
                    rnc_log = tmp_dir / f"rnc_log_{label}_{'O' if opt else 'S'}.jsonl"
                    env_rnc = dict(env)
                    env_rnc["MOCK_SERVE_LOG"] = str(rnc_log)
                    cmd_rnc = [sys.executable, "-S"] + (["-O"] if opt else []) + [
                        str(_RERUN_SCRIPT),
                        "--report", str(report_path), "--launch", str(launcher),
                        "--case", "A", "--out", str(out_rnc_rej), *extra,
                    ]
                    p_rnc_rep = subprocess.run(cmd_rnc, env=env_rnc, capture_output=True, text=True, check=False)
                    self.assertEqual(p_rnc_rep.returncode, 1, (label, opt, p_rnc_rep.stdout, p_rnc_rep.stderr))
                    self.assertIn("duplicate --min-samples", p_rnc_rep.stderr)
                    self.assertFalse(out_rnc_rej.exists(), "duplicate --min-samples must fail before creating --out")
                    self.assertFalse(rnc_log.exists(), "duplicate --min-samples must fail before launching")

                    # continuous_cases must fail BEFORE creating --out or launching Serve.
                    out_rej = tmp_dir / f"cont_rej_{label}_{'O' if opt else 'S'}"
                    rej_log = tmp_dir / f"log_rej_{label}_{'O' if opt else 'S'}.jsonl"
                    env_rej = dict(env)
                    env_rej["MOCK_SERVE_LOG"] = str(rej_log)
                    cmd = [sys.executable, "-S"] + (["-O"] if opt else []) + [
                        str(_CONTINUOUS_SCRIPT),
                        "--launch", str(launcher), "simulation.yaml",
                        "--scenario", "cases.yaml", "--case", "A",
                        "--out", str(out_rej), *extra,
                    ]
                    p_cont = subprocess.run(cmd, env=env_rej, capture_output=True, text=True, check=False)
                    self.assertEqual(p_cont.returncode, 1, (label, opt, p_cont.stdout, p_cont.stderr))
                    self.assertIn("duplicate --min-samples", p_cont.stderr)
                    self.assertFalse(out_rej.exists(), "duplicate --min-samples must fail before creating --out")
                    self.assertFalse(rej_log.exists(), "duplicate --min-samples must fail before starting Serve")

                # Distinct variables are allowed and succeed in both scripts.
                p_ok_cmp = _run_py_s(
                    _RERUN_SCRIPT,
                    [
                        "--compare-original", str(tl_path), "--compare-rerun", str(tl_path),
                        "--check-at-ms", "10", "--min-samples", "E.u=2", "--min-samples", "E.v=3", "--json",
                    ],
                    optimize=opt,
                )
                self.assertEqual(p_ok_cmp.returncode, 0, p_ok_cmp.stdout + p_ok_cmp.stderr)
                self.assertEqual(json.loads(p_ok_cmp.stdout)["verdict"], "PASS")

                out_ok = tmp_dir / f"cont_ok_{'O' if opt else 'S'}"
                cmd_ok = [sys.executable, "-S"] + (["-O"] if opt else []) + [
                    str(_CONTINUOUS_SCRIPT),
                    "--launch", str(launcher), "simulation.yaml",
                    "--scenario", "cases.yaml", "--case", "A",
                    "--min-samples", "E.u=2", "--min-samples", "E.v=3",
                    "--out", str(out_ok),
                ]
                p_ok_cont = subprocess.run(cmd_ok, env=env, capture_output=True, text=True, check=False)
                self.assertEqual(p_ok_cont.returncode, 0, p_ok_cont.stdout + p_ok_cont.stderr)


if __name__ == "__main__":
    unittest.main()
