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

    def test_large_int_tolerance_and_bool_distinction(self) -> None:
        # 2**53 + 1 vs 2**53 collapses under float64 rounding, so integer difference must stay exact.
        tl_large = Timeline.from_dict(
            _recovery_timeline(points=[[0.0, 0], [810.0, 9007199254740993]])
        )
        res_exact = verify_first_active_sample(tl_large, "Receiver.receiver.oil_temp", 9007199254740992)
        self.assertFalse(res_exact["ok"])
        self.assertEqual(res_exact["reason"], "value_mismatch")

        for tol_zero in (0, 0.0):
            with self.subTest(tol_zero=tol_zero):
                res_tol0 = verify_first_active_sample(
                    tl_large, "Receiver.receiver.oil_temp", 9007199254740992, tolerance=tol_zero
                )
                self.assertFalse(res_tol0["ok"])
                self.assertEqual(res_tol0["reason"], "value_mismatch")

        for tol_one in (1, 1.0):
            with self.subTest(tol_one=tol_one):
                res_tol1 = verify_first_active_sample(
                    tl_large, "Receiver.receiver.oil_temp", 9007199254740992, tolerance=tol_one
                )
                self.assertTrue(res_tol1["ok"])

        tl_diff2 = Timeline.from_dict(
            _recovery_timeline(points=[[0.0, 0], [810.0, 9007199254740994]])
        )
        res_diff2 = verify_first_active_sample(
            tl_diff2, "Receiver.receiver.oil_temp", 9007199254740992, tolerance=1
        )
        self.assertFalse(res_diff2["ok"])
        self.assertEqual(res_diff2["reason"], "value_mismatch")

        # Bool vs int must stay distinct even when tolerance is given.
        for actual_bool, matching_int in ((True, 1), (False, 0)):
            tl_b = Timeline.from_dict(
                _recovery_timeline(points=[[0.0, False], [810.0, actual_bool]], var_type="bool")
            )
            for tol in (None, 0, 1, 1.0):
                with self.subTest(actual=actual_bool, expected=matching_int, tol=tol):
                    res = verify_first_active_sample(
                        tl_b, "Receiver.receiver.oil_temp", matching_int, tolerance=tol
                    )
                    self.assertFalse(res["ok"])
                    self.assertEqual(res["reason"], "value_mismatch")

            tl_i = Timeline.from_dict(
                _recovery_timeline(points=[[0.0, 0], [810.0, matching_int]], var_type="integer")
            )
            res_int_vs_bool = verify_first_active_sample(
                tl_i, "Receiver.receiver.oil_temp", actual_bool
            )
            self.assertFalse(res_int_vs_bool["ok"])
            self.assertEqual(res_int_vs_bool["reason"], "value_mismatch")

        with tempfile.TemporaryDirectory(prefix="vsil-first-cycle-int-") as tmp:
            tl_path = pathlib.Path(tmp) / "large_int.timeline.json"
            tl_path.write_text(
                json.dumps(_recovery_timeline(points=[[0.0, 0], [810.0, 9007199254740993]])),
                encoding="utf-8",
            )
            out_fail = io.StringIO()
            with redirect_stdout(out_fail):
                code_fail = cli_main([
                    str(tl_path),
                    "--var", "Receiver.receiver.oil_temp",
                    "--expected", "9007199254740992",
                    "--tolerance", "0",
                    "--json",
                ])
            self.assertEqual(code_fail, 1)
            self.assertEqual(json.loads(out_fail.getvalue())["reason"], "value_mismatch")

            out_pass = io.StringIO()
            with redirect_stdout(out_pass):
                code_pass = cli_main([
                    str(tl_path),
                    "--var", "Receiver.receiver.oil_temp",
                    "--expected", "9007199254740992",
                    "--tolerance", "1",
                    "--json",
                ])
            self.assertEqual(code_pass, 0)
            self.assertTrue(json.loads(out_pass.getvalue())["ok"])

            # Leading-zero decimal integers preserve exact precision (no silent float fallback).
            out_lz_pass = io.StringIO()
            with redirect_stdout(out_lz_pass):
                code_lz_pass = cli_main([
                    str(tl_path),
                    "--var", "Receiver.receiver.oil_temp",
                    "--expected", "09007199254740993",
                    "--tolerance", "00",
                    "--json",
                ])
            self.assertEqual(code_lz_pass, 0)
            self.assertTrue(json.loads(out_lz_pass.getvalue())["ok"])

            out_lz_fail = io.StringIO()
            with redirect_stdout(out_lz_fail):
                code_lz_fail = cli_main([
                    str(tl_path),
                    "--var", "Receiver.receiver.oil_temp",
                    "--expected", "09007199254740992",
                    "--tolerance", "00",
                    "--json",
                ])
            self.assertEqual(code_lz_fail, 1)
            self.assertEqual(json.loads(out_lz_fail.getvalue())["reason"], "value_mismatch")

            neg_path = pathlib.Path(tmp) / "neg_large_int.timeline.json"
            neg_path.write_text(
                json.dumps(_recovery_timeline(points=[[0.0, 0], [810.0, -9007199254740993]])),
                encoding="utf-8",
            )
            out_neg = io.StringIO()
            with redirect_stdout(out_neg):
                code_neg = cli_main([
                    str(neg_path),
                    "--var", "Receiver.receiver.oil_temp",
                    "--expected", "-09007199254740993",
                    "--tolerance", "00",
                    "--json",
                ])
            self.assertEqual(code_neg, 0)
            self.assertTrue(json.loads(out_neg.getvalue())["ok"])

            with self.assertRaises(SystemExit) as over_ctx, redirect_stderr(io.StringIO()):
                cli_main([
                    str(tl_path),
                    "--var", "Receiver.receiver.oil_temp",
                    "--expected", "0" + "9" * 5000,
                ])
            self.assertEqual(over_ctx.exception.code, 2)

    def test_can_log_missing_sidecar_does_not_break_verifier(self) -> None:
        can_log_meta = {
            "format": 1,
            "max_bytes": 1048576,
            "total_frames": 10,
            "retained_frames": 10,
            "dropped_frames": 0,
            "untimed_dropped": 0,
            "oldest_seq": 1,
            "latest_seq": 10,
            "oldest_ms": 0.0,
            "latest_ms": 800.0,
        }
        with tempfile.TemporaryDirectory(prefix="vsil-first-cycle-canlog-") as tmp:
            tmp_path = pathlib.Path(tmp)

            ok_data = _recovery_timeline(points=[[0.0, 90], [810.0, 40]])
            ok_data["can_log"] = copy.deepcopy(can_log_meta)
            ok_path = tmp_path / "can_ok.timeline.json"
            ok_path.write_text(json.dumps(ok_data), encoding="utf-8")

            res_ok = verify_first_active_sample(ok_path, "Receiver.receiver.oil_temp", 40)
            self.assertTrue(res_ok["ok"])
            self.assertEqual(res_ok["transition_ms"], 810.0)
            self.assertEqual(res_ok["value"], 40)

            bad_data = _recovery_timeline(points=[[0.0, 90], [820.0, 40]])
            bad_data["can_log"] = copy.deepcopy(can_log_meta)
            bad_path = tmp_path / "can_bad.timeline.json"
            bad_path.write_text(json.dumps(bad_data), encoding="utf-8")

            res_bad = verify_first_active_sample(bad_path, "Receiver.receiver.oil_temp", 40)
            self.assertFalse(res_bad["ok"])
            self.assertEqual(res_bad["reason"], "value_mismatch")
            self.assertEqual(res_bad["value"], 90)

            # Findings and drop conditions still apply when can_log sidecar is absent.
            late_data = _recovery_timeline(
                points=[[0.0, 90], [810.0, 40]],
                findings=[{"severity": "warning", "code": "control-link-late-values", "message": None}],
            )
            late_data["can_log"] = copy.deepcopy(can_log_meta)
            late_path = tmp_path / "can_late.timeline.json"
            late_path.write_text(json.dumps(late_data), encoding="utf-8")
            self.assertEqual(
                verify_first_active_sample(late_path, "Receiver.receiver.oil_temp", 40)["reason"],
                "late_values",
            )

            as_sent_data = _recovery_timeline(
                points=[[0.0, 40]],
                findings=[{"severity": "note", "code": "scenario-samples-as-sent", "message": "as_sent"}],
            )
            as_sent_data["can_log"] = copy.deepcopy(can_log_meta)
            as_sent_path = tmp_path / "can_as_sent.timeline.json"
            as_sent_path.write_text(json.dumps(as_sent_data), encoding="utf-8")
            self.assertEqual(
                verify_first_active_sample(as_sent_path, "Receiver.receiver.oil_temp", 40)["reason"],
                "value_unprovable_as_sent",
            )

            dropped_data = _recovery_timeline(
                points=[[0.0, 40]],
                dropped=[{
                    "variable": "Receiver.receiver.oil_temp",
                    "source": "sampled",
                    "dropped": 5,
                    "dropped_from_ms": 100.0,
                    "dropped_before_ms": 800.0,
                }],
            )
            dropped_data["can_log"] = copy.deepcopy(can_log_meta)
            dropped_path = tmp_path / "can_dropped.timeline.json"
            dropped_path.write_text(json.dumps(dropped_data), encoding="utf-8")
            self.assertEqual(
                verify_first_active_sample(dropped_path, "Receiver.receiver.oil_temp", 40)["reason"],
                "value_unprovable",
            )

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
