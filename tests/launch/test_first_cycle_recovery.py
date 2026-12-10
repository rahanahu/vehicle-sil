# SPDX-License-Identifier: MIT
"""End-to-end verification of examples/first_cycle_recovery with real SIL Kit ECUs (python -S safe)."""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import subprocess
import sys
import tempfile

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]


def _timeout_scale() -> float:
    raw = os.environ.get("VEHICLE_SIL_TEST_TIMEOUT_SCALE") or os.environ.get(
        "VEHICLE_SIL_TEST_TIMEOUT_SCALE_DEFAULT", "1"
    )
    try:
        val = float(raw)
    except ValueError:
        return 1.0
    return val if val >= 1.0 else 1.0


def _run(cmd: list[str], *, cwd: pathlib.Path | None = None, timeout_s: float = 120.0) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        cwd=str(cwd) if cwd is not None else None,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout_s * _timeout_scale(),
        check=False,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--launch", required=True, help="path to vehicle_sil_launch")
    parser.add_argument("--example", required=True, help="path to built examples/first_cycle_recovery")
    parser.add_argument("--script", required=True, help="path to check_first_active_sample.py")
    args = parser.parse_args()

    launch = pathlib.Path(args.launch).resolve()
    example_dir = pathlib.Path(args.example).resolve()
    script = pathlib.Path(args.script).resolve()
    sim = example_dir / "simulation.yaml"
    sim_timeout_ms = str(int(30000 * _timeout_scale()))
    py_env = dict(os.environ)
    py_env["PYTHONPATH"] = str(_REPO_ROOT / "python") + (
        os.pathsep + py_env["PYTHONPATH"] if py_env.get("PYTHONPATH") else ""
    )

    def run_verifier(timeline: pathlib.Path) -> tuple[int, dict]:
        proc = subprocess.run(
            [
                sys.executable,
                "-S",
                str(script),
                str(timeline),
                "--var",
                "Receiver.receiver.oil_temp",
                "--expected",
                "40",
                "--json",
            ],
            env=py_env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60.0 * _timeout_scale(),
            check=False,
        )
        return proc.returncode, json.loads(proc.stdout)

    with tempfile.TemporaryDirectory(prefix="vsil-rec-") as tmp_dir:
        tmp = pathlib.Path(tmp_dir)

        # 1. Pre-fix anti-pattern repro: wait_until + immediate expect and within_ms falsely PASS on buggy ECU.
        anti = _run([
            str(launch), "run", str(sim),
            "--scenario", str(example_dir / "scenarios" / "antipattern_wait_until_and_within.yaml"),
            "--param", "buggy_first_cycle=true",
            "--speed", "max",
            "--timeout-ms", sim_timeout_ms,
            "--json",
        ], cwd=tmp)
        assert anti.returncode == 0, f"antipattern expected false pass, got {anti.returncode}:\n{anti.stdout}\n{anti.stderr}"
        anti_data = json.loads(anti.stdout)
        steps = anti_data["scenario"]["steps"]
        wait_step = next(s for s in steps if s["line"] == 27)
        imm_expect = next(s for s in steps if s["line"] == 29)
        assert wait_step["at_ms"] == 810 and wait_step["end_ms"] == 830, wait_step
        assert imm_expect["start_ms"] == 830 and imm_expect["at_ms"] == 830, imm_expect

        # 2. Pattern 1 (known recovery time): normal PASS / buggy FAIL / fixed PASS.
        fixed_scen = str(example_dir / "scenarios" / "known_recovery_fixed_time.yaml")
        for label, extra, expected_code in (
            ("normal", [], 0),
            ("buggy", ["--param", "buggy_first_cycle=true"], 1),
            ("fixed", ["--param", "buggy_first_cycle=false"], 0),
        ):
            res = _run([
                str(launch), "run", str(sim),
                "--scenario", fixed_scen,
                *extra,
                "--speed", "max",
                "--timeout-ms", sim_timeout_ms,
                "--json",
            ], cwd=tmp)
            assert res.returncode == expected_code, (
                f"Pattern 1 {label} expected exit {expected_code}, got {res.returncode}:\n{res.stdout}\n{res.stderr}"
            )
            data = json.loads(res.stdout)
            if label == "buggy":
                fail_step = data["scenario"]["steps"][-1]
                assert fail_step["status"] == "failed" and fail_step["at_ms"] == 810, fail_step
                assert fail_step["failure"]["conditions"][0]["actual"] == 90, fail_step

        # 3. Pattern 2 (variable recovery time): normal PASS / buggy FAIL / fixed PASS.
        var_scen = str(example_dir / "scenarios" / "variable_recovery_wait.yaml")
        for label, extra, expected_code in (
            ("normal", [], 0),
            ("buggy", ["--param", "buggy_first_cycle=true"], 1),
            ("fixed", ["--param", "buggy_first_cycle=false"], 0),
        ):
            tl_path = tmp / f"{label}.timeline.json"
            res = _run([
                str(launch), "run", str(sim),
                "--scenario", var_scen,
                *extra,
                "--timeline", str(tl_path),
                "--speed", "max",
                "--timeout-ms", sim_timeout_ms,
            ], cwd=tmp)
            assert res.returncode == 0, f"Pattern 2 {label} simulation failed:\n{res.stdout}\n{res.stderr}"
            v_code, v_json = run_verifier(tl_path)
            assert v_code == expected_code, (
                f"Pattern 2 {label} verifier expected {expected_code}, got {v_code}: {v_json}"
            )
            if label == "buggy":
                assert v_json["reason"] == "value_mismatch" and v_json["value"] == 90, v_json
            else:
                assert v_json["ok"] and v_json["value"] == 40, v_json

    print("first_cycle_recovery E2E verification: ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
