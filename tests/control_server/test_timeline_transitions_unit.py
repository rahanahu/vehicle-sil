# SPDX-License-Identifier: MIT
"""Stdlib-only (python -S safe) unit tests for timeline transition normalization, summary, and diff."""
from __future__ import annotations

import copy
import contextlib
import io
import pathlib
import sys
import unittest
from typing import Any

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_PYTHON_DIR = _REPO_ROOT / "python"
if str(_PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(_PYTHON_DIR))

from vehicle_sil_control import Timeline, TimelineError, diff_timelines  # noqa: E402
from vehicle_sil_control.__main__ import _print_timeline_diff, _print_timeline_summary  # noqa: E402


def _make_transition_timeline(
    *,
    status: str = "failed",
    transition: str = "rising",
    reason: str = "mismatch",
    previous: Any = False,
    previous_sample_ms: float | None = 95.0,
) -> dict[str, Any]:
    step: dict[str, Any] = {
        "index": 1,
        "kind": "expect",
        "text": f"expect Dashboard.dashboard.engine_lost transition {transition}",
        "status": status,
        "start_ms": 100.0,
        "at_ms": 100.0,
        "end_ms": 100.0,
        "watch": {
            "mode": "at",
            "from_ms": 100.0,
            "to_ms": None,
            "conditions": [
                {
                    "variable": "Dashboard.dashboard.engine_lost",
                    "compare": [],
                    "transition": transition,
                }
            ],
        },
        "failure": None,
    }
    if status == "failed":
        step["code"] = "scenario-failed"
        step["message"] = "not true at 100 ms"
        step["failure"] = {
            "at_ms": 100.0,
            "code": "scenario-failed",
            "conditions": [
                {
                    "condition": 0,
                    "variable": "Dashboard.dashboard.engine_lost",
                    "expected": [],
                    "actual": False,
                    "sample_ms": 100.0,
                    "expected_transition": transition,
                    "previous": previous,
                    "previous_sample_ms": previous_sample_ms,
                    "transition_reason": reason,
                }
            ],
            "writes": [],
            "write": None,
        }
    return {
        "vehicle_sil_timeline": 4,
        "file": "simulation.yaml",
        "recorded_to_ms": 100.0,
        "scenario": {
            "file": "scenario.yaml",
            "name": "edge transitions",
            "status": status,
            "over_at_ms": 100.0,
            "end_ms": 100.0,
        },
        "variables": [
            {
                "name": "Dashboard.dashboard.engine_lost",
                "participant": "Dashboard",
                "type": "bool",
                "watched": True,
            }
        ],
        "steps": [step],
        "series": [
            {
                "variable": "Dashboard.dashboard.engine_lost",
                "source": "sampled",
                "encoding": "changes",
                "columns": ["at_ms", "value"],
                "samples": 21,
                "first_ms": 0.0,
                "last_ms": 100.0,
                "not_applied_from": None,
                "points": [[0.0, False]],
            }
        ],
        "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
    }


class TestTimelineTransitions(unittest.TestCase):
    def test_roundtrip_and_summary_preserve_transition_metadata_without_fake_expected(self) -> None:
        raw = _make_transition_timeline()
        tl = Timeline.from_dict(raw)
        roundtrip = Timeline.from_dict(tl.to_dict())
        summary = roundtrip.summary()
        self.assertEqual(len(summary["failures"]), 1)
        cond = summary["failures"][0]["conditions"][0]
        self.assertEqual(cond["expected"], [])
        self.assertEqual(cond["expected_text"], "transition rising")
        self.assertEqual(cond["expected_transition"], "rising")
        self.assertEqual(cond["previous"], False)
        self.assertEqual(cond["previous_sample_ms"], 95.0)
        self.assertEqual(cond["transition_reason"], "mismatch")

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            _print_timeline_summary(summary)
        rendered = buf.getvalue()
        self.assertIn("transition rising", rendered)
        self.assertIn("previous false", rendered)
        self.assertIn("[mismatch]", rendered)

    def test_diff_detects_transition_changes_and_omits_keys_on_non_transition(self) -> None:
        a = Timeline.from_dict(_make_transition_timeline(reason="mismatch", previous_sample_ms=95.0))
        b = Timeline.from_dict(_make_transition_timeline(reason="no_new_sample_at_time", previous_sample_ms=90.0))
        diff = diff_timelines(a, b)
        self.assertFalse(diff["identical"])
        cd = diff["step_diffs"][0]["condition_diffs"][0]
        self.assertEqual(cd["before_expected_transition"], "rising")
        self.assertEqual(cd["after_expected_transition"], "rising")
        self.assertEqual(cd["before_transition_reason"], "mismatch")
        self.assertEqual(cd["after_transition_reason"], "no_new_sample_at_time")
        self.assertEqual(cd["before_previous_sample_ms"], 95.0)
        self.assertEqual(cd["after_previous_sample_ms"], 90.0)

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            _print_timeline_diff(diff)
        text = buf.getvalue()
        self.assertIn("transition_reason mismatch -> no_new_sample_at_time", text)
        self.assertIn("previous_sample_ms 95 ms -> 90 ms", text)

        # Non-transition timeline summary and diff must not gain transition keys.
        plain_a = _make_transition_timeline()
        plain_a["steps"][0]["watch"]["conditions"] = [
            {"variable": "Dashboard.dashboard.engine_lost", "compare": [{"op": "eq", "value": True, "tolerance": None}]}
        ]
        plain_a["steps"][0]["failure"]["conditions"] = [
            {
                "condition": 0,
                "variable": "Dashboard.dashboard.engine_lost",
                "expected": [{"op": "eq", "value": True, "tolerance": None}],
                "actual": False,
                "sample_ms": 100.0,
            }
        ]
        plain_b = copy.deepcopy(plain_a)
        plain_b["steps"][0]["failure"]["conditions"][0]["sample_ms"] = 95.0
        tl_pa = Timeline.from_dict(plain_a)
        tl_pb = Timeline.from_dict(plain_b)
        self.assertNotIn("expected_transition", tl_pa.summary()["failures"][0]["conditions"][0])
        pdiff = diff_timelines(tl_pa, tl_pb)
        self.assertNotIn("before_expected_transition", pdiff["step_diffs"][0]["condition_diffs"][0])

    def test_enum_previous_text_resolves_item_name(self) -> None:
        doc = _make_transition_timeline(transition="changed", reason="mismatch")
        doc["variables"] = [
            {
                "name": "Trans.gear",
                "participant": "Trans",
                "type": "enum",
                "watched": True,
                "items": [{"name": "PARK", "value": 0}, {"name": "DRIVE", "value": 1}],
            }
        ]
        doc["steps"][0]["watch"]["conditions"] = [
            {"variable": "Trans.gear", "compare": [], "transition": "changed"}
        ]
        doc["steps"][0]["failure"]["conditions"] = [
            {
                "condition": 0,
                "variable": "Trans.gear",
                "expected": [],
                "actual": 0,
                "sample_ms": 100.0,
                "expected_transition": "changed",
                "previous": 0,
                "previous_sample_ms": 95.0,
                "transition_reason": "mismatch",
            }
        ]
        doc["series"][0]["variable"] = "Trans.gear"
        doc["series"][0]["points"] = [[0.0, 0], [95.0, 0], [100.0, 0]]
        tl = Timeline.from_dict(doc)
        summary = tl.summary()
        cond = summary["failures"][0]["conditions"][0]
        self.assertEqual(cond["previous_text"], "PARK")
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            _print_timeline_summary(summary)
        self.assertIn("previous PARK", buf.getvalue())

    def test_invalid_transition_values_rejected(self) -> None:
        bad_op = _make_transition_timeline(transition="unchanged")
        with self.assertRaises(TimelineError):
            Timeline.from_dict(bad_op)

        bad_reason = _make_transition_timeline(reason="unknown_reason")
        with self.assertRaises(TimelineError):
            Timeline.from_dict(bad_reason)


if __name__ == "__main__":
    unittest.main()
