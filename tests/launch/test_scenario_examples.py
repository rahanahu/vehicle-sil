# SPDX-License-Identifier: MIT
"""End-to-end positive and mutation tests for documented example scenarios.

Stdlib-only (safe under ``python -S``). Invokes ``vehicle_sil_launch`` against the built
``examples/ecu_main`` binaries and verifies both that documented example scenarios pass
(``check --strict`` + ``run``) and that negative mutations fail as expected rather than
passing vacuously.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_SCALE_RAW = (
    os.environ.get("VEHICLE_SIL_TEST_TIMEOUT_SCALE")
    or os.environ.get("VEHICLE_SIL_TEST_CTEST_TIMEOUT_FACTOR")
    or "1"
)
SCALE = max(1.0, float(_SCALE_RAW))

EXAMPLE_SCENARIOS = (
    "scenarios/throttle_step.yaml",
    "scenarios/engine_disconnect.yaml",
    "scenarios/engine_restart.yaml",
    "scenarios/edge_transitions.yaml",
    "scenarios/speed_bounds_any.yaml",
    "scenarios/throttle_repeat.yaml",
)

LAUNCH_EXE = ""
EXAMPLE_DIR = Path()


def _scaled_timeout(base_seconds: float) -> float:
    return base_seconds * SCALE


def _prepare_work_dir(base: Path) -> Path:
    work = base / "ecu_main"
    shutil.copytree(EXAMPLE_DIR, work)
    # Use fresh copies of the source scenario files in case build dir lags source edits.
    src_scenarios = ROOT / "examples" / "ecu_main" / "scenarios"
    if src_scenarios.is_dir():
        dst_scenarios = work / "scenarios"
        if dst_scenarios.exists():
            shutil.rmtree(dst_scenarios)
        shutil.copytree(src_scenarios, dst_scenarios)
    return work


def _run_launch(args: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [LAUNCH_EXE, *args],
        cwd=cwd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        stdin=subprocess.DEVNULL,
        timeout=_scaled_timeout(120.0),
    )


def _assert_scenario_failed(
    tc: unittest.TestCase,
    proc: subprocess.CompletedProcess[str],
    label: str,
    *,
    expected_codes: tuple[str, ...] = ("scenario-failed", "scenario-timeout"),
) -> dict:
    tc.assertEqual(
        proc.returncode,
        1,
        f"{label}: expected exit code 1, got {proc.returncode}\n"
        f"stdout:\n{proc.stdout[-2000:]}\nstderr:\n{proc.stderr[-2000:]}",
    )
    data = json.loads(proc.stdout)
    tc.assertEqual(data.get("result"), "failed", f"{label}: expected result=failed, got {data.get('result')!r}")
    codes = {
        step.get("code")
        for step in (data.get("scenario") or {}).get("steps", [])
        if step.get("status") == "failed"
    }
    tc.assertTrue(
        any(code in expected_codes for code in codes),
        f"{label}: expected failure code in {expected_codes}, got {sorted(c for c in codes if c)}",
    )
    return data


class DocumentedScenarioExamplesTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="vsil-scenario-examples-")
        self.addCleanup(self._tmp.cleanup)
        self.work = _prepare_work_dir(Path(self._tmp.name))

    def test_documented_examples_pass_strict_check_and_run(self) -> None:
        for rel in EXAMPLE_SCENARIOS:
            with self.subTest(scenario=rel):
                chk = _run_launch(["check", "simulation.yaml", "--strict", "--scenario", rel], self.work)
                self.assertEqual(
                    chk.returncode,
                    0,
                    f"check --strict failed for {rel}:\n{chk.stdout}\n{chk.stderr}",
                )
                run = _run_launch(
                    ["run", "simulation.yaml", "--speed", "max", "--scenario", rel, "--json"],
                    self.work,
                )
                self.assertEqual(
                    run.returncode,
                    0,
                    f"run failed for {rel}:\n{run.stdout[-2000:]}\n{run.stderr[-2000:]}",
                )
                data = json.loads(run.stdout)
                self.assertEqual(data.get("result"), "passed", rel)
                self.assertEqual((data.get("scenario") or {}).get("status"), "passed", rel)

    def test_can_loss_at_t0_fails_cross_ecu_scenario(self) -> None:
        mutated = self.work / "mut_can_loss.yaml"
        src = (self.work / "scenarios" / "throttle_step.yaml").read_text(encoding="utf-8")
        needle = "    set: { Engine.engine.throttle: 50 }\n"
        self.assertEqual(src.count(needle), 1)
        mutated.write_text(
            src.replace(
                needle,
                "    set: { Engine.engine.throttle: 50, Engine.ecu.connected: false }\n",
                1,
            ),
            encoding="utf-8",
        )
        chk = _run_launch(["check", "simulation.yaml", "--strict", "--scenario", mutated.name], self.work)
        self.assertEqual(chk.returncode, 0, f"{chk.stdout}\n{chk.stderr}")
        run = _run_launch(
            ["run", "simulation.yaml", "--speed", "max", "--scenario", mutated.name, "--json"],
            self.work,
        )
        _assert_scenario_failed(self, run, "can_loss_at_t0", expected_codes=("scenario-failed",))

    def test_mid_hold_disturbance_fails_hold_for_ms(self) -> None:
        mutated = self.work / "mut_hold_disturbance.yaml"
        src = (self.work / "scenarios" / "throttle_step.yaml").read_text(encoding="utf-8")
        needle = "  - after_ms: 50\n    expect: { Engine.engine.speed: { near: 1800, tolerance: 10 } }\n    hold_for_ms: 100\n"
        self.assertEqual(src.count(needle), 1)
        # Overlay a throttle disturbance scoped to hold_for_ms so speed leaves 1800 +/- 10 mid-hold.
        replacement = (
            "  - after_ms: 50\n"
            "    dither: { Engine.engine.throttle: { square: { amplitude: 25, period_ms: 40 } } }\n"
            "  - expect: { Engine.engine.speed: { near: 1800, tolerance: 10 } }\n"
            "    hold_for_ms: 100\n"
            "  - dither: { Engine.engine.throttle: none }\n"
        )
        mutated.write_text(src.replace(needle, replacement, 1), encoding="utf-8")
        chk = _run_launch(["check", "simulation.yaml", "--strict", "--scenario", mutated.name], self.work)
        self.assertEqual(chk.returncode, 0, f"{chk.stdout}\n{chk.stderr}")
        run = _run_launch(
            ["run", "simulation.yaml", "--speed", "max", "--scenario", mutated.name, "--json"],
            self.work,
        )
        _assert_scenario_failed(self, run, "mid_hold_disturbance", expected_codes=("scenario-failed",))

    def test_any_deadband_target_fails_without_false_pass(self) -> None:
        mutated = self.work / "mut_any_deadband.yaml"
        src = (self.work / "scenarios" / "speed_bounds_any.yaml").read_text(encoding="utf-8")
        needle = "    set: { Engine.engine.throttle: 50 }\n"
        self.assertEqual(src.count(needle), 1)
        # throttle=30 settles at 1400 rpm (inside the [1000, 1700] deadband).
        mutated.write_text(src.replace(needle, "    set: { Engine.engine.throttle: 30 }\n", 1), encoding="utf-8")
        chk = _run_launch(["check", "simulation.yaml", "--strict", "--scenario", mutated.name], self.work)
        self.assertEqual(chk.returncode, 0, f"{chk.stdout}\n{chk.stderr}")
        run = _run_launch(
            ["run", "simulation.yaml", "--speed", "max", "--scenario", mutated.name, "--json"],
            self.work,
        )
        _assert_scenario_failed(self, run, "any_deadband_target", expected_codes=("scenario-timeout",))

    def test_post_restart_bus_disconnect_fails_recovery(self) -> None:
        mutated = self.work / "mut_restart_disconnect.yaml"
        src = (self.work / "scenarios" / "engine_restart.yaml").read_text(encoding="utf-8")
        needle = "  - after_ms: 50\n    set: { Engine.engine.throttle: 80 }\n"
        self.assertEqual(src.count(needle), 1)
        mutated.write_text(
            src.replace(
                needle,
                "  - after_ms: 50\n    set: { Engine.engine.throttle: 80, Engine.ecu.connected: false }\n",
                1,
            ),
            encoding="utf-8",
        )
        chk = _run_launch(["check", "simulation.yaml", "--strict", "--scenario", mutated.name], self.work)
        self.assertEqual(chk.returncode, 0, f"{chk.stdout}\n{chk.stderr}")
        run = _run_launch(
            ["run", "simulation.yaml", "--speed", "max", "--scenario", mutated.name, "--json"],
            self.work,
        )
        _assert_scenario_failed(self, run, "post_restart_bus_disconnect", expected_codes=("scenario-failed",))

    def test_guide_negative_self_check_snippets_are_valid_and_fail(self) -> None:
        markers = (
            ("en", "docs/howto/scenario-tests.md", "# Negative check: inject Engine.ecu.connected: false at t = 0"),
            ("ja", "docs/ja/howto/scenario-tests.md", "# 負例チェック: t = 0 で Engine.ecu.connected: false を注入"),
        )
        for lang, rel, marker in markers:
            with self.subTest(doc=rel):
                text = (ROOT / rel).read_text(encoding="utf-8")
                idx = text.find(marker)
                self.assertNotEqual(idx, -1, f"missing snippet marker in {rel}")
                end = text.find("```", idx)
                self.assertNotEqual(end, -1, f"unclosed YAML fence in {rel}")
                snippet = self.work / f"guide_neg_{lang}.yaml"
                snippet.write_text(text[idx:end], encoding="utf-8")
                chk = _run_launch(["check", "simulation.yaml", "--strict", "--scenario", snippet.name], self.work)
                self.assertEqual(chk.returncode, 0, f"{rel}:\n{chk.stdout}\n{chk.stderr}")
                run = _run_launch(
                    ["run", "simulation.yaml", "--speed", "max", "--scenario", snippet.name, "--json"],
                    self.work,
                )
                _assert_scenario_failed(self, run, f"guide_neg:{rel}", expected_codes=("scenario-failed",))


def main() -> int:
    global LAUNCH_EXE, EXAMPLE_DIR
    parser = argparse.ArgumentParser(description="Validate documented scenario examples and negative mutations.")
    parser.add_argument("--launch", required=True, help="Path to vehicle_sil_launch executable")
    parser.add_argument("--example-dir", required=True, help="Path to built examples/ecu_main directory")
    args, rest = parser.parse_known_args()
    LAUNCH_EXE = str(Path(args.launch).resolve())
    EXAMPLE_DIR = Path(args.example_dir).resolve()
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(DocumentedScenarioExamplesTest)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
