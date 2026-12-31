# SPDX-License-Identifier: MIT
"""Unit tests for timeline diff step verdict & evidence comparison (stdlib only, python -S safe)."""
from __future__ import annotations

import contextlib
import copy
import io
import json
import math
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import unittest
from typing import Any

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_PYTHON_DIR = _REPO_ROOT / "python"
if str(_PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(_PYTHON_DIR))

from vehicle_sil_control import Timeline, TimelineError, diff_timelines  # noqa: E402
from vehicle_sil_control.__main__ import _print_timeline_diff  # noqa: E402
from vehicle_sil_control.timeline import _diff_timelines_with_reasons  # noqa: E402

_SHARED_FIXTURE_PATH = _REPO_ROOT / "tests" / "fixtures" / "timeline_diff_step_evidence.json"
_PATH_TOKEN_RE = re.compile(r"[^.\[\]]+|\[\d+\]")


def _apply_fixture_mutations(
    base: dict[str, Any],
    sets: dict[str, Any] | None = None,
    deletes: list[str] | None = None,
) -> dict[str, Any]:
    out = copy.deepcopy(base)
    for path, value in (sets or {}).items():
        tokens = _PATH_TOKEN_RE.findall(path)
        if not tokens:
            raise ValueError(f"Empty fixture path: {path!r}")
        cur: Any = out
        for tok in tokens[:-1]:
            cur = cur[int(tok[1:-1])] if tok.startswith("[") else cur[tok]
        last = tokens[-1]
        if last.startswith("["):
            cur[int(last[1:-1])] = copy.deepcopy(value)
        else:
            cur[last] = copy.deepcopy(value)
    for path in deletes or []:
        tokens = _PATH_TOKEN_RE.findall(path)
        if not tokens or tokens[-1].startswith("["):
            raise ValueError(f"Delete path must target an object key: {path!r}")
        cur = out
        for tok in tokens[:-1]:
            cur = cur[int(tok[1:-1])] if tok.startswith("[") else cur[tok]
        last = tokens[-1]
        if last not in cur:
            raise KeyError(f"Delete target missing in fixture: {path!r}")
        del cur[last]
    return out


def _load_shared_fixture() -> dict[str, Any]:
    raw = json.loads(_SHARED_FIXTURE_PATH.read_text(encoding="utf-8"))
    timelines: dict[str, dict[str, Any]] = raw.get("timelines", {})
    default_options: dict[str, Any] = raw.get("default_options", {})

    diff_cases: list[dict[str, Any]] = []
    for case in raw["diff_cases"]:
        if "before" in case:
            before = copy.deepcopy(case["before"])
        else:
            before = _apply_fixture_mutations(
                timelines[case["base"]],
                case.get("before_set"),
                case.get("before_delete"),
            )
        if "after" in case:
            after = copy.deepcopy(case["after"])
        else:
            after = _apply_fixture_mutations(
                before,
                case.get("after_set"),
                case.get("after_delete"),
            )
        diff_cases.append(
            {
                "id": case["id"],
                "description": case["description"],
                "before": before,
                "after": after,
                "options": {**default_options, **case.get("options", {})},
                "expected": case["expected"],
            }
        )

    invalid_timelines: list[dict[str, Any]] = []
    for case in raw["invalid_timelines"]:
        if "raw_json" in case or "payload" in case:
            invalid_timelines.append(case)
        else:
            invalid_timelines.append(
                {
                    "id": case["id"],
                    "description": case["description"],
                    "payload": _apply_fixture_mutations(
                        timelines[case["base"]],
                        case.get("set"),
                        case.get("delete"),
                    ),
                }
            )

    return {
        "description": raw["description"],
        "diff_cases": diff_cases,
        "invalid_timelines": invalid_timelines,
        "raw_json_int_boundary_cases": raw["raw_json_int_boundary_cases"],
    }


def _capture_print_diff(data: dict[str, Any], reasons: Any = None) -> str:
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        if reasons is None:
            _print_timeline_diff(data)
        else:
            _print_timeline_diff(data, reasons)
    return buf.getvalue()


class SharedStepEvidenceFixtureTest(unittest.TestCase):
    """Runs the shared Python/TypeScript step-evidence regression fixture."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.fixture = _load_shared_fixture()

    def test_shared_diff_cases(self) -> None:
        self.assertGreater(len(self.fixture["diff_cases"]), 0)
        for case in self.fixture["diff_cases"]:
            with self.subTest(case=case["id"]):
                opts = case["options"]
                before_snap = copy.deepcopy(case["before"])
                after_snap = copy.deepcopy(case["after"])
                result = diff_timelines(
                    case["before"],
                    case["after"],
                    atol=opts["atol"],
                    rtol=opts["rtol"],
                    variables=opts["variables"],
                    participants=opts["participants"],
                    exclude_wall_clock=opts["exclude_wall_clock"],
                )
                # Caller dicts must never be mutated.
                self.assertEqual(case["before"], before_snap)
                self.assertEqual(case["after"], after_snap)

                exp = case["expected"]
                self.assertEqual(result["identical"], exp["identical"])
                self.assertEqual(result["variables"]["total"], exp["variables_total"])
                if "variables_items" in exp:
                    self.assertEqual(result["variables"]["items"], exp["variables_items"])
                self.assertEqual(result["scenario_failure_diff"], exp["scenario_failure_diff"])
                self.assertEqual(result["step_diffs"], exp["step_diffs"])

                # Public JSON must be strict RFC 8259 JSON with no internal reason keys.
                encoded = json.dumps(result, allow_nan=False)
                self.assertNotIn("_reasons", encoded)
                self.assertNotIn("changed_fields", encoded)

    def test_shared_invalid_timelines_rejected(self) -> None:
        self.assertGreater(len(self.fixture["invalid_timelines"]), 0)
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            for case in self.fixture["invalid_timelines"]:
                with self.subTest(case=case["id"]):
                    if "raw_json" in case:
                        p = tmp_path / f"{case['id']}.timeline.json"
                        p.write_text(case["raw_json"], encoding="utf-8")
                        with self.assertRaises(TimelineError):
                            Timeline.load(p)
                    else:
                        with self.assertRaises(TimelineError):
                            Timeline.from_dict(case["payload"])

    def test_shared_raw_json_int_boundary_cases(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            for case in self.fixture["raw_json_int_boundary_cases"]:
                with self.subTest(case=case["id"]):
                    pb = tmp_path / f"{case['id']}_before.timeline.json"
                    pa = tmp_path / f"{case['id']}_after.timeline.json"
                    pb.write_text(case["before_json"], encoding="utf-8")
                    pa.write_text(case["after_json"], encoding="utf-8")
                    # Both load cleanly without error even above 2^53 - 1.
                    with Timeline.load(pb) as tlb, Timeline.load(pa) as tla:
                        res = tlb.diff(tla)
                        self.assertEqual(res["identical"], case["expected_identical_py"])


class TimelineEvidenceNormalizationAndValidationTest(unittest.TestCase):
    """Covers canonical to_dict(), in-memory non-finite floats, and edge validation rules."""

    def test_to_dict_omits_null_can_evidence_times_and_normalizes_fields(self) -> None:
        raw = {
            "vehicle_sil_timeline": 3,
            "recorded_to_ms": 260,
            "scenario": {
                "file": "s.yaml",
                "name": "norm",
                "status": "failed",
                "failed_at_ms": -0.0,
            },
            "variables": [],
            "steps": [
                {
                    "index": 1,
                    "kind": "expect",
                    "status": "failed",
                    "at_ms": -0.0,
                    "failure": {
                        "at_ms": -0.0,
                        "code": "scenario-failed",
                        "conditions": [
                            {
                                "variable": "Ecu.x",
                                "expected": [{"op": "eq", "value": -0.0, "variable": None}],
                                "actual": -0.0,
                                "sample_ms": -0.0,
                                "compared": [],
                            }
                        ],
                        "writes": [],
                    },
                },
                {
                    "index": 2,
                    "kind": "expect_can",
                    "status": "passed",
                    "at_ms": 260,
                    "can_evidence": {
                        "network": "J1939_CAN",
                        "kind": "j1939",
                        "pgn": 61444,
                        "sa": 0,
                        "da": None,
                        "message": None,
                        "at_ms": 260,
                        "started_at_ms": 260,
                        "observable_at_ms": 260,
                        "ack_at_ms": None,
                        "matched_count": 1,
                        "signals": [],
                    },
                },
            ],
            "series": [],
        }
        tl = Timeline.from_dict(raw)
        out = tl.to_dict()

        # Negative zero normalized to +0.0.
        self.assertGreater(math.copysign(1.0, out["scenario"]["failed_at_ms"]), 0.0)
        cond0 = out["steps"][0]["failure"]["conditions"][0]
        self.assertEqual(cond0["condition"], 0)
        self.assertGreater(math.copysign(1.0, cond0["actual"]), 0.0)
        self.assertGreater(math.copysign(1.0, cond0["sample_ms"]), 0.0)
        self.assertNotIn("variable", cond0["expected"][0])
        self.assertIsNone(cond0["expected"][0]["tolerance"])
        self.assertNotIn("compared", cond0)
        self.assertIsNone(out["steps"][0]["failure"]["write"])

        # Canonical can_evidence output never emits null for timing keys and drops started_at_ms == at_ms.
        ce = out["steps"][1]["can_evidence"]
        for tkey in ("started_at_ms", "ack_at_ms", "da", "message"):
            self.assertNotIn(tkey, ce)
        self.assertEqual(ce["at_ms"], 260.0)
        self.assertEqual(ce["observable_at_ms"], 260.0)

        # Round-trip remains identical.
        self.assertTrue(diff_timelines(tl, Timeline.from_dict(out))["identical"])

    def test_in_memory_non_finite_floats_rejected_in_from_dict(self) -> None:
        base = {
            "vehicle_sil_timeline": 3,
            "recorded_to_ms": 100,
            "scenario": {"file": "s.yaml", "name": "nf", "status": "failed", "failed_at_ms": 100},
            "variables": [],
            "steps": [
                {
                    "index": 1,
                    "kind": "expect",
                    "status": "failed",
                    "at_ms": 100,
                    "failure": {
                        "at_ms": 100,
                        "code": "scenario-failed",
                        "conditions": [
                            {
                                "condition": 0,
                                "variable": "Ecu.x",
                                "expected": [{"op": "near", "value": 10.0, "tolerance": 0.1}],
                                "actual": 9.0,
                                "sample_ms": 100.0,
                                "compared": [{"variable": "Ecu.y", "value": 10.0, "sample_ms": 100.0}],
                            }
                        ],
                        "writes": [
                            {"variable": "Ecu.x", "at_ms": 50.0, "value": 1.0, "point": 0, "applied": False, "reason": "r"}
                        ],
                        "write": 0,
                    },
                    "can_evidence": {
                        "network": "CAN0",
                        "kind": "raw",
                        "can_id": 256,
                        "extended": False,
                        "at_ms": 50.0,
                        "observable_at_ms": 50.0,
                        "matched_count": 1,
                        "signals": [],
                    },
                }
            ],
            "series": [],
        }
        # Baseline is valid.
        Timeline.from_dict(base)

        mutators: list[tuple[str, Any]] = [
            ("actual", lambda d, v: d["steps"][0]["failure"]["conditions"][0].__setitem__("actual", v)),
            ("sample_ms", lambda d, v: d["steps"][0]["failure"]["conditions"][0].__setitem__("sample_ms", v)),
            ("expected.value", lambda d, v: d["steps"][0]["failure"]["conditions"][0]["expected"][0].__setitem__("value", v)),
            ("expected.tolerance", lambda d, v: d["steps"][0]["failure"]["conditions"][0]["expected"][0].__setitem__("tolerance", v)),
            ("compared.value", lambda d, v: d["steps"][0]["failure"]["conditions"][0]["compared"][0].__setitem__("value", v)),
            ("compared.sample_ms", lambda d, v: d["steps"][0]["failure"]["conditions"][0]["compared"][0].__setitem__("sample_ms", v)),
            ("writes.at_ms", lambda d, v: d["steps"][0]["failure"]["writes"][0].__setitem__("at_ms", v)),
            ("writes.value", lambda d, v: d["steps"][0]["failure"]["writes"][0].__setitem__("value", v)),
            ("can_evidence.at_ms", lambda d, v: d["steps"][0]["can_evidence"].__setitem__("at_ms", v)),
        ]
        for label, mutate in mutators:
            for bad in (float("nan"), float("inf"), float("-inf")):
                with self.subTest(field=label, bad=bad):
                    cand = copy.deepcopy(base)
                    mutate(cand, bad)
                    with self.assertRaises(TimelineError):
                        Timeline.from_dict(cand)

    def test_writes_at_ms_omitted_allowed_but_explicit_null_rejected(self) -> None:
        base = {
            "vehicle_sil_timeline": 3,
            "recorded_to_ms": 100,
            "scenario": {"file": "s.yaml", "name": "w", "status": "failed", "failed_at_ms": 20},
            "variables": [],
            "steps": [
                {
                    "index": 1,
                    "kind": "set",
                    "status": "failed",
                    "at_ms": 20,
                    "failure": {
                        "at_ms": 20,
                        "code": "scenario-write",
                        "conditions": [],
                        "writes": [{"variable": "Body.mode", "point": 0, "applied": False}],
                        "write": 0,
                    },
                }
            ],
            "series": [],
        }
        tl = Timeline.from_dict(base)
        self.assertTrue(tl.diff(tl)["identical"])

        with_null = copy.deepcopy(base)
        with_null["steps"][0]["failure"]["writes"][0]["at_ms"] = None
        with self.assertRaises(TimelineError):
            Timeline.from_dict(with_null)

    def test_omitted_condition_index_defaults_and_detects_collision(self) -> None:
        base = {
            "vehicle_sil_timeline": 3,
            "recorded_to_ms": 100,
            "scenario": {"file": "s.yaml", "name": "c", "status": "failed", "failed_at_ms": 100},
            "variables": [],
            "steps": [
                {
                    "index": 1,
                    "kind": "expect",
                    "status": "failed",
                    "at_ms": 100,
                    "failure": {
                        "at_ms": 100,
                        "code": "scenario-failed",
                        "conditions": [
                            {"variable": "Ecu.a", "expected": [{"op": "eq", "value": 1, "tolerance": None}], "actual": 0, "sample_ms": 100},
                            {"variable": "Ecu.b", "expected": [{"op": "eq", "value": 2, "tolerance": None}], "actual": 0, "sample_ms": 100},
                        ],
                        "writes": [],
                        "write": None,
                    },
                }
            ],
            "series": [],
        }
        tl = Timeline.from_dict(base)
        conds = tl.to_dict()["steps"][0]["failure"]["conditions"]
        self.assertEqual([c["condition"] for c in conds], [0, 1])

        colliding = copy.deepcopy(base)
        colliding["steps"][0]["failure"]["conditions"][1]["condition"] = 0
        with self.assertRaises(TimelineError):
            Timeline.from_dict(colliding)


class TimelineDiffCliFormattingTest(unittest.TestCase):
    """Covers _print_timeline_diff with reasons, standalone reasons=None, and python -S CLI."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.cases = {c["id"]: c for c in _load_shared_fixture()["diff_cases"]}

    def test_example_6_suppresses_within_atol_actual_when_reasons_passed(self) -> None:
        c = self.cases["ex6_actual_within_atol_with_expected_change"]
        data, reasons = _diff_timelines_with_reasons(
            c["before"], c["after"], atol=c["options"]["atol"]
        )
        # Public JSON still preserves context values 9 and 9.005.
        cd = data["step_diffs"][0]["condition_diffs"][0]
        self.assertEqual(cd["before_actual"], 9)
        self.assertEqual(cd["after_actual"], 9.005)

        text = _capture_print_diff(data, reasons)
        self.assertIn("cond[0] Ecu.x: expected [eq 10] -> [eq 12] (at 100 ms)", text)
        self.assertNotIn("9 -> 9.005", text)
        self.assertNotIn("actual", text)

    def test_print_timeline_diff_standalone_reasons_none_compat(self) -> None:
        for cid, expected_snippets in (
            ("ex1_actual_change_under_var_filter", ["cond[0] Ecu.x (eq 10): actual 9 -> 2 (at 100 ms)"]),
            ("ex2_expected_tolerance_change_under_large_atol", ["cond[0] Ecu.x: expected [near 10 ± 0.1] -> [near 10 ± 0.5] (at 100 ms)"]),
            ("ex3a_failure_write_index_change", ["failure_write: [0] Body.mode -> [1] Body.level"]),
            ("ex4a_j1939_sa_change", ["can_evidence J1939_CAN j1939 (pgn=61444): sa 0 -> 3"]),
            ("ex4b_j1939_rts_cts_at_ms_change", ["at_ms 250 ms -> 255 ms", "observable_at 260 ms", "ack_at 260 ms"]),
            ("ex5b_scenario_failure_time_diff", ["scenario_failure_diff: failed_at_ms 200 ms -> 220 ms | code=scenario-write"]),
            ("compared_rhs_value_diff", ["compared [Ecu.target=10@100 ms] -> [Ecu.target=12@100 ms]"]),
            ("write_diffs_changed_and_added", ["write[0] Body.mode:", "value 2 -> 3", "write[1] (added): Body.level"]),
            ("can_evidence_signal_string_diff", ["signal EngineSpeed: actual 1800 rpm -> 1650 rpm | matched true -> false"]),
            ("one_sided_failure_and_can_evidence", ["cond[0] (added): Ecu.x", "can_evidence (removed):", "signal EngineSpeed (removed):"]),
        ):
            with self.subTest(case=cid):
                c = self.cases[cid]
                opts = c["options"]
                data = diff_timelines(
                    c["before"],
                    c["after"],
                    atol=opts["atol"],
                    rtol=opts["rtol"],
                    variables=opts["variables"],
                    participants=opts["participants"],
                    exclude_wall_clock=opts["exclude_wall_clock"],
                )
                text_standalone = _capture_print_diff(data)
                for snippet in expected_snippets:
                    self.assertIn(snippet, text_standalone)
                self.assertNotIn("None -> None", text_standalone)

    def test_print_timeline_diff_standalone_bool_vs_int_in_expected_and_compared(self) -> None:
        base = {
            "vehicle_sil_timeline": 3,
            "recorded_to_ms": 100.0,
            "scenario": {"file": "s.yaml", "name": "t", "status": "failed", "failed_at_ms": 100.0},
            "variables": [],
            "series": [],
            "steps": [
                {
                    "index": 1,
                    "kind": "expect",
                    "status": "failed",
                    "at_ms": 100.0,
                    "code": "scenario-failed",
                    "failure": {
                        "at_ms": 100.0,
                        "code": "scenario-failed",
                        "writes": [],
                        "write": None,
                        "conditions": [
                            {
                                "condition": 0,
                                "variable": "Ecu.x",
                                "expected": [{"op": "eq", "value": False, "tolerance": None}],
                                "actual": 9,
                                "sample_ms": 100.0,
                                "compared": [{"variable": "Ecu.y", "value": False, "sample_ms": 100.0}],
                            }
                        ],
                    },
                }
            ],
        }
        after = copy.deepcopy(base)
        after["steps"][0]["failure"]["conditions"][0]["expected"][0]["value"] = 0
        after["steps"][0]["failure"]["conditions"][0]["compared"][0]["value"] = 0

        data = diff_timelines(base, after)
        self.assertFalse(data["identical"])
        text = _capture_print_diff(data)  # standalone reasons=None call
        self.assertIn(
            "cond[0] Ecu.x: expected [eq false] -> [eq 0] | compared [Ecu.y=false@100 ms] -> [Ecu.y=0@100 ms] (at 100 ms)",
            text,
        )

    def test_step_kind_and_code_change_and_null_scenario_code_formatting(self) -> None:
        before = copy.deepcopy(self.cases["ex1_actual_change_under_var_filter"]["before"])
        after = copy.deepcopy(before)
        after["scenario"]["failed_at_ms"] = 110
        after["steps"][0]["kind"] = "wait_until"
        after["steps"][0]["code"] = "scenario-timeout"
        data, reasons = _diff_timelines_with_reasons(before, after)
        text = _capture_print_diff(data, reasons)
        self.assertIn("scenario_failure_diff: failed_at_ms 100 ms -> 110 ms", text)
        self.assertNotIn("code=", text)
        self.assertIn("code: scenario-failed -> scenario-timeout", text)
        self.assertIn("kind: expect -> wait_until", text)

    def test_cli_subprocess_under_python_s_text_and_json(self) -> None:
        env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
        c6 = self.cases["ex6_actual_within_atol_with_expected_change"]
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            pb = tmp_path / "before.timeline.json"
            pa = tmp_path / "after.timeline.json"
            pb.write_text(json.dumps(c6["before"]), encoding="utf-8")
            pa.write_text(json.dumps(c6["after"]), encoding="utf-8")

            proc_txt = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pb), str(pa), "--atol", "0.01"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_txt.returncode, 0, proc_txt.stderr)
            self.assertIn("cond[0] Ecu.x: expected [eq 10] -> [eq 12] (at 100 ms)", proc_txt.stdout)
            self.assertNotIn("9 -> 9.005", proc_txt.stdout)

            proc_json = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pb), str(pa), "--atol", "0.01", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_json.returncode, 0, proc_json.stderr)
            parsed = json.loads(proc_json.stdout)
            self.assertFalse(parsed["identical"])
            self.assertIsNone(parsed["scenario_failure_diff"])
            self.assertEqual(parsed["step_diffs"][0]["condition_diffs"][0]["after_actual"], 9.005)

    def test_availability_t5_history_divergence_and_cli_under_python_s(self) -> None:
        base: dict[str, Any] = {
            "vehicle_sil_timeline": 3,
            "file": "simulation.yaml",
            "recorded_to_ms": 200.0,
            "scenario": {
                "file": "scenario.yaml",
                "name": "t5",
                "status": "passed",
                "over_at_ms": 200.0,
                "end_ms": 200.0,
            },
            "variables": [
                {"name": "AuxEcu.aux.lever_pos", "participant": "AuxEcu", "type": "real", "watched": True},
            ],
            "steps": [
                {
                    "index": 1,
                    "kind": "expect",
                    "text": "expect AuxEcu.aux.lever_pos availability active",
                    "status": "passed",
                    "start_ms": 200.0,
                    "at_ms": 200.0,
                    "end_ms": 200.0,
                }
            ],
            "series": [
                {
                    "variable": "AuxEcu.aux.lever_pos",
                    "source": "sampled",
                    "encoding": "value-changes",
                    "columns": ["at_ms", "value"],
                    "samples": 1,
                    "first_ms": 0.0,
                    "last_ms": 0.0,
                    "not_applied_from": None,
                    "points": [[0.0, 0.0]],
                    "availability": [
                        {"at_ms": 0.0, "state": "unknown"},
                        {"at_ms": 20.0, "state": "active"},
                    ],
                }
            ],
            "limits": {
                "points_per_series": 100000,
                "points_total": 1000000,
                "dropped": [],
                "availability_per_series": 100000,
                "availability_total": 1000000,
                "availability_dropped": [],
            },
        }
        after = copy.deepcopy(base)
        after["series"][0]["availability"] = [
            {"at_ms": 0.0, "state": "unknown"},
            {"at_ms": 40.0, "state": "inactive"},
            {"at_ms": 120.0, "state": "active"},
        ]

        # Roundtrip preserves series[].availability.
        self.assertEqual(
            Timeline.from_dict(base).to_dict()["series"][0]["availability"],
            base["series"][0]["availability"],
        )

        # T5: identical step pass times and values, differing intermediate availability transitions.
        d = diff_timelines(base, after)
        self.assertFalse(d["identical"])
        self.assertEqual(d["step_diffs"], [])
        self.assertEqual(d["variables"]["items"], [])
        self.assertEqual(
            d["availability"],
            {
                "items": [
                    {
                        "variable": "AuxEcu.aux.lever_pos",
                        "first_divergence_ms": 20.0,
                        "before_at_first": "active",
                        "after_at_first": "unknown",
                        "final_before": "active",
                        "final_after": "active",
                        "transitions_before": 2,
                        "transitions_after": 3,
                    }
                ],
                "total": 1,
                "limit": 50,
                "truncated": False,
            },
        )

        # Truncation with max_variables=0 still marks identical=False and reports total=1, truncated=True.
        d_trunc = diff_timelines(base, after, max_variables=0)
        self.assertFalse(d_trunc["identical"])
        self.assertEqual(d_trunc["availability"]["items"], [])
        self.assertEqual(d_trunc["availability"]["total"], 1)
        self.assertTrue(d_trunc["availability"]["truncated"])

        # Participant / variable filter excludes AuxEcu.aux.lever_pos symmetrically with diff.variables.
        d_filtered = diff_timelines(base, after, participants=["OtherEcu"])
        self.assertTrue(d_filtered["identical"])
        self.assertEqual(d_filtered["availability"]["total"], 0)

        # CLI subprocess under python -S prints availability divergence cleanly.
        env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            pb = tmp_path / "run_a.timeline.json"
            pa = tmp_path / "run_b.timeline.json"
            pb.write_text(json.dumps(base), encoding="utf-8")
            pa.write_text(json.dumps(after), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pb), str(pa)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("availability_diffs (1):", proc.stdout)
            self.assertIn("AuxEcu.aux.lever_pos", proc.stdout)
            self.assertIn("first=20 ms (active -> unknown)", proc.stdout)
            self.assertIn("transitions=2 -> 3", proc.stdout)

    def test_condition_diffs_availability_fields_and_atol_reasons(self) -> None:
        before: dict[str, Any] = {
            "vehicle_sil_timeline": 3,
            "recorded_to_ms": 100.0,
            "scenario": {"file": "s.yaml", "name": "av", "status": "failed", "failed_at_ms": 100.0},
            "variables": [],
            "steps": [
                {
                    "index": 1,
                    "kind": "expect",
                    "text": "expect AuxEcu.x",
                    "status": "failed",
                    "at_ms": 100.0,
                    "code": "scenario-failed",
                    "failure": {
                        "at_ms": 100.0,
                        "code": "scenario-failed",
                        "writes": [],
                        "write": None,
                        "conditions": [
                            {
                                "condition": 0,
                                "variable": "AuxEcu.x",
                                "expected": [],
                                "actual": None,
                                "sample_ms": None,
                                "expected_availability": "active",
                                "actual_availability": "unknown",
                                "availability_ms": 30.0,
                                "availability_since_ms": 20.0,
                                "availability_reason": "mismatch",
                            }
                        ],
                    },
                }
            ],
            "series": [],
        }
        after = copy.deepcopy(before)
        after["steps"][0]["failure"]["conditions"][0]["actual_availability"] = "inactive"
        after["steps"][0]["failure"]["conditions"][0]["availability_ms"] = 30.005

        data, reasons = _diff_timelines_with_reasons(before, after, atol=0.01)
        self.assertFalse(data["identical"])
        cd = data["step_diffs"][0]["condition_diffs"][0]
        self.assertEqual(cd["before_actual_availability"], "unknown")
        self.assertEqual(cd["after_actual_availability"], "inactive")
        self.assertEqual(cd["after_availability_ms"], 30.005)
        self.assertEqual(reasons.steps[1].condition_fields[0], frozenset({"actual_availability"}))

        text = _capture_print_diff(data, reasons)
        self.assertIn("actual_availability unknown -> inactive", text)
        self.assertNotIn("30.005", text)

    def test_example_a_last_observed_and_edge_cases_cli(self) -> None:
        env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
        c_ex_a = self.cases["rc1_ex_a_last_observed_before_common_end"]
        c_one_sided = self.cases["rc1_ex_a_sample_on_one_side_only"]
        c_gap = self.cases["rc1_ex_a_dropped_gap_blocks_last_ms_hold"]
        c_after_end = self.cases["rc1_ex_a_samples_after_common_end_excluded"]

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            pb = tmp_path / "ex_a_before.timeline.json"
            pa = tmp_path / "ex_a_after.timeline.json"
            pb.write_text(json.dumps(c_ex_a["before"]), encoding="utf-8")
            pa.write_text(json.dumps(c_ex_a["after"]), encoding="utf-8")

            proc_txt = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pb), str(pa)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_txt.returncode, 0, proc_txt.stderr)
            self.assertIn("final=(- -> -) last=(150@5980 ms -> 125@5980 ms)", proc_txt.stdout)

            proc_json = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pb), str(pa), "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_json.returncode, 0, proc_json.stderr)
            v0 = json.loads(proc_json.stdout)["variables"]["items"][0]
            self.assertIsNone(v0["final_before"])
            self.assertIsNone(v0["final_after"])
            self.assertEqual(v0["last_before"], 150)
            self.assertEqual(v0["last_before_ms"], 5980.0)
            self.assertEqual(v0["last_after"], 125)
            self.assertEqual(v0["last_after_ms"], 5980.0)

        for cid, expected_snippet in (
            ("rc1_ex_a_sample_on_one_side_only", "final=(- -> -) last=(150@5980 ms -> -)"),
            ("rc1_ex_a_dropped_gap_blocks_last_ms_hold", "final=(- -> 125) last=(150@2500 ms -> 125@6000 ms)"),
            ("rc1_ex_a_samples_after_common_end_excluded", "final=(- -> 125) last=(150@5980 ms -> 125@5980 ms)"),
        ):
            with self.subTest(case=cid):
                c = self.cases[cid]
                data, reasons = _diff_timelines_with_reasons(c["before"], c["after"])
                text = _capture_print_diff(data, reasons)
                self.assertIn(expected_snippet, text)
                # Standalone (reasons=None) produces identical output.
                self.assertEqual(_capture_print_diff(data), text)

    def test_example_b_step_text_and_single_sided_added_removed_cli(self) -> None:
        env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
        c_ex_b = self.cases["rc1_ex_b_changed_step_text_and_timestamps"]
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            pb = tmp_path / "ex_b_before.timeline.json"
            pa = tmp_path / "ex_b_after.timeline.json"
            pb.write_text(json.dumps(c_ex_b["before"]), encoding="utf-8")
            pa.write_text(json.dumps(c_ex_b["after"]), encoding="utf-8")

            proc_txt = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pb), str(pa)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_txt.returncode, 0, proc_txt.stderr)
            self.assertIn("step 3 (changed): passed@5000 ms -> passed@2500 ms", proc_txt.stdout)
            self.assertIn("before (5000 ms): set Operator.operator.lever_demand = 0", proc_txt.stdout)
            self.assertIn("after  (2500 ms): set Pump.ecu.bus.Hydraulics_CAN.rx = false", proc_txt.stdout)

            proc_json = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pb), str(pa), "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_json.returncode, 0, proc_json.stderr)
            sd = json.loads(proc_json.stdout)["step_diffs"][0]
            self.assertEqual(sd["before_text"], "set Operator.operator.lever_demand = 0")
            self.assertEqual(sd["after_text"], "set Pump.ecu.bus.Hydraulics_CAN.rx = false")
            self.assertEqual(sd["before_at_ms"], 5000.0)
            self.assertEqual(sd["after_at_ms"], 2500.0)

        # Same-timestamp text-only change + single-sided added/removed steps
        c_mix = self.cases["rc1_ex_b_text_only_change_and_added_removed_steps"]
        data, reasons = _diff_timelines_with_reasons(c_mix["before"], c_mix["after"])
        text = _capture_print_diff(data, reasons)
        self.assertIn("before (2500 ms): set Operator.operator.lever_demand = 0", text)
        self.assertIn("after  (2500 ms): set Pump.ecu.bus.Hydraulics_CAN.rx = false", text)
        self.assertIn("step 2 (removed): passed@4000 ms | set Aux.valve = false", text)
        self.assertIn("step 3 (added): passed@5000 ms | expect Pump.pressure ge 50", text)
        self.assertNotIn("None@-", text)
        self.assertEqual(_capture_print_diff(data), text)

    def test_step_text_change_within_atol_shows_actual_side_timestamps(self) -> None:
        base = {
            "vehicle_sil_timeline": 3,
            "recorded_to_ms": 100.0,
            "scenario": {"file": "s.yaml", "name": "atol-step", "status": "passed", "over_at_ms": 100.0},
            "variables": [],
            "series": [],
            "events": [],
            "can_frames": [],
            "faults": [],
            "steps": [
                {
                    "index": 1,
                    "kind": "set",
                    "status": "passed",
                    "at_ms": 10.0,
                    "text": "set Ecu.x = 1",
                }
            ],
        }
        same_text_shifted = copy.deepcopy(base)
        same_text_shifted["steps"][0]["at_ms"] = 12.0
        same_diff = diff_timelines(base, same_text_shifted, atol=2.0)
        self.assertTrue(same_diff["identical"])
        self.assertEqual(same_diff["step_diffs"], [])

        after = copy.deepcopy(same_text_shifted)
        after["steps"][0]["text"] = "set Ecu.y = 2"
        data, reasons = _diff_timelines_with_reasons(base, after, atol=2.0)
        self.assertFalse(data["identical"])
        self.assertEqual(data["step_diffs"][0]["before_at_ms"], 10.0)
        self.assertEqual(data["step_diffs"][0]["after_at_ms"], 12.0)

        text = _capture_print_diff(data, reasons)
        self.assertIn("step 1 (changed): passed@10 ms -> passed@10 ms", text)
        self.assertIn("before (10 ms): set Ecu.x = 1", text)
        self.assertIn("after  (12 ms): set Ecu.y = 2", text)
        self.assertNotIn("after  (10 ms):", text)

        env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            pb = tmp_path / "before.timeline.json"
            pa = tmp_path / "after.timeline.json"
            pb.write_text(json.dumps(base), encoding="utf-8")
            pa.write_text(json.dumps(after), encoding="utf-8")
            proc_txt = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pb), str(pa), "--atol", "2"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_txt.returncode, 0, proc_txt.stderr)
            self.assertIn("step 1 (changed): passed@10 ms -> passed@10 ms", proc_txt.stdout)
            self.assertIn("before (10 ms): set Ecu.x = 1", proc_txt.stdout)
            self.assertIn("after  (12 ms): set Ecu.y = 2", proc_txt.stdout)
            self.assertNotIn("after  (10 ms):", proc_txt.stdout)

            proc_json = subprocess.run(
                [
                    sys.executable,
                    "-S",
                    "-m",
                    "vehicle_sil_control",
                    "timeline",
                    "diff",
                    str(pb),
                    str(pa),
                    "--atol",
                    "2",
                    "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_json.returncode, 0, proc_json.stderr)
            sd = json.loads(proc_json.stdout)["step_diffs"][0]
            self.assertEqual(sd["before_at_ms"], 10.0)
            self.assertEqual(sd["after_at_ms"], 12.0)
            self.assertEqual(sd["before_text"], "set Ecu.x = 1")
            self.assertEqual(sd["after_text"], "set Ecu.y = 2")


class TimelineV4GapAndGenerationDiffTest(unittest.TestCase):
    """Tests for v4 gap-probing and peer_generations structural diffing."""

    @staticmethod
    def _v4_base(
        *,
        points: list[list[Any]],
        gaps: list[dict[str, Any]] | None = None,
        peer_generations: list[dict[str, Any]] | None = None,
        recorded_to_ms: float = 100.0,
        last_ms: float = 100.0,
    ) -> dict[str, Any]:
        series_entry: dict[str, Any] = {
            "variable": "Engine.rpm",
            "source": "sampled",
            "encoding": "changes",
            "columns": ["at_ms", "value"],
            "samples": len(points),
            "first_ms": 0.0,
            "last_ms": last_ms,
            "not_applied_from": None,
            "points": points,
        }
        if gaps is not None:
            series_entry["gaps"] = gaps
        doc: dict[str, Any] = {
            "vehicle_sil_timeline": 4,
            "vehicle_sil": "0.14.0",
            "file": "simulation.yaml",
            "variant": None,
            "params": [],
            "time_step_ms": 10,
            "scenario": {
                "file": "scenario.yaml",
                "name": "v4_diff",
                "status": "passed",
                "over_at_ms": recorded_to_ms,
                "end_ms": None,
            },
            "recorded_to_ms": recorded_to_ms,
            "variables": [
                {"name": "Engine.rpm", "participant": "Engine", "type": "real", "watched": True},
            ],
            "steps": [],
            "series": [series_entry],
            "lines": [],
            "findings": [],
            "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
        }
        if peer_generations is not None:
            doc["peer_generations"] = peer_generations
        return doc

    def test_equal_value_restart_vs_continuous_run_reports_scalar_and_structural_diffs(self) -> None:
        continuous = self._v4_base(
            points=[[0.0, 42]],
            peer_generations=[
                {
                    "participant": "Engine",
                    "generation": 1,
                    "first_step_ms": 0.0,
                    "first_step_origin": "zero",
                    "reconnects": 0,
                }
            ],
        )
        restart = self._v4_base(
            points=[[0.0, 42], [80.0, 42]],
            gaps=[
                {
                    "after_ms": 30.0,
                    "before_ms": 80.0,
                    "kind": "generation_changed",
                    "from_generation": 1,
                    "to_generation": 2,
                }
            ],
            peer_generations=[
                {
                    "participant": "Engine",
                    "generation": 1,
                    "first_step_ms": 0.0,
                    "first_step_origin": "zero",
                    "reconnects": 0,
                },
                {
                    "participant": "Engine",
                    "generation": 2,
                    "first_step_ms": 80.0,
                    "first_step_origin": "unknown",
                    "reconnects": 0,
                },
            ],
        )

        d = diff_timelines(continuous, restart)
        self.assertFalse(d["identical"])
        # Scalar divergence probed at interior midpoint (30 + 80) / 2 = 55 ms: 42 vs None.
        self.assertEqual(d["variables"]["total"], 1)
        v0 = d["variables"]["items"][0]
        self.assertEqual(v0["variable"], "Engine.rpm")
        self.assertEqual(v0["first_divergence_ms"], 55.0)
        self.assertEqual(v0["before_at_first"], 42)
        self.assertIsNone(v0["after_at_first"])
        # Structural gap and peer_generations diffs also reported.
        self.assertEqual(d["gaps"]["total"], 1)
        self.assertEqual(d["gaps"]["items"][0]["before"], [])
        self.assertEqual(len(d["gaps"]["items"][0]["after"]), 1)
        self.assertEqual(d["peer_generations"]["total"], 1)
        self.assertEqual(d["peer_generations"]["items"][0]["change"], "added")
        self.assertEqual(d["peer_generations"]["items"][0]["generation"], 2)

        # Identical v4 restart timelines compare identical.
        d_same = diff_timelines(restart, copy.deepcopy(restart))
        self.assertTrue(d_same["identical"])
        self.assertEqual(d_same["variables"]["total"], 0)
        self.assertEqual(d_same["gaps"]["total"], 0)
        self.assertEqual(d_same["peer_generations"]["total"], 0)

    def test_reconnect_vs_restart_distinguished_even_with_identical_samples_and_window(self) -> None:
        reconnect = self._v4_base(
            points=[[0.0, 42], [80.0, 42]],
            gaps=[
                {
                    "after_ms": 30.0,
                    "before_ms": 80.0,
                    "kind": "disconnected",
                    "from_generation": 1,
                    "to_generation": 1,
                }
            ],
            peer_generations=[
                {
                    "participant": "Engine",
                    "generation": 1,
                    "first_step_ms": 0.0,
                    "first_step_origin": "zero",
                    "reconnects": 1,
                }
            ],
        )
        restart = self._v4_base(
            points=[[0.0, 42], [80.0, 42]],
            gaps=[
                {
                    "after_ms": 30.0,
                    "before_ms": 80.0,
                    "kind": "generation_changed",
                    "from_generation": 1,
                    "to_generation": 2,
                }
            ],
            peer_generations=[
                {
                    "participant": "Engine",
                    "generation": 1,
                    "first_step_ms": 0.0,
                    "first_step_origin": "zero",
                    "reconnects": 0,
                },
                {
                    "participant": "Engine",
                    "generation": 2,
                    "first_step_ms": 80.0,
                    "first_step_origin": "unknown",
                    "reconnects": 0,
                },
            ],
        )

        d = diff_timelines(reconnect, restart)
        self.assertFalse(d["identical"])
        self.assertEqual(d["variables"]["total"], 0)
        self.assertEqual(d["gaps"]["total"], 1)
        self.assertEqual(d["gaps"]["items"][0]["before"][0]["kind"], "disconnected")
        self.assertEqual(d["gaps"]["items"][0]["after"][0]["kind"], "generation_changed")
        self.assertEqual(d["peer_generations"]["total"], 2)
        self.assertEqual([x["change"] for x in d["peer_generations"]["items"]], ["changed", "added"])

        # Truncation with max_variables=0 still reports identical=False and truncated=True.
        d_trunc = diff_timelines(reconnect, restart, max_variables=0)
        self.assertFalse(d_trunc["identical"])
        self.assertTrue(d_trunc["gaps"]["truncated"])
        self.assertTrue(d_trunc["peer_generations"]["truncated"])

        # Participant filter excludes unrelated participants cleanly.
        d_other = diff_timelines(reconnect, restart, participants=["OtherEcu"])
        self.assertTrue(d_other["identical"])

    def test_trailing_gap_zero_sample_gen2_and_schema_incompatible_diff(self) -> None:
        # 1. Trailing gap (30, None) vs continuous run reports scalar mismatch + gap diff.
        cont = self._v4_base(points=[[0.0, 42]], last_ms=100.0)
        trailing = self._v4_base(
            points=[[0.0, 42]],
            last_ms=100.0,
            gaps=[
                {
                    "after_ms": 30.0,
                    "before_ms": None,
                    "kind": "disconnected",
                    "from_generation": 1,
                    "to_generation": None,
                }
            ],
        )
        d_trail = diff_timelines(cont, trailing)
        self.assertFalse(d_trail["identical"])
        self.assertEqual(d_trail["variables"]["total"], 1)
        self.assertEqual(d_trail["variables"]["items"][0]["first_divergence_ms"], 65.0)
        self.assertEqual(d_trail["variables"]["items"][0]["before_at_first"], 42)
        self.assertIsNone(d_trail["variables"]["items"][0]["after_at_first"])
        self.assertEqual(d_trail["gaps"]["total"], 1)

        # 2. schema_incompatible gap vs disconnected gap differs.
        incompat = copy.deepcopy(trailing)
        incompat["series"][0]["gaps"][0]["kind"] = "schema_incompatible"
        d_incompat = diff_timelines(trailing, incompat)
        self.assertFalse(d_incompat["identical"])
        self.assertEqual(d_incompat["gaps"]["total"], 1)

        # 3. 0-sample Gen 2 (first_step_ms: None) vs observed first_step_ms: 0.0 differs.
        gen2_unobserved = self._v4_base(
            points=[[0.0, 42]],
            peer_generations=[
                {"participant": "Engine", "generation": 1, "first_step_ms": 0.0, "first_step_origin": "zero", "reconnects": 0},
                {"participant": "Engine", "generation": 2, "first_step_ms": None, "first_step_origin": "unknown", "reconnects": 0},
            ],
        )
        gen2_zero = copy.deepcopy(gen2_unobserved)
        gen2_zero["peer_generations"][1]["first_step_ms"] = 0.0
        d_gen2 = diff_timelines(gen2_unobserved, gen2_zero)
        self.assertFalse(d_gen2["identical"])
        self.assertEqual(d_gen2["peer_generations"]["total"], 1)
        self.assertIsNone(d_gen2["peer_generations"]["items"][0]["before"]["first_step_ms"])
        self.assertEqual(d_gen2["peer_generations"]["items"][0]["after"]["first_step_ms"], 0.0)

        # 4. python -S CLI timeline diff --json works on v4 timelines with gaps.
        env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            pb = tmp_path / "cont.timeline.json"
            pa = tmp_path / "trail.timeline.json"
            pb.write_text(json.dumps(cont), encoding="utf-8")
            pa.write_text(json.dumps(trailing), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pb), str(pa), "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            parsed = json.loads(proc.stdout)
            self.assertFalse(parsed["identical"])
            self.assertEqual(parsed["gaps"]["total"], 1)
            self.assertEqual(parsed["variables"]["items"][0]["first_divergence_ms"], 65.0)

    def test_text_mode_timeline_diff_prints_gaps_and_peer_generations_and_tiebreak_order(self) -> None:
        reconnect = self._v4_base(
            points=[[0.0, 42], [80.0, 42]],
            gaps=[
                {
                    "after_ms": 30.0,
                    "before_ms": 80.0,
                    "kind": "disconnected",
                    "from_generation": 1,
                    "to_generation": 1,
                }
            ],
            peer_generations=[
                {
                    "participant": "Engine",
                    "generation": 1,
                    "first_step_ms": 0.0,
                    "first_step_origin": "zero",
                    "reconnects": 1,
                }
            ],
        )
        restart = self._v4_base(
            points=[[0.0, 42], [80.0, 42]],
            gaps=[
                {
                    "after_ms": 30.0,
                    "before_ms": 80.0,
                    "kind": "generation_changed",
                    "from_generation": 1,
                    "to_generation": 2,
                }
            ],
            peer_generations=[
                {
                    "participant": "Engine",
                    "generation": 1,
                    "first_step_ms": 0.0,
                    "first_step_origin": "zero",
                    "reconnects": 0,
                },
                {
                    "participant": "Engine",
                    "generation": 2,
                    "first_step_ms": None,
                    "first_step_origin": "unknown",
                    "reconnects": 0,
                },
            ],
        )

        # In-process _print_timeline_diff renders both gap_diffs and peer_generation_diffs.
        diff_data = diff_timelines(reconnect, restart)
        rendered = _capture_print_diff(diff_data)
        self.assertIn("diff: different", rendered)
        self.assertIn("gap_diffs (1):", rendered)
        self.assertIn("Engine.rpm [sampled]", rendered)
        self.assertIn("30 ms..80 ms disconnected (gen 1->1)", rendered)
        self.assertIn("30 ms..80 ms generation_changed (gen 1->2)", rendered)
        self.assertIn("peer_generation_diffs (2):", rendered)
        self.assertIn("Engine gen 1 (changed): first_step=0 ms origin=zero reconnects=1 -> first_step=0 ms origin=zero reconnects=0", rendered)
        self.assertIn("Engine gen 2 (added): first_step=null origin=unknown reconnects=0", rendered)

        # CLI subprocess under python -S (text mode without --json) prints the same details.
        env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            pb = tmp_path / "reconnect.timeline.json"
            pa = tmp_path / "restart.timeline.json"
            pb.write_text(json.dumps(reconnect), encoding="utf-8")
            pa.write_text(json.dumps(restart), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pb), str(pa)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("gap_diffs (1):", proc.stdout)
            self.assertIn("peer_generation_diffs (2):", proc.stdout)
            self.assertIn("Engine gen 2 (added): first_step=null origin=unknown reconnects=0", proc.stdout)

        # Tie-break order parity with TS: (after_ms, before_ms, from_generation, to_generation, kind).
        tied_a = self._v4_base(
            points=[[0.0, 42], [80.0, 42]],
            gaps=[
                {
                    "after_ms": 30.0,
                    "before_ms": 80.0,
                    "kind": "aaa_kind",
                    "from_generation": 2,
                    "to_generation": 2,
                },
                {
                    "after_ms": 30.0,
                    "before_ms": 80.0,
                    "kind": "zzz_kind",
                    "from_generation": 1,
                    "to_generation": 2,
                },
            ],
        )
        tied_b = self._v4_base(points=[[0.0, 42], [80.0, 42]], gaps=[])
        d_tied = diff_timelines(tied_a, tied_b)
        self.assertEqual(
            [g["from_generation"] for g in d_tied["gaps"]["items"][0]["before"]],
            [1, 2],
        )

    def test_repeated_events_diff_and_cli_text_display(self) -> None:
        before = self._v4_base(points=[[0.0, 42]])
        before["recording"] = {"events": True}
        stop = {"at_ms": 50.0, "participant": "Engine", "level": "info", "text": "stop confirmed"}
        before["events"] = [stop, stop.copy()]
        after = copy.deepcopy(before)
        after["events"][1]["text"] = "start confirmed"
        diff = diff_timelines(before, after)
        self.assertFalse(diff["identical"])
        self.assertEqual(diff["events"]["only_before"], [stop])
        self.assertEqual(diff["events"]["only_after"], after["events"][1:])
        rendered = _capture_print_diff(diff)
        self.assertIn("event_diffs: -1 / +1", rendered)
        self.assertIn("- [50 ms] Engine info: stop confirmed", rendered)
        self.assertIn("+ [50 ms] Engine info: start confirmed", rendered)
        self.assertIn("[truncated]", _capture_print_diff(diff_timelines(before, after, max_events=0)))

        env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            pb = tmp_path / "before.timeline.json"
            pa = tmp_path / "after.timeline.json"
            pb.write_text(json.dumps(before), encoding="utf-8")
            pa.write_text(json.dumps(after), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pb), str(pa)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("- [50 ms] Engine info: stop confirmed", proc.stdout)
            self.assertIn("+ [50 ms] Engine info: start confirmed", proc.stdout)

    def test_event_generation_diff_and_cli_text_display(self) -> None:
        # 1. Identical (at_ms, participant, level, text) across Gen 1 vs Gen 2 produces an event diff.
        gen1 = self._v4_base(points=[[0.0, 42]])
        gen1["recording"] = {"events": True}
        gen1["events"] = [
            {"at_ms": 50.0, "participant": "Engine", "level": "info", "text": "ready", "generation": 1}
        ]
        gen2 = copy.deepcopy(gen1)
        gen2["events"][0]["generation"] = 2

        d_gen = diff_timelines(gen1, gen2)
        self.assertFalse(d_gen["identical"])
        self.assertEqual(d_gen["events"]["total"], 2)
        self.assertEqual(
            d_gen["events"]["only_before"],
            [{"at_ms": 50.0, "participant": "Engine", "level": "info", "text": "ready", "generation": 1}],
        )
        self.assertEqual(
            d_gen["events"]["only_after"],
            [{"at_ms": 50.0, "participant": "Engine", "level": "info", "text": "ready", "generation": 2}],
        )

        # 2. Same-generation reconnect events match cleanly.
        reconn_a = copy.deepcopy(gen1)
        reconn_a["events"].append(
            {"at_ms": 80.0, "participant": "Engine", "level": "info", "text": "reconnected", "generation": 1}
        )
        reconn_b = copy.deepcopy(reconn_a)
        d_same = diff_timelines(reconn_a, reconn_b)
        self.assertTrue(d_same["identical"])
        self.assertEqual(d_same["events"]["total"], 0)

        # 3. Legacy omitted generation vs generation=1 produces a diff without None < int TypeError,
        #    even when one side has both omitted and integer generations at the same timestamp.
        legacy = self._v4_base(points=[[0.0, 42]])
        legacy["recording"] = {"events": True}
        legacy["events"] = [
            {"at_ms": 50.0, "participant": "Engine", "level": "info", "text": "ready"},
            {"at_ms": 50.0, "participant": "Engine", "level": "info", "text": "boot", "generation": 1},
        ]
        tagged = self._v4_base(points=[[0.0, 42]])
        tagged["recording"] = {"events": True}
        tagged["events"] = [
            {"at_ms": 50.0, "participant": "Engine", "level": "info", "text": "ready", "generation": 1},
        ]
        d_mixed = diff_timelines(legacy, tagged)
        self.assertFalse(d_mixed["identical"])
        self.assertEqual(d_mixed["events"]["total_before"], 2)
        self.assertEqual(d_mixed["events"]["total_after"], 1)
        self.assertNotIn("generation", d_mixed["events"]["only_before"][0])
        self.assertEqual(d_mixed["events"]["only_before"][0]["text"], "ready")
        self.assertEqual(d_mixed["events"]["only_before"][1]["generation"], 1)
        self.assertEqual(d_mixed["events"]["only_before"][1]["text"], "boot")
        self.assertEqual(d_mixed["events"]["only_after"][0]["generation"], 1)

        # 4. In-process and CLI text rendering of event_diffs shows (gen N) when present and omits when absent.
        rendered_gen = _capture_print_diff(d_gen)
        self.assertIn("event_diffs: -1 / +1", rendered_gen)
        self.assertIn("- [50 ms] Engine (gen 1) info: ready", rendered_gen)
        self.assertIn("+ [50 ms] Engine (gen 2) info: ready", rendered_gen)

        rendered_mixed = _capture_print_diff(d_mixed)
        self.assertIn("event_diffs: -2 / +1", rendered_mixed)
        self.assertIn("- [50 ms] Engine info: ready", rendered_mixed)
        self.assertIn("- [50 ms] Engine (gen 1) info: boot", rendered_mixed)
        self.assertIn("+ [50 ms] Engine (gen 1) info: ready", rendered_mixed)

        env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            pb = tmp_path / "before.timeline.json"
            pa = tmp_path / "after.timeline.json"
            pb.write_text(json.dumps(legacy), encoding="utf-8")
            pa.write_text(json.dumps(tagged), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pb), str(pa)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("- [50 ms] Engine info: ready", proc.stdout)
            self.assertIn("+ [50 ms] Engine (gen 1) info: ready", proc.stdout)

    def test_event_generation_reset_diff_order_and_cli_text_display(self) -> None:
        # 1. Identical (at_ms, participant, generation=1, level, text) differing only in generation_reset
        #    is reported as a diff without fabricating generation_reset when omitted.
        pre_reset = self._v4_base(points=[[0.0, 42]])
        pre_reset["recording"] = {"events": True}
        pre_reset["events"] = [
            {"at_ms": 50.0, "participant": "TempPeer", "level": "info", "text": "joined", "generation": 1}
        ]
        post_reset1 = copy.deepcopy(pre_reset)
        post_reset1["events"][0]["generation_reset"] = 1
        post_reset2 = copy.deepcopy(pre_reset)
        post_reset2["events"][0]["generation_reset"] = 2

        d_omit_vs_1 = diff_timelines(pre_reset, post_reset1)
        self.assertFalse(d_omit_vs_1["identical"])
        self.assertEqual(d_omit_vs_1["events"]["total"], 2)
        self.assertNotIn("generation_reset", d_omit_vs_1["events"]["only_before"][0])
        self.assertEqual(d_omit_vs_1["events"]["only_after"][0]["generation_reset"], 1)

        d_1_vs_2 = diff_timelines(post_reset1, post_reset2)
        self.assertFalse(d_1_vs_2["identical"])
        self.assertEqual(d_1_vs_2["events"]["total"], 2)
        self.assertEqual(d_1_vs_2["events"]["only_before"][0]["generation_reset"], 1)
        self.assertEqual(d_1_vs_2["events"]["only_after"][0]["generation_reset"], 2)

        # 2. Deterministic sort order: omitted < gen 1 < gen 1, reset 1 < gen 1, reset 2 < gen 2.
        unsorted = self._v4_base(points=[[0.0, 42]])
        unsorted["recording"] = {"events": True}
        unsorted["events"] = [
            {"at_ms": 50.0, "participant": "TempPeer", "level": "info", "text": "same", "generation": 2},
            {
                "at_ms": 50.0,
                "participant": "TempPeer",
                "level": "info",
                "text": "same",
                "generation": 1,
                "generation_reset": 2,
            },
            {"at_ms": 50.0, "participant": "TempPeer", "level": "info", "text": "same", "generation": 1},
            {"at_ms": 50.0, "participant": "TempPeer", "level": "info", "text": "same"},
            {
                "at_ms": 50.0,
                "participant": "TempPeer",
                "level": "info",
                "text": "same",
                "generation": 1,
                "generation_reset": 1,
            },
        ]
        empty = self._v4_base(points=[[0.0, 42]])
        empty["recording"] = {"events": True}
        empty["events"] = []

        d_order = diff_timelines(unsorted, empty)
        self.assertFalse(d_order["identical"])
        self.assertEqual(d_order["events"]["total_before"], 5)
        self.assertEqual(
            [(e.get("generation"), e.get("generation_reset")) for e in d_order["events"]["only_before"]],
            [(None, None), (1, None), (1, 1), (1, 2), (2, None)],
        )

        # 3. In-process and CLI text output display (gen N, reset R) cleanly.
        rendered = _capture_print_diff(d_order)
        expected_lines = [
            "- [50 ms] TempPeer info: same",
            "- [50 ms] TempPeer (gen 1) info: same",
            "- [50 ms] TempPeer (gen 1, reset 1) info: same",
            "- [50 ms] TempPeer (gen 1, reset 2) info: same",
            "- [50 ms] TempPeer (gen 2) info: same",
        ]
        positions = [rendered.index(line) for line in expected_lines]
        self.assertEqual(positions, sorted(positions))

        env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            pb = tmp_path / "before.timeline.json"
            pa = tmp_path / "after.timeline.json"
            pb.write_text(json.dumps(pre_reset), encoding="utf-8")
            pa.write_text(json.dumps(post_reset1), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pb), str(pa)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("- [50 ms] TempPeer (gen 1) info: joined", proc.stdout)
            self.assertIn("+ [50 ms] TempPeer (gen 1, reset 1) info: joined", proc.stdout)


class TimelineAnyCombinatorTest(unittest.TestCase):
    """Tests for watch.combinator ('any' / 'all') normalization, diffing, and python -S CLI."""

    @staticmethod
    def _make_any_timeline(*, status: str, combinator: str | None = "any", actual: float = 15.0) -> dict[str, Any]:
        watch: dict[str, Any] = {
            "mode": "at",
            "from_ms": 20.0,
            "to_ms": None,
            "conditions": [
                {"variable": "Engine.engine.speed", "compare": [{"op": "lt", "value": 10, "tolerance": None}]},
                {"variable": "Engine.engine.speed", "compare": [{"op": "gt", "value": 20, "tolerance": None}]},
            ],
        }
        if combinator is not None:
            watch["combinator"] = combinator
        failure = None
        code = None
        if status == "failed":
            code = "scenario-failed"
            failure = {
                "at_ms": 20.0,
                "code": "scenario-failed",
                "conditions": [
                    {
                        "condition": 0,
                        "variable": "Engine.engine.speed",
                        "expected": [{"op": "lt", "value": 10, "tolerance": None}],
                        "actual": actual,
                        "sample_ms": 20.0,
                    },
                    {
                        "condition": 1,
                        "variable": "Engine.engine.speed",
                        "expected": [{"op": "gt", "value": 20, "tolerance": None}],
                        "actual": actual,
                        "sample_ms": 20.0,
                    },
                ],
                "writes": [],
                "write": None,
            }
        return {
            "vehicle_sil_timeline": 4,
            "vehicle_sil": "0.16.0",
            "file": "simulation.yaml",
            "variant": None,
            "params": [],
            "time_step_ms": 10,
            "scenario": {
                "file": "any.yaml",
                "name": "any test",
                "status": status,
                "over_at_ms": 30.0,
                "end_ms": None,
                **({"failed_at_ms": 20.0} if status == "failed" else {}),
            },
            "recorded_to_ms": 20.0,
            "variables": [
                {"name": "Engine.engine.speed", "participant": "Engine", "type": "real", "watched": True},
            ],
            "steps": [
                {
                    "index": 1,
                    "line": 4,
                    "kind": "expect",
                    "text": "expect any(Engine.engine.speed lt 10 or Engine.engine.speed gt 20)",
                    "status": status,
                    "start_ms": 20.0,
                    "at_ms": 20.0,
                    "end_ms": 20.0,
                    "code": code,
                    "message": None,
                    "lines": [],
                    "watch": watch,
                    "failure": failure,
                }
            ],
            "series": [
                {
                    "variable": "Engine.engine.speed",
                    "source": "sampled",
                    "encoding": "changes",
                    "columns": ["at_ms", "value"],
                    "samples": 2,
                    "first_ms": 0.0,
                    "last_ms": 20.0,
                    "not_applied_from": None,
                    "points": [[0.0, actual], [20.0, actual]],
                }
            ],
            "lines": [],
            "findings": [],
            "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
        }

    def test_any_pass_and_fail_roundtrip_validation_and_diff(self) -> None:
        pass_any = self._make_any_timeline(status="passed", combinator="any", actual=5.0)
        fail_any = self._make_any_timeline(status="failed", combinator="any", actual=15.0)

        # Round-trip preserves combinator: "any" and omits it when absent.
        tl_pass = Timeline.from_dict(pass_any)
        self.assertEqual(tl_pass.to_dict()["steps"][0]["watch"]["combinator"], "any")
        tl_fail = Timeline.from_dict(fail_any)
        self.assertEqual(tl_fail.to_dict()["steps"][0]["watch"]["combinator"], "any")
        self.assertEqual([c["condition"] for c in tl_fail.to_dict()["steps"][0]["failure"]["conditions"]], [0, 1])

        pass_all_omitted = self._make_any_timeline(status="passed", combinator=None, actual=5.0)
        self.assertNotIn("combinator", Timeline.from_dict(pass_all_omitted).to_dict()["steps"][0]["watch"])

        # Invalid watch.combinator raises TimelineError.
        bad = copy.deepcopy(pass_any)
        bad["steps"][0]["watch"]["combinator"] = "xor"
        with self.assertRaises(TimelineError):
            Timeline.from_dict(bad)

        # Identical pass and identical fail compare identical.
        self.assertTrue(diff_timelines(pass_any, copy.deepcopy(pass_any))["identical"])
        self.assertTrue(diff_timelines(fail_any, copy.deepcopy(fail_any))["identical"])

        # Omitted combinator == explicit "all"; "all" vs "any" reports watch_combinator diff.
        pass_all_explicit = self._make_any_timeline(status="passed", combinator="all", actual=5.0)
        self.assertTrue(diff_timelines(pass_all_omitted, pass_all_explicit)["identical"])
        d_comb = diff_timelines(pass_all_omitted, pass_any)
        self.assertFalse(d_comb["identical"])
        self.assertEqual(len(d_comb["step_diffs"]), 1)
        self.assertEqual(d_comb["step_diffs"][0]["before_watch_combinator"], "all")
        self.assertEqual(d_comb["step_diffs"][0]["after_watch_combinator"], "any")
        self.assertIn("watch.combinator: all -> any", _capture_print_diff(d_comb))

        # Watchless step (watch: null) vs any: reports before_watch_combinator: None -> "any".
        set_step = copy.deepcopy(pass_all_omitted)
        set_step["steps"][0]["kind"] = "set"
        set_step["steps"][0]["text"] = "set Engine.engine.speed = 5"
        set_step["steps"][0]["watch"] = None
        d_set_any = diff_timelines(set_step, pass_any)
        self.assertFalse(d_set_any["identical"])
        self.assertIsNone(d_set_any["step_diffs"][0]["before_watch_combinator"])
        self.assertEqual(d_set_any["step_diffs"][0]["after_watch_combinator"], "any")
        self.assertIn("watch.combinator: none -> any", _capture_print_diff(d_set_any))

        # Multi-branch same-variable failure diff compares each branch by condition index (0, 1).
        fail_any_2 = self._make_any_timeline(status="failed", combinator="any", actual=16.0)
        d_fail = diff_timelines(fail_any, fail_any_2)
        self.assertFalse(d_fail["identical"])
        self.assertEqual([cd["condition"] for cd in d_fail["step_diffs"][0]["condition_diffs"]], [0, 1])
        self.assertEqual(d_fail["step_diffs"][0]["condition_diffs"][0]["after_actual"], 16.0)
        self.assertEqual(d_fail["step_diffs"][0]["condition_diffs"][1]["after_actual"], 16.0)

        # python -S CLI works for both pass and fail timelines.
        env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_path = pathlib.Path(tmpdir)
            p_pass = tmp_path / "pass.timeline.json"
            p_fail = tmp_path / "fail.timeline.json"
            p_all = tmp_path / "all.timeline.json"
            p_pass.write_text(json.dumps(pass_any), encoding="utf-8")
            p_fail.write_text(json.dumps(fail_any), encoding="utf-8")
            p_all.write_text(json.dumps(pass_all_omitted), encoding="utf-8")
            for path in (p_pass, p_fail):
                proc = subprocess.run(
                    [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "summary", str(path), "--json"],
                    env=env, capture_output=True, text=True, check=False,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
            proc_diff = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(p_all), str(p_pass)],
                env=env, capture_output=True, text=True, check=False,
            )
            self.assertEqual(proc_diff.returncode, 0, proc_diff.stderr)
            self.assertIn("watch.combinator: all -> any", proc_diff.stdout)

    def test_any_and_transition_coexist_in_separate_steps(self) -> None:
        def make_coexist(*, any_status: str, speed: float) -> dict[str, Any]:
            tl = self._make_any_timeline(status=any_status, combinator="any", actual=speed)
            tl["variables"].append({
                "name": "Dashboard.engine_lost",
                "participant": "Dashboard",
                "type": "bool",
                "causality": "output",
                "watched": True,
            })
            tl["series"].append({
                "variable": "Dashboard.engine_lost",
                "source": "sampled",
                "encoding": "changes",
                "columns": ["at_ms", "value"],
                "samples": 2,
                "first_ms": 0.0,
                "last_ms": 20.0,
                "not_applied_from": None,
                "points": [[0.0, False], [10.0, True]],
            })
            trans_step: dict[str, Any] = {
                "index": 0,
                "line": 3,
                "kind": "wait_until",
                "text": "wait_until Dashboard.engine_lost transition rising (timeout 20 ms)",
                "status": "passed",
                "start_ms": 0.0,
                "at_ms": 10.0,
                "end_ms": 20.0,
                "code": None,
                "message": None,
                "lines": [],
                "watch": {
                    "mode": "once",
                    "from_ms": 0.0,
                    "to_ms": 20.0,
                    "conditions": [{
                        "variable": "Dashboard.engine_lost",
                        "compare": [],
                        "transition": "rising",
                    }],
                },
                "failure": None,
            }
            any_step = dict(tl["steps"][0])
            any_step["index"] = 1
            tl["steps"] = [trans_step, any_step]
            return tl

        co_pass = make_coexist(any_status="passed", speed=5.0)
        co_fail = make_coexist(any_status="failed", speed=15.0)
        tl_pass_d = Timeline.from_dict(co_pass).to_dict()
        tl_fail_d = Timeline.from_dict(co_fail).to_dict()
        self.assertEqual(tl_pass_d["steps"][0]["watch"]["conditions"][0]["transition"], "rising")
        self.assertEqual(tl_pass_d["steps"][0]["watch"]["conditions"][0]["compare"], [])
        self.assertNotIn("combinator", tl_pass_d["steps"][0]["watch"])
        self.assertEqual(tl_pass_d["steps"][1]["watch"]["combinator"], "any")
        self.assertEqual(tl_fail_d["steps"][1]["failure"]["conditions"][0]["condition"], 0)
        self.assertEqual(tl_fail_d["steps"][1]["failure"]["conditions"][1]["condition"], 1)

        d_same = diff_timelines(co_pass, copy.deepcopy(co_pass))
        self.assertTrue(d_same["identical"])
        d_pf = diff_timelines(co_pass, co_fail)
        self.assertFalse(d_pf["identical"])
        self.assertEqual([sd["index"] for sd in d_pf["step_diffs"]], [1])
        self.assertEqual([cd["condition"] for cd in d_pf["step_diffs"][0]["condition_diffs"]], [0, 1])


if __name__ == "__main__":
    unittest.main()
