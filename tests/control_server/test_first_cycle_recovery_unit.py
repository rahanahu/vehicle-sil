# SPDX-License-Identifier: MIT
"""Unit tests for examples/first_cycle_recovery/check_first_active_sample.py (python -S safe)."""
from __future__ import annotations

import copy
import importlib.util
import io
import json
import pathlib
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from typing import Any

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_PYTHON_DIR = _REPO_ROOT / "python"
if str(_PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(_PYTHON_DIR))

from vehicle_sil_control import Timeline  # noqa: E402

_SCRIPT_PATH = _REPO_ROOT / "examples" / "first_cycle_recovery" / "check_first_active_sample.py"
_SPEC = importlib.util.spec_from_file_location("check_first_active_sample", _SCRIPT_PATH)
assert _SPEC is not None and _SPEC.loader is not None
_MOD = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_MOD)

verify_first_active_sample = _MOD.verify_first_active_sample
cli_main = _MOD.main


def _recovery_timeline(
    *,
    points: list[list[Any]] | None = None,
    availability: list[dict[str, Any]] | None = None,
    include_availability: bool = True,
    first_ms: float | None = 0.0,
    last_ms: float | None = 820.0,
    recorded_to_ms: float | None = 830.0,
    findings: list[dict[str, Any]] | None = None,
    dropped: list[dict[str, Any]] | None = None,
    availability_dropped: list[dict[str, Any]] | None = None,
    var_type: str = "integer",
) -> dict[str, Any]:
    if points is None:
        points = [[0.0, 90], [810.0, 40]]
    if availability is None:
        availability = [
            {"at_ms": 0.0, "state": "unknown"},
            {"at_ms": 10.0, "state": "active"},
            {"at_ms": 300.0, "state": "inactive"},
            {"at_ms": 810.0, "state": "active"},
        ]
    sampled_series: dict[str, Any] = {
        "variable": "Receiver.receiver.oil_temp",
        "source": "sampled",
        "encoding": "changes",
        "columns": ["at_ms", "value"],
        "samples": 83,
        "first_ms": first_ms,
        "last_ms": last_ms,
        "not_applied_from": None,
        "points": points,
    }
    if include_availability:
        sampled_series["availability"] = availability
    limits: dict[str, Any] = {
        "points_per_series": 100000,
        "points_total": 1000000,
        "dropped": dropped or [],
    }
    if availability_dropped is not None:
        limits["availability_per_series"] = 1000
        limits["availability_total"] = 10000
        limits["availability_dropped"] = availability_dropped

    return {
        "vehicle_sil_timeline": 3,
        "vehicle_sil": "0.12.0-rc.1",
        "file": "simulation.yaml",
        "variant": None,
        "params": [],
        "time_step_ms": 10,
        "scenario": {
            "file": "scenarios/variable_recovery_wait.yaml",
            "name": "first cycle after recovery (variable time)",
            "status": "passed",
            "over_at_ms": recorded_to_ms,
            "end_ms": None,
        },
        "recorded_to_ms": recorded_to_ms,
        "variables": [
            {
                "name": "Receiver.receiver.oil_temp",
                "participant": "Receiver",
                "type": var_type,
                "causality": "output",
                "unit": "degC",
                "min": -40,
                "max": 200,
                "items": [],
                "ecu_step_ms": 10,
                "written": False,
                "watched": True,
            }
        ],
        "steps": [],
        "series": [sampled_series],
        "lines": [],
        "findings": findings or [],
        "limits": limits,
    }


class FirstCycleRecoveryVerifierTest(unittest.TestCase):
    def test_normal_and_fixed_pass(self) -> None:
        tl = Timeline.from_dict(_recovery_timeline(points=[[0.0, 90], [810.0, 40]]))
        res = verify_first_active_sample(tl, "Receiver.receiver.oil_temp", 40)
        self.assertTrue(res["ok"])
        self.assertEqual(res["transition_ms"], 810.0)
        self.assertEqual(res["value"], 40)
        self.assertIsNone(res["reason"])

    def test_buggy_first_cycle_fails(self) -> None:
        tl = Timeline.from_dict(_recovery_timeline(points=[[0.0, 90], [820.0, 40]]))
        res = verify_first_active_sample(tl, "Receiver.receiver.oil_temp", 40)
        self.assertFalse(res["ok"])
        self.assertEqual(res["reason"], "value_mismatch")
        self.assertEqual(res["transition_ms"], 810.0)
        self.assertEqual(res["value"], 90)

    def test_tolerance_and_bool_matching(self) -> None:
        tl_real = Timeline.from_dict(
            _recovery_timeline(points=[[0.0, 90.0], [810.0, 40.4]], var_type="real")
        )
        self.assertTrue(
            verify_first_active_sample(tl_real, "Receiver.receiver.oil_temp", 40.0, tolerance=0.5)["ok"]
        )
        self.assertFalse(
            verify_first_active_sample(tl_real, "Receiver.receiver.oil_temp", 40.0, tolerance=0.2)["ok"]
        )

        tl_bool = Timeline.from_dict(
            _recovery_timeline(points=[[0.0, False], [810.0, True]], var_type="bool")
        )
        self.assertTrue(verify_first_active_sample(tl_bool, "Receiver.receiver.oil_temp", True)["ok"])
        self.assertFalse(verify_first_active_sample(tl_bool, "Receiver.receiver.oil_temp", 1)["ok"])
        with self.assertRaises(ValueError):
            verify_first_active_sample(tl_bool, "Receiver.receiver.oil_temp", True, tolerance=0.1)

    def test_fails_when_recovery_never_happened(self) -> None:
        cases = [
            ("stayed inactive", [
                {"at_ms": 0.0, "state": "unknown"},
                {"at_ms": 10.0, "state": "active"},
                {"at_ms": 300.0, "state": "inactive"},
            ], "no_recovery_transition"),
            ("never went inactive", [
                {"at_ms": 0.0, "state": "unknown"},
                {"at_ms": 10.0, "state": "active"},
            ], "no_recovery_transition"),
            ("disconnected while inactive", [
                {"at_ms": 0.0, "state": "inactive"},
                {"at_ms": 500.0, "state": None},
            ], "no_recovery_transition"),
            ("inactive to unknown only", [
                {"at_ms": 0.0, "state": "inactive"},
                {"at_ms": 810.0, "state": "unknown"},
            ], "no_recovery_transition"),
            ("empty availability", [], "no_recovery_transition"),
        ]
        for label, avail, expected_reason in cases:
            with self.subTest(label=label):
                tl = Timeline.from_dict(_recovery_timeline(availability=avail))
                res = verify_first_active_sample(tl, "Receiver.receiver.oil_temp", 40)
                self.assertFalse(res["ok"])
                self.assertEqual(res["reason"], expected_reason)

        tl_no_avail = Timeline.from_dict(_recovery_timeline(include_availability=False))
        res_no_avail = verify_first_active_sample(tl_no_avail, "Receiver.receiver.oil_temp", 40)
        self.assertFalse(res_no_avail["ok"])
        self.assertEqual(res_no_avail["reason"], "availability_not_recorded")

        # after_ms skips earlier transition and fails if no later recovery occurred
        tl = Timeline.from_dict(_recovery_timeline())
        res_after = verify_first_active_sample(tl, "Receiver.receiver.oil_temp", 40, after_ms=820.0)
        self.assertFalse(res_after["ok"])
        self.assertEqual(res_after["reason"], "no_recovery_transition")

    def test_fails_when_value_cannot_be_proven(self) -> None:
        # 1. last_ms < transition timestamp
        tl_short = Timeline.from_dict(_recovery_timeline(points=[[0.0, 40]], last_ms=800.0))
        res_short = verify_first_active_sample(tl_short, "Receiver.receiver.oil_temp", 40)
        self.assertFalse(res_short["ok"])
        self.assertEqual(res_short["reason"], "value_unprovable")

        # 2. first sample after transition timestamp
        tl_late_first = Timeline.from_dict(
            _recovery_timeline(points=[[820.0, 40]], first_ms=820.0, last_ms=820.0)
        )
        res_late_first = verify_first_active_sample(tl_late_first, "Receiver.receiver.oil_temp", 40)
        self.assertFalse(res_late_first["ok"])
        self.assertEqual(res_late_first["reason"], "value_unprovable")

        # 3. limits.dropped blocks hold to transition timestamp
        tl_dropped = Timeline.from_dict(
            _recovery_timeline(
                points=[[0.0, 40]],
                dropped=[{
                    "variable": "Receiver.receiver.oil_temp",
                    "source": "sampled",
                    "dropped": 5,
                    "dropped_from_ms": 100.0,
                    "dropped_before_ms": 800.0,
                }],
            )
        )
        res_dropped = verify_first_active_sample(tl_dropped, "Receiver.receiver.oil_temp", 40)
        self.assertFalse(res_dropped["ok"])
        self.assertEqual(res_dropped["reason"], "value_unprovable")

        # 4. limits.availability_dropped hides transition history
        tl_av_dropped = Timeline.from_dict(
            _recovery_timeline(
                availability_dropped=[{
                    "variable": "Receiver.receiver.oil_temp",
                    "dropped": 2,
                    "dropped_from_ms": 0.0,
                    "dropped_before_ms": 300.0,
                }]
            )
        )
        res_av_dropped = verify_first_active_sample(tl_av_dropped, "Receiver.receiver.oil_temp", 40)
        self.assertFalse(res_av_dropped["ok"])
        self.assertEqual(res_av_dropped["reason"], "availability_dropped")

        # 5. null value at transition timestamp
        tl_null = Timeline.from_dict(
            _recovery_timeline(points=[[0.0, 90.0], [810.0, None]], var_type="real")
        )
        res_null = verify_first_active_sample(tl_null, "Receiver.receiver.oil_temp", 40.0)
        self.assertFalse(res_null["ok"])
        self.assertEqual(res_null["reason"], "value_unprovable")

        # 6. samples: as_sent without an exact point at transition timestamp
        as_sent_finding = [{"severity": "note", "code": "scenario-samples-as-sent", "message": "as_sent"}]
        tl_as_sent_held = Timeline.from_dict(
            _recovery_timeline(points=[[0.0, 40]], findings=as_sent_finding)
        )
        res_as_sent_held = verify_first_active_sample(tl_as_sent_held, "Receiver.receiver.oil_temp", 40)
        self.assertFalse(res_as_sent_held["ok"])
        self.assertEqual(res_as_sent_held["reason"], "value_unprovable_as_sent")

        # With an exact point at 810 ms, as_sent proves the value at 810 ms
        tl_as_sent_exact = Timeline.from_dict(
            _recovery_timeline(points=[[0.0, 90], [810.0, 40]], findings=as_sent_finding)
        )
        self.assertTrue(verify_first_active_sample(tl_as_sent_exact, "Receiver.receiver.oil_temp", 40)["ok"])

        # 7. control-link-late-values finding makes sample timing unprovable
        late_finding = [{"severity": "warning", "code": "control-link-late-values", "message": None}]
        tl_late = Timeline.from_dict(_recovery_timeline(findings=late_finding))
        res_late = verify_first_active_sample(tl_late, "Receiver.receiver.oil_temp", 40)
        self.assertFalse(res_late["ok"])
        self.assertEqual(res_late["reason"], "late_values")

        # 8. missing variable / empty timeline
        self.assertEqual(
            verify_first_active_sample(Timeline.from_dict(_recovery_timeline()), "Other.x", 40)["reason"],
            "missing_sampled_series",
        )
        tl_empty = _recovery_timeline(recorded_to_ms=None, points=[], first_ms=None, last_ms=None)
        tl_empty["series"] = []
        self.assertEqual(
            verify_first_active_sample(Timeline.from_dict(tl_empty), "Receiver.receiver.oil_temp", 40)["reason"],
            "empty_timeline",
        )

    def test_cli_json_and_exit_codes(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vsil-first-cycle-") as tmp:
            tmp_path = pathlib.Path(tmp)
            ok_path = tmp_path / "ok.timeline.json"
            bad_path = tmp_path / "buggy.timeline.json"
            ok_path.write_text(json.dumps(_recovery_timeline(points=[[0.0, 90], [810.0, 40]])), encoding="utf-8")
            bad_path.write_text(json.dumps(_recovery_timeline(points=[[0.0, 90], [820.0, 40]])), encoding="utf-8")

            out_ok = io.StringIO()
            with redirect_stdout(out_ok):
                code_ok = cli_main([str(ok_path), "--var", "Receiver.receiver.oil_temp", "--expected", "40", "--json"])
            self.assertEqual(code_ok, 0)
            self.assertTrue(json.loads(out_ok.getvalue())["ok"])

            out_bad = io.StringIO()
            with redirect_stdout(out_bad):
                code_bad = cli_main([str(bad_path), "--var", "Receiver.receiver.oil_temp", "--expected", "40", "--json"])
            self.assertEqual(code_bad, 1)
            payload_bad = json.loads(out_bad.getvalue())
            self.assertFalse(payload_bad["ok"])
            self.assertEqual(payload_bad["reason"], "value_mismatch")

            err_missing = io.StringIO()
            with redirect_stderr(err_missing):
                code_missing = cli_main([str(tmp_path / "missing.json"), "--var", "Receiver.receiver.oil_temp", "--expected", "40"])
            self.assertEqual(code_missing, 2)


if __name__ == "__main__":
    unittest.main()
