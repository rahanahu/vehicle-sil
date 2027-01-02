# SPDX-License-Identifier: MIT
"""Unit tests for python/vehicle_sil_control/timeline.py and CLI enhancements (stdlib only, no C++ build)."""
from __future__ import annotations

import contextlib
import copy
import dataclasses
import importlib
import inspect
import io
import json
import math
import os
import pathlib
import subprocess
import sys
import tempfile
import types
import unittest
from typing import Any
from unittest import mock

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_PYTHON_DIR = _REPO_ROOT / "python"
if str(_PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(_PYTHON_DIR))

from vehicle_sil_control import Timeline, TimelineError, decode_j1939_id, diff_timelines  # noqa: E402
from vehicle_sil_control.__main__ import (  # noqa: E402
    _build_parser,
    _print_timeline_events,
    _print_timeline_summary,
    _print_timeline_window,
)

_LAUNCH_FIXTURES_DIR = _REPO_ROOT / "tests" / "launch" / "timeline"
_GUI_FIXTURES_DIR = _REPO_ROOT / "gui" / "timeline" / "tests" / "fixtures"


def _minimal_timeline(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "vehicle_sil_timeline": 2,
        "vehicle_sil": "0.8.0",
        "file": "simulation.yaml",
        "variant": None,
        "params": [],
        "time_step_ms": 10,
        "scenario": {
            "file": "scenario.yaml",
            "name": "basic",
            "status": "passed",
            "over_at_ms": 100,
            "end_ms": None,
        },
        "recorded_to_ms": 100,
        "variables": [],
        "steps": [],
        "series": [],
        "lines": [],
        "findings": [],
        "limits": {
            "points_per_series": 100000,
            "points_total": 1000000,
            "dropped": [],
        },
    }
    base.update(overrides)
    return base


class DecodeJ1939Test(unittest.TestCase):
    """Pure 29-bit bit-field extraction tests for decode_j1939_id."""

    def test_pdu2_broadcast_fields(self) -> None:
        # 0x0CF00400: prio=3, edp=0, dp=0, pf=0xF0 (240 >= 240 -> PDU2), ps=0x04, sa=0x00
        decoded = decode_j1939_id(0x0CF00400)
        self.assertEqual(decoded, {
            "priority": 3,
            "pgn": 0xF004,
            "pgn_hex": "0xF004",
            "sa": 0x00,
            "sa_hex": "0x00",
            "da": None,
            "da_hex": None,
            "da_kind": "none",
            "pdu1": False,
        })

        # PDU2 whose PS happens to be 0xFF must still report da=None / da_kind="none" (never PDU1 global).
        decoded_ps_ff = decode_j1939_id(0x18FEFF05)
        self.assertEqual(decoded_ps_ff, {
            "priority": 6,
            "pgn": 0xFEFF,
            "pgn_hex": "0xFEFF",
            "sa": 0x05,
            "sa_hex": "0x05",
            "da": None,
            "da_hex": None,
            "da_kind": "none",
            "pdu1": False,
        })

    def test_pdu1_destination_specific_fields(self) -> None:
        # 0x18EAFF00: prio=6, edp=0, dp=0, pf=0xEA (234 < 240 -> PDU1), ps=0xFF (Global), sa=0x00
        decoded = decode_j1939_id(0x18EAFF00)
        self.assertEqual(decoded["priority"], 6)
        self.assertEqual(decoded["pgn"], 0xEA00)
        self.assertEqual(decoded["pgn_hex"], "0xEA00")
        self.assertEqual(decoded["sa"], 0x00)
        self.assertEqual(decoded["sa_hex"], "0x00")
        self.assertEqual(decoded["da"], 0xFF)
        self.assertEqual(decoded["da_hex"], "0xFF")
        self.assertEqual(decoded["da_kind"], "global")
        self.assertTrue(decoded["pdu1"])

        # Peer-to-peer PDU1 with DA=0x17, SA=0x0B, DP=1, EDP=1 -> PGN = 0x3EF00
        can_id = (5 << 26) | (1 << 25) | (1 << 24) | (0xEF << 16) | (0x17 << 8) | 0x0B
        decoded2 = decode_j1939_id(can_id)
        self.assertEqual(decoded2["priority"], 5)
        self.assertEqual(decoded2["pgn"], 0x3EF00)
        self.assertEqual(decoded2["pgn_hex"], "0x3EF00")
        self.assertEqual(decoded2["sa"], 0x0B)
        self.assertEqual(decoded2["sa_hex"], "0x0B")
        self.assertEqual(decoded2["da"], 0x17)
        self.assertEqual(decoded2["da_hex"], "0x17")
        self.assertEqual(decoded2["da_kind"], "specific")
        self.assertTrue(decoded2["pdu1"])

    def test_out_of_range_and_bool_rejected(self) -> None:
        for bad in (-1, 0x20000000, True, False, 1.5, "0x0CF00400"):
            with self.assertRaises(ValueError):
                decode_j1939_id(bad)  # type: ignore[arg-type]


class TimelineValidationAndFixturesTest(unittest.TestCase):
    """Validation, real fixtures, summary, window, stats, events, CAN, and diff."""

    def test_all_repository_fixtures_load_and_roundtrip_json(self) -> None:
        fixture_paths = sorted(_LAUNCH_FIXTURES_DIR.glob("*.timeline.json")) + sorted(
            _GUI_FIXTURES_DIR.glob("*.timeline.json")
        )
        self.assertGreaterEqual(len(fixture_paths), 10)
        for path in fixture_paths:
            with self.subTest(fixture=path.name):
                tl = Timeline.load(path)
                self.assertIsInstance(tl.to_dict(), dict)
                for result in (
                    tl.summary(),
                    tl.window(),
                    tl.stats(),
                    tl.events(),
                    tl.can_frames(),
                    tl.diff(tl),
                ):
                    encoded = json.dumps(result)
                    self.assertTrue(encoded)
                self.assertTrue(tl.diff(tl)["identical"])

    def test_validation_errors_and_unknown_keys_ignored(self) -> None:
        self.assertTrue(issubclass(TimelineError, ValueError))

        # Unknown keys at top level and nested objects are ignored.
        data = _minimal_timeline(future_top_key={"nested": 123})
        data["variables"] = [{"name": "Ecu.x", "type": "real", "future_var_key": True}]
        tl = Timeline.from_dict(data)
        self.assertEqual(tl.recorded_to_ms, 100.0)

        # Bad inputs raise TimelineError.
        for bad in (
            "not a dict",
            {},
            _minimal_timeline(vehicle_sil_timeline=1),
            _minimal_timeline(vehicle_sil_timeline=5),
            _minimal_timeline(vehicle_sil_timeline=True),
            _minimal_timeline(vehicle_sil_timeline="2"),
            _minimal_timeline(recorded_to_ms=-1),
            _minimal_timeline(recorded_to_ms=float("nan")),
            _minimal_timeline(recorded_to_ms=True),
            _minimal_timeline(scenario="bad"),
            _minimal_timeline(variables="bad"),
            _minimal_timeline(variables=[{"type": "real"}]),
            _minimal_timeline(steps=[123]),
            _minimal_timeline(series=[{"variable": "E.x", "source": "sampled", "points": "bad"}]),
            _minimal_timeline(
                series=[{"variable": "E.x", "source": "sampled", "columns": ["at_ms"], "points": [[0]]}]
            ),
            _minimal_timeline(
                series=[{"variable": "E.x", "source": "sampled", "points": [[20, 1], [10, 2]]}]
            ),
            _minimal_timeline(events="bad"),
            _minimal_timeline(limits="bad"),
        ):
            with self.assertRaises(TimelineError):
                Timeline.from_dict(bad)  # type: ignore[arg-type]

        # Missing recorded_to_ms key.
        missing_rec = _minimal_timeline()
        del missing_rec["recorded_to_ms"]
        with self.assertRaises(TimelineError):
            Timeline.from_dict(missing_rec)

        # Missing file and invalid JSON file.
        with self.assertRaises(TimelineError):
            Timeline.load("/nonexistent/path/to/missing.timeline.json")
        with tempfile.TemporaryDirectory() as tmp:
            bad_json = pathlib.Path(tmp) / "bad.timeline.json"
            bad_json.write_text("{not json", encoding="utf-8")
            with self.assertRaises(TimelineError):
                Timeline.load(bad_json)

    def test_summary_resolves_failure_conditions_and_compared_rhs(self) -> None:
        tl = Timeline.load(_LAUNCH_FIXTURES_DIR / "fails_wait.timeline.json")
        s = tl.summary()
        self.assertEqual(s["scenario"]["status"], "failed")
        self.assertEqual(s["step_counts"]["total"], 3)
        self.assertEqual(s["step_counts"]["failed"], 1)
        self.assertEqual(len(s["failures"]), 1)
        fail = s["failures"][0]
        self.assertEqual(fail["step_index"], 2)
        self.assertEqual(fail["code"], "scenario-timeout")
        self.assertEqual(fail["at_ms"], 100.0)
        self.assertEqual(len(fail["conditions"]), 1)
        cond = fail["conditions"][0]
        self.assertEqual(cond["variable"], "Body.body.speed")
        self.assertEqual(cond["expected_text"], "ge 1000")
        self.assertEqual(cond["actual"], 50)
        self.assertEqual(cond["sample_ms"], 100.0)

        # Synthetic variable-vs-variable comparison failure with enum resolution.
        raw = _minimal_timeline(
            scenario={"file": "s.yaml", "name": "cmp", "status": "failed", "over_at_ms": 50, "end_ms": None},
            recorded_to_ms=50,
            variables=[
                {"name": "A.target", "participant": "A", "type": "real", "unit": "rpm"},
                {"name": "B.actual", "participant": "B", "type": "real", "unit": "rpm"},
            ],
            steps=[
                {
                    "index": 1,
                    "line": 12,
                    "kind": "expect",
                    "text": "expect B.actual near A.target +/- 5",
                    "status": "failed",
                    "at_ms": 50,
                    "code": "scenario-failed",
                    "message": "mismatch",
                    "watch": {
                        "mode": "at",
                        "from_ms": 50,
                        "to_ms": None,
                        "conditions": [
                            {
                                "variable": "B.actual",
                                "compare": [{"op": "near", "value": None, "variable": "A.target", "tolerance": 5}],
                            }
                        ],
                    },
                    "failed": {
                        "at_ms": 50,
                        "code": "scenario-failed",
                        "conditions": [
                            {
                                "condition": 0,
                                "value": 900,
                                "sample_ms": 50,
                                "compared": [{"variable": "A.target", "value": 1000, "sample_ms": 50}],
                            }
                        ],
                        "writes": [],
                        "write": None,
                    },
                }
            ],
        )
        s2 = Timeline.from_dict(raw).summary()
        c2 = s2["failures"][0]["conditions"][0]
        self.assertEqual(c2["expected_text"], "near A.target +/- 5")
        self.assertEqual(c2["compared"][0]["variable"], "A.target")
        self.assertEqual(c2["compared"][0]["value"], 1000)

    def test_summary_resolves_write_failure_and_not_applied_count(self) -> None:
        tl = Timeline.load(_LAUNCH_FIXTURES_DIR / "write_refused.timeline.json")
        s = tl.summary()
        self.assertEqual(len(s["failures"]), 1)
        writes = s["failures"][0]["writes"]
        self.assertEqual(len(writes), 2)
        self.assertEqual(writes[0]["variable"], "Body.mode")
        self.assertEqual(writes[0]["value_text"], "auto")
        self.assertTrue(writes[0]["applied"])
        self.assertFalse(writes[0]["is_cause"])
        self.assertEqual(writes[1]["variable"], "Body.level")
        self.assertFalse(writes[1]["applied"])
        self.assertTrue(writes[1]["is_cause"])

        by_name = {v["name"]: v for v in s["variables"]["items"]}
        self.assertEqual(by_name["Body.level"]["not_applied_count"], 1)
        self.assertEqual(by_name["Body.mode"]["not_applied_count"], 0)
        self.assertEqual(by_name["Body.mode"]["final_text"], "auto")
        self.assertIsNone(by_name["Body.mode"]["min"])
        self.assertIsNone(by_name["Body.mode"]["max"])

    def test_summary_limits_and_warnings_and_truncation(self) -> None:
        tl = Timeline.load(_GUI_FIXTURES_DIR / "dropped_ramp.timeline.json")
        s = tl.summary()
        self.assertTrue(s["limits"]["has_drops"])
        self.assertEqual(len(s["limits"]["dropped"]), 1)
        self.assertTrue(any(w["kind"] == "series_dropped" for w in s["warnings"]))

        # Synthetic events_dropped, can_dropped, and control-link-late-values warning.
        raw = _minimal_timeline(
            variables=[{"name": f"E.v{i}", "participant": "E", "type": "real"} for i in range(5)],
            events=[
                {"at_ms": i * 10, "participant": "E", "level": "error", "text": f"err {i}"}
                for i in range(4)
            ],
            findings=[{"severity": "warning", "code": "control-link-late-values", "message": None}],
            limits={
                "points_per_series": 10,
                "points_total": 100,
                "dropped": [],
                "events_dropped": [
                    {"participant": "E", "dropped": 3, "dropped_from_ms": 0, "dropped_before_ms": 10, "agent_dropped": 1}
                ],
                "can_dropped": [
                    {"network": "CAN1", "dropped": 0, "dropped_from_ms": None, "dropped_before_ms": None, "untimed_dropped": 2}
                ],
            },
        )
        s2 = Timeline.from_dict(raw).summary(max_variables=2, max_events=2, max_can_ids=1)
        self.assertTrue(s2["variables"]["truncated"])
        self.assertEqual(s2["variables"]["total"], 5)
        self.assertEqual(len(s2["variables"]["items"]), 2)
        self.assertTrue(s2["events"]["highlights"]["truncated"])
        self.assertEqual(s2["events"]["highlights"]["total"], 4)
        self.assertEqual(len(s2["events"]["highlights"]["items"]), 2)
        kinds = {w["kind"] for w in s2["warnings"]}
        self.assertEqual(kinds, {"events_dropped", "can_dropped", "finding"})

    def test_value_at_zero_order_hold_and_not_applied(self) -> None:
        tl = Timeline.load(_GUI_FIXTURES_DIR / "manual_run.timeline.json")
        self.assertIsNone(tl.value_at("Engine.engine.speed", -1.0))
        self.assertEqual(tl.value_at("Engine.engine.speed", 0.0), 800)
        self.assertEqual(tl.value_at("Engine.engine.speed", 149.9), 800)
        self.assertEqual(tl.value_at("Engine.engine.speed", 150.0), 1400)
        self.assertEqual(tl.value_at("Engine.engine.speed", 349.0), 1400)
        self.assertEqual(tl.value_at("Engine.engine.speed", 350.0), 2100)
        self.assertEqual(tl.value_at("Engine.engine.speed", 500.0), 2100)  # inclusive of sampled.last_ms=500
        self.assertIsNone(tl.value_at("Engine.engine.speed", 500.1))  # past sampled.last_ms horizon
        self.assertIsNone(tl.value_at("Engine.engine.speed", 1000.0))
        self.assertIsNone(tl.value_at("Engine.engine.speed", 100.0, kind="written"))
        self.assertIsNone(tl.value_at("Unknown.var", 100.0))

        with self.assertRaises(TimelineError):
            tl.value_at("Engine.engine.speed", 0.0, kind="other")
        with self.assertRaises(TimelineError):
            tl.value_at("Engine.engine.speed", float("nan"))

        # Written series with not_applied_from.
        wr = Timeline.load(_LAUNCH_FIXTURES_DIR / "write_refused.timeline.json")
        self.assertEqual(wr.value_at("Body.level", 40.0, kind="written"), 7)
        self.assertEqual(wr.value_at("Body.level", 40.0, kind="written", include_not_applied=True), 13)

        # applied_unknown has not_applied_from == 0 for Body.mode.
        au = Timeline.load(_GUI_FIXTURES_DIR / "applied_unknown.timeline.json")
        self.assertIsNone(au.value_at("Body.mode", 40.0, kind="written"))
        self.assertEqual(au.value_at("Body.mode", 40.0, kind="written", include_not_applied=True), 2)

    def test_window_dither_not_applied_and_around_failure(self) -> None:
        # 1. Dither 3-column [at_ms, value, base].
        dither = Timeline.load(_LAUNCH_FIXTURES_DIR / "dither.timeline.json")
        w = dither.window(from_ms=50.0, to_ms=100.0, variables=["Body.level"], limit=5)
        by_src = {s["source"]: s for s in w["series"]}
        self.assertTrue(by_src["written"]["has_base"])
        self.assertEqual(by_src["written"]["initial"]["at_ms"], 47.0)
        self.assertEqual(by_src["written"]["initial"]["value"], 51)
        self.assertEqual(by_src["written"]["initial"]["base"], 50)
        self.assertTrue(by_src["written"]["truncated"])
        self.assertEqual(len(by_src["written"]["points"]), 5)
        self.assertIn("base", by_src["written"]["points"][0])
        self.assertTrue(w["truncated"])

        # 2. not_applied_from exclusion vs inclusion.
        st = Timeline.load(_GUI_FIXTURES_DIR / "state_not_applied.timeline.json")
        w_excl = st.window(from_ms=0.0, to_ms=50.0, variables=["Body.mode"], include_not_applied=False)
        wr_excl = next(s for s in w_excl["series"] if s["source"] == "written")
        self.assertEqual(len(wr_excl["points"]), 1)
        self.assertEqual(wr_excl["not_applied_omitted"], 2)

        w_incl = st.window(from_ms=0.0, to_ms=50.0, variables=["Body.mode"], include_not_applied=True)
        wr_incl = next(s for s in w_incl["series"] if s["source"] == "written")
        self.assertEqual(len(wr_incl["points"]), 3)
        self.assertTrue(wr_incl["points"][0]["applied"])
        self.assertFalse(wr_incl["points"][1]["applied"])
        self.assertFalse(wr_incl["points"][2]["applied"])
        self.assertEqual(wr_incl["not_applied_omitted"], 0)

        # 3. around_failure=True.
        fw = Timeline.load(_LAUNCH_FIXTURES_DIR / "fails_wait.timeline.json")
        wf = fw.window(around_failure=True, before_ms=30.0, after_ms=10.0)
        self.assertEqual(wf["failure_ms"], 100.0)
        self.assertEqual(wf["from_ms"], 70.0)
        self.assertEqual(wf["to_ms"], 110.0)
        speed_s = next(s for s in wf["series"] if s["variable"] == "Body.body.speed")
        self.assertEqual(speed_s["initial"]["value"], 50)
        self.assertEqual(speed_s["points"], [])

        # around_failure on passing timeline raises TimelineError.
        with self.assertRaises(TimelineError):
            dither.window(around_failure=True)

    def test_stats_handles_numeric_bool_enum_string_and_plateau_detection(self) -> None:
        tl = Timeline.load(_GUI_FIXTURES_DIR / "manual_run.timeline.json")
        st = tl.stats()
        by_name = {v["name"]: v for v in st["items"]}
        eng = by_name["Engine.engine.speed"]
        self.assertEqual((eng["initial"], eng["final"], eng["min"], eng["max"]), (800, 2100, 800, 2100))
        self.assertEqual(eng["changes"], 2)
        self.assertEqual(eng["first_change_ms"], 150.0)
        self.assertEqual(eng["last_change_ms"], 350.0)  # plateaued at 350 ms though recorded_to_ms=500

        # Sub-range stats with zero-order hold initial value.
        sub = tl.stats(variables=["Engine.engine.speed"], from_ms=200.0, to_ms=400.0)
        s_eng = sub["items"][0]
        self.assertEqual(s_eng["initial"], 1400)
        self.assertEqual(s_eng["final"], 2100)
        self.assertEqual(s_eng["changes"], 1)
        self.assertEqual(s_eng["first_change_ms"], 350.0)

        # Bool, enum, string, and None values never raise TypeError.
        raw = _minimal_timeline(
            variables=[
                {"name": "E.flag", "participant": "E", "type": "bool"},
                {
                    "name": "E.state",
                    "participant": "E",
                    "type": "enum",
                    "items": [{"name": "idle", "value": 0}, {"name": "run", "value": 1}],
                },
                {"name": "E.label", "participant": "E", "type": "string"},
            ],
            series=[
                {"variable": "E.flag", "source": "sampled", "encoding": "changes", "points": [[0, False], [20, True]]},
                {"variable": "E.state", "source": "sampled", "encoding": "changes", "points": [[0, 0], [30, 1]]},
                {"variable": "E.label", "source": "sampled", "encoding": "changes", "points": [[0, None], [40, "ok"]]},
            ],
        )
        st2 = Timeline.from_dict(raw).stats()
        m = {v["name"]: v for v in st2["items"]}
        self.assertIsNone(m["E.flag"]["min"])
        self.assertEqual(m["E.flag"]["changes"], 1)
        self.assertIsNone(m["E.state"]["min"])
        self.assertEqual(m["E.state"]["initial_text"], "idle")
        self.assertEqual(m["E.state"]["final_text"], "run")
        self.assertIsNone(m["E.label"]["min"])
        self.assertEqual(m["E.label"]["final"], "ok")

    def test_events_and_can_frames_filters(self) -> None:
        ev_tl = Timeline.load(_GUI_FIXTURES_DIR / "ecu_events.timeline.json")
        errs = ev_tl.events(level="ERROR")
        self.assertEqual(errs["total"], 1)
        self.assertEqual(errs["items"][0]["participant"], "Dashboard")

        sub = ev_tl.events(participant="Engine", contains="disconnected", from_ms=200, to_ms=400)
        self.assertEqual(sub["total"], 1)
        self.assertEqual(sub["items"][0]["level"], "warning")

        limited = ev_tl.events(limit=2)
        self.assertEqual(len(limited["items"]), 2)
        self.assertTrue(limited["truncated"])
        self.assertEqual(limited["total"], 5)

        can_tl = Timeline.load(_GUI_FIXTURES_DIR / "can_frames.timeline.json")
        ext = can_tl.can_frames(extended=True)
        self.assertEqual(ext["total"], 3)
        std = can_tl.can_frames(extended=False)
        self.assertEqual(std["total"], 2)
        self.assertIsNone(std["items"][0]["j1939"])

        # J1939 PGN / SA / DA / da_kind filtering:
        # 0x0CF00400 = 217056256 is PDU2 (PGN 0xF004, SA 0x00, da=None, da_kind="none").
        by_pgn = can_tl.can_frames(network="J1939_CAN", pgn=0xF004, sa=0x00, da_kind="none")
        self.assertEqual(by_pgn["total"], 1)
        self.assertEqual(by_pgn["items"][0]["id"], 217056256)
        self.assertEqual(by_pgn["items"][0]["j1939"]["priority"], 3)
        self.assertIsNone(by_pgn["items"][0]["j1939"]["da"])
        self.assertIsNone(by_pgn["items"][0]["j1939"]["da_hex"])
        self.assertEqual(by_pgn["items"][0]["j1939"]["da_kind"], "none")

        # da=0xFF matches only PDU1 Global (0x18EEFF00 = 418316032) and excludes PDU2 (0x0CF00400).
        self.assertEqual(can_tl.can_frames(network="J1939_CAN", pgn=0xF004, da=0xFF)["total"], 0)
        by_da_global = can_tl.can_frames(network="J1939_CAN", da=0xFF)
        self.assertEqual(by_da_global["total"], 1)
        self.assertEqual(by_da_global["items"][0]["id"], 0x18EEFF00)
        self.assertEqual(by_da_global["items"][0]["j1939"]["da_kind"], "global")

        by_id = can_tl.can_frames(can_id=0x123)
        self.assertEqual(by_id["total"], 1)
        self.assertTrue(by_id["items"][0]["fd"])

        summary = can_tl.summary(max_can_ids=2)
        self.assertEqual(summary["can"]["total"], 5)
        self.assertTrue(summary["can"]["by_id"]["truncated"])
        self.assertEqual(len(summary["can"]["by_pgn"]["items"]), 2)

    def test_j1939_pdu1_specific_global_and_pdu2_filtering_without_dbc(self) -> None:
        raw = _minimal_timeline(
            recorded_to_ms=100,
            can_frames=[
                # Same PGN 0xEF00 (PDU1): Specific DA=0x21, Specific DA=0x33, Global DA=0xFF.
                {"at_ms": 10.0, "network": "J1939_CAN", "id": 0x18EF2110, "extended": True, "dlc": 8, "data": "1122334455667788"},
                {"at_ms": 20.0, "network": "J1939_CAN", "id": 0x18EF3310, "extended": True, "dlc": 8, "data": "AABBCCDDEEFF0011"},
                {"at_ms": 30.0, "network": "J1939_CAN", "id": 0x18EFFF10, "extended": True, "dlc": 8, "data": "FFEEDDCCBBAA9988"},
                # PDU2 broadcast frames (normal PS=0x04 and edge case PS=0xFF).
                {"at_ms": 40.0, "network": "J1939_CAN", "id": 0x0CF00400, "extended": True, "dlc": 8, "data": "0000008025000000"},
                {"at_ms": 50.0, "network": "J1939_CAN", "id": 0x18FEFF05, "extended": True, "dlc": 8, "data": "0102030405060708"},
                # Second network: 11-bit standard frame and duplicate extended ID.
                {"at_ms": 60.0, "network": "AUX_CAN", "id": 0x123, "extended": False, "dlc": 4, "data": "DEADBEEF"},
                {"at_ms": 70.0, "network": "AUX_CAN", "id": 0x18EF2110, "extended": True, "dlc": 8, "data": "9988776655443322"},
            ],
        )
        tl = Timeline.from_dict(raw)

        # Same-PGN 0xEF00 disambiguation on J1939_CAN.
        ef_all = tl.can_frames(network="J1939_CAN", pgn=0xEF00)
        self.assertEqual([f["id"] for f in ef_all["items"]], [0x18EF2110, 0x18EF3310, 0x18EFFF10])

        ef_21 = tl.can_frames(network="J1939_CAN", pgn=0xEF00, da=0x21)
        self.assertEqual([f["id"] for f in ef_21["items"]], [0x18EF2110])
        self.assertEqual(ef_21["items"][0]["j1939"]["da_hex"], "0x21")
        self.assertEqual(ef_21["items"][0]["j1939"]["da_kind"], "specific")

        ef_33 = tl.can_frames(network="J1939_CAN", pgn=0xEF00, da=0x33)
        self.assertEqual([f["id"] for f in ef_33["items"]], [0x18EF3310])
        self.assertEqual(ef_33["items"][0]["j1939"]["da_hex"], "0x33")
        self.assertEqual(ef_33["items"][0]["j1939"]["da_kind"], "specific")

        ef_ff = tl.can_frames(network="J1939_CAN", pgn=0xEF00, da=0xFF)
        self.assertEqual([f["id"] for f in ef_ff["items"]], [0x18EFFF10])
        self.assertEqual(ef_ff["items"][0]["j1939"]["da_hex"], "0xFF")
        self.assertEqual(ef_ff["items"][0]["j1939"]["da_kind"], "global")

        # da=0xFF globally matches ONLY PDU1 Global and never PDU2 (even when PS == 0xFF).
        da_ff_only = tl.can_frames(da=0xFF)
        self.assertEqual([f["id"] for f in da_ff_only["items"]], [0x18EFFF10])

        # da_kind filtering across specific / global / none.
        self.assertEqual(
            [f["id"] for f in tl.can_frames(network="J1939_CAN", da_kind="specific")["items"]],
            [0x18EF2110, 0x18EF3310],
        )
        self.assertEqual(
            [f["id"] for f in tl.can_frames(da_kind="global")["items"]],
            [0x18EFFF10],
        )
        pdu2_only = tl.can_frames(da_kind="none")
        self.assertEqual([f["id"] for f in pdu2_only["items"]], [0x0CF00400, 0x18FEFF05])
        for fr in pdu2_only["items"]:
            self.assertIsNone(fr["j1939"]["da"])
            self.assertIsNone(fr["j1939"]["da_hex"])
            self.assertEqual(fr["j1939"]["da_kind"], "none")
            self.assertFalse(fr["j1939"]["pdu1"])

        # Network, ID, and time-window extraction filters.
        self.assertEqual(
            [f["id"] for f in tl.can_frames(network="AUX_CAN")["items"]],
            [0x123, 0x18EF2110],
        )
        self.assertEqual(
            [(f["network"], f["at_ms"]) for f in tl.can_frames(can_id=0x18EF2110, from_ms=5.0, to_ms=50.0)["items"]],
            [("J1939_CAN", 10.0)],
        )

        # Invalid da_kind values raise TimelineError.
        for bad_kind in ("broadcast", "pdu2", "", 0, True):
            with self.assertRaises(TimelineError):
                tl.can_frames(da_kind=bad_kind)  # type: ignore[arg-type]

    def test_diff_zero_order_hold_tolerances_and_structural_diffs(self) -> None:
        base = _minimal_timeline(
            recorded_to_ms=200,
            variables=[
                {"name": "E.speed", "participant": "E", "type": "real"},
                {"name": "E.flag", "participant": "E", "type": "bool"},
                {"name": "E.only_a", "participant": "E", "type": "integer"},
            ],
            steps=[
                {"index": 1, "kind": "set", "text": "set", "status": "passed", "at_ms": 0, "code": None},
            ],
            series=[
                {
                    "variable": "E.speed",
                    "source": "sampled",
                    "encoding": "changes",
                    "points": [[0, 100.0], [100, 200.0], [200, 300.0]],
                },
                {
                    "variable": "E.flag",
                    "source": "sampled",
                    "encoding": "changes",
                    "points": [[0, False], [50, True]],
                },
                {
                    "variable": "E.only_a",
                    "source": "sampled",
                    "encoding": "changes",
                    "points": [[0, 1]],
                },
            ],
            events=[{"at_ms": 10, "participant": "E", "level": "info", "text": "started"}],
            can_frames=[{"at_ms": 20, "network": "CAN1", "id": 0x100, "extended": False, "dlc": 2, "data": "0102"}],
        )

        # Tiny float drift within atol=1e-9 -> identical=True.
        close = copy.deepcopy(base)
        close["series"][0]["points"] = [[0, 100.0], [100, 200.0 + 1e-11], [200, 300.0]]
        d_close = diff_timelines(base, close, atol=1e-9)
        self.assertTrue(d_close["identical"])
        self.assertEqual(d_close["variables"]["total"], 0)

        # Relative tolerance absorbs 0.5% drift at 200.0 when rtol=0.01.
        rel = copy.deepcopy(base)
        rel["series"][0]["points"] = [[0, 100.0], [100, 201.0], [200, 300.0]]
        self.assertFalse(diff_timelines(base, rel, atol=1e-9, rtol=0.0)["identical"])
        self.assertTrue(diff_timelines(base, rel, atol=0.0, rtol=0.01)["identical"])

        # Divergence on timestamp union + shorter after run + added/removed var + event/CAN/step diff.
        other = copy.deepcopy(base)
        other["recorded_to_ms"] = 150
        other["scenario"]["status"] = "failed"
        other["steps"][0]["status"] = "failed"
        other["variables"] = [
            {"name": "E.speed", "participant": "E", "type": "real"},
            {"name": "E.flag", "participant": "E", "type": "bool"},
            {"name": "E.only_b", "participant": "E", "type": "integer"},
        ]
        other["series"] = [
            # Changes at t=80 (union timestamp not in base!), and at t=100 differs by 25.0.
            {"variable": "E.speed", "source": "sampled", "encoding": "changes", "points": [[0, 100.0], [80, 110.0], [100, 225.0]]},
            # Bool vs int(1) must be treated as a divergence!
            {"variable": "E.flag", "source": "sampled", "encoding": "changes", "points": [[0, False], [50, 1]]},
            {"variable": "E.only_b", "source": "sampled", "encoding": "changes", "points": [[0, 2]]},
        ]
        other["events"] = [{"at_ms": 10, "participant": "E", "level": "error", "text": "boom"}]
        other["can_frames"] = [{"at_ms": 20, "network": "CAN1", "id": 0x100, "extended": False, "dlc": 2, "data": "FFFF"}]

        d = diff_timelines(base, other)
        self.assertFalse(d["identical"])
        self.assertEqual(d["common_end_ms"], 150.0)
        self.assertEqual(d["end_time_diff_ms"], -50.0)
        self.assertEqual(d["added_variables"], ["E.only_b"])
        self.assertEqual(d["removed_variables"], ["E.only_a"])
        self.assertEqual(len(d["step_diffs"]), 1)
        self.assertEqual(d["events"]["total"], 2)
        self.assertEqual(d["can"]["total"], 2)

        # Sorted by earliest divergence: E.flag at 50 ms before E.speed at 80 ms.
        divs = d["variables"]["items"]
        self.assertEqual([x["variable"] for x in divs], ["E.flag", "E.speed"])
        self.assertEqual(divs[0]["first_divergence_ms"], 50.0)
        self.assertEqual(divs[1]["first_divergence_ms"], 80.0)
        self.assertEqual(divs[1]["before_at_first"], 100.0)
        self.assertEqual(divs[1]["after_at_first"], 110.0)
        self.assertEqual(divs[1]["max_abs_diff"], 25.0)
        self.assertEqual(divs[1]["max_diff_ms"], 100.0)
        self.assertEqual(divs[1]["final_before"], 200.0)
        self.assertEqual(divs[1]["final_after"], 225.0)

    def test_stats_duplicate_timestamps_at_from_ms(self) -> None:
        raw = _minimal_timeline(
            recorded_to_ms=20,
            variables=[{"name": "E.x", "participant": "E", "type": "real"}],
            series=[
                {
                    "variable": "E.x",
                    "source": "written",
                    "encoding": "all",
                    "columns": ["at_ms", "value"],
                    "points": [[0, 100], [0, 5], [10, 5], [20, 6]],
                }
            ],
        )
        tl = Timeline.from_dict(raw)
        unbounded = tl.stats()["items"][0]
        bounded = tl.stats(from_ms=0.0, to_ms=20.0)["items"][0]
        self.assertEqual(bounded, unbounded)
        self.assertEqual((bounded["initial"], bounded["min"], bounded["max"]), (100, 5, 100))
        self.assertEqual((bounded["changes"], bounded["first_change_ms"], bounded["points"]), (2, 0.0, 4))

        raw2 = _minimal_timeline(
            recorded_to_ms=20,
            variables=[{"name": "E.x", "participant": "E", "type": "real"}],
            series=[
                {
                    "variable": "E.x",
                    "source": "written",
                    "encoding": "all",
                    "columns": ["at_ms", "value"],
                    "points": [[0, 1], [10, 100], [10, 10], [20, 15]],
                }
            ],
        )
        st2 = Timeline.from_dict(raw2).stats(from_ms=10.0, to_ms=20.0)["items"][0]
        self.assertEqual((st2["initial"], st2["final"], st2["min"], st2["max"]), (100, 15, 10, 100))
        self.assertEqual((st2["changes"], st2["first_change_ms"], st2["last_change_ms"], st2["points"]), (2, 10.0, 20.0, 3))

    def test_strict_malformed_validation_and_huge_ints(self) -> None:
        # Strict TimelineError on malformed limits, steps[].index, columns, negative times, events, can_frames.
        for bad in (
            _minimal_timeline(limits={"dropped": 123}),
            _minimal_timeline(limits={"dropped": [], "events_dropped": 99}),
            _minimal_timeline(limits={"dropped": [], "can_dropped": "bad"}),
            _minimal_timeline(steps=[{"index": [1], "kind": "set", "status": "passed"}]),
            _minimal_timeline(steps=[{"index": True, "kind": "set", "status": "passed"}]),
            _minimal_timeline(series=[{"variable": "E.x", "source": "sampled", "columns": "at_ms", "points": [[0, 1]]}]),
            _minimal_timeline(series=[{"variable": "E.x", "source": "sampled", "points": [[-5, 1]]}]),
            _minimal_timeline(series=[{"variable": "E.x", "source": "sampled", "points": [[0, float("nan")]]}]),
            _minimal_timeline(series=[{"variable": "E.x", "source": "sampled", "points": [[0, float("inf")]]}]),
            _minimal_timeline(events=[{"at_ms": "bad", "participant": "E", "level": "info", "text": "x"}]),
            _minimal_timeline(events=[{"at_ms": -1, "participant": "E", "level": "info", "text": "x"}]),
            _minimal_timeline(
                can_frames=[{"at_ms": 0, "network": "CAN1", "id": 0x123, "extended": "false", "dlc": 0, "data": ""}]
            ),
            _minimal_timeline(
                can_frames=[{"at_ms": 0, "network": "CAN1", "id": 0x18FEF100, "extended": False, "dlc": 0, "data": ""}]
            ),
            _minimal_timeline(
                can_frames=[{"at_ms": 0, "network": "CAN1", "id": 0x20000000, "extended": True, "dlc": 0, "data": ""}]
            ),
            _minimal_timeline(
                can_frames=[{"at_ms": -1, "network": "CAN1", "id": 0x123, "extended": False, "dlc": 0, "data": ""}]
            ),
        ):
            with self.assertRaises(TimelineError):
                Timeline.from_dict(bad)

        # Strict JSON rejects NaN/Infinity constants in Timeline.load().
        with tempfile.TemporaryDirectory() as tmp:
            for bad_token in ("NaN", "Infinity", "-Infinity"):
                p = pathlib.Path(tmp) / f"{bad_token}.timeline.json"
                raw_txt = json.dumps(_minimal_timeline(
                    variables=[{"name": "E.x", "participant": "E", "type": "real"}],
                    series=[{"variable": "E.x", "source": "sampled", "points": [[0, 1]]}],
                )).replace("[0, 1]", f"[0, {bad_token}]")
                p.write_text(raw_txt, encoding="utf-8")
                with self.assertRaises(TimelineError):
                    Timeline.load(p)

        # Huge strict integers do not raise OverflowError in _is_finite_number / stats / diff.
        huge = 10**400
        raw_huge = _minimal_timeline(
            variables=[{"name": "E.big", "participant": "E", "type": "integer"}],
            series=[{"variable": "E.big", "source": "sampled", "points": [[0, huge]]}],
        )
        tl_huge = Timeline.from_dict(raw_huge)
        self.assertEqual(tl_huge.stats()["items"][0]["max"], huge)
        self.assertTrue(tl_huge.diff(tl_huge)["identical"])

    def test_diff_overflow_stays_strict_rfc8259_json(self) -> None:
        a = _minimal_timeline(
            recorded_to_ms=10,
            variables=[{"name": "E.x", "participant": "E", "type": "real"}],
            series=[{"variable": "E.x", "source": "sampled", "points": [[0, 1e308]]}],
        )
        b = _minimal_timeline(
            recorded_to_ms=10,
            variables=[{"name": "E.x", "participant": "E", "type": "real"}],
            series=[{"variable": "E.x", "source": "sampled", "points": [[0, -1e308]]}],
        )
        d = diff_timelines(a, b)
        self.assertFalse(d["identical"])
        entry = d["variables"]["items"][0]
        self.assertIsNone(entry["max_abs_diff"])
        self.assertEqual(entry["max_diff_ms"], 0.0)
        encoded = json.dumps(d, allow_nan=False)
        self.assertNotIn("Infinity", encoded)

        # Also verify rtol >= 2.0 absorbs 1e308 vs -1e308 without overflow.
        self.assertTrue(diff_timelines(a, b, rtol=2.0)["identical"])

        # CLI timeline diff --json must emit strict RFC 8259 JSON.
        with tempfile.TemporaryDirectory() as tmp:
            pa = pathlib.Path(tmp) / "a.timeline.json"
            pb = pathlib.Path(tmp) / "b.timeline.json"
            pa.write_text(json.dumps(a), encoding="utf-8")
            pb.write_text(json.dumps(b), encoding="utf-8")
            env = dict(os.environ)
            env["PYTHONPATH"] = str(_PYTHON_DIR)
            res = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pa), str(pb), "--json"],
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            parsed = json.loads(res.stdout, parse_constant=lambda c: (_ for _ in ()).throw(ValueError(c)))
            self.assertIsNone(parsed["variables"]["items"][0]["max_abs_diff"])

    def test_diff_compares_sampled_and_written_independently(self) -> None:
        # 1. Both have sampled (identical) and written (divergent) -> must report written divergence.
        base = _minimal_timeline(
            recorded_to_ms=100,
            variables=[{"name": "E.u", "participant": "E", "type": "real"}],
            series=[
                {"variable": "E.u", "source": "written", "encoding": "all", "points": [[0, 10], [50, 20]]},
                {"variable": "E.u", "source": "sampled", "encoding": "changes", "points": [[0, 10], [50, 20]]},
            ],
        )
        mod = copy.deepcopy(base)
        mod["series"][0]["points"] = [[0, 10], [50, 999]]
        d1 = diff_timelines(base, mod)
        self.assertFalse(d1["identical"])
        self.assertEqual(d1["variables"]["total"], 1)
        self.assertEqual(d1["variables"]["items"][0]["source"], "written")
        self.assertEqual(d1["variables"]["items"][0]["first_divergence_ms"], 50.0)

        # 2. Before has only sampled, after has only written (same value!) -> must NOT cross-compare.
        only_sampled = _minimal_timeline(
            recorded_to_ms=100,
            variables=[{"name": "E.u", "participant": "E", "type": "real"}],
            series=[{"variable": "E.u", "source": "sampled", "encoding": "changes", "points": [[0, 10]]}],
        )
        only_written = _minimal_timeline(
            recorded_to_ms=100,
            variables=[{"name": "E.u", "participant": "E", "type": "real"}],
            series=[{"variable": "E.u", "source": "written", "encoding": "all", "points": [[0, 10]]}],
        )
        d2 = diff_timelines(only_sampled, only_written)
        self.assertFalse(d2["identical"])
        sources = {item["source"] for item in d2["variables"]["items"]}
        self.assertEqual(sources, {"sampled", "written"})

        # 3. end_equal respects rtol.
        e1 = _minimal_timeline(recorded_to_ms=1000.0)
        e2 = _minimal_timeline(recorded_to_ms=1005.0)
        self.assertFalse(diff_timelines(e1, e2, atol=1e-9, rtol=0.0)["identical"])
        self.assertTrue(diff_timelines(e1, e2, atol=0.0, rtol=0.01)["identical"])

    def test_dropped_gaps_prevent_zoh_across_missing_intervals(self) -> None:
        tl = Timeline.load(_GUI_FIXTURES_DIR / "dropped_ramp.timeline.json")
        # points: [0, 5], [7990, 80.81], [8000, 80.905], [8010, 81]; dropped [10, 7990)
        self.assertEqual(tl.value_at("Body.level", 0.0, kind="written"), 5)
        self.assertEqual(tl.value_at("Body.level", 5.0, kind="written"), 5)
        self.assertIsNone(tl.value_at("Body.level", 10.0, kind="written"))
        self.assertIsNone(tl.value_at("Body.level", 4000.0, kind="written"))
        self.assertIsNone(tl.value_at("Body.level", 7989.9, kind="written"))
        self.assertEqual(tl.value_at("Body.level", 7990.0, kind="written"), 80.81)
        self.assertEqual(tl.value_at("Body.level", 7995.0, kind="written"), 80.81)

        w = tl.window(from_ms=4000.0, to_ms=5000.0)
        self.assertEqual(w["limit_per_series"], 200)
        self.assertEqual(w["total_points"], 0)
        self.assertNotIn("limit", w)
        self.assertNotIn("total", w)
        s0 = w["series"][0]
        self.assertIsNone(s0["initial"])
        self.assertEqual(s0["dropped_gaps"], [{"from_ms": 10.0, "before_ms": 7990.0, "count": 798}])

        st = tl.stats(from_ms=4000.0, to_ms=5000.0)["items"][0]
        self.assertIsNone(st["initial"])
        self.assertEqual(st["dropped_gaps"], [{"from_ms": 10.0, "before_ms": 7990.0, "count": 798}])

        # Self-diff stays identical, while diff vs a timeline without the dropped gap diverges at 10 ms.
        self.assertTrue(tl.diff(tl)["identical"])
        no_drop_raw = tl.to_dict()
        no_drop_raw["limits"]["dropped"] = []
        d = tl.diff(Timeline.from_dict(no_drop_raw))
        self.assertFalse(d["identical"])
        self.assertEqual(d["variables"]["items"][0]["first_divergence_ms"], 10.0)
        self.assertIsNone(d["variables"]["items"][0]["before_at_first"])
        self.assertEqual(d["variables"]["items"][0]["after_at_first"], 5)

    def test_around_failure_null_timestamp_and_post_step_dither_failure(self) -> None:
        # Failed step with all timestamps null (even with recorded_to_ms set) -> never falls back to recorded_to_ms.
        null_fail = _minimal_timeline(
            recorded_to_ms=200.0,
            scenario={"file": "s.yaml", "name": "nf", "status": "failed", "over_at_ms": 210.0, "end_ms": None},
            steps=[{"index": 1, "kind": "set", "status": "failed", "start_ms": None, "at_ms": None, "failed": {"at_ms": None}}],
        )
        tl_nf = Timeline.from_dict(null_fail)
        self.assertIsNone(tl_nf.first_failure_ms)
        with self.assertRaisesRegex(TimelineError, "failed step has no timestamp"):
            tl_nf.window(around_failure=True)

        # Scenario failed after all steps passed with authoritative scenario.failed_at_ms
        # distinct from both over_at_ms and recorded_to_ms.
        dither_fail = _minimal_timeline(
            recorded_to_ms=200.0,
            scenario={
                "file": "s.yaml",
                "name": "df",
                "status": "failed",
                "over_at_ms": 130.0,
                "end_ms": 200,
                "failed_at_ms": 120.0,
                "code": "scenario-write",
                "message": "dither write failed at 120 ms",
                "failed_line": 4,
            },
            steps=[{"index": 1, "kind": "set", "status": "passed", "start_ms": 0, "at_ms": 0}],
        )
        tl_df = Timeline.from_dict(dither_fail)
        self.assertEqual(tl_df.first_failure_ms, 120.0)
        wf = tl_df.window(around_failure=True, before_ms=50.0, after_ms=10.0)
        self.assertEqual((wf["failure_ms"], wf["from_ms"], wf["to_ms"]), (120.0, 70.0, 130.0))
        sdf = tl_df.summary()
        self.assertEqual(sdf["scenario"]["failed_at_ms"], 120.0)
        self.assertEqual(len(sdf["failures"]), 1)
        self.assertIsNone(sdf["failures"][0]["step_index"])
        self.assertEqual(sdf["failures"][0]["at_ms"], 120.0)
        self.assertEqual(sdf["failures"][0]["code"], "scenario-write")

        # 0 ms post-step failure is valid (not falsy / not None).
        zero_fail = _minimal_timeline(
            recorded_to_ms=50.0,
            scenario={
                "file": "s.yaml",
                "name": "zf",
                "status": "failed",
                "over_at_ms": 10.0,
                "end_ms": 50,
                "failed_at_ms": 0,
                "code": "scenario-write",
                "message": "failed at 0 ms",
            },
            steps=[{"index": 1, "kind": "set", "status": "passed", "start_ms": 0, "at_ms": 0}],
        )
        tl_zf = Timeline.from_dict(zero_fail)
        self.assertEqual(tl_zf.first_failure_ms, 0.0)
        wf0 = tl_zf.window(around_failure=True, before_ms=20.0, after_ms=15.0)
        self.assertEqual((wf0["failure_ms"], wf0["from_ms"], wf0["to_ms"]), (0.0, 0.0, 15.0))
        self.assertEqual(tl_zf.summary()["scenario"]["failed_at_ms"], 0.0)

        # Legacy failed scenario without scenario.failed_at_ms and without failed steps:
        # must NEVER guess recorded_to_ms as failure time.
        legacy_fail = _minimal_timeline(
            recorded_to_ms=200.0,
            scenario={"file": "s.yaml", "name": "lf", "status": "failed", "over_at_ms": 210.0, "end_ms": None},
            steps=[{"index": 1, "kind": "set", "status": "passed", "start_ms": 0, "at_ms": 0}],
        )
        tl_lf = Timeline.from_dict(legacy_fail)
        self.assertIsNone(tl_lf.first_failure_ms)
        self.assertIsNone(tl_lf.summary()["scenario"]["failed_at_ms"])
        self.assertIsNone(tl_lf.summary()["failures"][0]["at_ms"])
        with self.assertRaisesRegex(TimelineError, "failed scenario has no timestamp"):
            tl_lf.window(around_failure=True)

        # Validation rejects boolean / negative / non-finite scenario.failed_at_ms,
        # failed_line < 1, and malformed failed_call_stack frame members.
        for bad_val in (True, False, -1.0, "40"):
            bad = _minimal_timeline(
                recorded_to_ms=40.0,
                scenario={"file": "s.yaml", "name": "bad", "status": "failed", "failed_at_ms": bad_val},
                steps=[],
            )
            with self.assertRaises(TimelineError):
                Timeline.from_dict(bad)
        for bad_scenario in (
            {"file": "s.yaml", "name": "bad-line", "status": "failed", "failed_line": 0},
            {"file": "s.yaml", "name": "bad-line-neg", "status": "failed", "failed_line": -2},
            {"file": "s.yaml", "name": "bad-stack-file", "status": "failed", "failed_call_stack": [{"file": 123, "line": 1, "name": None, "params": {}}]},
            {"file": "s.yaml", "name": "bad-stack-line", "status": "failed", "failed_call_stack": [{"file": "a.yaml", "line": "1", "name": None, "params": {}}]},
            {"file": "s.yaml", "name": "bad-stack-params", "status": "failed", "failed_call_stack": [{"file": "a.yaml", "line": 1, "name": None, "params": []}]},
        ):
            with self.assertRaises(TimelineError):
                Timeline.from_dict(_minimal_timeline(recorded_to_ms=40.0, scenario=bad_scenario, steps=[]))

        # F4b: Legacy failed-step timeline without scenario.failed_at_ms reports 25.0 consistently
        # across first_failure_ms, summary()["scenario"]["failed_at_ms"], summary()["failures"][0]["at_ms"], and window().
        legacy_step_25 = _minimal_timeline(
            recorded_to_ms=100.0,
            scenario={"file": "s.yaml", "name": "f4b", "status": "failed", "over_at_ms": 30.0, "end_ms": 100.0},
            steps=[{
                "index": 1,
                "kind": "expect",
                "status": "failed",
                "start_ms": 10.0,
                "at_ms": 25.0,
                "failed": {"at_ms": 25.0, "code": "scenario-failed"},
            }],
        )
        tl_f4b = Timeline.from_dict(legacy_step_25)
        self.assertEqual(tl_f4b.first_failure_ms, 25.0)
        s_f4b = tl_f4b.summary()
        self.assertEqual(s_f4b["scenario"]["failed_at_ms"], 25.0)
        self.assertEqual(s_f4b["failures"][0]["at_ms"], 25.0)
        self.assertEqual(tl_f4b.window(around_failure=True)["failure_ms"], 25.0)

        # F5: Legacy failed step with only start_ms (no failed.at_ms / at_ms) must NOT substitute start_ms.
        legacy_start_only = _minimal_timeline(
            recorded_to_ms=200.0,
            scenario={"file": "s.yaml", "name": "f5", "status": "failed", "over_at_ms": 200.0, "end_ms": 200.0},
            steps=[
                {"index": 1, "kind": "set", "status": "passed", "start_ms": 0.0, "at_ms": 0.0},
                {
                    "index": 2,
                    "kind": "wait_until",
                    "status": "failed",
                    "start_ms": 30.0,
                    "at_ms": None,
                    "failed": {"at_ms": None, "code": "scenario-timeout"},
                },
            ],
        )
        tl_f5 = Timeline.from_dict(legacy_start_only)
        self.assertIsNone(tl_f5.first_failure_ms)
        s_f5 = tl_f5.summary()
        self.assertIsNone(s_f5["scenario"]["failed_at_ms"])
        self.assertIsNone(s_f5["failures"][0]["at_ms"])
        with self.assertRaisesRegex(TimelineError, "failed step has no timestamp"):
            tl_f5.window(around_failure=True)

        # F6: scenario.failed_at_ms takes precedence over step.failed.at_ms across all Python APIs.
        conflict_sc_vs_step = _minimal_timeline(
            recorded_to_ms=100.0,
            scenario={
                "file": "s.yaml",
                "name": "f6",
                "status": "failed",
                "over_at_ms": 45.0,
                "end_ms": 100.0,
                "failed_at_ms": 40.0,
            },
            steps=[{
                "index": 1,
                "kind": "expect",
                "status": "failed",
                "start_ms": 10.0,
                "at_ms": 25.0,
                "failed": {"at_ms": 25.0, "code": "scenario-failed"},
            }],
        )
        tl_f6 = Timeline.from_dict(conflict_sc_vs_step)
        self.assertEqual(tl_f6.first_failure_ms, 40.0)
        s_f6 = tl_f6.summary()
        self.assertEqual(s_f6["scenario"]["failed_at_ms"], 40.0)
        self.assertEqual(s_f6["failures"][0]["at_ms"], 40.0)
        self.assertEqual(tl_f6.window(around_failure=True)["failure_ms"], 40.0)

        # -0.0 normalizes to +0.0 (no "-0 ms" sign bit).
        neg_zero = _minimal_timeline(
            recorded_to_ms=50.0,
            scenario={"file": "s.yaml", "name": "nz", "status": "failed", "failed_at_ms": -0.0},
            steps=[{"index": 1, "kind": "set", "status": "passed", "start_ms": 0, "at_ms": 0}],
        )
        tl_nz = Timeline.from_dict(neg_zero)
        self.assertEqual(tl_nz.first_failure_ms, 0.0)
        self.assertFalse(math.copysign(1.0, tl_nz.first_failure_ms) < 0)
        self.assertFalse(math.copysign(1.0, tl_nz.summary()["scenario"]["failed_at_ms"]) < 0)

    def test_summary_can_text_shows_standard_ids_and_truncation(self) -> None:
        frames = [
            {"at_ms": float(i), "network": "J1939", "id": 0x18F00000 + (i << 8), "extended": True, "dlc": 8, "data": "00" * 8}
            for i in range(5)
        ]
        # Duplicate extended frames so they outrank the single standard frame.
        frames.extend(frames)
        frames.append({"at_ms": 10.0, "network": "AUX", "id": 0x123, "extended": False, "dlc": 2, "data": "ABCD"})
        raw = _minimal_timeline(can_frames=frames)
        with tempfile.TemporaryDirectory() as tmp:
            p = pathlib.Path(tmp) / "can_trunc.timeline.json"
            p.write_text(json.dumps(raw), encoding="utf-8")
            env = dict(os.environ)
            env["PYTHONPATH"] = str(_PYTHON_DIR)
            res = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "summary", str(p), "--max-can-ids", "2"],
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertIn("... (3 more PGNs)", res.stdout)
            self.assertIn("ID 0x123 (AUX)", res.stdout)


class TimelineCliSubprocessTest(unittest.TestCase):
    """CLI tests verifying stdlib-only ``python -S`` safety and timeline subcommand behavior."""

    def _run_cli_s(self, *args: str) -> subprocess.CompletedProcess[str]:
        from vehicle_sil_control.__main__ import main as cli_main

        out_buf = io.StringIO()
        err_buf = io.StringIO()
        with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
            try:
                rc = cli_main(list(args))
            except SystemExit as exc:
                rc = exc.code if isinstance(exc.code, int) else 1
        return subprocess.CompletedProcess(
            args=[sys.executable, "-S", "-m", "vehicle_sil_control", *args],
            returncode=rc,
            stdout=out_buf.getvalue(),
            stderr=err_buf.getvalue(),
        )

    def test_python_s_imports_and_help(self) -> None:
        env = dict(os.environ)
        env["PYTHONPATH"] = str(_PYTHON_DIR)
        fails_wait = str(_LAUNCH_FIXTURES_DIR / "fails_wait.timeline.json")
        code = (
            "import contextlib, io, json, sys\n"
            "from vehicle_sil_control import Timeline, TimelineError, decode_j1939_id, diff_timelines\n"
            "import vehicle_sil_control.__main__ as m\n"
            "assert 'grpc' not in sys.modules and 'vehicle_sil_control.client' not in sys.modules\n"
            "for h in (['--help'], ['timeline', '--help'], ['timeline', 'summary', '--help']):\n"
            "    out = io.StringIO()\n"
            "    with contextlib.redirect_stdout(out):\n"
            "        try:\n"
            "            rc = m.main(h)\n"
            "        except SystemExit as e:\n"
            "            rc = e.code if isinstance(e.code, int) else 1\n"
            "    assert rc == 0 and 'usage:' in out.getvalue(), (h, rc)\n"
            f"out = io.StringIO()\n"
            f"with contextlib.redirect_stdout(out):\n"
            f"    rc = m.main(['timeline', 'summary', {fails_wait!r}, '--json'])\n"
            "assert rc == 0 and json.loads(out.getvalue())['scenario']['status'] == 'failed'\n"
            "assert 'grpc' not in sys.modules and 'vehicle_sil_control.client' not in sys.modules\n"
        )
        proc = subprocess.run([sys.executable, "-S", "-c", code], env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_python_s_version_flag(self) -> None:
        from vehicle_sil_control import __version__

        env = dict(os.environ)
        env["PYTHONPATH"] = str(_PYTHON_DIR)
        expected = f"vehicle-sil-control {__version__}\n"
        for argv in (("--version",), ("--json", "--version"), ("--version", "--json")):
            proc = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", *argv],
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(proc.returncode, 0, (argv, proc.stdout, proc.stderr))
            self.assertEqual(proc.stdout, expected, argv)
            self.assertEqual(proc.stderr, "", argv)

        # Confirm zero gRPC / PyYAML / client / native imports when handling --version.
        code = (
            "import contextlib, io, sys\n"
            "import vehicle_sil_control.__main__ as m\n"
            "for argv in (['--version'], ['--json', '--version']):\n"
            "    out, err = io.StringIO(), io.StringIO()\n"
            "    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):\n"
            "        try:\n"
            "            rc = m.main(argv)\n"
            "        except SystemExit as e:\n"
            "            rc = e.code if isinstance(e.code, int) else 1\n"
            f"    assert rc == 0 and out.getvalue() == {expected!r} and err.getvalue() == '', (argv, rc, out.getvalue(), err.getvalue())\n"
            "for mod in ('grpc', 'yaml', 'vehicle_sil_control.client', 'vehicle_sil_control._native_can_log'):\n"
            "    assert mod not in sys.modules, mod\n"
        )
        proc = subprocess.run([sys.executable, "-S", "-c", code], env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_timeline_subcommands_text_and_json_under_python_s(self) -> None:
        fails_wait = str(_LAUNCH_FIXTURES_DIR / "fails_wait.timeline.json")
        can_file = str(_GUI_FIXTURES_DIR / "can_frames.timeline.json")
        ev_file = str(_GUI_FIXTURES_DIR / "ecu_events.timeline.json")

        # summary: --json both before and after subcommand.
        for argv in (
            ("--json", "timeline", "summary", fails_wait),
            ("timeline", "--json", "summary", fails_wait),
            ("timeline", "summary", fails_wait, "--json"),
        ):
            res = self._run_cli_s(*argv)
            self.assertEqual(res.returncode, 0, res.stderr)
            payload = json.loads(res.stdout)
            self.assertEqual(payload["scenario"]["status"], "failed")

        # summary text.
        res = self._run_cli_s("timeline", "summary", fails_wait)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("FAILURE step 2", res.stdout)

        # window around failure.
        res = self._run_cli_s("timeline", "window", fails_wait, "--around-failure", "--before-ms", "50", "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        w = json.loads(res.stdout)
        self.assertEqual(w["failure_ms"], 100.0)

        # stats.
        res = self._run_cli_s("timeline", "stats", fails_wait, "--var", "Body.body.speed", "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        st = json.loads(res.stdout)
        self.assertEqual(st["total"], 1)

        # events.
        res = self._run_cli_s("timeline", "events", ev_file, "--level", "error", "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        evs = json.loads(res.stdout)
        self.assertEqual(evs["total"], 1)

        # can with hex PGN.
        res = self._run_cli_s("timeline", "can", can_file, "--pgn", "0xF004", "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        can = json.loads(res.stdout)
        self.assertEqual(can["total"], 1)

        # diff identical.
        res = self._run_cli_s("timeline", "diff", can_file, can_file, "--json")
        self.assertEqual(res.returncode, 0, res.stderr)
        df = json.loads(res.stdout)
        self.assertTrue(df["identical"])

        # Bad file returns exit 1 without traceback.
        bad = self._run_cli_s("timeline", "summary", "/nonexistent/file.timeline.json")
        self.assertEqual(bad.returncode, 1)
        self.assertIn("error:", bad.stderr)
        self.assertNotIn("Traceback", bad.stderr)

        # Bad hex PGN returns exit 2 without traceback.
        bad_pgn = self._run_cli_s("timeline", "can", can_file, "--pgn", "not_hex")
        self.assertEqual(bad_pgn.returncode, 2)
        self.assertIn("error:", bad_pgn.stderr)
        self.assertNotIn("Traceback", bad_pgn.stderr)

        # Post-steps scenario-level failure, 0 ms failure, and legacy unknown failure time via CLI.
        with tempfile.TemporaryDirectory() as tmp:
            tdir = pathlib.Path(tmp)
            post_p = tdir / "post.timeline.json"
            post_p.write_text(
                json.dumps(
                    _minimal_timeline(
                        recorded_to_ms=200.0,
                        scenario={
                            "file": "s.yaml",
                            "name": "post-steps",
                            "status": "failed",
                            "over_at_ms": 130.0,
                            "end_ms": 200,
                            "failed_at_ms": 120.0,
                            "code": "scenario-write",
                            "message": "dither failed at 120 ms",
                        },
                        steps=[{"index": 1, "kind": "set", "status": "passed", "start_ms": 0, "at_ms": 0}],
                    )
                ),
                encoding="utf-8",
            )
            r_post_sum = self._run_cli_s("--json", "timeline", "summary", str(post_p))
            self.assertEqual(r_post_sum.returncode, 0, r_post_sum.stderr)
            p_sum = json.loads(r_post_sum.stdout)
            self.assertEqual(p_sum["scenario"]["failed_at_ms"], 120.0)
            self.assertEqual(p_sum["failures"][0]["at_ms"], 120.0)
            self.assertIsNone(p_sum["failures"][0]["step_index"])

            r_post_win = self._run_cli_s("--json", "timeline", "window", str(post_p), "--around-failure", "--before-ms", "20", "--after-ms", "10")
            self.assertEqual(r_post_win.returncode, 0, r_post_win.stderr)
            p_win = json.loads(r_post_win.stdout)
            self.assertEqual((p_win["failure_ms"], p_win["from_ms"], p_win["to_ms"]), (120.0, 100.0, 130.0))

            zero_p = tdir / "zero.timeline.json"
            zero_p.write_text(
                json.dumps(
                    _minimal_timeline(
                        recorded_to_ms=50.0,
                        scenario={"file": "s.yaml", "name": "zero", "status": "failed", "over_at_ms": 10.0, "end_ms": 50, "failed_at_ms": 0},
                        steps=[{"index": 1, "kind": "set", "status": "passed", "start_ms": 0, "at_ms": 0}],
                    )
                ),
                encoding="utf-8",
            )
            r_zero_win = self._run_cli_s("--json", "timeline", "window", str(zero_p), "--around-failure", "--before-ms", "20", "--after-ms", "10")
            self.assertEqual(r_zero_win.returncode, 0, r_zero_win.stderr)
            z_win = json.loads(r_zero_win.stdout)
            self.assertEqual((z_win["failure_ms"], z_win["from_ms"], z_win["to_ms"]), (0.0, 0.0, 10.0))

            legacy_p = tdir / "legacy.timeline.json"
            legacy_p.write_text(
                json.dumps(
                    _minimal_timeline(
                        recorded_to_ms=200.0,
                        scenario={"file": "s.yaml", "name": "legacy", "status": "failed", "over_at_ms": 130.0, "end_ms": 200},
                        steps=[{"index": 1, "kind": "set", "status": "passed", "start_ms": 0, "at_ms": 0}],
                    )
                ),
                encoding="utf-8",
            )
            r_leg_txt = self._run_cli_s("timeline", "summary", str(legacy_p))
            self.assertEqual(r_leg_txt.returncode, 0, r_leg_txt.stderr)
            self.assertNotIn("at 200 ms", r_leg_txt.stdout)
            r_leg_win = self._run_cli_s("--json", "timeline", "window", str(legacy_p), "--around-failure")
            self.assertEqual(r_leg_win.returncode, 1)
            self.assertIn("failed scenario has no timestamp", r_leg_win.stderr)

    def test_summary_text_renders_nested_call_stack_under_python_s(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tdir = pathlib.Path(tmp)
            nested_p = tdir / "nested_call_stack.timeline.json"
            nested_p.write_text(
                json.dumps(
                    _minimal_timeline(
                        recorded_to_ms=100.0,
                        scenario={
                            "file": "scenarios/test (cold).yaml",
                            "name": "cold check",
                            "status": "failed",
                            "over_at_ms": 20.0,
                            "end_ms": 100.0,
                            "failed_at_ms": 20.0,
                        },
                        steps=[
                            {
                                "index": 1,
                                "kind": "expect",
                                "status": "failed",
                                "file": "scenarios/templates/inner.yaml",
                                "line": 8,
                                "text": "expect Body.body.speed ge 999",
                                "start_ms": 20.0,
                                "at_ms": 20.0,
                                "code": "scenario-failed",
                                "message": "Body.body.speed was 0",
                                "call_stack": [
                                    {
                                        "file": "scenarios/test (cold).yaml",
                                        "line": 4,
                                        "name": "call outer",
                                        "params": {"mode": "auto", "retries": 2, "strict": True},
                                    },
                                    {
                                        "file": "scenarios/templates/outer.yaml",
                                        "line": 12,
                                        "name": None,
                                        "params": {"limit": 999.5},
                                    },
                                ],
                            }
                        ],
                    )
                ),
                encoding="utf-8",
            )
            res = self._run_cli_s("timeline", "summary", str(nested_p))
            self.assertEqual(res.returncode, 0, res.stderr)
            lines = res.stdout.splitlines()
            called_lines = [ln for ln in lines if ln.startswith("  called from: ")]
            self.assertEqual(
                called_lines,
                [
                    "  called from: scenarios/templates/outer.yaml:12 (limit=999.5)",
                    '  called from: scenarios/test (cold).yaml:4 (step \'call outer\', mode="auto", retries=2, strict=true)',
                ],
            )
            # Ensure called from lines appear right under the failure message.
            msg_idx = lines.index("  message: Body.body.speed was 0")
            self.assertEqual(lines[msg_idx + 1], called_lines[0])
            self.assertEqual(lines[msg_idx + 2], called_lines[1])

            # Scenario-level failed_call_stack (without failed step) also renders called from lines,
            # and frames without name/params omit parentheses.
            sc_p = tdir / "scenario_call_stack.timeline.json"
            sc_p.write_text(
                json.dumps(
                    _minimal_timeline(
                        recorded_to_ms=80.0,
                        scenario={
                            "file": "scenarios/main.yaml",
                            "name": "sc-fail",
                            "status": "failed",
                            "over_at_ms": 40.0,
                            "end_ms": 80.0,
                            "failed_at_ms": 40.0,
                            "failed_file": "scenarios/templates/leaf.yaml",
                            "failed_line": 5,
                            "code": "scenario-write",
                            "message": "write failed",
                            "failed_call_stack": [
                                {"file": "scenarios/main.yaml", "line": 3, "name": None, "params": {}},
                            ],
                        },
                        steps=[{"index": 1, "kind": "set", "status": "passed", "start_ms": 0.0, "at_ms": 0.0}],
                    )
                ),
                encoding="utf-8",
            )
            res_sc = self._run_cli_s("timeline", "summary", str(sc_p))
            self.assertEqual(res_sc.returncode, 0, res_sc.stderr)
            self.assertIn("  called from: scenarios/main.yaml:3\n", res_sc.stdout)

            # Failure without call_stack prints no called from line.
            plain_p = tdir / "plain_fail.timeline.json"
            plain_p.write_text(
                json.dumps(
                    _minimal_timeline(
                        recorded_to_ms=50.0,
                        scenario={"file": "s.yaml", "name": "plain", "status": "failed", "over_at_ms": 10.0, "end_ms": 50.0},
                        steps=[{"index": 1, "kind": "expect", "status": "failed", "start_ms": 10.0, "at_ms": 10.0, "code": "scenario-failed"}],
                    )
                ),
                encoding="utf-8",
            )
            res_plain = self._run_cli_s("timeline", "summary", str(plain_p))
            self.assertEqual(res_plain.returncode, 0, res_plain.stderr)
            self.assertNotIn("called from:", res_plain.stdout)

    def test_acceptance3_j1939_can_cli_without_dbc(self) -> None:
        raw = _minimal_timeline(
            recorded_to_ms=100,
            can_frames=[
                {"at_ms": 10.0, "network": "J1939_CAN", "id": 0x18EF2110, "extended": True, "dlc": 8, "data": "1122334455667788"},
                {"at_ms": 20.0, "network": "J1939_CAN", "id": 0x18EF3310, "extended": True, "dlc": 8, "data": "AABBCCDDEEFF0011"},
                {"at_ms": 30.0, "network": "J1939_CAN", "id": 0x18EFFF10, "extended": True, "dlc": 8, "data": "FFEEDDCCBBAA9988"},
                {"at_ms": 40.0, "network": "J1939_CAN", "id": 0x0CF00400, "extended": True, "dlc": 8, "data": "0000008025000000"},
                {"at_ms": 50.0, "network": "J1939_CAN", "id": 0x18FEFF05, "extended": True, "dlc": 8, "data": "0102030405060708"},
                {"at_ms": 60.0, "network": "AUX_CAN", "id": 0x123, "extended": False, "dlc": 4, "data": "DEADBEEF"},
                {"at_ms": 70.0, "network": "AUX_CAN", "id": 0x18EF2110, "extended": True, "dlc": 8, "data": "9988776655443322"},
            ],
        )
        with tempfile.TemporaryDirectory() as tmp:
            tl_path = pathlib.Path(tmp) / "j1939_acc3.timeline.json"
            tl_path.write_text(json.dumps(raw), encoding="utf-8")
            p = str(tl_path)

            # Same-PGN 0xEF00 Specific 0x21 vs Specific 0x33 vs Global 0xFF.
            for da_arg, expected_id, expected_kind in (
                ("0x21", 0x18EF2110, "specific"),
                ("0x33", 0x18EF3310, "specific"),
                ("0xFF", 0x18EFFF10, "global"),
            ):
                res = self._run_cli_s(
                    "timeline", "can", p, "--network", "J1939_CAN", "--pgn", "0xEF00", "--da", da_arg, "--json"
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                out = json.loads(res.stdout)
                self.assertEqual([fr["id"] for fr in out["items"]], [expected_id])
                self.assertEqual(out["items"][0]["j1939"]["da_kind"], expected_kind)

            # --da 0xFF excludes PDU2 (both normal 0x0CF00400 and PS=0xFF 0x18FEFF05).
            res_global = self._run_cli_s("timeline", "can", p, "--da", "0xFF", "--json")
            self.assertEqual(res_global.returncode, 0, res_global.stderr)
            out_global = json.loads(res_global.stdout)
            self.assertEqual([fr["id"] for fr in out_global["items"]], [0x18EFFF10])

            # --da-kind specific / global / none.
            res_spec = self._run_cli_s("timeline", "can", p, "--network", "J1939_CAN", "--da-kind", "specific", "--json")
            self.assertEqual(res_spec.returncode, 0, res_spec.stderr)
            self.assertEqual([fr["id"] for fr in json.loads(res_spec.stdout)["items"]], [0x18EF2110, 0x18EF3310])

            res_glob_k = self._run_cli_s("timeline", "can", p, "--da-kind", "global", "--json")
            self.assertEqual(res_glob_k.returncode, 0, res_glob_k.stderr)
            self.assertEqual([fr["id"] for fr in json.loads(res_glob_k.stdout)["items"]], [0x18EFFF10])

            res_none = self._run_cli_s("timeline", "can", p, "--da-kind", "none", "--json")
            self.assertEqual(res_none.returncode, 0, res_none.stderr)
            none_items = json.loads(res_none.stdout)["items"]
            self.assertEqual([fr["id"] for fr in none_items], [0x0CF00400, 0x18FEFF05])
            for fr in none_items:
                self.assertIsNone(fr["j1939"]["da"])
                self.assertIsNone(fr["j1939"]["da_hex"])
                self.assertEqual(fr["j1939"]["da_kind"], "none")

            # Consistent --da + --da-kind combinations succeed.
            res_ok1 = self._run_cli_s(
                "timeline", "can", p, "--network", "J1939_CAN", "--da", "0x21", "--da-kind", "specific", "--json"
            )
            self.assertEqual(res_ok1.returncode, 0, res_ok1.stderr)
            self.assertEqual([fr["id"] for fr in json.loads(res_ok1.stdout)["items"]], [0x18EF2110])

            res_ok2 = self._run_cli_s("timeline", "can", p, "--da", "0xFF", "--da-kind", "global", "--json")
            self.assertEqual(res_ok2.returncode, 0, res_ok2.stderr)
            self.assertEqual([fr["id"] for fr in json.loads(res_ok2.stdout)["items"]], [0x18EFFF10])

            # Non-GUI extraction filtering by --network, --id, --from-ms, --to-ms.
            res_net = self._run_cli_s("timeline", "can", p, "--network", "AUX_CAN", "--json")
            self.assertEqual(res_net.returncode, 0, res_net.stderr)
            self.assertEqual([fr["id"] for fr in json.loads(res_net.stdout)["items"]], [0x123, 0x18EF2110])

            res_id = self._run_cli_s("timeline", "can", p, "--network", "AUX_CAN", "--id", "0x123", "--json")
            self.assertEqual(res_id.returncode, 0, res_id.stderr)
            self.assertEqual([fr["id"] for fr in json.loads(res_id.stdout)["items"]], [0x123])

            res_win = self._run_cli_s(
                "timeline", "can", p, "--from-ms", "20", "--to-ms", "40", "--json"
            )
            self.assertEqual(res_win.returncode, 0, res_win.stderr)
            self.assertEqual(
                [(fr["at_ms"], fr["id"]) for fr in json.loads(res_win.stdout)["items"]],
                [(20.0, 0x18EF3310), (30.0, 0x18EFFF10), (40.0, 0x0CF00400)],
            )

            res_id_win = self._run_cli_s(
                "timeline", "can", p, "--id", "0x18EF2110", "--from-ms", "50", "--to-ms", "80", "--json"
            )
            self.assertEqual(res_id_win.returncode, 0, res_id_win.stderr)
            self.assertEqual(
                [(fr["network"], fr["at_ms"]) for fr in json.loads(res_id_win.stdout)["items"]],
                [("AUX_CAN", 70.0)],
            )

            # Text formatting in `timeline can` and `timeline window --can`:
            # PDU1 prints SA=0x..->DA=0x.. (0xFF cleanly with no "(Global)" suffix); PDU2 prints SA=0x..->—.
            res_txt = self._run_cli_s("timeline", "can", p)
            self.assertEqual(res_txt.returncode, 0, res_txt.stderr)
            self.assertIn("PGN=0xEF00 SA=0x10->DA=0x21", res_txt.stdout)
            self.assertIn("PGN=0xEF00 SA=0x10->DA=0x33", res_txt.stdout)
            self.assertIn("PGN=0xEF00 SA=0x10->DA=0xFF", res_txt.stdout)
            self.assertIn("PGN=0xF004 SA=0x00->\u2014", res_txt.stdout)
            self.assertIn("PGN=0xFEFF SA=0x05->\u2014", res_txt.stdout)
            self.assertNotIn("(Global)", res_txt.stdout)
            self.assertNotIn("DA=None", res_txt.stdout)

            res_wtxt = self._run_cli_s("timeline", "window", p, "--can", "--from-ms", "0", "--to-ms", "70")
            self.assertEqual(res_wtxt.returncode, 0, res_wtxt.stderr)
            self.assertIn("PGN=0xEF00 SA=0x10->DA=0xFF", res_wtxt.stdout)
            self.assertIn("PGN=0xF004 SA=0x00->\u2014", res_wtxt.stdout)
            self.assertNotIn("(Global)", res_wtxt.stdout)
            self.assertNotIn("DA=None", res_wtxt.stdout)

            # Conflicting --da / --da-kind and invalid --da-kind choices return exit 2 cleanly.
            for bad_args in (
                ("--da", "0x21", "--da-kind", "none"),
                ("--da", "0xFF", "--da-kind", "none"),
                ("--da", "0xFF", "--da-kind", "specific"),
                ("--da", "255", "--da-kind", "specific"),
                ("--da", "0x21", "--da-kind", "global"),
                ("--da-kind", "invalid"),
            ):
                with self.subTest(bad_args=bad_args):
                    bad = self._run_cli_s("timeline", "can", p, *bad_args)
                    self.assertEqual(bad.returncode, 2)
                    self.assertIn("error:", bad.stderr)
                    self.assertNotIn("Traceback", bad.stderr)

    def test_timeline_inline_can_fd_and_fallback(self) -> None:
        # 1. CAN FD 64-byte payload accepted when fd=True, rejected when fd=False.
        fd_hex = "AB" * 64
        tl_fd = Timeline.from_dict(
            _minimal_timeline(
                can_frames=[
                    {"at_ms": 5.0, "network": "FD_BUS", "id": 0x123, "extended": False, "dlc": 15, "data": fd_hex, "fd": True}
                ]
            )
        )
        self.assertEqual(tl_fd.can_frames(fd=True)["items"][0]["data"], fd_hex)
        with self.assertRaises(TimelineError):
            Timeline.from_dict(
                _minimal_timeline(
                    can_frames=[
                        {"at_ms": 5.0, "network": "FD_BUS", "id": 0x123, "extended": False, "dlc": 8, "data": "AA" * 9, "fd": False}
                    ]
                )
            )

        # 2. Inline fallback for can_summary, can_buckets, and cursor paging.
        inline_tl = Timeline.from_dict(
            _minimal_timeline(
                can_frames=[
                    {"at_ms": 10.0, "network": "CAN0", "id": 0x100, "extended": False, "dlc": 2, "data": "0102"},
                    {"at_ms": 20.0, "network": "CAN0", "id": 0x101, "extended": False, "dlc": 2, "data": "0304"},
                    {"at_ms": 30.0, "network": "CAN0", "id": 0x102, "extended": False, "dlc": 2, "data": "0506"},
                ]
            )
        )
        self.assertIsNone(inline_tl.can_log_path)
        self.assertEqual(inline_tl.can_summary()["retention"]["retained_frames"], 3)
        self.assertEqual(
            [f["id"] for f in inline_tl.can_frames(direction="backward", limit=2)["items"]],
            [0x101, 0x102],
        )
        b_inline = inline_tl.can_buckets(from_ms=0.0, to_ms=40.0, bucket_count=4)
        self.assertEqual(sum(x["count"] for x in b_inline["buckets"]), 3)


@dataclasses.dataclass
class _MockVar:
    name: str
    type: str
    causality: str
    unit: str = ""
    min: float | None = None
    max: float | None = None
    step: float | None = None
    items: dict[str, int] = dataclasses.field(default_factory=dict)
    builtin: bool = False
    source: str = ""


@dataclasses.dataclass
class _MockPeer:
    participant: str
    incarnation: str
    connected: bool
    schema: list[_MockVar]
    has_agent: bool = True
    simulation_state: str = "ReadyToRun"
    virtual_time: bool = True


@dataclasses.dataclass
class _MockValues:
    peer: str
    incarnation: str
    time: int
    sequence: int
    values: dict[str, Any]
    _enums: dict[str, dict[int, str]] = dataclasses.field(default_factory=dict)

    def text(self, name: str) -> str | None:
        raw = self.values.get(name)
        if isinstance(raw, bool) or not isinstance(raw, int):
            return None
        return self._enums.get(name, {}).get(raw)


@dataclasses.dataclass
class _MockTarget:
    peer: str
    status: str
    applied_at: int | None = None
    late: bool = False
    reason: str = ""
    applied_writes: int | None = None
    failed_write: int | None = None


@dataclasses.dataclass
class _MockOperation:
    seq: int
    targets: list[_MockTarget]
    done: bool


@dataclasses.dataclass
class _MockTimeState:
    available: bool = True
    now: int = 500_000_000
    paused: bool = True
    pause_target: int | None = None
    speed: float | None = None
    running: bool = True
    ended: bool = False
    holding: bool = False
    time_epoch: int = 3


@dataclasses.dataclass
class _MockPeerSnapshot:
    peer: str
    incarnation: str
    connected: bool
    virtual_time: bool
    values: _MockValues | None = None
    settled: bool = True
    availability: dict[str, str] = dataclasses.field(default_factory=dict)
    connection_id: int = 0
    _schema_names: frozenset[str] = dataclasses.field(default_factory=frozenset)


@dataclasses.dataclass
class _MockSnapshot:
    time: _MockTimeState
    values: dict[str, _MockValues]
    consistent: bool = True
    settled: bool = True
    peers: dict[str, _MockPeerSnapshot] = dataclasses.field(default_factory=dict)
    run: str | None = "R1"


@dataclasses.dataclass
class _MockEventInfo:
    peer: str
    time: int
    level: str
    text: str


class ControlCliEnhancementsUnitTest(unittest.TestCase):
    """Mocked unit tests for CLI --json, show filters, snapshot, operation, and set exit codes."""

    def _run_with_mock(
        self,
        argv: list[str],
        *,
        set_status: str = "queued",
        set_reason: str = "",
        set_applied_writes: int | None = None,
        set_failed_write: int | None = None,
        include_dashboard: bool = False,
        empty_snapshot: bool = False,
    ) -> tuple[int, str, str]:
        schema = [
            _MockVar("ecu.connected", "bool", "input", builtin=True),
            _MockVar("engine.throttle", "real", "input", unit="%", min=0.0, max=100.0, builtin=False),
            _MockVar("engine.mode", "enum", "input", items={"off": 0, "run": 1}, builtin=False),
            _MockVar("peer.steps", "integer", "output", builtin=True),
        ]
        peer_obj = _MockPeer("Engine", "inc-1", True, schema)
        vals_obj = _MockValues(
            "Engine",
            "inc-1",
            500_000_000,
            42,
            {"ecu.connected": True, "engine.throttle": 50.0, "engine.mode": 1, "peer.steps": 50},
            _enums={"engine.mode": {0: "off", 1: "run"}},
        )
        dash_schema = [
            _MockVar("ecu.connected", "bool", "input", builtin=True),
            _MockVar("dash.display_rpm", "real", "output", unit="rpm", builtin=False),
            _MockVar("dash.lamp", "enum", "output", items={"off": 0, "warn": 1}, builtin=False),
            _MockVar("peer.steps", "integer", "output", builtin=True),
        ]
        dash_peer = _MockPeer("Dashboard", "inc-2", True, dash_schema)
        dash_vals = _MockValues(
            "Dashboard",
            "inc-2",
            500_000_000,
            42,
            {"ecu.connected": True, "dash.display_rpm": 1200.0, "dash.lamp": 1, "peer.steps": 50},
            _enums={"dash.lamp": {0: "off", 1: "warn"}},
        )
        all_peers = [peer_obj, dash_peer] if include_dashboard else [peer_obj]
        all_vals = {"Engine": vals_obj, "Dashboard": dash_vals} if include_dashboard else {"Engine": vals_obj}
        all_peers_by_name = {p.participant: p for p in all_peers}
        peers_calls: list[bool] = []
        snapshot_calls: list[tuple[tuple[str, ...], bool, bool]] = []
        time_state = _MockTimeState()

        class _FakePbValue:
            def __init__(self, **kwargs: Any) -> None:
                self._kwargs = kwargs

        class _FakePbPeerWrite:
            def __init__(self, peer: str, name: str, item: str | None = None, value: Any = None) -> None:
                self.peer = peer
                self.name = name
                self.item = item
                self.value = value

        class _FakePbWriteList(list):
            def add(self, peer: str, name: str, item: str | None = None, value: Any = None) -> _FakePbPeerWrite:
                row = _FakePbPeerWrite(peer=peer, name=name, item=item, value=value)
                self.append(row)
                return row

        class _FakePbWriteRequest:
            def __init__(self, late: int = 1) -> None:
                self.late = late
                self.writes = _FakePbWriteList()
                self.at_ns = 0

        class _FakePb:
            LATE_POLICY_REJECT = 1
            LATE_POLICY_APPLY_NEXT = 2
            Value = _FakePbValue
            WriteRequest = _FakePbWriteRequest

        class _FakeWriteError(RuntimeError):
            def __init__(
                self,
                message: str = "write failed",
                *,
                stage: str = "done",
                outcome: str = "reported",
                seq: int | None = None,
                operation: Any = None,
                reason: str = "",
            ) -> None:
                super().__init__(message)
                self.stage = stage
                self.outcome = outcome
                self.seq = seq
                self.operation = operation
                self.reason = reason
                self.code = types.SimpleNamespace(name="FAILED_PRECONDITION")

        class _FakeSim:
            def time(self) -> _MockTimeState:
                return time_state

            def pause(self, *, timeout: float | None = None) -> _MockTimeState:
                return time_state

            def resume(self) -> _MockTimeState:
                return _MockTimeState(paused=False)

            def step(self, duration: Any, *, timeout: float | None = None) -> _MockTimeState:
                return time_state

            def run_until(self, at: Any, *, timeout: float | None = None) -> _MockTimeState:
                return time_state

            def set_speed(self, factor: float | None) -> _MockTimeState:
                return _MockTimeState(speed=factor)

            def stop(self, reason: str = "") -> _MockTimeState:
                return _MockTimeState(paused=False, running=False, ended=True)

        class _FakeLow:
            def operation(self, seq: int, *, timeout: float | None = None) -> _MockOperation:
                return _MockOperation(
                    seq=seq,
                    done=True,
                    targets=[_MockTarget(peer="Engine", status="applied", applied_at=500_000_000)],
                )

            def pause(self, *, at: Any = None, timeout: float | None = None) -> _MockTimeState:
                return time_state

            def wait_paused(self, *, timeout: float | None = None) -> _MockTimeState:
                return time_state

        class _FakeControl:
            def __init__(self, *args: Any, **kwargs: Any) -> None:
                self.run = kwargs.get("run") or "R1"
                self.sim = _FakeSim()
                self.low = _FakeLow()

            def __enter__(self) -> "_FakeControl":
                return self

            def __exit__(self, *exc: Any) -> None:
                pass

            def peers(self) -> list[_MockPeer]:
                peers_calls.append(True)
                return list(all_peers)

            def peer(self, name: str) -> _MockPeer:
                for p in all_peers:
                    if p.participant == name:
                        return p
                raise KeyError(name)

            def values(self, name: str) -> _MockValues:
                return all_vals[name]

            def _submit_write_request(self, request: Any, *, deadline: Any, check_peers: Any = None) -> int:
                return 7

            def _wait_write_operation(
                self,
                seq: int,
                sent_request: Any,
                *,
                peer_write_counts: Any,
                stage: str,
                deadline: Any,
                check_peers: Any,
                last_op: Any,
                prev_applied: Any = None,
                applied_window: Any = None,
            ) -> _MockOperation:
                op = _MockOperation(
                    seq=seq,
                    done=(set_status not in ("sent", "queued", "disconnected")),
                    targets=[
                        _MockTarget(
                            peer="Engine",
                            status=set_status,
                            applied_at=500_000_000 if set_status == "applied" else None,
                            late=(set_status == "late"),
                            reason=set_reason,
                            applied_writes=set_applied_writes,
                            failed_write=set_failed_write,
                        )
                    ],
                )
                ok_statuses = ("queued", "applied") if stage == "queued" else ("applied",)
                if set_status not in ok_statuses:
                    raise _FakeWriteError(
                        stage=stage,
                        outcome="reported",
                        seq=seq,
                        operation=op,
                        reason=set_status,
                    )
                return op

            def snapshot(self, peers: Any = (), builtin: bool = True, *, settle: bool = False) -> _MockSnapshot:
                snapshot_calls.append((tuple(peers), builtin, settle))
                selected_names = list(peers) if peers else list(all_vals)
                out_peers: dict[str, _MockPeerSnapshot] = {}
                if empty_snapshot:
                    for idx, pname in enumerate(selected_names, start=1):
                        pobj = all_peers_by_name.get(pname)
                        if pobj is not None:
                            snames = frozenset(v.name for v in pobj.schema)
                            avail = {v.name: "active" for v in pobj.schema if builtin or not v.builtin}
                            out_peers[pname] = _MockPeerSnapshot(
                                peer=pname,
                                incarnation=pobj.incarnation,
                                connected=True,
                                virtual_time=True,
                                values=None,
                                settled=True,
                                availability=avail,
                                connection_id=idx,
                                _schema_names=snames,
                            )
                    return _MockSnapshot(time=time_state, values={}, consistent=True, settled=True, peers=out_peers)
                out_vals: dict[str, _MockValues] = {}
                for idx, pname in enumerate(selected_names, start=1):
                    vobj = all_vals.get(pname)
                    pobj = all_peers_by_name.get(pname)
                    if vobj is None or pobj is None:
                        continue
                    snames = frozenset(v.name for v in pobj.schema)
                    avail = {v.name: "active" for v in pobj.schema if builtin or not v.builtin}
                    if builtin:
                        out_vals[pname] = vobj
                    else:
                        out_vals[pname] = _MockValues(
                            vobj.peer,
                            vobj.incarnation,
                            vobj.time,
                            vobj.sequence,
                            {k: v for k, v in vobj.values.items() if not k.startswith(("ecu.", "peer."))},
                            _enums=vobj._enums,
                        )
                    out_peers[pname] = _MockPeerSnapshot(
                        peer=pname,
                        incarnation=vobj.incarnation,
                        connected=True,
                        virtual_time=True,
                        values=out_vals[pname],
                        settled=True,
                        availability=avail,
                        connection_id=idx,
                        _schema_names=snames,
                    )
                return _MockSnapshot(time=time_state, values=out_vals, consistent=True, settled=True, peers=out_peers)

            def forget_peer(self, peer: str) -> None:
                pass

            def watch(self, peers: Any = (), values: bool = True) -> list[Any]:
                return [
                    peer_obj,
                    vals_obj,
                    _MockEventInfo("Engine", 500_000_000, "warning", "overheat"),
                    _MockOperation(seq=7, done=True, targets=[_MockTarget("Engine", "applied")]),
                    ("initial_done", None),
                    ("peer_removed", "OldPeer"),
                ]

        fake_client = types.ModuleType("vehicle_sil_control.client")
        fake_client.Control = _FakeControl  # type: ignore[attr-defined]
        fake_client.ControlError = RuntimeError  # type: ignore[attr-defined]
        fake_client.WriteError = _FakeWriteError  # type: ignore[attr-defined]
        fake_client.EventInfo = _MockEventInfo  # type: ignore[attr-defined]
        fake_client.Operation = _MockOperation  # type: ignore[attr-defined]
        fake_client.Peer = _MockPeer  # type: ignore[attr-defined]
        fake_client.Values = _MockValues  # type: ignore[attr-defined]
        fake_client.pb = _FakePb  # type: ignore[attr-defined]

        out_buf = io.StringIO()
        err_buf = io.StringIO()
        with mock.patch.dict(sys.modules, {"vehicle_sil_control.client": fake_client}):
            sys.modules.pop("vehicle_sil_control.__main__", None)
            cli_mod = importlib.import_module("vehicle_sil_control.__main__")
            try:
                with mock.patch("sys.stdout", out_buf), mock.patch("sys.stderr", err_buf):
                    rc = cli_mod.main(argv)
            finally:
                sys.modules.pop("vehicle_sil_control.__main__", None)
        self._last_peers_calls = peers_calls
        self._last_snapshot_calls = snapshot_calls
        return rc, out_buf.getvalue(), err_buf.getvalue()

    def test_set_nonzero_exit_on_failed_write_status(self) -> None:
        # Success cases: exit 0.
        rc, out, _ = self._run_with_mock(["set", "Engine", "engine.throttle=50"], set_status="queued")
        self.assertEqual(rc, 0)
        self.assertIn("Engine: queued", out)

        rc, out, _ = self._run_with_mock(["set", "Engine", "engine.throttle=50", "--wait", "done"], set_status="applied")
        self.assertEqual(rc, 0)
        self.assertIn("Engine: applied", out)

        rc, out, _ = self._run_with_mock(["set", "Engine", "engine.throttle=50", "--wait", "none"], set_status="invalid")
        self.assertEqual(rc, 0)

        # Failure statuses (real control.proto TargetStatus values): print normal output and exit 1.
        for bad_status in ("invalid", "late", "rejected", "cancelled", "busy", "unknown", "disconnected"):
            with self.subTest(status=bad_status):
                rc, out, _ = self._run_with_mock(
                    ["set", "Engine", "engine.throttle=500"],
                    set_status=bad_status,
                    set_reason="failed",
                )
                self.assertEqual(rc, 1)
                self.assertIn(f"Engine: {bad_status}", out)

                rc_j, out_j, _ = self._run_with_mock(
                    ["set", "Engine", "engine.throttle=500", "--json"],
                    set_status=bad_status,
                    set_reason="failed",
                )
                self.assertEqual(rc_j, 1)
                data = json.loads(out_j)
                self.assertEqual(data["targets"][0]["status"], bad_status)

    def test_show_no_builtin_var_and_sample_time(self) -> None:
        rc, out, _ = self._run_with_mock(["show", "Engine", "--no-builtin", "--var", "engine.throttle"])
        self.assertEqual(rc, 0)
        self.assertIn("engine.throttle", out)
        self.assertNotIn("ecu.connected", out)
        self.assertNotIn("engine.mode", out)
        self.assertIn("500 ms", out)

        rc, out, _ = self._run_with_mock(["show", "Engine", "--no-builtin", "--json"])
        self.assertEqual(rc, 0)
        data = json.loads(out)
        self.assertEqual(data["time_ms"], 500.0)
        self.assertEqual([v["name"] for v in data["variables"]], ["engine.throttle", "engine.mode"])
        self.assertEqual(data["variables"][1]["text"], "run")

        rc, _, err = self._run_with_mock(["show", "Engine", "--var", "no.such.var"])
        self.assertEqual(rc, 2)
        self.assertIn("unknown variable", err)

    def test_snapshot_operation_and_json_on_all_commands(self) -> None:
        # snapshot text & json.
        rc, out, _ = self._run_with_mock(["snapshot", "Engine", "--no-builtin"])
        self.assertEqual(rc, 0)
        self.assertIn("snapshot (consistent)", out)
        self.assertIn("engine.mode=run (1)", out)
        self.assertNotIn("peer.steps", out)

        rc, out, _ = self._run_with_mock(["--json", "snapshot", "--no-builtin"])
        self.assertEqual(rc, 0)
        self.assertEqual(self._last_peers_calls, [])
        self.assertEqual(self._last_snapshot_calls, [((), False, False)])
        snap = json.loads(out)
        self.assertEqual(snap["run"], "R1")
        self.assertTrue(snap["consistent"])
        self.assertTrue(snap["settled"])
        self.assertEqual(snap["time"]["time_epoch"], 3)
        self.assertEqual(snap["values"]["Engine"]["text"]["engine.mode"], "run")
        self.assertEqual(snap["peers"]["Engine"]["connection_id"], 1)
        self.assertEqual(snap["peers"]["Engine"]["sample_ns"], 500_000_000)
        self.assertEqual(snap["peers"]["Engine"]["sequence"], 42)
        self.assertEqual(
            snap["peers"]["Engine"]["availability"],
            {"engine.throttle": "active", "engine.mode": "active"},
        )

        rc, out, _ = self._run_with_mock(["--json", "snapshot", "Engine", "--settle"])
        self.assertEqual(rc, 0)
        self.assertEqual(self._last_peers_calls, [])
        self.assertEqual(self._last_snapshot_calls, [(("Engine",), True, True)])

        # operation text & json & negative seq error.
        rc, out, _ = self._run_with_mock(["operation", "7"])
        self.assertEqual(rc, 0)
        self.assertIn("seq 7 Engine: applied", out)

        rc, out, _ = self._run_with_mock(["operation", "7", "--json"])
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out)["seq"], 7)

        rc, _, err = self._run_with_mock(["operation", "-1"])
        self.assertEqual(rc, 2)
        self.assertIn("positive", err)
        rc0, _, err0 = self._run_with_mock(["operation", "0"])
        self.assertEqual(rc0, 2)
        self.assertIn("positive", err0)

        # JSON output for all remaining control commands (both --json before and after).
        for argv in (
            ["peers", "--json"],
            ["--json", "peers"],
            ["time", "--json"],
            ["pause", "--json"],
            ["resume", "--json"],
            ["step", "10", "--json"],
            ["run-until", "600", "--json"],
            ["speed", "max", "--json"],
            ["forget", "Engine", "--json"],
            ["stop", "--json"],
        ):
            with self.subTest(argv=argv):
                rc, out, err = self._run_with_mock(argv)
                self.assertEqual(rc, 0, err)
                json.loads(out)

        # watch --json produces NDJSON lines.
        rc, out, err = self._run_with_mock(["watch", "--json", "--count", "5"])
        self.assertEqual(rc, 0, err)
        lines = [json.loads(ln) for ln in out.strip().splitlines()]
        self.assertEqual([x["kind"] for x in lines], ["peer", "values", "event", "operation", "peer_removed"])

    def test_snapshot_var_filter_text_json_and_errors(self) -> None:
        # Single-peer --var filtering (text & JSON, including enum text filtering).
        rc, out, err = self._run_with_mock(["snapshot", "Engine", "--no-builtin", "--var", "engine.throttle"])
        self.assertEqual(rc, 0, err)
        self.assertIn("engine.throttle=50", out)
        self.assertNotIn("engine.mode", out)
        self.assertNotIn("ecu.connected", out)

        rc, out, err = self._run_with_mock(["snapshot", "Engine", "--no-builtin", "--var", "engine.throttle", "--json"])
        self.assertEqual(rc, 0, err)
        data = json.loads(out)
        self.assertEqual(data["values"]["Engine"]["values"], {"engine.throttle": 50.0})
        self.assertEqual(data["values"]["Engine"]["text"], {})

        # Repeatable --var across multiple peers (including one peer with no matching vars).
        rc, out, err = self._run_with_mock(
            ["snapshot", "Engine", "Dashboard", "--no-builtin", "--var", "engine.throttle", "--json"],
            include_dashboard=True,
        )
        self.assertEqual(rc, 0, err)
        data = json.loads(out)
        self.assertEqual(data["values"]["Engine"]["values"], {"engine.throttle": 50.0})
        self.assertEqual(data["values"]["Engine"]["text"], {})
        self.assertEqual(data["values"]["Dashboard"]["values"], {})
        self.assertEqual(data["values"]["Dashboard"]["text"], {})

        rc, out, err = self._run_with_mock(
            [
                "snapshot",
                "Engine",
                "Dashboard",
                "--no-builtin",
                "--var",
                "engine.mode",
                "--var",
                "dash.lamp",
                "--json",
            ],
            include_dashboard=True,
        )
        self.assertEqual(rc, 0, err)
        data = json.loads(out)
        self.assertEqual(data["values"]["Engine"]["values"], {"engine.mode": 1})
        self.assertEqual(data["values"]["Engine"]["text"], {"engine.mode": "run"})
        self.assertEqual(data["values"]["Dashboard"]["values"], {"dash.lamp": 1})
        self.assertEqual(data["values"]["Dashboard"]["text"], {"dash.lamp": "warn"})

        # Peer-qualified <peer>.<var> disambiguates shared variable names across peers.
        rc, out, err = self._run_with_mock(
            ["snapshot", "Engine", "Dashboard", "--var", "Engine.ecu.connected", "--json"],
            include_dashboard=True,
        )
        self.assertEqual(rc, 0, err)
        data = json.loads(out)
        self.assertEqual(data["values"]["Engine"]["values"], {"ecu.connected": True})
        self.assertEqual(data["values"]["Dashboard"]["values"], {})

        # Built-in variable combined with --no-builtin is valid in schema and filtered out cleanly (matches show).
        rc, out, err = self._run_with_mock(
            ["snapshot", "Engine", "--no-builtin", "--var", "ecu.connected", "--json"]
        )
        self.assertEqual(rc, 0, err)
        data = json.loads(out)
        self.assertEqual(data["values"]["Engine"]["values"], {})

        # Pre-start empty snapshot still validates against peer schemas.
        rc, out, err = self._run_with_mock(
            ["snapshot", "Engine", "--var", "engine.throttle", "--json"],
            empty_snapshot=True,
        )
        self.assertEqual(rc, 0, err)
        self.assertEqual(json.loads(out)["values"], {})

        # Unknown variables and mismatched peer prefixes fail with exit code 2.
        for argv in (
            ["snapshot", "Engine", "--var", "no.such.var"],
            ["snapshot", "Engine", "Dashboard", "--var", "no.such.var", "--json"],
            ["snapshot", "--var", "no.such.var"],
            ["snapshot", "Engine", "Dashboard", "--var", "Engine.dash.display_rpm"],
        ):
            with self.subTest(argv=argv):
                rc, _, err = self._run_with_mock(argv, include_dashboard=True)
                self.assertEqual(rc, 2)
                self.assertIn("unknown variable", err)

    def test_inline_timeline_can_regressions_b4_b5_od1_od2(self) -> None:
        doc = {
            "vehicle_sil_timeline": 2,
            "vehicle_sil": "0.1.0",
            "file": "sim.yaml",
            "variant": None,
            "params": [],
            "time_step_ms": 5,
            "scenario": None,
            "recorded_to_ms": 100,
            "variables": [],
            "steps": [],
            "series": [],
            "lines": [],
            "findings": [],
            "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
            "can_frames": [
                {"at_ms": 0.0, "network": "CAN_A", "id": 0x100, "extended": False, "rtr": False, "dlc": 1, "data": "AA"},
                {"at_ms": 40.0, "network": "CAN_A", "id": 0x200, "extended": False, "rtr": False, "dlc": 1, "data": "BB"},
                {"at_ms": 80.0, "network": "CAN_A", "id": 0x300, "extended": False, "rtr": False, "dlc": 1, "data": "CC"},
                {"at_ms": 100.0, "network": "CAN_A", "id": 0x0CF00400, "extended": True, "rtr": False, "dlc": 8, "data": "00" * 8},
            ],
        }
        tl = Timeline.from_dict(doc)
        # B4: multi-value can_ids filter in Timeline.can_buckets
        bk_multi = tl.can_buckets(can_ids=[0x100, 0x200], bucket_count=5)
        self.assertEqual(sum(b["count"] for b in bk_multi["buckets"]), 2)
        # B5: half-open bucket bounds and single-sided out-of-range empty buckets
        self.assertEqual(
            [(b["from_ns"], b["to_ns"]) for b in bk_multi["buckets"][:2]],
            [(0, 20_000_000), (20_000_000, 40_000_000)],
        )
        bk_empty = tl.can_buckets(from_ms=500.0, bucket_count=5)
        self.assertEqual(bk_empty["buckets"], [])
        self.assertTrue(bk_empty["complete"])
        # OD1 & OD2: inline can_frames includes retention, networks, per-item at_ns, and cursor_seq=None when not has_more or limit==0
        q_all = tl.can_frames(limit=10)
        self.assertEqual(q_all["networks"], ["CAN_A"])
        self.assertEqual(q_all["retention"]["total_frames"], 4)
        self.assertEqual([it["at_ns"] for it in q_all["items"]], [0, 40_000_000, 80_000_000, 100_000_000])
        self.assertFalse(q_all["has_more"])
        self.assertIsNone(q_all["cursor_seq"])
        q_zero = tl.can_frames(limit=0)
        self.assertTrue(q_zero["has_more"])
        self.assertIsNone(q_zero["cursor_seq"])

        # Inline all-evicted timeline (limits.can_dropped > 0, can_frames == []) matches CanLogReader requested_evicted.
        for drop_entry in ({"network": "CAN_A", "dropped": 143}, {"dropped": 143}):
            ev_tl = Timeline.from_dict(
                _minimal_timeline(can_frames=[], limits={"dropped": [], "can_dropped": [drop_entry]})
            )
            self.assertEqual(ev_tl.can_summary()["retention"]["dropped_frames"], 143)
            self.assertTrue(ev_tl.can_frames(after_seq=0)["requested_evicted"])
            self.assertTrue(ev_tl.can_frames(after_seq=142)["requested_evicted"])
            self.assertTrue(ev_tl.can_frames(before_seq=50, direction="backward")["requested_evicted"])
            self.assertTrue(ev_tl.can_frames(from_ms=0.0)["requested_evicted"])
            self.assertFalse(ev_tl.can_frames()["requested_evicted"])
            self.assertFalse(ev_tl.can_frames(after_seq=143)["requested_evicted"])
            self.assertFalse(ev_tl.can_frames(after_seq=(1 << 64) - 1)["requested_evicted"])
            self.assertFalse(ev_tl.can_frames(before_seq=1, direction="backward")["requested_evicted"])
            self.assertFalse(ev_tl.can_frames(after_seq=50, before_seq=10)["requested_evicted"])
            self.assertFalse(ev_tl.can_frames(da=0x10, da_kind="none", from_ms=0.0)["requested_evicted"])
            self.assertEqual(ev_tl.can_buckets(bucket_count=5)["buckets"], [])

    def test_self_raw_eliminated_and_to_dict_isolation(self) -> None:
        valid_fault = {
            "index": 0,
            "placement": "participant",
            "network": "CAN0",
            "participant": "Engine",
            "direction": "tx",
            "requested_start_ms": 10,
            "requested_end_ms": 50,
            "effective_start_ms": 10,
            "effective_end_ms": 50,
                    "end_reason": "expired",
                    "drop_counts": {"tx_canceled": 2, "rx_suppressed": 0},
                    "matched_controllers": 1,
                }
        src = _minimal_timeline(
            recorded_to_ms=200,
            variables=[{"name": "Engine.rpm", "type": "f64", "recorded": True, "written": False, "watched": False}],
            series=[{"variable": "Engine.rpm", "source": "sampled", "points": [[0, 800], [100, 1200]], "last_ms": 200}],
            can_frames=[{"at_ms": 10.0, "network": "CAN0", "id": 0x100, "extended": False, "dlc": 2, "data": "AABB"}],
            faults=[valid_fault],
            custom_extension={"vendor": "test", "flags": [1, 2]},
        )
        tl = Timeline.from_dict(src)
        self.assertFalse(hasattr(tl, "_raw"))
        # Mutating caller's dict after from_dict does not affect Timeline.
        src["custom_extension"]["flags"].append(99)
        src["faults"][0]["placement"] = "mutated"
        reconstructed = tl.to_dict()
        self.assertEqual(reconstructed["custom_extension"], {"vendor": "test", "flags": [1, 2]})
        self.assertEqual(reconstructed["faults"][0]["placement"], "participant")
        # Mutating returned to_dict() does not mutate Timeline.
        reconstructed["custom_extension"]["flags"].append(42)
        self.assertEqual(tl.to_dict()["custom_extension"], {"vendor": "test", "flags": [1, 2]})
        # Round-trip equality.
        tl2 = Timeline.from_dict(tl.to_dict())
        self.assertTrue(tl.diff(tl2)["identical"])

    def test_sampled_last_ms_horizon_and_diff_right_limit(self) -> None:
        # Both timelines span recorded_to_ms=200 so common_end_ms=200, while a's sampled series stops at last_ms=100.
        a = Timeline.from_dict(
            _minimal_timeline(
                recorded_to_ms=200,
                variables=[{"name": "V.x", "type": "f64", "recorded": True, "written": False, "watched": False}],
                series=[{"variable": "V.x", "source": "sampled", "points": [[0, 10], [50, 20]], "last_ms": 100}],
            )
        )
        b = Timeline.from_dict(
            _minimal_timeline(
                recorded_to_ms=200,
                variables=[{"name": "V.x", "type": "f64", "recorded": True, "written": False, "watched": False}],
                series=[{"variable": "V.x", "source": "sampled", "points": [[0, 10], [50, 20]], "last_ms": 200}],
            )
        )
        # Value is defined at last_ms == 100.0 and None strictly past 100.0.
        self.assertEqual(a.value_at("V.x", 100.0), 20)
        self.assertIsNone(a.value_at("V.x", 100.0001))
        self.assertEqual(b.value_at("V.x", 150.0), 20)

        d = a.diff(b)
        self.assertFalse(d["identical"])
        self.assertEqual(len(d["variables"]["items"]), 1)
        div = d["variables"]["items"][0]
        t_first = div["first_divergence_ms"]
        # Must report right-limit > 100.0 where a.value_at == None and b.value_at == 20 (NOT t == 100.0!).
        self.assertGreater(t_first, 100.0)
        self.assertIsNone(div["before_at_first"])
        self.assertEqual(div["after_at_first"], 20)
        self.assertEqual(a.value_at("V.x", t_first), div["before_at_first"])
        self.assertEqual(b.value_at("V.x", t_first), div["after_at_first"])

    def test_tristate_applied_in_window_include_not_applied(self) -> None:
        # 1. Existing applied_unknown fixture has applied=None on the failed write.
        au = Timeline.load(_GUI_FIXTURES_DIR / "applied_unknown.timeline.json")
        w_au = au.window(from_ms=0.0, to_ms=100.0, variables=["Body.mode"], include_not_applied=True)
        wr_au = next(s for s in w_au["series"] if s["source"] == "written")
        self.assertTrue(len(wr_au["points"]) >= 1)
        self.assertIsNone(wr_au["points"][0]["applied"])

        # 2. Mixed True / False / None in a single written series.
        mixed = Timeline.from_dict(
            _minimal_timeline(
                recorded_to_ms=100,
                variables=[{"name": "Body.mode", "type": "i32", "recorded": True, "written": True, "watched": False}],
                steps=[
                    {"index": 0, "at_ms": 10, "action": "write", "status": "passed"},
                    {
                        "index": 1,
                        "at_ms": 20,
                        "action": "write",
                        "status": "failed",
                        "failed": {
                            "writes": [
                                {"variable": "Body.mode", "point": 1, "applied": False},
                                {"variable": "Body.mode", "point": 2, "applied": None},
                            ]
                        },
                    },
                ],
                series=[
                    {
                        "variable": "Body.mode",
                        "source": "written",
                        "points": [[10, 1], [20, 2], [30, 3]],
                        "not_applied_from": 1,
                    }
                ],
            )
        )
        w = mixed.window(from_ms=0.0, to_ms=50.0, variables=["Body.mode"], include_not_applied=True)
        pts = next(s for s in w["series"] if s["source"] == "written")["points"]
        self.assertEqual([p["applied"] for p in pts], [True, False, None])

    def test_faults_strict_schema_validation_summary_window_diff_and_cli(self) -> None:
        valid_fault = {
            "index": 0,
            "placement": "participant",
            "network": "CAN0",
            "participant": "Engine",
            "controller": "CAN0",
            "direction": "tx",
            "requested_start_ms": 10,
            "requested_end_ms": 50,
            "effective_start_ms": 10,
            "effective_end_ms": 50,
            "end_reason": "expired",
            "drop_counts": {"tx_canceled": 3, "rx_suppressed": 1},
            "matched_controllers": 1,
        }
        tl_a = Timeline.from_dict(_minimal_timeline(recorded_to_ms=100, faults=[valid_fault]))
        self.assertEqual(len(tl_a.faults), 1)
        self.assertEqual(tl_a.faults[0]["index"], 0)
        self.assertEqual(tl_a.faults[0]["drop_counts"]["tx_canceled"], 3)

        # summary / window / diff parity
        s_a = tl_a.summary()
        self.assertEqual(s_a["faults"]["total"], 1)
        self.assertEqual(s_a["faults"]["tx_canceled"], 3)
        self.assertEqual(s_a["faults"]["rx_suppressed"], 1)
        self.assertEqual(len(tl_a.window(from_ms=0.0, to_ms=60.0)["faults"]["items"]), 1)
        self.assertEqual(len(tl_a.window(from_ms=60.0, to_ms=100.0)["faults"]["items"]), 0)

        tl_b = Timeline.from_dict(_minimal_timeline(recorded_to_ms=100, faults=[]))
        d = tl_a.diff(tl_b)
        self.assertFalse(d["identical"])
        self.assertEqual(len(d["faults"]["only_before"]), 1)
        self.assertEqual(d["faults"]["only_after"], [])

        # Strict schema validation rejects malformed fault entries.
        bad_faults: list[Any] = [
            "not-a-dict",
            {k: v for k, v in valid_fault.items() if k != "index"},
            {k: v for k, v in valid_fault.items() if k != "drop_counts"},
            {**valid_fault, "direction": "sideways"},
            {**valid_fault, "requested_start_ms": 10.5},  # must be int, not float
            {**valid_fault, "requested_start_ms": True},  # bool is not int
            {**valid_fault, "requested_start_ms": -1},  # negative
            {**valid_fault, "requested_end_ms": 5},  # < requested_start_ms
            {**valid_fault, "effective_start_ms": "10"},
            {**valid_fault, "effective_end_ms": 5},  # < effective_start_ms
            {**valid_fault, "drop_counts": {"tx_canceled": 1}},  # missing rx_suppressed
            {**valid_fault, "drop_counts": {"tx_canceled": -1, "rx_suppressed": 0}},
            {**valid_fault, "matched_controllers": [123]},
        ]
        for bad in bad_faults:
            with self.subTest(bad=bad):
                with self.assertRaises(TimelineError):
                    Timeline.from_dict(_minimal_timeline(faults=[bad]))
        with self.assertRaises(TimelineError):
            Timeline.from_dict(_minimal_timeline(faults="not-a-list"))  # type: ignore[arg-type]

        # CLI subprocess under python -S prints faults in summary/window/diff.
        with tempfile.TemporaryDirectory() as tmp:
            pa = pathlib.Path(tmp) / "fa.timeline.json"
            pb = pathlib.Path(tmp) / "fb.timeline.json"
            pa.write_text(json.dumps(tl_a.to_dict()), encoding="utf-8")
            pb.write_text(json.dumps(tl_b.to_dict()), encoding="utf-8")
            env = dict(os.environ)
            env["PYTHONPATH"] = str(_PYTHON_DIR)
            res_sum = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "summary", str(pa)],
                env=env, capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(res_sum.returncode, 0, res_sum.stderr)
            self.assertIn("faults", res_sum.stdout.lower())

            res_diff = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(pa), str(pb)],
                env=env, capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(res_diff.returncode, 0, res_diff.stderr)
            self.assertIn("fault", res_diff.stdout.lower())

    def test_inline_can_latest_and_handover_completeness(self) -> None:
        # Inline Timeline.can_latest() returns deep-copied nested j1939 dicts and tracks prev_dlc.
        tl_inline = Timeline.from_dict(
            _minimal_timeline(
                can_frames=[
                    {
                        "at_ms": 10.0,
                        "network": "J1939_CAN",
                        "id": 0x0CF00400,
                        "extended": True,
                        "dlc": 8,
                        "data": "0102030405060708",
                    },
                    {
                        "at_ms": 12.0,
                        "network": "J1939_CAN",
                        "id": 0x321,
                        "extended": False,
                        "rtr": True,
                        "dlc": 3,
                        "data": "",
                    },
                    {
                        "at_ms": 15.0,
                        "network": "J1939_CAN",
                        "id": 0x321,
                        "extended": False,
                        "rtr": True,
                        "dlc": 7,
                        "data": "",
                    },
                ]
            )
        )
        first_lat = tl_inline.can_latest()
        self.assertIsNone(first_lat["entries"][0]["prev_dlc"])
        self.assertEqual(first_lat["entries"][1]["prev_data"], "")
        self.assertEqual(first_lat["entries"][1]["prev_dlc"], 3)
        self.assertEqual(first_lat["entries"][1]["latest"]["dlc"], 7)
        first_lat["entries"][0]["latest"]["j1939"]["pgn"] = 0
        second_lat = tl_inline.can_latest()
        self.assertEqual(second_lat["entries"][0]["latest"]["j1939"]["pgn"], 0xF004)

        # B3: Handover inline timeline (limits.can_dropped == [], can_log.retained_frames > len(can_frames))
        # must report summary()["can"]["complete"] is True and self-diff identical is True.
        ho_doc = _minimal_timeline(
            recorded_to_ms=50,
            can_frames=[
                {"at_ms": 10.0, "network": "CAN0", "id": 0x100, "extended": False, "dlc": 1, "data": "01"},
                {"at_ms": 40.0, "network": "CAN0", "id": 0x100, "extended": False, "dlc": 1, "data": "02"},
            ],
            limits={"points_per_series": 100000, "points_total": 1000000, "dropped": [], "can_dropped": []},
            can_log={
                "format": 1, "max_bytes": 67108864, "total_frames": 50, "retained_frames": 50,
                "dropped_frames": 0, "untimed_dropped": 0, "oldest_seq": 1, "latest_seq": 50,
                "oldest_ms": 10.0, "latest_ms": 40.0,
            },
        )
        ho_tl = Timeline.from_dict(ho_doc)
        self.assertTrue(ho_tl.summary()["can"]["complete"])
        ho_diff = ho_tl.diff(Timeline.from_dict(ho_doc))
        self.assertTrue(ho_diff["identical"])
        self.assertFalse(ho_diff["can"]["requested_evicted_before"])

        # Synthetic inline timeline omitting limits.can_dropped still detects retained_frames > len(can_frames).
        synth_doc = _minimal_timeline(
            recorded_to_ms=50,
            can_frames=[{"at_ms": 10.0, "network": "CAN0", "id": 0x100, "extended": False, "dlc": 1, "data": "01"}],
            limits={"points_per_series": 100000, "points_total": 1000000, "dropped": []},
            can_log={
                "format": 1, "max_bytes": 67108864, "total_frames": 50, "retained_frames": 50,
                "dropped_frames": 0, "untimed_dropped": 0, "oldest_seq": 1, "latest_seq": 50,
                "oldest_ms": 10.0, "latest_ms": 40.0,
            },
        )
        synth_tl = Timeline.from_dict(synth_doc)
        self.assertFalse(synth_tl.summary()["can"]["complete"])
        self.assertFalse(synth_tl.diff(Timeline.from_dict(synth_doc))["identical"])

    def test_can_log_ownership_contract_inline_and_validation(self) -> None:
        cli_env = dict(os.environ, PYTHONPATH=str(_PYTHON_DIR))

        def run_cli_s(*args: str) -> subprocess.CompletedProcess[str]:
            return subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", *args],
                env=cli_env,
                capture_output=True,
                text=True,
                timeout=30,
            )

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            tl_path = tmp_dir / "run.timeline.json"
            canlog_path = tmp_dir / "run.timeline.canlog"
            # Pre-existing sibling file that unrecorded/inline timelines must never open or attach.
            canlog_path.write_bytes(b"PREEXISTING_UNOWNED_CANLOG")

            # 1. Unrecorded timeline (no "can_log", no "can_frames") beside a pre-existing .canlog:
            #    must NOT attach the sidecar and must return 0 CAN frames via SDK and python -S CLI.
            unrec_doc = _minimal_timeline(recorded_to_ms=100)
            unrec_doc.pop("can_frames", None)
            tl_path.write_text(json.dumps(unrec_doc), encoding="utf-8")
            with Timeline.load(tl_path) as tl_un:
                self.assertIsNone(tl_un.can_log)
                self.assertIsNone(tl_un.can_log_path)
                self.assertEqual(tl_un.can_frames()["items"], [])
                self.assertEqual(tl_un.can_latest()["entries"], [])
                self.assertEqual(tl_un.can_summary()["retention"]["total_frames"], 0)
                self.assertEqual(tl_un.window(from_ms=0.0, to_ms=100.0, include_can=True)["can_frames"]["items"], [])
                self.assertEqual(tl_un.summary()["can"]["total"], 0)
            for cli_args, check_fn in (
                (("timeline", "summary", str(tl_path), "--json"), lambda d: d["can"]["total"] == 0),
                (("timeline", "window", str(tl_path), "--from-ms", "0", "--to-ms", "100", "--can", "--json"), lambda d: d["can_frames"]["items"] == []),
                (("timeline", "can", str(tl_path), "--json"), lambda d: d["items"] == [] and d["total"] == 0),
                (("timeline", "can", str(tl_path), "--summary", "--json"), lambda d: d["retention"]["total_frames"] == 0),
            ):
                proc = run_cli_s(*cli_args)
                self.assertEqual(proc.returncode, 0, f"{cli_args}: {proc.stderr}")
                self.assertTrue(check_fn(json.loads(proc.stdout)), f"{cli_args}: {proc.stdout}")

            # 2. Legacy inline can_frames (no "can_log") beside a pre-existing .canlog: reads inline only.
            inline_doc = _minimal_timeline(
                recorded_to_ms=100,
                can_frames=[{"at_ms": 5.0, "network": "CAN0", "id": 0x101, "extended": False, "dlc": 1, "data": "AA"}],
            )
            tl_path.write_text(json.dumps(inline_doc), encoding="utf-8")
            with Timeline.load(tl_path) as tl_in:
                self.assertIsNone(tl_in.can_log_path)
                self.assertEqual([f["id"] for f in tl_in.can_frames()["items"]], [0x101])

            # 3. Timeline.from_dict() with can_log stays in-memory (can_log_path is None), and validates bytes/sha256.
            raw_sha = "a" * 64
            good_contract = {
                "format": 1,
                "max_bytes": 67108864,
                "total_frames": 2,
                "retained_frames": 2,
                "dropped_frames": 0,
                "untimed_dropped": 0,
                "oldest_seq": 1,
                "latest_seq": 2,
                "oldest_ms": 10.0,
                "latest_ms": 20.0,
                "bytes": 512,
                "sha256": raw_sha,
            }
            in_mem = Timeline.from_dict(_minimal_timeline(recorded_to_ms=100, can_log=good_contract))
            self.assertIsNone(in_mem.can_log_path)
            self.assertEqual(in_mem.can_log["sha256"], raw_sha)  # type: ignore[index]

            for bad_cl in (
                {},
                {k: v for k, v in good_contract.items() if k != "format"},
                {k: v for k, v in good_contract.items() if k != "oldest_ms"},
                dict(good_contract, bytes=-1),
                dict(good_contract, bytes=True),
                dict(good_contract, bytes="100"),
                dict(good_contract, bytes=None),
                dict(good_contract, sha256="not-hex"),
                dict(good_contract, sha256=raw_sha.upper()),
                dict(good_contract, sha256="a" * 63),
                dict(good_contract, sha256=None),
                dict(good_contract, oldest_ms="corrupt-not-float"),
                dict(good_contract, latest_ms=True),
                dict(good_contract, total_frames=False),
            ):
                with self.assertRaises(TimelineError, msg=f"expected TimelineError for {bad_cl!r}"):
                    Timeline.from_dict(_minimal_timeline(recorded_to_ms=100, can_log=bad_cl))

            # 4. Without vehicle_sil_can_log_c (clean Python-only checkout), Timeline.load() on a timeline
            #    declaring can_log stays lazy and binary CAN queries raise an actionable TimelineError
            #    (never mislabeling a missing native library as "incomplete or corrupted CAN log sidecar").
            #    Corrupted / missing sidecar verification against a built native library lives in
            #    tests/can_log/test_timeline_canlog_unit.py.
            from unittest import mock

            tl_path.write_text(
                json.dumps(_minimal_timeline(recorded_to_ms=100, can_log=good_contract)),
                encoding="utf-8",
            )
            missing_lib = str(tmp_dir / "nonexistent_vehicle_sil_can_log_c.so")
            with mock.patch.dict(os.environ, {"VEHICLE_SIL_CAN_LOG_LIB": missing_lib}):
                with Timeline.load(tl_path) as tl_no_native:
                    self.assertEqual(tl_no_native.can_log_path, canlog_path)
                    with self.assertRaises(TimelineError) as cm_no_lib:
                        tl_no_native.can_frames()
                    msg = str(cm_no_lib.exception)
                    self.assertIn("vehicle_sil_can_log_c", msg)
                    self.assertIn("cmake -S libs/can_log -B build/can-log-c", msg)
                    self.assertNotIn("incomplete or corrupted CAN log sidecar", msg)


class TimelineDocstringsAndAnnotationsTest(unittest.TestCase):
    """Ensure every public class, function, method, and property in timeline.py has docstrings & annotations."""

    def test_public_symbols_have_docstrings_and_annotations(self) -> None:
        from vehicle_sil_control import __main__ as cli_mod, timeline

        for fn in (timeline.decode_j1939_id, timeline.diff_timelines, timeline.is_wall_clock_variable, cli_mod.main):
            self.assertTrue(fn.__doc__, f"{fn.__name__} missing docstring")
            sig = inspect.signature(fn)
            self.assertIsNot(sig.return_annotation, inspect.Signature.empty, f"{fn.__name__} missing return annotation")

        for cls in (Timeline, TimelineError):
            self.assertTrue(cls.__doc__, f"{cls.__name__} missing class docstring")
            for name, member in vars(cls).items():
                if name.startswith("_"):
                    continue
                if isinstance(member, property):
                    self.assertTrue(member.fget and member.fget.__doc__, f"{cls.__name__}.{name} missing docstring")
                elif isinstance(member, (classmethod, staticmethod)):
                    func = member.__func__
                    self.assertTrue(func.__doc__, f"{cls.__name__}.{name} missing docstring")
                    sig = inspect.signature(func)
                    self.assertIsNot(sig.return_annotation, inspect.Signature.empty, f"{cls.__name__}.{name} missing return annotation")
                elif callable(member):
                    self.assertTrue(member.__doc__, f"{cls.__name__}.{name} missing docstring")
                    sig = inspect.signature(member)
                    self.assertIsNot(sig.return_annotation, inspect.Signature.empty, f"{cls.__name__}.{name} missing return annotation")

    def test_is_wall_clock_variable_requires_participant_prefix(self) -> None:
        from vehicle_sil_control import timeline

        self.assertEqual(timeline.WALL_CLOCK_VARIABLES, frozenset({"peer.speed", "peer.app_time_max_us"}))
        # Valid participant prefixes (matched identically in gui/timeline/tests/diff.test.mjs):
        # ASCII, internal ASCII space, internal NBSP, Japanese, astral scalar, non-trimmed spaces,
        # and non-empty names containing shared whitespace code points.
        for valid_wall in (
            "Engine.peer.speed",
            "Dashboard.peer.app_time_max_us",
            "Engine ECU.peer.speed",
            "Engine ECU.peer.app_time_max_us",
            "Engine\u00a0ECU.peer.speed",
            "エンジン ECU.peer.speed",
            "エンジン.peer.app_time_max_us",
            "Engine\U0001f697.peer.speed",
            " Engine .peer.speed",
            " SimulationController.peer.speed",
            "\ufeffEngine.peer.speed",
            "A\u0085B.peer.speed",
            "A\u3000B.peer.app_time_max_us",
        ):
            self.assertTrue(timeline.is_wall_clock_variable(valid_wall), repr(valid_wall))

        # Invalid prefixes, reserved names, control/surrogate characters, multi-dot prefixes,
        # and deterministic/lookalike suffixes must all return False.
        for non_wall in (
            "",
            "peer.speed",
            "peer.app_time_max_us",
            ".peer.speed",
            ".peer.app_time_max_us",
            " .peer.speed",
            "   .peer.speed",
            "\u0085.peer.speed",
            "\ufeff.peer.speed",
            "\u3000.peer.speed",
            "\u2000\u200a.peer.speed",
            "\u00a0\u1680\u2028\u2029\u202f\u205f.peer.speed",
            "\x00.peer.speed",
            "Engine\x00.peer.speed",
            "Engine\x1b.peer.speed",
            "Engine\n.peer.speed",
            "Engine\tECU.peer.speed",
            "Engine\r.peer.speed",
            "Engine\x1f.peer.speed",
            "\x7f.peer.speed",
            "Engine\x7f.peer.speed",
            "\ud800.peer.speed",
            "Engine\ud800.peer.speed",
            "Engine\udfff.peer.speed",
            "Engine\udc00\ud800.peer.speed",
            "-Engine.peer.speed",
            "-.peer.speed",
            "SimulationController.peer.speed",
            "SimulationController.peer.app_time_max_us",
            "A.B.peer.speed",
            "Engine ECU.sub.peer.speed",
            "Engine.my_peer.speed",
            "Engine.peer.speed2",
            "Engine.peer.speed_extra",
            "Engine.peer.steps",
            "Engine.ecu.connected",
            "Engine.j1939.pgn",
            "Engine.j1939.CAN1.frames_sent",
            "Engine.can.CAN1.frames_sent",
            "Engine.lin.LIN1.frames_sent",
            "Engine.eth.ETH1.frames_sent",
            "Engine.engine.speed",
        ):
            self.assertFalse(timeline.is_wall_clock_variable(non_wall), repr(non_wall))

        for bad_type in (None, 123, ["Engine.peer.speed"], {"name": "Engine.peer.speed"}):
            with self.assertRaises(TypeError):
                timeline.is_wall_clock_variable(bad_type)  # type: ignore[arg-type]

    def test_diff_timelines_r04_spaced_participant_wall_clock_exclusion_and_cli_exit(self) -> None:
        def _make_record(speed: float, app_time_max_us: float, *, steps: int = 10, pressure: float = 160.0) -> dict[str, Any]:
            return _minimal_timeline(
                vehicle_sil_timeline=3,
                recorded_to_ms=100,
                scenario=None,
                variables=[
                    {"name": "Engine ECU.pressure", "type": "real", "recorded": True, "written": False, "watched": False},
                    {"name": "Engine ECU.peer.steps", "type": "integer", "recorded": True, "written": False, "watched": False},
                    {"name": "Engine ECU.peer.speed", "type": "real", "recorded": True, "written": False, "watched": False},
                    {
                        "name": "Engine ECU.peer.app_time_max_us",
                        "type": "real",
                        "recorded": True,
                        "written": False,
                        "watched": False,
                    },
                ],
                series=[
                    {
                        "variable": "Engine ECU.pressure",
                        "source": "sampled",
                        "encoding": "changes",
                        "points": [[0, pressure], [100, pressure]],
                    },
                    {
                        "variable": "Engine ECU.peer.steps",
                        "source": "sampled",
                        "encoding": "changes",
                        "points": [[0, 1], [100, steps]],
                    },
                    {
                        "variable": "Engine ECU.peer.speed",
                        "source": "sampled",
                        "encoding": "changes",
                        "points": [[0, 1.0], [100, speed]],
                    },
                    {
                        "variable": "Engine ECU.peer.app_time_max_us",
                        "source": "sampled",
                        "encoding": "changes",
                        "points": [[0, 10.0], [100, app_time_max_us]],
                    },
                ],
            )

        doc_a = _make_record(1.5, 20.0)
        doc_b_wall = _make_record(8.5, 95.0)
        doc_b_steps = _make_record(8.5, 95.0, steps=11)

        # Verify deterministic comparison targets remain present and populated (non-vacuous comparison)
        # and valid empty window intervals retain zero-order hold behavior.
        tl_a = Timeline.from_dict(doc_a)
        tl_b_wall = Timeline.from_dict(doc_b_wall)
        for tl in (tl_a, tl_b_wall):
            var_names = [item["name"] for item in tl.summary()["variables"]["items"]]
            self.assertIn("Engine ECU.pressure", var_names)
            self.assertIn("Engine ECU.peer.steps", var_names)
            self.assertEqual(tl.value_at("Engine ECU.pressure", 50), 160.0)
            win = tl.window(from_ms=20, to_ms=40, variables="Engine ECU.pressure")
            self.assertEqual(win["series"][0]["points"], [])
            self.assertEqual(win["series"][0]["initial"], {"at_ms": 0.0, "value": 160.0})

        # 1. Wall-clock-only differences on a participant with internal space are excluded by default.
        d_wall = diff_timelines(tl_a, tl_b_wall)
        self.assertTrue(d_wall["identical"], d_wall)
        self.assertEqual(d_wall["variables"]["total"], 0)
        self.assertEqual(d_wall["added_variables"], [])
        self.assertEqual(d_wall["removed_variables"], [])

        # 2. Deterministic peer.steps divergence on the same spaced participant is still reported alone.
        d_steps = diff_timelines(tl_a, doc_b_steps)
        self.assertFalse(d_steps["identical"])
        self.assertEqual(d_steps["variables"]["total"], 1)
        self.assertEqual(d_steps["variables"]["items"][0]["variable"], "Engine ECU.peer.steps")

        # 3. Disabling default exclusion reports both wall-clock metrics.
        d_no_excl = diff_timelines(tl_a, tl_b_wall, exclude_wall_clock=False)
        self.assertFalse(d_no_excl["identical"])
        self.assertEqual(d_no_excl["variables"]["total"], 2)
        self.assertEqual(
            sorted(item["variable"] for item in d_no_excl["variables"]["items"]),
            ["Engine ECU.peer.app_time_max_us", "Engine ECU.peer.speed"],
        )

        # 4. Product CLI `timeline diff` preserves exit code 0 for both identical and diverged pairs.
        env = dict(os.environ)
        env["PYTHONPATH"] = str(_PYTHON_DIR)
        with tempfile.TemporaryDirectory() as tmp:
            p_a = pathlib.Path(tmp) / "a.timeline.json"
            p_wall = pathlib.Path(tmp) / "wall.timeline.json"
            p_steps = pathlib.Path(tmp) / "steps.timeline.json"
            p_a.write_text(json.dumps(doc_a), encoding="utf-8")
            p_wall.write_text(json.dumps(doc_b_wall), encoding="utf-8")
            p_steps.write_text(json.dumps(doc_b_steps), encoding="utf-8")

            r_wall = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(p_a), str(p_wall), "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(r_wall.returncode, 0, r_wall.stderr)
            payload_wall = json.loads(r_wall.stdout)
            self.assertTrue(payload_wall["identical"])
            self.assertEqual(payload_wall["variables"]["total"], 0)

            r_steps = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "diff", str(p_a), str(p_steps), "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(r_steps.returncode, 0, r_steps.stderr)
            payload_steps = json.loads(r_steps.stdout)
            self.assertFalse(payload_steps["identical"])
            self.assertEqual(payload_steps["variables"]["total"], 1)

    def test_v2_v3_dual_reader_normalization_network_kind_and_mixed_diff(self) -> None:
        v2_raw: dict[str, Any] = _minimal_timeline(
            vehicle_sil_timeline=2,
            recorded_to_ms=200,
            scenario={"file": "s.yaml", "name": "mixed", "status": "failed", "over_at_ms": 100, "end_ms": 200},
            variables=[
                {"name": "Body.level", "type": "integer", "unit": "", "written": False, "watched": True},
                {"name": "Body.peer.speed", "type": "real", "unit": "s/s", "recorded": True, "written": False, "watched": False},
                {"name": "Body.peer.steps", "type": "integer", "unit": "", "recorded": True, "written": False, "watched": False},
                {"name": "Body.ecu.connected", "type": "bool", "unit": "", "recorded": True, "written": False, "watched": False},
            ],
            steps=[
                {
                    "index": 1,
                    "line": 4,
                    "kind": "expect",
                    "text": "expect Body.level eq 21",
                    "status": "failed",
                    "start_ms": 100,
                    "at_ms": 100,
                    "end_ms": 100,
                    "code": "scenario-failed",
                    "message": "not true",
                    "lines": [],
                    "watch": {
                        "mode": "at",
                        "from_ms": 100,
                        "to_ms": None,
                        "conditions": [
                            {"variable": "Body.level", "compare": [{"op": "eq", "value": 21, "tolerance": None}]}
                        ],
                    },
                    "failed": {
                        "at_ms": 100,
                        "code": "scenario-failed",
                        "conditions": [{"condition": 0, "value": 20, "sample_ms": 100}],
                        "writes": [],
                        "write": None,
                    },
                }
            ],
            series=[
                {"variable": "Body.level", "source": "sampled", "points": [[0, 20], [100, 20]]},
                {"variable": "Body.peer.speed", "source": "sampled", "points": [[0, 1.5], [100, 2.5]]},
                {"variable": "Body.peer.steps", "source": "sampled", "points": [[0, 1], [100, 10]]},
                {"variable": "Body.ecu.connected", "source": "sampled", "points": [[0, True], [100, True]]},
            ],
            faults=[
                {
                    "index": 0,
                    "placement": "can_bus_simulator",
                    "network": "J1939_CAN",
                    "participant": "Body",
                    "direction": "tx",
                    "requested_start_ms": 10,
                    "requested_end_ms": 50,
                    "effective_start_ms": 10.0,
                    "effective_end_ms": 50.0,
                    "end_reason": "scheduled_end",
                    "drop_counts": {"tx_canceled": 2, "rx_suppressed": 0},
                    "matched_controllers": 1,
                },
                {
                    "index": 1,
                    "placement": "ecu_gate",
                    "network": "LIN_BODY",
                    "participant": "Body",
                    "direction": "rx",
                    "requested_start_ms": 60,
                    "requested_end_ms": 90,
                    "effective_start_ms": 60.0,
                    "effective_end_ms": 90.0,
                    "end_reason": "cleared",
                    "drop_counts": {"tx_canceled": 0, "rx_suppressed": 0},
                    "matched_controllers": 1,
                },
            ],
        )
        v2_snapshot = copy.deepcopy(v2_raw)
        tl_v2 = Timeline.from_dict(v2_raw)
        # Non-destructive copy: caller's dict is never mutated.
        self.assertEqual(v2_raw, v2_snapshot)
        self.assertEqual(tl_v2.source_format, 2)
        self.assertEqual(tl_v2.first_failure_ms, 100.0)
        self.assertEqual(tl_v2.faults[0]["network_kind"], "can")
        self.assertIsNone(tl_v2.faults[1]["network_kind"])
        summary_v2 = tl_v2.summary()
        self.assertEqual(summary_v2["failures"][0]["conditions"][0]["actual"], 20)
        self.assertEqual(summary_v2["failures"][0]["conditions"][0]["variable"], "Body.level")

        # Build equivalent v3 timeline with different wall-clock peer.speed and explicit network_kind.
        v3_raw = copy.deepcopy(v2_raw)
        v3_raw["vehicle_sil_timeline"] = 3
        v3_raw["steps"][0]["failure"] = {
            "at_ms": 100,
            "code": "scenario-failed",
            "conditions": [
                {
                    "condition": 0,
                    "variable": "Body.level",
                    "expected": [{"op": "eq", "value": 21, "tolerance": None}],
                    "actual": 20,
                    "sample_ms": 100,
                }
            ],
            "writes": [],
            "write": None,
        }
        del v3_raw["steps"][0]["failed"]
        v3_raw["series"][1]["points"] = [[0, 99.0], [100, 123.4]]  # wall-clock metric differs!
        v3_raw["faults"][0]["network_kind"] = "can"
        v3_raw["faults"][1]["network_kind"] = "lin"
        tl_v3 = Timeline.from_dict(v3_raw)
        self.assertEqual(tl_v3.source_format, 3)
        self.assertEqual(tl_v3.faults[0]["network_kind"], "can")
        self.assertEqual(tl_v3.faults[1]["network_kind"], "lin")

        # Mixed v2-vs-v3 diff: skips wall-clock peer.speed and skips network_kind diff when v2 side is None!
        d_mixed = diff_timelines(tl_v2, tl_v3)
        self.assertTrue(d_mixed["identical"], d_mixed)
        self.assertEqual(d_mixed["faults"]["total"], 0)

        # With exclude_wall_clock=False, peer.speed divergence IS reported.
        d_wall = diff_timelines(tl_v2, tl_v3, exclude_wall_clock=False)
        self.assertFalse(d_wall["identical"])
        self.assertEqual(d_wall["variables"]["items"][0]["variable"], "Body.peer.speed")

        # Deterministic built-in variables (peer.steps, ecu.connected) are NOT excluded.
        v3_steps_diff = copy.deepcopy(v3_raw)
        v3_steps_diff["series"][2]["points"] = [[0, 1], [100, 11]]
        d_steps = diff_timelines(tl_v3, v3_steps_diff)
        self.assertFalse(d_steps["identical"])
        self.assertEqual(d_steps["variables"]["items"][0]["variable"], "Body.peer.steps")

        # v3-vs-v3 network_kind mismatch IS reported (NOT skipped when both sides are known).
        v3_eth = copy.deepcopy(v3_raw)
        v3_eth["faults"][1]["network_kind"] = "ethernet"
        d_kind = diff_timelines(tl_v3, v3_eth)
        self.assertFalse(d_kind["identical"])
        self.assertEqual(d_kind["faults"]["total"], 2)
        self.assertEqual(d_kind["faults"]["only_before"][0]["network_kind"], "lin")
        self.assertEqual(d_kind["faults"]["only_after"][0]["network_kind"], "ethernet")

        # v3 requires network_kind in {"can", "lin", "ethernet"}.
        v3_missing_kind = copy.deepcopy(v3_raw)
        del v3_missing_kind["faults"][1]["network_kind"]
        with self.assertRaises(TimelineError):
            Timeline.from_dict(v3_missing_kind)
        v3_bad_kind = copy.deepcopy(v3_raw)
        v3_bad_kind["faults"][1]["network_kind"] = "flexray"
        with self.assertRaises(TimelineError):
            Timeline.from_dict(v3_bad_kind)

        # Challenger A-Note#2: v3 step with failure=None and stray legacy failed key must NOT fallback to failed.
        v3_anote2 = copy.deepcopy(v3_raw)
        v3_anote2["steps"][0]["failure"] = None
        v3_anote2["steps"][0]["failed"] = {
            "at_ms": 77,
            "code": "stray-legacy",
            "conditions": [{"condition": 0, "value": 999, "sample_ms": 77}],
            "writes": [],
            "write": None,
        }
        v3_anote2["scenario"]["status"] = "failed"
        tl_anote2 = Timeline.from_dict(v3_anote2)
        self.assertEqual(tl_anote2.first_failure_ms, 100.0)  # step.at_ms, NOT stray 77
        self.assertEqual(tl_anote2.summary()["failures"][0]["conditions"], [])

    def test_availability_roundtrip_query_summary_window_and_validation(self) -> None:
        raw = _minimal_timeline(
            scenario={
                "file": "s.yaml",
                "name": "avail_check",
                "status": "failed",
                "over_at_ms": 150.0,
                "end_ms": None,
                "failed_at_ms": 150.0,
            },
            recorded_to_ms=200.0,
            variables=[
                {"name": "AuxEcu.aux.lever_pos", "participant": "AuxEcu", "type": "real", "watched": True},
                {"name": "AuxEcu.aux.valve_cmd", "participant": "AuxEcu", "type": "real", "watched": True},
            ],
            steps=[
                {
                    "index": 1,
                    "kind": "expect",
                    "text": "expect AuxEcu.aux.lever_pos availability active",
                    "status": "failed",
                    "start_ms": 50.0,
                    "at_ms": 50.0,
                    "end_ms": 50.0,
                    "code": "scenario-failed",
                    "watch": {
                        "mode": "at",
                        "from_ms": 50.0,
                        "to_ms": None,
                        "conditions": [
                            {"variable": "AuxEcu.aux.lever_pos", "compare": [], "availability": "active"}
                        ],
                    },
                    "failure": {
                        "at_ms": 50.0,
                        "code": "scenario-failed",
                        "conditions": [
                            {
                                "condition": 0,
                                "variable": "AuxEcu.aux.lever_pos",
                                "expected": [],
                                "actual": None,
                                "sample_ms": None,
                                "expected_availability": "active",
                                "actual_availability": "inactive",
                                "availability_ms": 40.0,
                                "availability_since_ms": 40.0,
                                "availability_reason": "mismatch",
                            }
                        ],
                        "writes": [],
                        "write": None,
                    },
                },
                {
                    "index": 2,
                    "kind": "wait_until",
                    "text": "wait_until AuxEcu.aux.lever_pos ge 0.5 and availability active",
                    "status": "failed",
                    "start_ms": 100.0,
                    "at_ms": 150.0,
                    "end_ms": 150.0,
                    "code": "scenario-timeout",
                    "watch": {
                        "mode": "until",
                        "from_ms": 100.0,
                        "to_ms": 150.0,
                        "conditions": [
                            {
                                "variable": "AuxEcu.aux.lever_pos",
                                "compare": [{"op": "ge", "value": 0.5, "tolerance": None}],
                                "availability": "active",
                            }
                        ],
                    },
                    "failure": {
                        "at_ms": 150.0,
                        "code": "scenario-timeout",
                        "conditions": [
                            {
                                "condition": 0,
                                "variable": "AuxEcu.aux.lever_pos",
                                "expected": [{"op": "ge", "value": 0.5, "tolerance": None}],
                                "actual": 0.8,
                                "sample_ms": 0.0,
                                "expected_availability": "active",
                                "actual_availability": "active",
                                "availability_ms": 120.0,
                                "availability_since_ms": 120.0,
                                "availability_reason": "no_value_since_availability",
                            }
                        ],
                        "writes": [],
                        "write": None,
                    },
                },
            ],
            series=[
                {
                    "variable": "AuxEcu.aux.lever_pos",
                    "source": "sampled",
                    "encoding": "value-changes",
                    "columns": ["at_ms", "value"],
                    "samples": 1,
                    "first_ms": 0.0,
                    "last_ms": 10.0,
                    "not_applied_from": None,
                    "points": [[0.0, 0.8]],
                    "availability": [
                        {"at_ms": 10.0, "state": "unknown"},
                        {"at_ms": 40.0, "state": "inactive"},
                        {"at_ms": 120.0, "state": "active"},
                        {"at_ms": 180.0, "state": None},
                    ],
                },
                {
                    "variable": "AuxEcu.aux.valve_cmd",
                    "source": "sampled",
                    "encoding": "value-changes",
                    "columns": ["at_ms", "value"],
                    "samples": 1,
                    "first_ms": 0.0,
                    "last_ms": 200.0,
                    "not_applied_from": None,
                    "points": [[0.0, 0.0]],
                },
            ],
            limits={
                "points_per_series": 100000,
                "points_total": 1000000,
                "dropped": [],
                "availability_per_series": 100000,
                "availability_total": 1000000,
                "availability_dropped": [],
            },
        )

        tl = Timeline.from_dict(raw)
        # Roundtrip preserves series[].availability, watch.conditions[].availability, failure.*, and limits.*.
        rt = tl.to_dict()
        self.assertEqual(rt["series"][0]["availability"], raw["series"][0]["availability"])
        self.assertNotIn("availability", rt["series"][1])
        self.assertEqual(rt["steps"][0]["watch"]["conditions"][0]["availability"], "active")
        self.assertEqual(rt["steps"][0]["failure"]["conditions"][0]["availability_reason"], "mismatch")
        self.assertEqual(rt["limits"]["availability_per_series"], 100000)
        self.assertEqual(rt["limits"]["availability_total"], 1000000)
        self.assertEqual(rt["limits"]["availability_dropped"], [])

        # availability_at is completely independent of series.last_ms (which is 10.0 here).
        self.assertIsNone(tl.availability_at("AuxEcu.aux.lever_pos", -1.0))
        self.assertIsNone(tl.availability_at("AuxEcu.aux.lever_pos", 5.0))
        self.assertEqual(tl.availability_at("AuxEcu.aux.lever_pos", 10.0), "unknown")
        self.assertEqual(tl.availability_at("AuxEcu.aux.lever_pos", 39.9), "unknown")
        self.assertEqual(tl.availability_at("AuxEcu.aux.lever_pos", 40.0), "inactive")
        self.assertEqual(tl.availability_at("AuxEcu.aux.lever_pos", 150.0), "active")
        self.assertIsNone(tl.availability_at("AuxEcu.aux.lever_pos", 180.0))
        self.assertIsNone(tl.availability_at("AuxEcu.aux.lever_pos", 200.0))
        self.assertIsNone(tl.availability_at("AuxEcu.aux.lever_pos", 200.1))
        self.assertIsNone(tl.availability_at("AuxEcu.aux.valve_cmd", 50.0))

        # Eviction gaps in limits.availability_dropped (both bounded and open-ended dropped_before_ms=None).
        evicted_raw = copy.deepcopy(raw)
        evicted_raw["limits"]["availability_dropped"] = [
            {
                "variable": "AuxEcu.aux.lever_pos",
                "dropped": 5,
                "dropped_from_ms": 0.0,
                "dropped_before_ms": 40.0,
            }
        ]
        tl_ev = Timeline.from_dict(evicted_raw)
        self.assertIsNone(tl_ev.availability_at("AuxEcu.aux.lever_pos", 10.0))
        self.assertIsNone(tl_ev.availability_at("AuxEcu.aux.lever_pos", 39.5))
        self.assertEqual(tl_ev.availability_at("AuxEcu.aux.lever_pos", 40.0), "inactive")
        self.assertTrue(tl_ev.summary()["limits"]["has_drops"])
        self.assertEqual(len(tl_ev.summary()["limits"]["availability_dropped"]), 1)

        open_ev_raw = copy.deepcopy(raw)
        open_ev_raw["series"][0]["availability"] = []
        open_ev_raw["limits"]["availability_dropped"] = [
            {
                "variable": "AuxEcu.aux.lever_pos",
                "dropped": 3,
                "dropped_from_ms": 20.0,
                "dropped_before_ms": None,
            }
        ]
        tl_open_ev = Timeline.from_dict(open_ev_raw)
        self.assertIsNone(tl_open_ev.availability_at("AuxEcu.aux.lever_pos", 25.0))
        self.assertIsNone(tl_open_ev.availability_at("AuxEcu.aux.lever_pos", 200.0))

        # Summary failure formatting (pure availability + compound).
        summ = tl.summary()
        c0 = summ["failures"][0]["conditions"][0]
        self.assertEqual(c0["expected_text"], "availability active")
        self.assertEqual(c0["actual_text"], "availability inactive (mismatch)")
        self.assertEqual(c0["expected_availability"], "active")
        self.assertEqual(c0["actual_availability"], "inactive")
        self.assertEqual(c0["availability_ms"], 40.0)
        self.assertEqual(c0["availability_since_ms"], 40.0)
        self.assertEqual(c0["availability_reason"], "mismatch")

        c1 = summ["failures"][1]["conditions"][0]
        self.assertEqual(c1["expected_text"], "ge 0.5 and availability active")
        self.assertEqual(c1["availability_reason"], "no_value_since_availability")

        # CLI summary never prints "expected None, actual - (sample -)" for pure availability failures.
        buf_sum = io.StringIO()
        with contextlib.redirect_stdout(buf_sum):
            _print_timeline_summary(summ)
        sum_text = buf_sum.getvalue()
        self.assertNotIn("expected None", sum_text)
        self.assertNotIn("actual - (sample -)", sum_text)
        self.assertIn("expected availability active, actual availability inactive", sum_text)
        self.assertIn("ge 0.5 and availability active", sum_text)
        self.assertIn("no_value_since_availability", sum_text)

        # Window query & CLI printing include availability transitions.
        win = tl.window(from_ms=30.0, to_ms=150.0, variables=["AuxEcu.aux.lever_pos"])
        s0 = win["series"][0]
        self.assertEqual(s0["initial_availability"], "unknown")
        self.assertEqual(
            s0["availability"],
            [
                {"at_ms": 40.0, "state": "inactive"},
                {"at_ms": 120.0, "state": "active"},
            ],
        )
        self.assertEqual(s0["availability_total"], 2)
        self.assertFalse(s0["availability_truncated"])
        buf_win = io.StringIO()
        with contextlib.redirect_stdout(buf_win):
            _print_timeline_window(win)
        win_text = buf_win.getvalue()
        self.assertIn("availability: initial=unknown (2 transitions)", win_text)
        self.assertIn("40 ms\tinactive", win_text)
        self.assertIn("120 ms\tactive", win_text)

        # Strict validation rejects malformed availability fields.
        bad_cases = [
            ("watch.availability invalid", lambda d: d["steps"][0]["watch"]["conditions"][0].update(availability="ready")),
            ("watch.availability null", lambda d: d["steps"][0]["watch"]["conditions"][0].update(availability=None)),
            ("expected_availability null", lambda d: d["steps"][0]["failure"]["conditions"][0].update(expected_availability=None)),
            ("actual_availability invalid", lambda d: d["steps"][0]["failure"]["conditions"][0].update(actual_availability="on")),
            ("availability_ms negative", lambda d: d["steps"][0]["failure"]["conditions"][0].update(availability_ms=-1.0)),
            ("availability_since_ms bool", lambda d: d["steps"][0]["failure"]["conditions"][0].update(availability_since_ms=True)),
            ("availability_reason invalid", lambda d: d["steps"][0]["failure"]["conditions"][0].update(availability_reason="unknown_reason")),
            ("series.availability null", lambda d: d["series"][0].update(availability=None)),
            ("series.availability unsorted", lambda d: d["series"][0].update(availability=[{"at_ms": 50.0, "state": "active"}, {"at_ms": 20.0, "state": "inactive"}])),
            ("series.availability bad state", lambda d: d["series"][0].update(availability=[{"at_ms": 0.0, "state": "on"}])),
            ("limits.availability_per_series bool", lambda d: d["limits"].update(availability_per_series=True)),
            ("limits.availability_total negative", lambda d: d["limits"].update(availability_total=-1)),
            ("limits.availability_dropped inverted", lambda d: d["limits"].update(availability_dropped=[{"variable": "AuxEcu.aux.lever_pos", "dropped": 1, "dropped_from_ms": 50.0, "dropped_before_ms": 10.0}])),
        ]
        for label, mutate in bad_cases:
            with self.subTest(bad=label):
                broken = copy.deepcopy(raw)
                mutate(broken)
                with self.assertRaises(TimelineError):
                    Timeline.from_dict(broken)

    def test_end_ms_includes_availability_when_recorded_to_ms_is_none(self) -> None:
        base_a = _minimal_timeline(
            recorded_to_ms=None,
            variables=[{"name": "AuxEcu.x", "participant": "AuxEcu", "type": "real", "recorded": True}],
            series=[
                {
                    "variable": "AuxEcu.x",
                    "source": "sampled",
                    "encoding": "changes",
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
        )
        base_b = copy.deepcopy(base_a)
        base_b["series"][0]["availability"] = [
            {"at_ms": 0.0, "state": "unknown"},
            {"at_ms": 40.0, "state": "active"},
        ]
        tl_a = Timeline.from_dict(base_a)
        tl_b = Timeline.from_dict(base_b)
        self.assertEqual(tl_a.end_ms, 20.0)
        self.assertEqual(tl_b.end_ms, 40.0)
        diff = diff_timelines(tl_a, tl_b)
        self.assertFalse(diff["identical"])
        self.assertEqual(diff["common_end_ms"], 20.0)
        self.assertEqual(diff["end_time_diff_ms"], 20.0)
        self.assertEqual(diff["availability"]["total"], 1)
        self.assertEqual(diff["availability"]["items"][0]["first_divergence_ms"], 20.0)

    def test_ecu_gate_unmeasured_drop_counts_and_measured_zero_semantics(self) -> None:
        ecu_gate_unmeasured = {
            "index": 0,
            "placement": "ecu_gate",
            "network": "CAN0",
            "network_kind": "can",
            "participant": "Pump",
            "direction": "rx",
            "requested_start_ms": 2500,
            "requested_end_ms": 3500,
            "effective_start_ms": 2500.0,
            "effective_end_ms": 3500.0,
            "end_reason": "cleared",
            "drop_counts": {"tx_canceled": 0, "rx_suppressed": 0, "measured": False},
            "matched_controllers": 1,
        }
        ecu_gate_legacy = {
            **ecu_gate_unmeasured,
            "drop_counts": {"tx_canceled": 0, "rx_suppressed": 0},
        }
        ecu_gate_measured_zero = {
            **ecu_gate_unmeasured,
            "drop_counts": {"tx_canceled": 0, "rx_suppressed": 0, "measured": True},
        }
        sim_zero = {
            "index": 0,
            "placement": "can_bus_simulator",
            "network": "CAN0",
            "network_kind": "can",
            "participant": "Pump",
            "direction": "rx",
            "requested_start_ms": 100,
            "requested_end_ms": 200,
            "effective_start_ms": 100.0,
            "effective_end_ms": 200.0,
            "end_reason": "scheduled_end",
            "drop_counts": {"tx_canceled": 0, "rx_suppressed": 0},
            "matched_controllers": 1,
        }
        sim_fallback_unmeasured = {
            **sim_zero,
            "effective_start_ms": None,
            "effective_end_ms": None,
            "end_reason": "aborted",
            "matched_controllers": 0,
            "drop_counts": {"tx_canceled": 0, "rx_suppressed": 0, "measured": False},
        }
        sim_nonzero = {**sim_zero, "drop_counts": {"tx_canceled": 0, "rx_suppressed": 5}}

        # 1. Case (a) legacy ecu_gate 0/0 (no measured flag) and Case (c) explicit measured=False
        #    (both ecu_gate and fallback can_bus_simulator) normalize to unmeasured (None, None),
        #    serialize back with integer 0/0 + measured=False (v0.11.0-safe), and round-trip cleanly.
        tl_new = Timeline.from_dict(_minimal_timeline(recorded_to_ms=4000, faults=[ecu_gate_unmeasured]))
        tl_legacy = Timeline.from_dict(_minimal_timeline(recorded_to_ms=4000, faults=[ecu_gate_legacy]))
        tl_sim_unmeasured = Timeline.from_dict(
            _minimal_timeline(recorded_to_ms=4000, faults=[sim_fallback_unmeasured])
        )
        for label, tl in (
            ("explicit_unmeasured_gate", tl_new),
            ("legacy_gate_zero", tl_legacy),
            ("explicit_unmeasured_sim", tl_sim_unmeasured),
        ):
            with self.subTest(case=label):
                self.assertEqual(tl.faults[0]["drop_counts"], {"tx_canceled": None, "rx_suppressed": None})
                s = tl.summary()["faults"]
                self.assertIsNone(s["tx_canceled"])
                self.assertIsNone(s["rx_suppressed"])
                self.assertEqual(s["tx_canceled_unmeasured"], 1)
                self.assertEqual(s["rx_suppressed_unmeasured"], 1)
                self.assertEqual(s["unmeasured_drop_counts"], 1)
                # to_dict emits format-3 integer drop_counts with measured=False and round-trips cleanly
                dumped = tl.to_dict()
                self.assertEqual(
                    dumped["faults"][0]["drop_counts"],
                    {"tx_canceled": 0, "rx_suppressed": 0, "measured": False},
                )
                rt = Timeline.from_dict(dumped)
                self.assertEqual(rt.faults[0]["drop_counts"], {"tx_canceled": None, "rx_suppressed": None})

        # Legacy ecu_gate 0/0 vs new measured=False ecu_gate diffs as identical
        self.assertTrue(diff_timelines(tl_legacy, tl_new)["identical"])

        # 2. Case (b) Explicitly measured 0/0 (can_bus_simulator AND ecu_gate with measured=True)
        #    stays integer 0 (never None) and preserves measured 0 across Timeline.from_dict(t.to_dict()).
        tl_sim0 = Timeline.from_dict(_minimal_timeline(recorded_to_ms=4000, faults=[sim_zero]))
        tl_gate0 = Timeline.from_dict(_minimal_timeline(recorded_to_ms=4000, faults=[ecu_gate_measured_zero]))
        for label, tl, expected_wire in (
            ("sim_measured_zero", tl_sim0, {"tx_canceled": 0, "rx_suppressed": 0}),
            ("gate_measured_zero", tl_gate0, {"tx_canceled": 0, "rx_suppressed": 0, "measured": True}),
        ):
            with self.subTest(case=label):
                self.assertEqual(tl.faults[0]["drop_counts"], {"tx_canceled": 0, "rx_suppressed": 0})
                s0 = tl.summary()["faults"]
                self.assertEqual(s0["tx_canceled"], 0)
                self.assertEqual(s0["rx_suppressed"], 0)
                self.assertEqual(s0["tx_canceled_unmeasured"], 0)
                self.assertEqual(s0["rx_suppressed_unmeasured"], 0)
                self.assertEqual(s0["unmeasured_drop_counts"], 0)
                dumped = tl.to_dict()
                self.assertEqual(dumped["faults"][0]["drop_counts"], expected_wire)
                rt = Timeline.from_dict(dumped)
                self.assertEqual(rt.faults[0]["drop_counts"], {"tx_canceled": 0, "rx_suppressed": 0})

        # Diff MUST distinguish measured 0/0 from unmeasured (same placement/window)
        diff_measured_vs_unmeasured = diff_timelines(tl_gate0, tl_new)
        self.assertFalse(diff_measured_vs_unmeasured["identical"])
        self.assertEqual(diff_measured_vs_unmeasured["faults"]["total_before"], 1)
        self.assertEqual(diff_measured_vs_unmeasured["faults"]["total_after"], 1)
        self.assertEqual(
            diff_measured_vs_unmeasured["faults"]["only_before"][0]["drop_counts"],
            {"tx_canceled": 0, "rx_suppressed": 0},
        )
        self.assertEqual(
            diff_measured_vs_unmeasured["faults"]["only_after"][0]["drop_counts"],
            {"tx_canceled": None, "rx_suppressed": None},
        )

        # Invalid drop_counts shapes (nulls or non-boolean measured) are rejected strictly per format 3
        for bad_label, bad_dc in (
            ("null_object", None),
            ("null_tx", {"tx_canceled": None, "rx_suppressed": 0}),
            ("null_rx", {"tx_canceled": 0, "rx_suppressed": None}),
            ("non_bool_measured", {"tx_canceled": 0, "rx_suppressed": 0, "measured": "false"}),
        ):
            with self.subTest(bad=bad_label):
                with self.assertRaises(TimelineError):
                    Timeline.from_dict(
                        _minimal_timeline(
                            recorded_to_ms=4000,
                            faults=[{**ecu_gate_unmeasured, "drop_counts": bad_dc}],
                        )
                    )

        # 3. Mixed measurable (can_bus_simulator) + unmeasured (ecu_gate)
        tl_mixed = Timeline.from_dict(
            _minimal_timeline(recorded_to_ms=4000, faults=[sim_nonzero, {**ecu_gate_unmeasured, "index": 1}])
        )
        sm = tl_mixed.summary()["faults"]
        self.assertEqual(sm["tx_canceled"], 0)
        self.assertEqual(sm["rx_suppressed"], 5)
        self.assertEqual(sm["tx_canceled_unmeasured"], 1)
        self.assertEqual(sm["rx_suppressed_unmeasured"], 1)
        self.assertEqual(sm["unmeasured_drop_counts"], 1)

        # 4. CLI summary text never displays unmeasured as 0, and preserves measured 0
        def _cli(*args: str) -> subprocess.CompletedProcess[str]:
            env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
            return subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", *args],
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )

        with tempfile.TemporaryDirectory() as tmp:
            p_gate = pathlib.Path(tmp) / "gate.timeline.json"
            p_sim0 = pathlib.Path(tmp) / "sim0.timeline.json"
            p_mix = pathlib.Path(tmp) / "mix.timeline.json"
            p_gate.write_text(
                json.dumps(_minimal_timeline(recorded_to_ms=4000, faults=[ecu_gate_unmeasured])),
                encoding="utf-8",
            )
            p_sim0.write_text(json.dumps(_minimal_timeline(recorded_to_ms=4000, faults=[sim_zero])), encoding="utf-8")
            p_mix.write_text(
                json.dumps(
                    _minimal_timeline(recorded_to_ms=4000, faults=[sim_nonzero, {**ecu_gate_unmeasured, "index": 1}])
                ),
                encoding="utf-8",
            )

            r_gate = _cli("timeline", "summary", str(p_gate))
            self.assertEqual(r_gate.returncode, 0, r_gate.stderr)
            self.assertIn("tx_canceled=unmeasured, rx_suppressed=unmeasured", r_gate.stdout)
            self.assertIn("tx=unmeasured rx=unmeasured", r_gate.stdout)
            self.assertNotIn("tx=0", r_gate.stdout)
            self.assertNotIn("rx=0", r_gate.stdout)

            r_sim0 = _cli("timeline", "summary", str(p_sim0))
            self.assertEqual(r_sim0.returncode, 0, r_sim0.stderr)
            self.assertIn("tx_canceled=0, rx_suppressed=0", r_sim0.stdout)
            self.assertIn("tx=0 rx=0", r_sim0.stdout)

            r_mix = _cli("timeline", "summary", str(p_mix))
            self.assertEqual(r_mix.returncode, 0, r_mix.stderr)
            self.assertIn("tx_canceled=0 (+1 unmeasured), rx_suppressed=5 (+1 unmeasured)", r_mix.stdout)

    def test_ecu_events_recording_disabled_vs_enabled_empty_vs_legacy_unknown(self) -> None:
        doc_disabled = _minimal_timeline(recorded_to_ms=100, recording={"events": False})
        doc_enabled_empty = _minimal_timeline(
            recorded_to_ms=100,
            recording={"events": True},
            events=[],
            limits={
                "points_per_series": 1000,
                "points_total": 10000,
                "dropped": [],
                "events_per_participant": 2000,
                "events_total": 5000,
                "events_dropped": [],
            },
        )
        doc_legacy_unknown = _minimal_timeline(recorded_to_ms=100)
        doc_legacy_enabled_empty = _minimal_timeline(recorded_to_ms=100, events=[])

        tl_dis = Timeline.from_dict(doc_disabled)
        tl_en0 = Timeline.from_dict(doc_enabled_empty)
        tl_unk = Timeline.from_dict(doc_legacy_unknown)
        tl_leg_en0 = Timeline.from_dict(doc_legacy_enabled_empty)

        self.assertEqual(tl_dis.events_recording, "disabled")
        self.assertEqual(tl_en0.events_recording, "enabled")
        self.assertEqual(tl_unk.events_recording, "unknown")
        self.assertEqual(tl_leg_en0.events_recording, "enabled")

        self.assertEqual(tl_dis.summary()["events"]["recording"], "disabled")
        self.assertEqual(tl_en0.summary()["events"]["recording"], "enabled")
        self.assertEqual(tl_unk.summary()["events"]["recording"], "unknown")
        self.assertEqual(tl_dis.events()["recording"], "disabled")
        self.assertEqual(tl_en0.events()["recording"], "enabled")
        self.assertEqual(tl_unk.events()["recording"], "unknown")
        self.assertEqual(tl_dis.window(from_ms=0, to_ms=100)["events"]["recording"], "disabled")
        self.assertEqual(tl_en0.window(from_ms=0, to_ms=100)["events"]["recording"], "enabled")

        # Round-trip preserves recording state
        self.assertEqual(Timeline.from_dict(tl_dis.to_dict()).events_recording, "disabled")
        self.assertEqual(Timeline.from_dict(tl_en0.to_dict()).events_recording, "enabled")
        self.assertEqual(Timeline.from_dict(tl_unk.to_dict()).events_recording, "unknown")

        # Invalid recording payloads are rejected strictly
        with self.assertRaises(TimelineError):
            Timeline.from_dict(_minimal_timeline(recorded_to_ms=100, recording="bad"))
        with self.assertRaises(TimelineError):
            Timeline.from_dict(_minimal_timeline(recorded_to_ms=100, recording={"events": "yes"}))

        def _cli(*args: str) -> subprocess.CompletedProcess[str]:
            env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
            return subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", *args],
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )

        with tempfile.TemporaryDirectory() as tmp:
            p_dis = pathlib.Path(tmp) / "dis.timeline.json"
            p_en0 = pathlib.Path(tmp) / "en0.timeline.json"
            p_unk = pathlib.Path(tmp) / "unk.timeline.json"
            p_dis.write_text(json.dumps(doc_disabled), encoding="utf-8")
            p_en0.write_text(json.dumps(doc_enabled_empty), encoding="utf-8")
            p_unk.write_text(json.dumps(doc_legacy_unknown), encoding="utf-8")

            s_dis = _cli("timeline", "summary", str(p_dis))
            s_en0 = _cli("timeline", "summary", str(p_en0))
            s_unk = _cli("timeline", "summary", str(p_unk))
            self.assertEqual(s_dis.returncode, 0, s_dis.stderr)
            self.assertEqual(s_en0.returncode, 0, s_en0.stderr)
            self.assertEqual(s_unk.returncode, 0, s_unk.stderr)
            self.assertIn("events: recording disabled", s_dis.stdout)
            self.assertIn("events: 0 (recording enabled)", s_en0.stdout)
            self.assertIn("events: unknown", s_unk.stdout)

            e_dis = _cli("timeline", "events", str(p_dis))
            e_en0 = _cli("timeline", "events", str(p_en0))
            e_unk = _cli("timeline", "events", str(p_unk))
            self.assertEqual(e_dis.returncode, 0, e_dis.stderr)
            self.assertEqual(e_en0.returncode, 0, e_en0.stderr)
            self.assertEqual(e_unk.returncode, 0, e_unk.stderr)
            self.assertIn("recording disabled", e_dis.stdout)
            self.assertIn("0, recording enabled", e_en0.stdout)
            self.assertIn("recording state unknown", e_unk.stdout)

            w_dis = _cli("timeline", "window", str(p_dis), "--from-ms", "0", "--to-ms", "100")
            w_en0 = _cli("timeline", "window", str(p_en0), "--from-ms", "0", "--to-ms", "100")
            w_unk = _cli("timeline", "window", str(p_unk), "--from-ms", "0", "--to-ms", "100")
            w_no_ev = _cli("timeline", "window", str(p_dis), "--from-ms", "0", "--to-ms", "100", "--no-events")
            self.assertEqual(w_dis.returncode, 0, w_dis.stderr)
            self.assertEqual(w_en0.returncode, 0, w_en0.stderr)
            self.assertEqual(w_unk.returncode, 0, w_unk.stderr)
            self.assertEqual(w_no_ev.returncode, 0, w_no_ev.stderr)
            self.assertIn("events: recording disabled", w_dis.stdout)
            self.assertIn("events (0, recording enabled):", w_en0.stdout)
            self.assertIn("events (0, recording state unknown):", w_unk.stdout)
            self.assertNotIn("events", w_no_ev.stdout)

    def test_values_close_normal_range_float64_parity_and_representation_invariance(self) -> None:
        from vehicle_sil_control._timeline_diff import _values_close

        def _float64_oracle(a: float, b: float, atol: float, rtol: float) -> tuple[bool, float | None, bool]:
            """Independent IEEE-754 float64 oracle matching pre-fix Python and TypeScript diff.ts."""
            fa = float(a)
            fb = float(b)
            diff = abs(fb - fa)
            if math.isfinite(diff):
                tol = atol + rtol * max(abs(fa), abs(fb))
                return (True if math.isinf(tol) else diff <= tol), diff, False
            half_diff = abs((fb * 0.5) - (fa * 0.5))
            half_max = max(abs(fa * 0.5), abs(fb * 0.5))
            half_tol = (atol * 0.5) + rtol * half_max
            return (True if math.isinf(half_tol) else half_diff <= half_tol), None, True

        def _assert_all_four_representations(a_int: int, b_int: int, atol: float, rtol: float) -> tuple[bool, float | None, bool]:
            exp = _float64_oracle(float(a_int), float(b_int), atol, rtol)
            combos = (
                ("int/int", a_int, b_int),
                ("int/float", a_int, float(b_int)),
                ("float/int", float(a_int), b_int),
                ("float/float", float(a_int), float(b_int)),
            )
            for label, lhs, rhs in combos:
                res_ab = _values_close(lhs, rhs, atol=atol, rtol=rtol)
                res_ba = _values_close(rhs, lhs, atol=atol, rtol=rtol)
                self.assertEqual(res_ab, res_ba, f"asymmetry ({label}) for ({lhs!r}, {rhs!r}, atol={atol}, rtol={rtol})")
                self.assertEqual(res_ab, exp, f"float64 parity mismatch ({label}) for ({lhs!r}, {rhs!r}, atol={atol}, rtol={rtol})")
            return exp

        # Core X8-01 regression: exact rtol boundaries on normal safe integers must match float64 & TS.
        self.assertEqual(_assert_all_four_representations(800, 776, 0.0, 0.03), (True, 24.0, False))
        self.assertEqual(_assert_all_four_representations(-800, -776, 0.0, 0.03), (True, 24.0, False))
        self.assertEqual(_assert_all_four_representations(100, 97, 0.0, 0.03), (True, 3.0, False))
        self.assertEqual(_assert_all_four_representations(-100, -97, 0.0, 0.03), (True, 3.0, False))
        self.assertEqual(_assert_all_four_representations(0, 0, 0.0, 0.03), (True, 0.0, False))

        # 1..30% sweep: matches pre-fix Python & TypeScript mismatch set ([29] only) across all 4 representations.
        mismatches_by_rep: dict[str, list[int]] = {"ii": [], "if": [], "fi": [], "ff": []}
        for i in range(1, 31):
            rtol = i / 100.0
            a_i, b_i = 800, 800 - 8 * i
            exp = _assert_all_four_representations(a_i, b_i, 0.0, rtol)
            if not _values_close(a_i, b_i, atol=0.0, rtol=rtol)[0]:
                mismatches_by_rep["ii"].append(i)
            if not _values_close(a_i, float(b_i), atol=0.0, rtol=rtol)[0]:
                mismatches_by_rep["if"].append(i)
            if not _values_close(float(a_i), b_i, atol=0.0, rtol=rtol)[0]:
                mismatches_by_rep["fi"].append(i)
            if not _values_close(float(a_i), float(b_i), atol=0.0, rtol=rtol)[0]:
                mismatches_by_rep["ff"].append(i)
            self.assertEqual(exp[0], i != 29)
        for rep, indices in mismatches_by_rep.items():
            self.assertEqual(indices, [29], f"unexpected sweep mismatches for {rep}")

        # Immediately below, at, and above tolerance boundary + math.nextafter() around tolerance.
        for base, target, rtol in ((800, 776, 0.03), (100, 97, 0.03), (-800, -776, 0.03)):
            _assert_all_four_representations(base, target, 0.0, math.nextafter(rtol, 0.0))
            _assert_all_four_representations(base, target, 0.0, rtol)
            _assert_all_four_representations(base, target, 0.0, math.nextafter(rtol, math.inf))
            self.assertFalse(_values_close(base, target, atol=0.0, rtol=math.nextafter(rtol, 0.0))[0])
            self.assertTrue(_values_close(base, target, atol=0.0, rtol=rtol)[0])
            self.assertTrue(_values_close(base, target, atol=0.0, rtol=math.nextafter(rtol, math.inf))[0])
        for a_i, b_i, atol in ((42, 45, 3.0), (-42, -45, 3.0), (0, 3, 3.0)):
            self.assertFalse(_assert_all_four_representations(a_i, b_i, math.nextafter(atol, 0.0), 0.0)[0])
            self.assertTrue(_assert_all_four_representations(a_i, b_i, atol, 0.0)[0])
            self.assertTrue(_assert_all_four_representations(a_i, b_i, math.nextafter(atol, math.inf), 0.0)[0])

        # Safe-int pairs whose difference exceeds 2**53 - 1 still use normal float64 parity & stay representation-invariant.
        max_safe = (1 << 53) - 1
        safe_large_diff_cases = (
            (max_safe, -2, float(1 << 53), 0.0),
            (-max_safe, 2, float(1 << 53), 0.0),
            (-max_safe, 1, 0.5, 1.0),
            (6_000_000_000_000_000, -4_200_000_000_000_000, 0.0, 1.7),
            (6_000_000_000_000_001, -4_200_000_000_000_000, 10_200_000_000_000_000.0, 0.0),
            (max_safe, -max_safe, 0.0, 2.0),
            (max_safe, -max_safe, 0.0, math.nextafter(2.0, 0.0)),
        )
        for a_i, b_i, atol, rtol in safe_large_diff_cases:
            _assert_all_four_representations(a_i, b_i, atol, rtol)

        # Safe int vs large finite float must match float/float (representation invariance in normal range).
        self.assertEqual(
            _values_close(-1, 1e16, atol=1e16, rtol=0.0),
            _values_close(-1.0, 1e16, atol=1e16, rtol=0.0),
        )
        self.assertEqual(_values_close(-1, 1e16, atol=1e16, rtol=0.0), (True, 1e16, False))
        self.assertEqual(_values_close(1e16, -1, atol=1e16, rtol=0.0), (True, 1e16, False))

        # Int and float subclasses stay consistent with plain int and float.
        class _SubInt(int):
            pass

        class _SubFloat(float):
            pass

        self.assertEqual(_values_close(_SubInt(800), 776, atol=0.0, rtol=0.03), (True, 24.0, False))
        self.assertEqual(_values_close(800, _SubFloat(776.0), atol=0.0, rtol=0.03), (True, 24.0, False))
        self.assertEqual(_values_close(_SubInt(800), _SubFloat(776.0), atol=0.0, rtol=0.03), (True, 24.0, False))
        self.assertEqual(_values_close(_SubInt(10**16 + 1), 1e16, atol=0.0, rtol=0.0), (False, 1.0, False))

        # Verify normal-range comparisons never import fractions (python -S safe & zero Fraction overhead).
        env = dict(os.environ)
        env["PYTHONPATH"] = str(_PYTHON_DIR)
        probe = subprocess.run(
            [
                sys.executable,
                "-S",
                "-c",
                (
                    "import sys; "
                    "from vehicle_sil_control._timeline_diff import _values_close; "
                    "assert _values_close(800, 776, atol=0.0, rtol=0.03) == (True, 24.0, False); "
                    "assert _values_close(800, 776.0, atol=0.0, rtol=0.03) == (True, 24.0, False); "
                    "assert _values_close(776.0, 800, atol=0.0, rtol=0.03) == (True, 24.0, False); "
                    "assert _values_close(800.0, 776.0, atol=0.0, rtol=0.03) == (True, 24.0, False); "
                    "assert _values_close((1<<53)-1, -2, atol=float(1<<53), rtol=0.0) == (True, float(1<<53), False); "
                    "assert 'fractions' not in sys.modules, 'fractions imported on normal path'"
                ),
            ],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(probe.returncode, 0, probe.stderr)

    def test_values_close_mixed_int_float_precision_and_overflow(self) -> None:
        from fractions import Fraction

        from vehicle_sil_control._timeline_diff import _values_close

        max_safe = (1 << 53) - 1

        def _exact_oracle(a: int | float, b: int | float, atol: float, rtol: float) -> tuple[bool, float | None, bool]:
            fa = Fraction(a)
            fb = Fraction(b)
            diff = abs(fb - fa)
            tol = Fraction(atol) + Fraction(rtol) * max(abs(fa), abs(fb))
            is_close = diff <= tol
            try:
                diff_f = float(diff)
            except OverflowError:
                return is_close, None, True
            if not math.isfinite(diff_f):
                return is_close, None, True
            return is_close, diff_f, False

        def _float64_oracle(a: int | float, b: int | float, atol: float, rtol: float) -> tuple[bool, float | None, bool]:
            fa = float(a)
            fb = float(b)
            diff = abs(fb - fa)
            if math.isfinite(diff):
                tol = atol + rtol * max(abs(fa), abs(fb))
                return (True if math.isinf(tol) else diff <= tol), diff, False
            half_diff = abs((fb * 0.5) - (fa * 0.5))
            half_max = max(abs(fa * 0.5), abs(fb * 0.5))
            half_tol = (atol * 0.5) + rtol * half_max
            return (True if math.isinf(half_tol) else half_diff <= half_tol), None, True

        def _check_large_int_exact(a: int | float, b: int | float, atol: float, rtol: float) -> tuple[bool, float | None, bool]:
            self.assertTrue(
                (type(a) is int and abs(a) > max_safe) or (type(b) is int and abs(b) > max_safe),
                f"_check_large_int_exact requires an int operand with |n| > 2^53 - 1, got ({a!r}, {b!r})",
            )
            exp = _exact_oracle(a, b, atol, rtol)
            res_ab = _values_close(a, b, atol=atol, rtol=rtol)
            res_ba = _values_close(b, a, atol=atol, rtol=rtol)
            self.assertEqual(res_ab, res_ba, f"asymmetry for ({a!r}, {b!r}, atol={atol}, rtol={rtol})")
            self.assertEqual(res_ab, exp, f"exact oracle mismatch for ({a!r}, {b!r}, atol={atol}, rtol={rtol})")
            return res_ab

        # Core R01 regression: 10**16 + 1 vs 1e16 (mathematical diff == 1).
        self.assertEqual(_check_large_int_exact(10000000000000001, 1e16, 0.0, 0.0), (False, 1.0, False))
        self.assertEqual(_check_large_int_exact(10000000000000001, 1e16, 1.0, 0.0), (True, 1.0, False))
        self.assertEqual(_check_large_int_exact(10000000000000001, 1e16, 0.9999999999999999, 0.0), (False, 1.0, False))

        # Mathematically equal large int & float (|n| > 2**53 - 1).
        for n in (2**53, -(2**53), 10**16, -(10**16), 2**60, -(2**100), 2**200):
            res = _check_large_int_exact(n, float(n), 0.0, 0.0)
            self.assertEqual(res, (True, 0.0, False))

        # Difference of 2 around 1e16 and 2**53.
        self.assertEqual(_check_large_int_exact(10000000000000002, 1e16, 1.0, 0.0), (False, 2.0, False))
        self.assertEqual(_check_large_int_exact(10000000000000002, 1e16, 2.0, 0.0), (True, 2.0, False))
        self.assertEqual(_check_large_int_exact(2**53 + 2, float(2**53), 1.0, 0.0), (False, 2.0, False))
        self.assertEqual(_check_large_int_exact(2**53 + 2, float(2**53), 2.0, 0.0), (True, 2.0, False))

        # Negative large integers.
        self.assertEqual(_check_large_int_exact(-10000000000000001, -1e16, 0.0, 0.0), (False, 1.0, False))
        self.assertEqual(_check_large_int_exact(-10000000000000001, -1e16, 1.0, 0.0), (True, 1.0, False))
        self.assertEqual(_check_large_int_exact(-10000000000000002, -1e16, 1.0, 0.0), (False, 2.0, False))
        self.assertEqual(_check_large_int_exact(-10000000000000002, -1e16, 2.0, 0.0), (True, 2.0, False))

        # Boundaries around 2**53: large ints (|n| > 2**53 - 1) follow exact Fraction oracle;
        # safe ints (|n| <= 2**53 - 1) follow float64 oracle.
        boundary_ints = [
            -(2**53 + 2),
            -(2**53 + 1),
            -(2**53),
            -(2**53 - 1),
            -1,
            0,
            1,
            2,
            2**53 - 1,
            2**53,
            2**53 + 1,
            2**53 + 2,
            2**53 + 3,
        ]
        boundary_floats = [
            -float(2**53 + 2),
            -float(2**53),
            -float(2**53 - 1),
            -0.25,
            0.0,
            0.5,
            2.0,
            float(2**53 - 1),
            float(2**53),
            float(2**53 + 2),
        ]
        tols = (
            (0.0, 0.0),
            (0.5, 0.0),
            (1.0, 0.0),
            (2.0, 0.0),
            (float(2**53), 0.0),
            (0.0, 1e-16),
            (0.0, 1e-15),
            (0.0, 1.0),
            (0.5, 1.0),
            (1.0, 1e-16),
        )
        for a in boundary_ints:
            for b in boundary_floats:
                for atol, rtol in tols:
                    if abs(a) > max_safe:
                        _check_large_int_exact(a, b, atol, rtol)
                    else:
                        exp = _float64_oracle(a, b, atol, rtol)
                        res_ab = _values_close(a, b, atol=atol, rtol=rtol)
                        res_ba = _values_close(b, a, atol=atol, rtol=rtol)
                        self.assertEqual(res_ab, res_ba)
                        self.assertEqual(res_ab, exp)

        # Large int-vs-int cases (including decoupled display float rounding vs pass/fail).
        for a, b, atol, rtol in (
            (0, 2**53 + 1, float(2**53), 0.0),
            (2**53 + 3, -1, 0.0, 1.0),
            (2**53 + 3, -1, 1.0, 1.0),
            (10000000000000001, 10000000000000000, 0.0, 0.0),
            (10000000000000001, 10000000000000000, 0.0, 1e-16),
            (9999999999999999, 10000000000000000, 0.0, 1e-16),
            (10000000000000003, 10000000000000000, 2.0, 1e-16),
        ):
            _check_large_int_exact(a, b, atol, rtol)
        # Display rounding of diff (2**53 + 1 -> float(2**53) == atol) must NOT cause a false match.
        self.assertEqual(_values_close(0, 2**53 + 1, atol=float(2**53), rtol=0.0), (False, float(2**53), False))

        # int64_t extremes.
        i64_min = -(1 << 63)
        i64_max = (1 << 63) - 1
        self.assertEqual(_check_large_int_exact(i64_min, i64_min, 0.0, 0.0), (True, 0.0, False))
        self.assertEqual(_check_large_int_exact(i64_max, i64_max, 0.0, 0.0), (True, 0.0, False))
        self.assertEqual(_check_large_int_exact(i64_max, i64_max - 1, 0.0, 0.0), (False, 1.0, False))
        self.assertEqual(_check_large_int_exact(i64_max, i64_max - 1, 1.0, 0.0), (True, 1.0, False))
        self.assertEqual(_check_large_int_exact(i64_min, i64_min + 1, 0.0, 0.0), (False, 1.0, False))
        self.assertEqual(_check_large_int_exact(i64_min, i64_max, 0.0, 0.0), (False, float((1 << 64) - 1), False))
        self.assertEqual(_check_large_int_exact(i64_min, i64_max, 0.0, 2.0), (True, float((1 << 64) - 1), False))
        self.assertEqual(_check_large_int_exact(i64_max, float(1 << 63), 0.0, 0.0), (False, 1.0, False))
        self.assertEqual(_check_large_int_exact(i64_max, float(1 << 63), 1.0, 0.0), (True, 1.0, False))

        # Relative tolerance & combined atol + rtol on large mixed int/float.
        self.assertEqual(_check_large_int_exact(10000000000000001, 1e16, 0.0, 1e-17), (False, 1.0, False))
        self.assertEqual(_check_large_int_exact(10000000000000001, 1e16, 0.0, 1e-16), (True, 1.0, False))
        self.assertEqual(_check_large_int_exact(9999999999999999, 1e16, 0.0, 1e-16), (False, 1.0, False))
        self.assertEqual(_check_large_int_exact(10000000000000002, 1e16, 1.0, 1e-16), (True, 2.0, False))
        self.assertEqual(_check_large_int_exact(10000000000000003, 1e16, 1.0, 1e-16), (False, 3.0, False))

        # Huge integers & float overflow threshold (10**400, (1<<1024)-(1<<970), sys.float_info.max).
        huge = 10**400
        near_fmax_overflow = (1 << 1024) - (1 << 970)
        int_fmax = int(sys.float_info.max)
        self.assertEqual(_check_large_int_exact(near_fmax_overflow, 0, 0.0, 0.0), (False, None, True))
        self.assertEqual(_check_large_int_exact(near_fmax_overflow, 0, 0.0, 1.0), (True, None, True))
        self.assertEqual(_check_large_int_exact(near_fmax_overflow, -1, 0.0, 1.0), (False, None, True))
        self.assertEqual(_check_large_int_exact(int_fmax, -1, sys.float_info.max, 0.0), (False, sys.float_info.max, False))
        self.assertEqual(_check_large_int_exact(huge, huge, 0.0, 0.0), (True, 0.0, False))
        self.assertEqual(_check_large_int_exact(huge, huge + 5, 4.0, 0.0), (False, 5.0, False))
        self.assertEqual(_check_large_int_exact(huge, huge + 5, 5.0, 0.0), (True, 5.0, False))
        self.assertEqual(_check_large_int_exact(huge, huge + 5, 0.0, 1e-300), (True, 5.0, False))
        self.assertEqual(_check_large_int_exact(huge, 1.0, 0.0, 0.0), (False, None, True))
        self.assertEqual(_check_large_int_exact(huge, 1.0, 0.0, 1.0), (True, None, True))
        self.assertEqual(_check_large_int_exact(huge, -1.0, 0.0, 1.0), (False, None, True))
        self.assertEqual(_check_large_int_exact(huge, -1.0, 1.0, 1.0), (True, None, True))
        self.assertEqual(_check_large_int_exact(huge, 0.5, 0.0, 1.0), (True, None, True))
        self.assertEqual(_check_large_int_exact(huge, -0.5, 0.0, 1.0), (False, None, True))
        self.assertEqual(_check_large_int_exact(huge, -0.5, 0.5, 1.0), (True, None, True))
        self.assertEqual(_check_large_int_exact(huge, 1e308, 0.0, 0.0), (False, None, True))
        self.assertEqual(_check_large_int_exact(huge, 1e308, 0.0, 1.0), (True, None, True))
        self.assertEqual(_check_large_int_exact(huge, -huge, 0.0, 2.0), (True, None, True))
        self.assertEqual(_check_large_int_exact(huge, -huge, 0.0, 1.5), (False, None, True))
        self.assertEqual(_check_large_int_exact(huge, -1, 0.0, 1.0), (False, None, True))
        self.assertEqual(_check_large_int_exact(huge, -1, 1.0, 1.0), (True, None, True))

        # Float-vs-float overflow display & normal paths.
        self.assertEqual(_values_close(1e308, -1e308, atol=1e-9, rtol=0.0), (False, None, True))
        self.assertEqual(_values_close(-1e308, 1e308, atol=1e-9, rtol=0.0), (False, None, True))
        self.assertEqual(_values_close(1e308, -1e308, atol=0.0, rtol=2.0), (True, None, True))
        self.assertEqual(_values_close(-1e308, 1e308, atol=0.0, rtol=2.0), (True, None, True))
        self.assertEqual(_values_close(-0.0, 0.0, atol=0.0, rtol=0.0), (True, 0.0, False))
        self.assertEqual(_values_close(100.0, 100.25, atol=0.25, rtol=0.0), (True, 0.25, False))
        self.assertEqual(_values_close(100.0, 100.25, atol=0.2, rtol=0.0), (False, 0.25, False))
        self.assertEqual(_values_close(42, 42, atol=0.0, rtol=0.0), (True, 0.0, False))
        self.assertEqual(_values_close(42, 45, atol=2.0, rtol=0.0), (False, 3.0, False))
        self.assertEqual(_values_close(42, 45, atol=3.0, rtol=0.0), (True, 3.0, False))

        # Existing bool, None, non-finite float (including int vs inf/nan), and non-numeric behavior.
        self.assertEqual(_values_close(None, None, atol=0.0, rtol=0.0), (True, None, False))
        self.assertEqual(_values_close(None, 0, atol=1.0, rtol=1.0), (False, None, False))
        self.assertEqual(_values_close(0, None, atol=1.0, rtol=1.0), (False, None, False))
        self.assertEqual(_values_close(True, True, atol=0.0, rtol=0.0), (True, None, False))
        self.assertEqual(_values_close(True, False, atol=10.0, rtol=10.0), (False, None, False))
        self.assertEqual(_values_close(True, 1, atol=10.0, rtol=10.0), (False, None, False))
        self.assertEqual(_values_close(1, True, atol=10.0, rtol=10.0), (False, None, False))
        self.assertEqual(_values_close(False, 0.0, atol=10.0, rtol=10.0), (False, None, False))
        self.assertEqual(_values_close(0.0, False, atol=10.0, rtol=10.0), (False, None, False))
        self.assertEqual(_values_close("drive", "drive", atol=0.0, rtol=0.0), (True, None, False))
        self.assertEqual(_values_close("drive", "park", atol=10.0, rtol=10.0), (False, None, False))
        self.assertEqual(_values_close("1", 1, atol=10.0, rtol=10.0), (False, None, False))
        self.assertEqual(_values_close(float("inf"), float("inf"), atol=0.0, rtol=0.0), (True, None, False))
        self.assertEqual(_values_close(float("inf"), float("-inf"), atol=0.0, rtol=0.0), (False, None, False))
        self.assertEqual(_values_close(float("nan"), float("nan"), atol=10.0, rtol=10.0), (False, None, False))
        self.assertEqual(_values_close(800, float("inf"), atol=10.0, rtol=10.0), (False, None, False))
        self.assertEqual(_values_close(float("inf"), 800, atol=10.0, rtol=10.0), (False, None, False))
        self.assertEqual(_values_close(huge, float("inf"), atol=10.0, rtol=10.0), (False, None, False))
        self.assertEqual(_values_close(float("nan"), huge, atol=10.0, rtol=10.0), (False, None, False))

    def test_timeline_diff_end_to_end_normal_and_large_int_paths(self) -> None:
        # 1. manual_run.timeline.json fixture: 800 -> 776 at rtol=0.03, atol=0 across all 4 representations.
        fixture_path = _GUI_FIXTURES_DIR / "manual_run.timeline.json"
        base_doc = json.loads(fixture_path.read_text(encoding="utf-8"))
        self.assertEqual(base_doc["series"][0]["points"][0], [0, 800])
        for a_val, b_val in ((800, 776), (800, 776.0), (800.0, 776), (800.0, 776.0)):
            doc_a = copy.deepcopy(base_doc)
            doc_b = copy.deepcopy(base_doc)
            doc_a["series"][0]["points"][0][1] = a_val
            doc_b["series"][0]["points"][0][1] = b_val
            self.assertTrue(diff_timelines(doc_a, doc_b, atol=0.0, rtol=0.03)["identical"])
            self.assertTrue(diff_timelines(doc_b, doc_a, atol=0.0, rtol=0.03)["identical"])
            self.assertTrue(Timeline.from_dict(doc_a).diff(Timeline.from_dict(doc_b), atol=0.0, rtol=0.03)["identical"])
            self.assertTrue(Timeline.from_dict(doc_b).diff(Timeline.from_dict(doc_a), atol=0.0, rtol=0.03)["identical"])

        # 2. Large-int end-to-end reproduction through public Timeline.diff() and diff_timelines().
        tl_int_raw = _minimal_timeline(
            recorded_to_ms=10,
            variables=[{"name": "E.big", "participant": "E", "type": "real"}],
            series=[{"variable": "E.big", "source": "sampled", "encoding": "changes", "points": [[0, 10000000000000001]]}],
        )
        tl_flt_raw = _minimal_timeline(
            recorded_to_ms=10,
            variables=[{"name": "E.big", "participant": "E", "type": "real"}],
            series=[{"variable": "E.big", "source": "sampled", "encoding": "changes", "points": [[0, 1e16]]}],
        )
        d_fwd = diff_timelines(tl_int_raw, tl_flt_raw, atol=0.0, rtol=0.0)
        d_rev = diff_timelines(tl_flt_raw, tl_int_raw, atol=0.0, rtol=0.0)
        self.assertFalse(d_fwd["identical"])
        self.assertFalse(d_rev["identical"])
        self.assertEqual(d_fwd["variables"]["total"], 1)
        self.assertEqual(d_rev["variables"]["total"], 1)
        self.assertEqual(d_fwd["variables"]["items"][0]["max_abs_diff"], 1.0)
        self.assertEqual(d_rev["variables"]["items"][0]["max_abs_diff"], 1.0)

        tl_int = Timeline.from_dict(tl_int_raw)
        tl_flt = Timeline.from_dict(tl_flt_raw)
        self.assertFalse(tl_int.diff(tl_flt, atol=0.0, rtol=0.0)["identical"])
        self.assertTrue(tl_int.diff(tl_flt, atol=1.0, rtol=0.0)["identical"])
        self.assertTrue(tl_flt.diff(tl_int, atol=1.0, rtol=0.0)["identical"])
        self.assertTrue(diff_timelines(tl_int_raw, tl_flt_raw, atol=0.0, rtol=1e-16)["identical"])
        self.assertFalse(diff_timelines(tl_int_raw, tl_flt_raw, atol=0.0, rtol=1e-17)["identical"])

        # 3. Huge int vs float end-to-end stays strict RFC 8259 JSON without OverflowError.
        huge = 10**400
        tl_huge_raw = _minimal_timeline(
            recorded_to_ms=10,
            variables=[{"name": "E.big", "participant": "E", "type": "real"}],
            series=[{"variable": "E.big", "source": "sampled", "encoding": "changes", "points": [[0, huge]]}],
        )
        d_huge = diff_timelines(tl_huge_raw, tl_flt_raw, atol=0.0, rtol=0.0)
        self.assertFalse(d_huge["identical"])
        self.assertIsNone(d_huge["variables"]["items"][0]["max_abs_diff"])
        json.dumps(d_huge, allow_nan=False)
        self.assertTrue(diff_timelines(tl_huge_raw, tl_flt_raw, atol=0.0, rtol=1.0)["identical"])

        # 4. Offline CLI `python3 -S -m vehicle_sil_control timeline diff` on both X8-01 and R01 cases.
        env = dict(os.environ)
        env["PYTHONPATH"] = str(_PYTHON_DIR)
        with tempfile.TemporaryDirectory() as tmp:
            mod_manual = copy.deepcopy(base_doc)
            mod_manual["series"][0]["points"][0][1] = 776
            p_mod = pathlib.Path(tmp) / "manual_mod.timeline.json"
            p_int = pathlib.Path(tmp) / "big_int.timeline.json"
            p_flt = pathlib.Path(tmp) / "big_flt.timeline.json"
            p_mod.write_text(json.dumps(mod_manual), encoding="utf-8")
            p_int.write_text(json.dumps(tl_int_raw), encoding="utf-8")
            p_flt.write_text(json.dumps(tl_flt_raw), encoding="utf-8")

            r_ok = subprocess.run(
                [
                    sys.executable,
                    "-S",
                    "-m",
                    "vehicle_sil_control",
                    "timeline",
                    "diff",
                    str(fixture_path),
                    str(p_mod),
                    "--atol",
                    "0",
                    "--rtol",
                    "0.03",
                    "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
            self.assertTrue(json.loads(r_ok.stdout)["identical"])

            r_big = subprocess.run(
                [
                    sys.executable,
                    "-S",
                    "-m",
                    "vehicle_sil_control",
                    "timeline",
                    "diff",
                    str(p_int),
                    str(p_flt),
                    "--atol",
                    "0",
                    "--rtol",
                    "0",
                    "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(r_big.returncode, 0, r_big.stderr)
            big_payload = json.loads(r_big.stdout)
            self.assertFalse(big_payload["identical"])
            self.assertEqual(big_payload["variables"]["items"][0]["max_abs_diff"], 1.0)


class TimelineFormat4GapsAndGenerationsTest(unittest.TestCase):
    """Tests for format 4, peer_generations[], series[].gaps[], and gap-aware ZOH."""

    def test_format_versions_and_to_dict_roundtrip_without_downgrade(self) -> None:
        # Formats 2, 3, and 4 are all accepted; 1 and 5 are rejected.
        for fmt in (2, 3, 4):
            tl = Timeline.from_dict(_minimal_timeline(vehicle_sil_timeline=fmt))
            self.assertEqual(tl.source_format, fmt)
            dumped = tl.to_dict()
            self.assertEqual(dumped["vehicle_sil_timeline"], 4)
            self.assertNotIn("peer_generations", dumped)

        for bad_fmt in (0, 1, 5, 99, False, "4", 4.0):
            with self.assertRaises(TimelineError):
                Timeline.from_dict(_minimal_timeline(vehicle_sil_timeline=bad_fmt))

        # v4 timeline with peer_generations and series[].gaps preserves everything on to_dict().
        v4_raw = _minimal_timeline(
            vehicle_sil_timeline=4,
            recorded_to_ms=150.0,
            variables=[
                {"name": "Engine.rpm", "participant": "Engine", "type": "real", "watched": True},
                {"name": "Engine.temp", "participant": "Engine", "type": "real", "watched": True},
            ],
            series=[
                {
                    "variable": "Engine.rpm",
                    "source": "sampled",
                    "encoding": "changes",
                    "columns": ["at_ms", "value"],
                    "samples": 5,
                    "first_ms": 0.0,
                    "last_ms": 150.0,
                    "not_applied_from": None,
                    "points": [[0.0, 42], [80.0, 42]],
                    "gaps": [
                        {
                            "after_ms": 30.0,
                            "before_ms": 80.0,
                            "kind": "generation_changed",
                            "from_generation": 1,
                            "to_generation": 2,
                        }
                    ],
                },
                {
                    "variable": "Engine.temp",
                    "source": "sampled",
                    "encoding": "changes",
                    "columns": ["at_ms", "value"],
                    "samples": 2,
                    "first_ms": 0.0,
                    "last_ms": 150.0,
                    "not_applied_from": None,
                    "points": [[0.0, 20]],
                    "gaps": [],
                },
            ],
            peer_generations=[
                {
                    "participant": "Engine",
                    "generation": 1,
                    "first_step_ms": -0.0,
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
        tl = Timeline.from_dict(v4_raw)
        self.assertEqual(tl.source_format, 4)

        # Defensive-copy query helpers.
        pgs = tl.peer_generations()
        self.assertEqual(len(pgs), 2)
        self.assertEqual(pgs[0]["first_step_ms"], 0.0)
        self.assertGreater(math.copysign(1.0, pgs[0]["first_step_ms"]), 0.0)
        self.assertIsNone(pgs[1]["first_step_ms"])
        pgs[0]["reconnects"] = 999
        self.assertEqual(tl.peer_generations("Engine")[0]["reconnects"], 0)
        self.assertEqual(tl.peer_generations("Other"), [])

        gaps = tl.series_gaps("Engine.rpm")
        self.assertEqual(len(gaps), 1)
        gaps[0]["kind"] = "mutated"
        self.assertEqual(tl.series_gaps("Engine.rpm")[0]["kind"], "generation_changed")
        self.assertEqual(tl.series_gaps("Engine.rpm", source="written"), [])
        self.assertEqual(tl.series_gaps("Engine.temp"), [])
        self.assertEqual(tl.series_gaps("Missing.var"), [])

        with self.assertRaises(TimelineError):
            tl.peer_generations(123)  # type: ignore[arg-type]
        with self.assertRaises(TimelineError):
            tl.series_gaps("")
        with self.assertRaises(TimelineError):
            tl.series_gaps("Engine.rpm", source="")

        # to_dict() preserves v4, peer_generations, non-empty gaps, and omits empty gaps.
        dumped = tl.to_dict()
        self.assertEqual(dumped["vehicle_sil_timeline"], 4)
        self.assertEqual(len(dumped["peer_generations"]), 2)
        self.assertEqual(dumped["series"][0]["gaps"], tl.series_gaps("Engine.rpm"))
        self.assertNotIn("gaps", dumped["series"][1])
        tl_rt = Timeline.from_dict(dumped)
        self.assertTrue(tl.diff(tl_rt)["identical"])

    def test_gap_aware_zoh_value_at_window_and_multiple_trailing_gaps(self) -> None:
        raw = _minimal_timeline(
            vehicle_sil_timeline=4,
            recorded_to_ms=200.0,
            variables=[
                {"name": "Engine.rpm", "participant": "Engine", "type": "real", "watched": True},
                {"name": "Engine.mode", "participant": "Engine", "type": "integer", "watched": True},
            ],
            series=[
                {
                    "variable": "Engine.rpm",
                    "source": "sampled",
                    "encoding": "changes",
                    "columns": ["at_ms", "value"],
                    "samples": 10,
                    "first_ms": 0.0,
                    "last_ms": 200.0,
                    "not_applied_from": None,
                    "points": [[0.0, 42], [80.0, 42], [160.0, 42]],
                    "gaps": [
                        {
                            "after_ms": 30.0,
                            "before_ms": 80.0,
                            "kind": "generation_changed",
                            "from_generation": 1,
                            "to_generation": 2,
                        },
                        {
                            "after_ms": 120.0,
                            "before_ms": 160.0,
                            "kind": "disconnected",
                            "from_generation": 2,
                            "to_generation": 2,
                        },
                    ],
                },
                {
                    "variable": "Engine.mode",
                    "source": "sampled",
                    "encoding": "changes",
                    "columns": ["at_ms", "value"],
                    "samples": 4,
                    "first_ms": 0.0,
                    "last_ms": 200.0,
                    "not_applied_from": None,
                    "points": [[0.0, 7]],
                    "gaps": [
                        {
                            "after_ms": 30.0,
                            "before_ms": None,
                            "kind": "schema_incompatible",
                            "from_generation": 1,
                            "to_generation": None,
                        }
                    ],
                },
            ],
        )
        tl = Timeline.from_dict(raw)

        # Gap 1: (30, 80) — 30 ms returns Gen-1 value, 50 ms returns None (not 42, not 0), 80 ms returns Gen-2 value.
        self.assertEqual(tl.value_at("Engine.rpm", 0.0), 42)
        self.assertEqual(tl.value_at("Engine.rpm", 30.0), 42)
        self.assertIsNone(tl.value_at("Engine.rpm", 30.001))
        self.assertIsNone(tl.value_at("Engine.rpm", 50.0))
        self.assertIsNone(tl.value_at("Engine.rpm", 79.999))
        self.assertEqual(tl.value_at("Engine.rpm", 80.0), 42)
        self.assertEqual(tl.value_at("Engine.rpm", 100.0), 42)

        # Gap 2: (120, 160) — multiple gaps in one series.
        self.assertEqual(tl.value_at("Engine.rpm", 120.0), 42)
        self.assertIsNone(tl.value_at("Engine.rpm", 140.0))
        self.assertEqual(tl.value_at("Engine.rpm", 160.0), 42)
        self.assertEqual(tl.value_at("Engine.rpm", 200.0), 42)
        self.assertIsNone(tl.value_at("Engine.rpm", 200.1))

        # Trailing gap: (30, None) with schema_incompatible.
        self.assertEqual(tl.value_at("Engine.mode", 30.0), 7)
        self.assertIsNone(tl.value_at("Engine.mode", 30.1))
        self.assertIsNone(tl.value_at("Engine.mode", 50.0))
        self.assertIsNone(tl.value_at("Engine.mode", 200.0))

        # window() does not leak stale initial value across an unobserved gap and keeps dropped_gaps empty.
        w_in_gap = tl.window(from_ms=50.0, to_ms=100.0, variables=["Engine.rpm"])
        s_in_gap = w_in_gap["series"][0]
        self.assertIsNone(s_in_gap["initial"])
        self.assertEqual(s_in_gap["points"], [{"at_ms": 80.0, "value": 42}])
        self.assertEqual(s_in_gap["dropped_gaps"], [])
        self.assertEqual(len(s_in_gap["gaps"]), 1)
        self.assertEqual(s_in_gap["gaps"][0]["after_ms"], 30.0)

        w_at_end = tl.window(from_ms=30.0, to_ms=100.0, variables=["Engine.rpm"])
        self.assertEqual(w_at_end["series"][0]["initial"], {"at_ms": 0.0, "value": 42})

        w_after_gap = tl.window(from_ms=80.0, to_ms=110.0, variables=["Engine.rpm"])
        self.assertEqual(w_after_gap["series"][0]["initial"], {"at_ms": 80.0, "value": 42})
        self.assertEqual(w_after_gap["series"][0]["gaps"], [])

        # stats() inside a gap returns initial=None, final=None, points=0.
        st_gap = tl.stats(variables=["Engine.rpm"], from_ms=40.0, to_ms=70.0)["items"][0]
        self.assertIsNone(st_gap["initial"])
        self.assertIsNone(st_gap["final"])
        self.assertEqual(st_gap["points"], 0)
        self.assertEqual(st_gap["dropped_gaps"], [])

    def test_strict_validation_for_peer_generations_and_series_gaps(self) -> None:
        valid_pg = {
            "participant": "Engine",
            "generation": 1,
            "first_step_ms": 0.0,
            "first_step_origin": "zero",
            "reconnects": 0,
        }
        bad_pg_payloads = [
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations="bad"),
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations=None),
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations=[123]),
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations=[{**valid_pg, "participant": ""}]),
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations=[{**valid_pg, "generation": 0}]),
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations=[{**valid_pg, "generation": True}]),
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations=[{**valid_pg, "generation": 1.0}]),
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations=[{**valid_pg, "first_step_ms": -0.1}]),
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations=[{**valid_pg, "first_step_ms": float("nan")}]),
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations=[{**valid_pg, "first_step_ms": float("inf")}]),
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations=[{**valid_pg, "first_step_ms": True}]),
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations=[{**valid_pg, "first_step_origin": ""}]),
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations=[{**valid_pg, "reconnects": -1}]),
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations=[{**valid_pg, "reconnects": True}]),
            _minimal_timeline(vehicle_sil_timeline=4, peer_generations=[valid_pg, dict(valid_pg)]),
            _minimal_timeline(
                vehicle_sil_timeline=4,
                peer_generations=[{k: v for k, v in valid_pg.items() if k != "reconnects"}],
            ),
        ]
        for bad in bad_pg_payloads:
            with self.assertRaises(TimelineError):
                Timeline.from_dict(bad)

        valid_gap = {
            "after_ms": 30.0,
            "before_ms": 80.0,
            "kind": "generation_changed",
            "from_generation": 1,
            "to_generation": 2,
        }
        def _with_gaps(gaps: Any) -> dict[str, Any]:
            return _minimal_timeline(
                vehicle_sil_timeline=4,
                variables=[{"name": "Engine.rpm", "participant": "Engine", "type": "real"}],
                series=[{
                    "variable": "Engine.rpm",
                    "source": "sampled",
                    "encoding": "changes",
                    "points": [[0.0, 42], [80.0, 42]],
                    "gaps": gaps,
                }],
            )

        bad_gap_payloads = [
            _with_gaps("bad"),
            _with_gaps(None),
            _with_gaps([123]),
            _with_gaps([{**valid_gap, "after_ms": -1.0}]),
            _with_gaps([{**valid_gap, "after_ms": float("nan")}]),
            _with_gaps([{**valid_gap, "after_ms": True}]),
            _with_gaps([{**valid_gap, "before_ms": 20.0}]),
            _with_gaps([{**valid_gap, "before_ms": float("inf")}]),
            _with_gaps([{**valid_gap, "before_ms": False}]),
            _with_gaps([{**valid_gap, "kind": ""}]),
            _with_gaps([{**valid_gap, "kind": 123}]),
            _with_gaps([{**valid_gap, "from_generation": 0}]),
            _with_gaps([{**valid_gap, "from_generation": True}]),
            _with_gaps([{**valid_gap, "to_generation": 0}]),
            _with_gaps([{**valid_gap, "to_generation": False}]),
            _with_gaps([{k: v for k, v in valid_gap.items() if k != "kind"}]),
        ]
        for bad in bad_gap_payloads:
            with self.assertRaises(TimelineError):
                Timeline.from_dict(bad)

        # v2 and v3 timelines MUST reject v4-only peer_generations and series[].gaps (even when empty).
        for legacy_fmt in (2, 3):
            for bad_legacy in (
                _minimal_timeline(vehicle_sil_timeline=legacy_fmt, peer_generations=[valid_pg]),
                _minimal_timeline(vehicle_sil_timeline=legacy_fmt, peer_generations=[]),
                _minimal_timeline(
                    vehicle_sil_timeline=legacy_fmt,
                    variables=[{"name": "Engine.rpm", "participant": "Engine", "type": "real"}],
                    series=[{
                        "variable": "Engine.rpm",
                        "source": "sampled",
                        "encoding": "changes",
                        "points": [[0.0, 42], [80.0, 42]],
                        "gaps": [valid_gap],
                    }],
                ),
                _minimal_timeline(
                    vehicle_sil_timeline=legacy_fmt,
                    variables=[{"name": "Engine.rpm", "participant": "Engine", "type": "real"}],
                    series=[{
                        "variable": "Engine.rpm",
                        "source": "sampled",
                        "encoding": "changes",
                        "points": [[0.0, 42]],
                        "gaps": [],
                    }],
                ),
            ):
                with self.subTest(legacy_fmt=legacy_fmt, keys=sorted(bad_legacy)):
                    with self.assertRaises(TimelineError):
                        Timeline.from_dict(bad_legacy)

        # to_dict() never downgrades a v4 document or any timeline with peer_generations/gaps,
        # even if a fault with network_kind=None is present internally.
        tl_v4 = Timeline.from_dict(
            _minimal_timeline(
                vehicle_sil_timeline=4,
                peer_generations=[valid_pg],
                variables=[{"name": "Engine.rpm", "participant": "Engine", "type": "real"}],
                series=[{
                    "variable": "Engine.rpm",
                    "source": "sampled",
                    "encoding": "changes",
                    "points": [[0.0, 42], [80.0, 42]],
                    "gaps": [valid_gap],
                }],
            )
        )
        tl_v4._faults.append({
            "index": 0,
            "placement": "ecu_gate",
            "network": "LIN_BODY",
            "network_kind": None,
            "participant": "Engine",
            "controller": None,
            "direction": "rx",
            "requested_start_ms": 10,
            "requested_end_ms": 20,
            "effective_start_ms": 10.0,
            "effective_end_ms": 20.0,
            "end_reason": "cleared",
            "drop_counts": {"tx_canceled": None, "rx_suppressed": None},
            "matched_controllers": 1,
            "applied": True,
        })
        dumped_v4 = tl_v4.to_dict()
        self.assertEqual(dumped_v4["vehicle_sil_timeline"], 4)
        self.assertEqual(dumped_v4["peer_generations"], [valid_pg])
        self.assertEqual(dumped_v4["series"][0]["gaps"], [valid_gap])

    def test_confirmation_order_in_cli_views_and_roundtrip(self) -> None:
        events = [
            {"at_ms": 80.0, "participant": "Engine", "level": "info", "text": f"Runner: ECU {action} confirmed"}
            for action in ("stop", "start", "stop")
        ]
        events.append({"at_ms": 80.0, "participant": "Engine", "level": "warning",
                       "text": "Runner: forced ECU stop confirmed"})
        tl = Timeline.from_dict(_minimal_timeline(
            vehicle_sil_timeline=4, recorded_to_ms=80.0, recording={"events": True}, events=events,
        ))
        self.assertEqual(tl.to_dict()["events"], events)
        restored = Timeline.from_dict(tl.to_dict())
        self.assertEqual(restored.events()["items"], events)
        self.assertTrue(diff_timelines(tl, restored)["identical"])
        for display, data, expected in (
            (_print_timeline_summary, tl.summary(), events[-1:]),
            (_print_timeline_window, tl.window(from_ms=80.0, to_ms=80.0, include_events=True), events),
            (_print_timeline_events, tl.events(participant="Engine"), events),
        ):
            with self.subTest(display=display.__name__):
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf):
                    display(data)
                rows = [line for line in buf.getvalue().splitlines() if "Runner: " in line]
                self.assertEqual([line[line.index("Runner: "):] for line in rows], [e["text"] for e in expected])
                for row, event in zip(rows, expected, strict=True):
                    self.assertIn("80 ms", row)
                    self.assertIn("Engine", row)
                    self.assertIn(event["level"], row)

    def test_event_generation_roundtrip_validation_and_v4_preservation(self) -> None:
        # Timeline.events() must not introduce a new generation filter parameter.
        self.assertNotIn("generation", inspect.signature(Timeline.events).parameters)

        # v4 reload/round-trip preserves events[].generation and omits key when absent.
        raw_v4 = _minimal_timeline(
            vehicle_sil_timeline=4,
            recording={"events": True},
            events=[
                {"at_ms": 10.0, "participant": "Engine", "level": "info", "text": "boot", "generation": 1},
                {"at_ms": 80.0, "participant": "Engine", "level": "warning", "text": "boot", "generation": 2},
                {"at_ms": 90.0, "participant": "Engine", "level": "info", "text": "untagged"},
            ],
        )
        tl = Timeline.from_dict(raw_v4)
        self.assertEqual(tl.source_format, 4)
        ev_items = tl.events()["items"]
        self.assertEqual(ev_items[0]["generation"], 1)
        self.assertEqual(ev_items[1]["generation"], 2)
        self.assertNotIn("generation", ev_items[2])

        # to_dict() preserves v4 when only events[].generation is present (never silently downgrades),
        # even if an internal fault has network_kind=None.
        tl._faults.append({
            "index": 0,
            "placement": "ecu_gate",
            "network": "LIN_BODY",
            "network_kind": None,
            "participant": "Engine",
            "controller": None,
            "direction": "rx",
            "requested_start_ms": 10,
            "requested_end_ms": 20,
            "effective_start_ms": 10.0,
            "effective_end_ms": 20.0,
            "end_reason": "cleared",
            "drop_counts": {"tx_canceled": None, "rx_suppressed": None},
            "matched_controllers": 1,
            "applied": True,
        })
        dumped = tl.to_dict()
        self.assertEqual(dumped["vehicle_sil_timeline"], 4)
        self.assertEqual(dumped["events"][0]["generation"], 1)
        self.assertEqual(dumped["events"][1]["generation"], 2)
        self.assertNotIn("generation", dumped["events"][2])

        # v2 and v3 explicitly reject events[].generation.
        for legacy_fmt in (2, 3):
            for bad_gen in (1, None):
                bad_legacy = _minimal_timeline(
                    vehicle_sil_timeline=legacy_fmt,
                    events=[
                        {
                            "at_ms": 10.0,
                            "participant": "Engine",
                            "level": "info",
                            "text": "boot",
                            "generation": bad_gen,
                        }
                    ],
                )
                with self.subTest(legacy_fmt=legacy_fmt, bad_gen=bad_gen):
                    with self.assertRaises(ValueError):
                        Timeline.from_dict(bad_legacy)

        # v4 rejects invalid events[].generation values.
        for bad_val in (None, 0, -1, True, False, 1.0, 1.5, "1"):
            bad_v4 = _minimal_timeline(
                vehicle_sil_timeline=4,
                events=[
                    {
                        "at_ms": 10.0,
                        "participant": "Engine",
                        "level": "info",
                        "text": "boot",
                        "generation": bad_val,
                    }
                ],
            )
            with self.subTest(bad_val=bad_val):
                with self.assertRaises(TimelineError):
                    Timeline.from_dict(bad_v4)

    def test_event_generation_cli_text_display_summary_window_events(self) -> None:
        # No new --generation flag added to timeline subcommands.
        parser = _build_parser()
        with self.assertRaises(SystemExit):
            with contextlib.redirect_stderr(io.StringIO()):
                parser.parse_args(["timeline", "events", "dummy.json", "--generation", "1"])

        raw_v4 = _minimal_timeline(
            vehicle_sil_timeline=4,
            recorded_to_ms=100.0,
            recording={"events": True},
            events=[
                {"at_ms": 10.0, "participant": "Engine", "level": "warning", "text": "boot", "generation": 1},
                {"at_ms": 80.0, "participant": "Engine", "level": "error", "text": "boot", "generation": 2},
                {"at_ms": 90.0, "participant": "Body", "level": "warning", "text": "legacy warn"},
            ],
        )
        tl = Timeline.from_dict(raw_v4)

        buf_summary = io.StringIO()
        with contextlib.redirect_stdout(buf_summary):
            _print_timeline_summary(tl.summary())
        out_summary = buf_summary.getvalue()
        self.assertIn("[10 ms] Engine (gen 1) warning: boot", out_summary)
        self.assertIn("[80 ms] Engine (gen 2) error: boot", out_summary)
        self.assertIn("[90 ms] Body warning: legacy warn", out_summary)
        self.assertNotIn("Body (gen", out_summary)

        buf_window = io.StringIO()
        with contextlib.redirect_stdout(buf_window):
            _print_timeline_window(tl.window(from_ms=0.0, to_ms=100.0, include_events=True))
        out_window = buf_window.getvalue()
        self.assertIn("10 ms\tEngine (gen 1)\twarning\tboot", out_window)
        self.assertIn("80 ms\tEngine (gen 2)\terror\tboot", out_window)
        self.assertIn("90 ms\tBody\twarning\tlegacy warn", out_window)
        self.assertNotIn("Body (gen", out_window)

        buf_events = io.StringIO()
        with contextlib.redirect_stdout(buf_events):
            _print_timeline_events(tl.events())
        out_events = buf_events.getvalue()
        self.assertIn("10 ms\tEngine (gen 1)\twarning\tboot", out_events)
        self.assertIn("80 ms\tEngine (gen 2)\terror\tboot", out_events)
        self.assertIn("90 ms\tBody\twarning\tlegacy warn", out_events)
        self.assertNotIn("Body (gen", out_events)

        # Verify python -S CLI text and JSON modes end-to-end.
        env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
        with tempfile.TemporaryDirectory() as tmpdir:
            p = pathlib.Path(tmpdir) / "gen_events.timeline.json"
            p.write_text(json.dumps(raw_v4), encoding="utf-8")
            for subcmd in ("summary", "window", "events"):
                proc = subprocess.run(
                    [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", subcmd, str(p)],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertIn("Engine (gen 1)", proc.stdout)
                self.assertIn("Engine (gen 2)", proc.stdout)
                self.assertNotIn("Body (gen", proc.stdout)

            proc_json = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "events", str(p), "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_json.returncode, 0, proc_json.stderr)
            parsed = json.loads(proc_json.stdout)
            self.assertEqual(parsed["items"][0]["generation"], 1)
            self.assertEqual(parsed["items"][1]["generation"], 2)
            self.assertNotIn("generation", parsed["items"][2])

    def test_end_to_end_v4_offline_correlation_across_restart_gap_and_can_frames(self) -> None:
        can_frames = [
            {"at_ms": 20.0, "network": "J1939_CAN", "id": 0x0CF00400, "extended": True, "dlc": 8, "data": "1122334455667788"},
            {"at_ms": 50.0, "network": "J1939_CAN", "id": 0x18FEF100, "extended": True, "dlc": 8, "data": "0102030405060708"},
            {"at_ms": 80.0, "network": "J1939_CAN", "id": 0x0CF00400, "extended": True, "dlc": 8, "data": "1122334455667788"},
        ]

        restart_raw = _minimal_timeline(
            vehicle_sil_timeline=4,
            recorded_to_ms=100.0,
            recording={"events": True},
            variables=[{"name": "Engine.rpm", "participant": "Engine", "type": "real", "watched": True}],
            series=[
                {
                    "variable": "Engine.rpm",
                    "source": "sampled",
                    "encoding": "changes",
                    "columns": ["at_ms", "value"],
                    "samples": 6,
                    "first_ms": 0.0,
                    "last_ms": 100.0,
                    "not_applied_from": None,
                    "points": [[0.0, 1200], [80.0, 1200]],
                    "gaps": [
                        {
                            "after_ms": 30.0,
                            "before_ms": 80.0,
                            "kind": "generation_changed",
                            "from_generation": 1,
                            "to_generation": 2,
                        }
                    ],
                }
            ],
            peer_generations=[
                {"participant": "Engine", "generation": 1, "first_step_ms": 0.0, "first_step_origin": "zero", "reconnects": 0},
                {"participant": "Engine", "generation": 2, "first_step_ms": 80.0, "first_step_origin": "unknown", "reconnects": 0},
            ],
            events=[
                {"at_ms": 20.0, "participant": "Engine", "level": "info", "text": "running", "generation": 1},
                {"at_ms": 80.0, "participant": "Engine", "level": "info", "text": "running", "generation": 2},
            ],
            can_frames=can_frames,
        )

        reconnect_raw = _minimal_timeline(
            vehicle_sil_timeline=4,
            recorded_to_ms=100.0,
            recording={"events": True},
            variables=[{"name": "Engine.rpm", "participant": "Engine", "type": "real", "watched": True}],
            series=[
                {
                    "variable": "Engine.rpm",
                    "source": "sampled",
                    "encoding": "changes",
                    "columns": ["at_ms", "value"],
                    "samples": 6,
                    "first_ms": 0.0,
                    "last_ms": 100.0,
                    "not_applied_from": None,
                    "points": [[0.0, 1200], [80.0, 1200]],
                    "gaps": [
                        {
                            "after_ms": 30.0,
                            "before_ms": 80.0,
                            "kind": "disconnected",
                            "from_generation": 1,
                            "to_generation": 1,
                        }
                    ],
                }
            ],
            peer_generations=[
                {"participant": "Engine", "generation": 1, "first_step_ms": 0.0, "first_step_origin": "zero", "reconnects": 1},
            ],
            events=[
                {"at_ms": 20.0, "participant": "Engine", "level": "info", "text": "running", "generation": 1},
                {"at_ms": 80.0, "participant": "Engine", "level": "info", "text": "running", "generation": 1},
            ],
            can_frames=can_frames,
        )

        continuous_raw = _minimal_timeline(
            vehicle_sil_timeline=4,
            recorded_to_ms=100.0,
            recording={"events": True},
            variables=[{"name": "Engine.rpm", "participant": "Engine", "type": "real", "watched": True}],
            series=[
                {
                    "variable": "Engine.rpm",
                    "source": "sampled",
                    "encoding": "changes",
                    "columns": ["at_ms", "value"],
                    "samples": 11,
                    "first_ms": 0.0,
                    "last_ms": 100.0,
                    "not_applied_from": None,
                    "points": [[0.0, 1200]],
                }
            ],
            peer_generations=[
                {"participant": "Engine", "generation": 1, "first_step_ms": 0.0, "first_step_origin": "zero", "reconnects": 0},
            ],
            events=[
                {"at_ms": 20.0, "participant": "Engine", "level": "info", "text": "running", "generation": 1},
                {"at_ms": 80.0, "participant": "Engine", "level": "info", "text": "running", "generation": 1},
            ],
            can_frames=can_frames,
        )

        with tempfile.TemporaryDirectory() as tmpdir:
            restart_path = pathlib.Path(tmpdir) / "restart.timeline.json"
            restart_path.write_text(json.dumps(restart_raw), encoding="utf-8")
            with Timeline.load(restart_path) as tl_restart:
                # Round-trip preserves v4 metadata and events[].generation.
                rt = tl_restart.to_dict()
                self.assertEqual(rt["vehicle_sil_timeline"], 4)
                self.assertEqual([ev["generation"] for ev in rt["events"]], [1, 2])

                # Full window correlates signal gaps, Gen 1/Gen 2 events, and CAN bus-observed timestamps.
                full_win = tl_restart.window(from_ms=0.0, to_ms=100.0, include_events=True, include_can=True)
                self.assertEqual(len(full_win["series"][0]["gaps"]), 1)
                self.assertEqual(full_win["series"][0]["gaps"][0]["kind"], "generation_changed")
                self.assertEqual(
                    [(ev["at_ms"], ev["participant"], ev["generation"]) for ev in full_win["events"]["items"]],
                    [(20.0, "Engine", 1), (80.0, "Engine", 2)],
                )
                self.assertEqual(
                    [fr["at_ms"] for fr in full_win["can_frames"]["items"]],
                    [20.0, 50.0, 80.0],
                )
                # CAN frames never fabricate sender, participant, or generation fields.
                for fr in full_win["can_frames"]["items"]:
                    self.assertNotIn("sender", fr)
                    self.assertNotIn("participant", fr)
                    self.assertNotIn("generation", fr)

                # Inside the unobserved gap (30, 80): no fabricated 0 or Gen 1 carry-over; bus CAN frame still aligns.
                self.assertIsNone(tl_restart.value_at("Engine.rpm", 50.0))
                gap_win = tl_restart.window(from_ms=40.0, to_ms=70.0, include_events=True, include_can=True)
                self.assertIsNone(gap_win["series"][0]["initial"])
                self.assertEqual(gap_win["series"][0]["points"], [])
                self.assertEqual(gap_win["events"]["items"], [])
                self.assertEqual([fr["at_ms"] for fr in gap_win["can_frames"]["items"]], [50.0])
                self.assertNotIn("sender", gap_win["can_frames"]["items"][0])
                self.assertNotIn("participant", gap_win["can_frames"]["items"][0])
                self.assertNotIn("generation", gap_win["can_frames"]["items"][0])

                # diff_timelines distinguishes restart from both continuous run and same-generation reconnect.
                d_vs_cont = diff_timelines(continuous_raw, tl_restart)
                self.assertFalse(d_vs_cont["identical"])
                self.assertEqual(d_vs_cont["variables"]["total"], 1)
                self.assertEqual(d_vs_cont["gaps"]["total"], 1)
                self.assertEqual(d_vs_cont["peer_generations"]["total"], 1)
                self.assertEqual(d_vs_cont["events"]["total"], 2)
                self.assertEqual(d_vs_cont["events"]["only_before"][0]["generation"], 1)
                self.assertEqual(d_vs_cont["events"]["only_after"][0]["generation"], 2)
                self.assertEqual(d_vs_cont["can"]["total"], 0)

                d_vs_reconn = diff_timelines(reconnect_raw, tl_restart)
                self.assertFalse(d_vs_reconn["identical"])
                self.assertEqual(d_vs_reconn["variables"]["total"], 0)
                self.assertEqual(d_vs_reconn["gaps"]["total"], 1)
                self.assertEqual(d_vs_reconn["peer_generations"]["total"], 2)
                self.assertEqual(d_vs_reconn["events"]["total"], 2)
                self.assertEqual(d_vs_reconn["events"]["only_before"][0]["generation"], 1)
                self.assertEqual(d_vs_reconn["events"]["only_after"][0]["generation"], 2)
                self.assertEqual(d_vs_reconn["can"]["total"], 0)

    def test_event_generation_forget_peer_gen1_and_numeric_contract(self) -> None:
        max_safe = (1 << 53) - 1
        above_safe = 1 << 53

        # (a) Unregistered peer disconnect -> explicit ForgetPeer -> same-name gen 1 rejoin:
        # consecutive gen 1 events (including identical entries) stay in array order without overwrite/drop.
        forget_rejoin_events = [
            {"at_ms": 10.0, "participant": "TempPeer", "level": "info", "text": "joined", "generation": 1},
            {"at_ms": 20.0, "participant": "TempPeer", "level": "warning", "text": "disconnected", "generation": 1},
            {"at_ms": 30.0, "participant": "TempPeer", "level": "info", "text": "joined", "generation": 1},
            {"at_ms": 30.0, "participant": "TempPeer", "level": "info", "text": "joined", "generation": 1},
        ]
        forget_rejoin_raw = _minimal_timeline(
            vehicle_sil_timeline=4,
            recorded_to_ms=50.0,
            recording={"events": True},
            events=forget_rejoin_events,
        )

        # (b) Emitter interoperability range (1, 2, 2**53 - 1) round-trips as strict int without decimal points.
        interop_raw = _minimal_timeline(
            vehicle_sil_timeline=4,
            recorded_to_ms=50.0,
            recording={"events": True},
            peer_generations=[
                {
                    "participant": "RegA",
                    "generation": 1,
                    "first_step_ms": 0.0,
                    "first_step_origin": "zero",
                    "reconnects": 0,
                },
                {
                    "participant": "RegA",
                    "generation": max_safe,
                    "first_step_ms": 20.0,
                    "first_step_origin": "unknown",
                    "reconnects": 0,
                },
            ],
            events=[
                {"at_ms": 10.0, "participant": "RegA", "level": "info", "text": "g1", "generation": 1},
                {"at_ms": 20.0, "participant": "RegA", "level": "info", "text": "g2", "generation": 2},
                {"at_ms": 30.0, "participant": "RegA", "level": "info", "text": "gmax", "generation": max_safe},
            ],
        )

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = pathlib.Path(tmpdir)
            rejoin_path = tmp / "rejoin.timeline.json"
            rejoin_path.write_text(json.dumps(forget_rejoin_raw), encoding="utf-8")
            with Timeline.load(rejoin_path) as tl_rejoin:
                self.assertEqual(tl_rejoin.to_dict()["events"], forget_rejoin_events)
                ev_res = tl_rejoin.events()
                self.assertEqual(ev_res["total"], len(forget_rejoin_events))
                self.assertEqual(ev_res["items"], forget_rejoin_events)

            interop_path = tmp / "interop.timeline.json"
            interop_path.write_text(json.dumps(interop_raw), encoding="utf-8")
            with Timeline.load(interop_path) as tl_interop:
                dumped = tl_interop.to_dict()
                dumped_json = json.dumps(dumped)
            for literal in (
                '"generation": 1,',
                f'"generation": {max_safe},',
                '"generation": 1}',
                '"generation": 2}',
                f'"generation": {max_safe}}}',
            ):
                self.assertIn(literal, dumped_json)
            self.assertNotIn(f"{max_safe}.", dumped_json)
            reparsed = json.loads(dumped_json)
            self.assertEqual([ev["generation"] for ev in reparsed["events"]], [1, 2, max_safe])
            self.assertTrue(all(type(ev["generation"]) is int for ev in reparsed["events"]))
            self.assertEqual([pg["generation"] for pg in reparsed["peer_generations"]], [1, max_safe])
            self.assertTrue(all(type(pg["generation"]) is int for pg in reparsed["peer_generations"]))

            # (c) Python per-layer contract: accepts 2**53 - 1 and 2**53 as strict int; rejects 1.0 (float) and bool.
            for accepted in (max_safe, above_safe):
                with self.subTest(accepted=accepted):
                    ok_doc = _minimal_timeline(
                        vehicle_sil_timeline=4,
                        recorded_to_ms=20.0,
                        recording={"events": True},
                        peer_generations=[
                            {
                                "participant": "RegA",
                                "generation": accepted,
                                "first_step_ms": 0.0,
                                "first_step_origin": "zero",
                                "reconnects": 0,
                            }
                        ],
                        events=[
                            {
                                "at_ms": 10.0,
                                "participant": "RegA",
                                "level": "info",
                                "text": "large",
                                "generation": accepted,
                            }
                        ],
                    )
                    tl_ok = Timeline.from_dict(ok_doc)
                    ev_gen = tl_ok.to_dict()["events"][0]["generation"]
                    pg_gen = tl_ok.to_dict()["peer_generations"][0]["generation"]
                    self.assertIs(type(ev_gen), int)
                    self.assertIs(type(pg_gen), int)
                    self.assertEqual(ev_gen, accepted)
                    self.assertEqual(pg_gen, accepted)

            for field in ("events", "peer_generations"):
                for bad_val in (1.0, True, False):
                    with self.subTest(field=field, bad_val=bad_val):
                        if field == "events":
                            bad_doc = _minimal_timeline(
                                vehicle_sil_timeline=4,
                                events=[
                                    {
                                        "at_ms": 10.0,
                                        "participant": "RegA",
                                        "level": "info",
                                        "text": "bad",
                                        "generation": bad_val,
                                    }
                                ],
                            )
                        else:
                            bad_doc = _minimal_timeline(
                                vehicle_sil_timeline=4,
                                peer_generations=[
                                    {
                                        "participant": "RegA",
                                        "generation": bad_val,
                                        "first_step_ms": 0.0,
                                        "first_step_origin": "zero",
                                        "reconnects": 0,
                                    }
                                ],
                            )
                        with self.assertRaises(TimelineError):
                            Timeline.from_dict(bad_doc)

            # JSON text 1.0 decodes to float in Python and is rejected by Timeline.load.
            float_json_path = tmp / "float_gen.timeline.json"
            float_json_text = json.dumps(
                _minimal_timeline(
                    vehicle_sil_timeline=4,
                    events=[
                        {"at_ms": 10.0, "participant": "RegA", "level": "info", "text": "f", "generation": 1}
                    ],
                )
            ).replace('"generation": 1', '"generation": 1.0', 1)
            float_json_path.write_text(float_json_text, encoding="utf-8")
            with self.assertRaises(TimelineError):
                Timeline.load(float_json_path)

    def test_event_generation_reset_validation_roundtrip_and_controls(self) -> None:
        from vehicle_sil_control.__main__ import _print_timeline_diff

        max_safe = (1 << 53) - 1
        above_safe = 1 << 53

        # 1. Strict int validation: accepts 1, 2**53 - 1, and 2**53 when format >= 4 and generation is present.
        for accepted in (1, max_safe, above_safe):
            with self.subTest(accepted=accepted):
                ok_doc = _minimal_timeline(
                    vehicle_sil_timeline=4,
                    recorded_to_ms=20.0,
                    recording={"events": True},
                    events=[
                        {
                            "at_ms": 10.0,
                            "participant": "TempA",
                            "level": "info",
                            "text": "joined",
                            "generation": 1,
                            "generation_reset": accepted,
                        }
                    ],
                )
                tl_ok = Timeline.from_dict(ok_doc)
                rt_ev = tl_ok.to_dict()["events"][0]
                self.assertIs(type(rt_ev["generation_reset"]), int)
                self.assertEqual(rt_ev["generation_reset"], accepted)
                self.assertEqual(tl_ok.events()["items"][0]["generation_reset"], accepted)

        # 2. Rejects 0, negative, float 1.0, bool, None, and string.
        for bad_val in (0, -1, 1.0, True, False, None, "1"):
            with self.subTest(bad_val=bad_val):
                bad_doc = _minimal_timeline(
                    vehicle_sil_timeline=4,
                    events=[
                        {
                            "at_ms": 10.0,
                            "participant": "TempA",
                            "level": "info",
                            "text": "bad",
                            "generation": 1,
                            "generation_reset": bad_val,
                        }
                    ],
                )
                with self.assertRaises(TimelineError):
                    Timeline.from_dict(bad_doc)

        # 3. Rejects generation_reset without generation (format 4) and on format 2/3.
        with self.assertRaises(TimelineError):
            Timeline.from_dict(
                _minimal_timeline(
                    vehicle_sil_timeline=4,
                    events=[
                        {
                            "at_ms": 10.0,
                            "participant": "TempA",
                            "level": "info",
                            "text": "no-gen",
                            "generation_reset": 1,
                        }
                    ],
                )
            )
        for legacy_fmt in (2, 3):
            with self.subTest(legacy_fmt=legacy_fmt):
                with self.assertRaises(TimelineError):
                    Timeline.from_dict(
                        _minimal_timeline(
                            vehicle_sil_timeline=legacy_fmt,
                            events=[
                                {
                                    "at_ms": 10.0,
                                    "participant": "TempA",
                                    "level": "info",
                                    "text": "legacy",
                                    "generation": 1,
                                    "generation_reset": 1,
                                }
                            ],
                        )
                    )

        with tempfile.TemporaryDirectory(prefix="vehicle-sil-gen-reset-") as tmpdir:
            tmp = pathlib.Path(tmpdir)

            # JSON text 1.0 decodes to float in Python and is rejected by Timeline.load.
            float_json_path = tmp / "float_reset.timeline.json"
            float_json_text = json.dumps(
                _minimal_timeline(
                    vehicle_sil_timeline=4,
                    events=[
                        {
                            "at_ms": 10.0,
                            "participant": "TempA",
                            "level": "info",
                            "text": "f",
                            "generation": 1,
                            "generation_reset": 1,
                        }
                    ],
                )
            ).replace('"generation_reset": 1', '"generation_reset": 1.0', 1)
            float_json_path.write_text(float_json_text, encoding="utf-8")
            with self.assertRaises(TimelineError):
                Timeline.load(float_json_path)

            # 4. Round-trip preserves present generation_reset without decimal points and never fabricates when omitted.
            rt_doc = _minimal_timeline(
                vehicle_sil_timeline=4,
                recorded_to_ms=40.0,
                recording={"events": True},
                events=[
                    {"at_ms": 10.0, "participant": "TempA", "level": "warning", "text": "pre", "generation": 1},
                    {
                        "at_ms": 20.0,
                        "participant": "TempA",
                        "level": "warning",
                        "text": "post",
                        "generation": 1,
                        "generation_reset": 1,
                    },
                    {
                        "at_ms": 30.0,
                        "participant": "TempA",
                        "level": "info",
                        "text": "max",
                        "generation": 1,
                        "generation_reset": max_safe,
                    },
                ],
            )
            rt_path = tmp / "rt.timeline.json"
            rt_path.write_text(json.dumps(rt_doc), encoding="utf-8")
            with Timeline.load(rt_path) as tl_rt:
                dumped = tl_rt.to_dict()
                dumped_json = json.dumps(dumped)
            self.assertNotIn("generation_reset", dumped["events"][0])
            self.assertEqual(dumped["events"][1]["generation_reset"], 1)
            self.assertEqual(dumped["events"][2]["generation_reset"], max_safe)
            self.assertIs(type(dumped["events"][1]["generation_reset"]), int)
            self.assertIs(type(dumped["events"][2]["generation_reset"]), int)
            self.assertIn('"generation_reset": 1}', dumped_json)
            self.assertIn(f'"generation_reset": {max_safe}}}', dumped_json)
            self.assertNotIn(f"{max_safe}.", dumped_json)

            # 5. Control (a): A pre-deletion (gen=1) vs A post-deletion (gen=1, reset=1) across diff and CLI views.
            pre_a = _minimal_timeline(
                vehicle_sil_timeline=4,
                recorded_to_ms=50.0,
                recording={"events": True},
                events=[
                    {"at_ms": 10.0, "participant": "TempA", "level": "warning", "text": "ready", "generation": 1},
                ],
            )
            post_a = _minimal_timeline(
                vehicle_sil_timeline=4,
                recorded_to_ms=50.0,
                recording={"events": True},
                events=[
                    {
                        "at_ms": 10.0,
                        "participant": "TempA",
                        "level": "warning",
                        "text": "ready",
                        "generation": 1,
                        "generation_reset": 1,
                    },
                ],
            )
            d_a = diff_timelines(pre_a, post_a)
            self.assertFalse(d_a["identical"])
            self.assertEqual(d_a["events"]["total"], 2)
            self.assertNotIn("generation_reset", d_a["events"]["only_before"][0])
            self.assertEqual(d_a["events"]["only_after"][0]["generation_reset"], 1)

            pre_path = tmp / "pre_a.timeline.json"
            post_path = tmp / "post_a.timeline.json"
            pre_path.write_text(json.dumps(pre_a), encoding="utf-8")
            post_path.write_text(json.dumps(post_a), encoding="utf-8")
            with Timeline.load(pre_path) as tl_pre, Timeline.load(post_path) as tl_post:
                for label, printer, arg_pre, arg_post in (
                    ("summary", _print_timeline_summary, tl_pre.summary(), tl_post.summary()),
                    ("window", _print_timeline_window, tl_pre.window(from_ms=0.0, to_ms=50.0, include_events=True), tl_post.window(from_ms=0.0, to_ms=50.0, include_events=True)),
                    ("events", _print_timeline_events, tl_pre.events(), tl_post.events()),
                ):
                    with self.subTest(view=label):
                        buf_pre = io.StringIO()
                        buf_post = io.StringIO()
                        with contextlib.redirect_stdout(buf_pre):
                            printer(arg_pre)
                        with contextlib.redirect_stdout(buf_post):
                            printer(arg_post)
                        self.assertIn("TempA (gen 1)", buf_pre.getvalue())
                        self.assertNotIn("reset ", buf_pre.getvalue())
                        self.assertIn("TempA (gen 1, reset 1)", buf_post.getvalue())
            buf_diff = io.StringIO()
            with contextlib.redirect_stdout(buf_diff):
                _print_timeline_diff(d_a)
            self.assertIn("- [10 ms] TempA (gen 1) warning: ready", buf_diff.getvalue())
            self.assertIn("+ [10 ms] TempA (gen 1, reset 1) warning: ready", buf_diff.getvalue())

            env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}
            for subcmd, args, expect_pre, expect_post in (
                ("summary", [str(post_path)], "TempA (gen 1, reset 1)", None),
                ("window", [str(post_path), "--from-ms", "0", "--to-ms", "50"], "TempA (gen 1, reset 1)", None),
                ("events", [str(post_path)], "TempA (gen 1, reset 1)", None),
                ("diff", [str(pre_path), str(post_path)], "TempA (gen 1) warning: ready", "TempA (gen 1, reset 1) warning: ready"),
            ):
                with self.subTest(cli=subcmd):
                    proc = subprocess.run(
                        [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", subcmd, *args],
                        env=env,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertEqual(proc.returncode, 0, proc.stderr)
                    self.assertIn(expect_pre, proc.stdout)
                    if expect_post is not None:
                        self.assertIn(expect_post, proc.stdout)

            # 6. Control (b): Unrelated first-join PeerB (gen=1, reset omitted) is identical with or without PeerA deletion.
            b_only = _minimal_timeline(
                vehicle_sil_timeline=4,
                recorded_to_ms=50.0,
                recording={"events": True},
                events=[
                    {"at_ms": 25.0, "participant": "PeerB", "level": "info", "text": "joined", "generation": 1},
                ],
            )
            with_a_deleted = _minimal_timeline(
                vehicle_sil_timeline=4,
                recorded_to_ms=50.0,
                recording={"events": True},
                events=[
                    {
                        "at_ms": 10.0,
                        "participant": "TempA",
                        "level": "info",
                        "text": "rejoined",
                        "generation": 1,
                        "generation_reset": 1,
                    },
                    {"at_ms": 25.0, "participant": "PeerB", "level": "info", "text": "joined", "generation": 1},
                ],
            )
            tl_b_only = Timeline.from_dict(b_only)
            tl_with_a_del = Timeline.from_dict(with_a_deleted)
            ev_b_1 = tl_b_only.events(participant="PeerB")["items"]
            ev_b_2 = tl_with_a_del.events(participant="PeerB")["items"]
            self.assertEqual(json.dumps(ev_b_1), json.dumps(ev_b_2))
            self.assertNotIn("generation_reset", ev_b_2[0])
            d_b = diff_timelines(b_only, with_a_deleted, participants=["PeerB"])
            self.assertTrue(d_b["identical"])
            self.assertEqual(d_b["events"]["total"], 0)

            # 7. Control (c): Same-generation reconnect (gen=1, reset omitted) matches itself and differs from reset=1.
            reconn = _minimal_timeline(
                vehicle_sil_timeline=4,
                recorded_to_ms=50.0,
                recording={"events": True},
                events=[
                    {"at_ms": 10.0, "participant": "TempA", "level": "warning", "text": "ready", "generation": 1},
                    {"at_ms": 20.0, "participant": "TempA", "level": "info", "text": "reconnected", "generation": 1},
                ],
            )
            self.assertTrue(diff_timelines(reconn, copy.deepcopy(reconn))["identical"])
            d_reconn_vs_reset = diff_timelines(reconn, post_a)
            self.assertFalse(d_reconn_vs_reset["identical"])
            self.assertGreater(d_reconn_vs_reset["events"]["total"], 0)

            # 8. Control (d): Simulated older v4 reader drops unknown generation_reset on re-save, losing distinction.
            def _old_v4_resave(doc: dict[str, Any]) -> dict[str, Any]:
                out = copy.deepcopy(doc)
                for ev in out.get("events", []):
                    ev.pop("generation_reset", None)
                return out

            d_old = diff_timelines(_old_v4_resave(pre_a), _old_v4_resave(post_a))
            self.assertNotIn("generation_reset", _old_v4_resave(post_a)["events"][0])
            self.assertTrue(d_old["identical"])
            self.assertEqual(d_old["events"]["total"], 0)

    def test_v4_ecu_stopped_lifecycle_sdk_cli_diff_and_schema(self) -> None:
        """v4 ecu_stopped gaps on sampled+written, availability clear, null first_step_ms, CLI window separation, stdlib-only."""
        doc = _minimal_timeline(
            vehicle_sil_timeline=4,
            recorded_to_ms=100.0,
            scenario={
                "file": "lifecycle.yaml",
                "name": "lifecycle",
                "status": "failed",
                "over_at_ms": 80.0,
                "end_ms": None,
                "failed_at_ms": 80.0,
            },
            variables=[
                {
                    "name": "Engine.engine.throttle",
                    "participant": "Engine",
                    "type": "real",
                    "causality": "input",
                    "unit": "%",
                    "min": 0.0,
                    "max": 100.0,
                    "items": [],
                    "ecu_step_ms": 10.0,
                    "written": True,
                    "watched": True,
                }
            ],
            steps=[
                {
                    "index": 1,
                    "line": 3,
                    "kind": "set",
                    "text": "set Engine.engine.throttle = 60",
                    "status": "passed",
                    "start_ms": 10.0,
                    "at_ms": 10.0,
                    "end_ms": 10.0,
                    "code": None,
                    "message": None,
                    "lines": [],
                    "watch": None,
                    "failure": None,
                },
                {
                    "index": 2,
                    "line": 5,
                    "kind": "stop",
                    "text": "stop Engine",
                    "status": "passed",
                    "start_ms": 20.0,
                    "at_ms": 25.0,
                    "end_ms": 30.0,
                    "code": None,
                    "message": None,
                    "lines": [],
                    "watch": None,
                    "failure": None,
                },
                {
                    "index": 3,
                    "line": 7,
                    "kind": "start",
                    "text": "start Engine",
                    "status": "passed",
                    "start_ms": 50.0,
                    "at_ms": 70.0,
                    "end_ms": 80.0,
                    "code": None,
                    "message": None,
                    "lines": [],
                    "watch": None,
                    "failure": None,
                },
                {
                    "index": 4,
                    "line": 9,
                    "kind": "set",
                    "text": "set Engine.engine.throttle = 80",
                    "status": "failed",
                    "start_ms": 80.0,
                    "at_ms": 80.0,
                    "end_ms": None,
                    "code": "scenario-write",
                    "message": "rejected write after restart",
                    "lines": [],
                    "watch": None,
                    "failure": {
                        "at_ms": 80.0,
                        "code": "scenario-write",
                        "conditions": [],
                        "writes": [
                            {
                                "variable": "Engine.engine.throttle",
                                "at_ms": 80.0,
                                "value": 80.0,
                                "point": 1,
                                "applied": False,
                                "reason": "rejected",
                            }
                        ],
                        "write": 0,
                    },
                },
            ],
            series=[
                {
                    "variable": "Engine.engine.throttle",
                    "source": "written",
                    "encoding": "all",
                    "samples": None,
                    "first_ms": None,
                    "last_ms": None,
                    "not_applied_from": 1,
                    "columns": ["at_ms", "value"],
                    "points": [[10.0, 60.0], [80.0, 80.0]],
                    "gaps": [
                        {
                            "after_ms": 20.0,
                            "before_ms": 80.0,
                            "kind": "ecu_stopped",
                            "from_generation": 1,
                            "to_generation": 2,
                        }
                    ],
                },
                {
                    "variable": "Engine.engine.throttle",
                    "source": "sampled",
                    "encoding": "changes",
                    "samples": 4,
                    "first_ms": 10.0,
                    "last_ms": 90.0,
                    "not_applied_from": None,
                    "columns": ["at_ms", "value"],
                    "points": [[10.0, 60.0], [80.0, 60.0]],
                    "availability": [
                        {"at_ms": 10.0, "state": "active"},
                        {"at_ms": 25.0, "state": None},
                        {"at_ms": 80.0, "state": "active"},
                    ],
                    "gaps": [
                        {
                            "after_ms": 20.0,
                            "before_ms": 80.0,
                            "kind": "ecu_stopped",
                            "from_generation": 1,
                            "to_generation": 2,
                        }
                    ],
                },
            ],
            limits={
                "points_per_series": 1000,
                "points_total": 10000,
                "dropped": [
                    {
                        "variable": "Engine.engine.throttle",
                        "source": "sampled",
                        "dropped": 2,
                        "dropped_from_ms": 0.0,
                        "dropped_before_ms": 10.0,
                    }
                ],
                "availability_per_series": 1000,
                "availability_total": 10000,
                "availability_dropped": [],
            },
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

        # SDK round-trip & queries
        tl = Timeline.from_dict(doc)
        roundtripped = Timeline.from_dict(tl.to_dict())
        self.assertEqual(roundtripped.peer_generations()[1]["first_step_ms"], None)
        self.assertEqual(roundtripped.series_gaps("Engine.engine.throttle", source="sampled")[0]["kind"], "ecu_stopped")
        self.assertEqual(roundtripped.series_gaps("Engine.engine.throttle", source="written")[0]["kind"], "ecu_stopped")

        # Endpoints valid, interior strictly None, equal-value post-gap point preserved.
        self.assertEqual(roundtripped.value_at("Engine.engine.throttle", 20.0, kind="sampled"), 60.0)
        self.assertIsNone(roundtripped.value_at("Engine.engine.throttle", 50.0, kind="sampled"))
        self.assertEqual(roundtripped.value_at("Engine.engine.throttle", 80.0, kind="sampled"), 60.0)

        # Written: pre-stop valid at 20, None inside gap at 50, and None after rejected first post-restart write at 90.
        self.assertEqual(roundtripped.value_at("Engine.engine.throttle", 20.0, kind="written"), 60.0)
        self.assertIsNone(roundtripped.value_at("Engine.engine.throttle", 50.0, kind="written"))
        self.assertIsNone(roundtripped.value_at("Engine.engine.throttle", 90.0, kind="written"))

        # Explicit availability clear at stop confirmation.
        self.assertEqual(roundtripped.availability_at("Engine.engine.throttle", 20.0), "active")
        self.assertIsNone(roundtripped.availability_at("Engine.engine.throttle", 25.0))
        self.assertIsNone(roundtripped.availability_at("Engine.engine.throttle", 50.0))
        self.assertEqual(roundtripped.availability_at("Engine.engine.throttle", 80.0), "active")

        # Window JSON includes both dropped_gaps and gaps separately.
        win = roundtripped.window(from_ms=0.0, to_ms=100.0)
        by_src = {s["source"]: s for s in win["series"]}
        self.assertEqual(len(by_src["sampled"]["dropped_gaps"]), 1)
        self.assertEqual(by_src["sampled"]["gaps"][0]["kind"], "ecu_stopped")
        self.assertEqual(by_src["written"]["gaps"][0]["kind"], "ecu_stopped")

        # diff_timelines detects identical vs modified ecu_stopped gap.
        self.assertTrue(diff_timelines(doc, roundtripped.to_dict())["identical"])
        changed = copy.deepcopy(doc)
        changed["series"][0]["gaps"][0]["after_ms"] = 25.0
        d = diff_timelines(doc, changed)
        self.assertFalse(d["identical"])
        self.assertGreater(d["gaps"]["total"], 0)

        # Stdlib-only `python -S` CLI window text & JSON output + zero gRPC import check.
        with tempfile.TemporaryDirectory() as td:
            tl_path = pathlib.Path(td) / "lifecycle.timeline.json"
            tl_path.write_text(json.dumps(doc), encoding="utf-8")
            env = {**os.environ, "PYTHONPATH": str(_REPO_ROOT / "python")}

            proc_txt = subprocess.run(
                [
                    sys.executable,
                    "-S",
                    "-m",
                    "vehicle_sil_control",
                    "timeline",
                    "window",
                    str(tl_path),
                    "--from-ms",
                    "0",
                    "--to-ms",
                    "100",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_txt.returncode, 0, proc_txt.stderr)
            self.assertIn("[dropped_gaps=0 ms..10 ms(2)]", proc_txt.stdout)
            self.assertIn("[gaps=20 ms..80 ms ecu_stopped (gen 1->2)]", proc_txt.stdout)

            proc_json = subprocess.run(
                [
                    sys.executable,
                    "-S",
                    "-m",
                    "vehicle_sil_control",
                    "timeline",
                    "window",
                    str(tl_path),
                    "--from-ms",
                    "0",
                    "--to-ms",
                    "100",
                    "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_json.returncode, 0, proc_json.stderr)
            parsed_win = json.loads(proc_json.stdout)
            self.assertEqual(parsed_win["series"][0]["gaps"][0]["kind"], "ecu_stopped")

            # Verify zero gRPC imports under python -S.
            proc_import = subprocess.run(
                [
                    sys.executable,
                    "-S",
                    "-c",
                    (
                        "import sys; import vehicle_sil_control; from vehicle_sil_control import Timeline, diff_timelines; "
                        "assert 'grpc' not in sys.modules, list(sys.modules)"
                    ),
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_import.returncode, 0, proc_import.stderr)

    def test_derived_invalid_gap_stdlib_roundtrip_window_and_diff(self) -> None:
        raw_with_gaps = _minimal_timeline(
            vehicle_sil_timeline=4,
            recorded_to_ms=120.0,
            variables=[
                {"name": "Derived.out.delta", "participant": "Derived", "type": "real", "watched": True},
                {"name": "Derived.out.trailing", "participant": "Derived", "type": "real", "watched": True},
            ],
            series=[
                {
                    "variable": "Derived.out.delta",
                    "source": "sampled",
                    "encoding": "changes",
                    "columns": ["at_ms", "value"],
                    "samples": 10,
                    "first_ms": 0.0,
                    "last_ms": 120.0,
                    "not_applied_from": None,
                    # Same-value recovery (0.0 -> Invalid -> 0.0): explicit post-gap point at 60.0 ms.
                    "points": [[0.0, 0.0], [60.0, 0.0]],
                    "gaps": [
                        {
                            "after_ms": 20.0,
                            "before_ms": 60.0,
                            "kind": "derived_invalid",
                            "from_generation": 1,
                            "to_generation": 1,
                        }
                    ],
                },
                {
                    "variable": "Derived.out.trailing",
                    "source": "sampled",
                    "encoding": "changes",
                    "columns": ["at_ms", "value"],
                    "samples": 5,
                    "first_ms": 0.0,
                    "last_ms": 20.0,
                    "not_applied_from": None,
                    "points": [[0.0, 1.0]],
                    "gaps": [
                        {
                            "after_ms": 20.0,
                            "before_ms": None,
                            "kind": "derived_invalid",
                            "from_generation": 1,
                            "to_generation": None,
                        }
                    ],
                },
            ],
        )
        tl = Timeline.from_dict(raw_with_gaps)

        # Closed derived_invalid gap with same-value recovery (0.0 -> Invalid -> 0.0).
        self.assertEqual(tl.value_at("Derived.out.delta", 0.0), 0.0)
        self.assertEqual(tl.value_at("Derived.out.delta", 20.0), 0.0)
        self.assertIsNone(tl.value_at("Derived.out.delta", 20.001))
        self.assertIsNone(tl.value_at("Derived.out.delta", 40.0))
        self.assertIsNone(tl.value_at("Derived.out.delta", 59.999))
        self.assertEqual(tl.value_at("Derived.out.delta", 60.0), 0.0)
        self.assertEqual(tl.value_at("Derived.out.delta", 120.0), 0.0)

        # Trailing open derived_invalid gap (before_ms is None).
        self.assertEqual(tl.value_at("Derived.out.trailing", 20.0), 1.0)
        self.assertIsNone(tl.value_at("Derived.out.trailing", 20.001))
        self.assertIsNone(tl.value_at("Derived.out.trailing", 120.0))

        # Round-trip through to_dict() and diff_timelines().
        dumped = tl.to_dict()
        self.assertEqual(dumped["series"][0]["gaps"], tl.series_gaps("Derived.out.delta"))
        self.assertEqual(dumped["series"][1]["gaps"], tl.series_gaps("Derived.out.trailing"))
        tl_rt = Timeline.from_dict(dumped)
        self.assertTrue(diff_timelines(tl, tl_rt)["identical"])

        # diff_timelines() detects missing derived_invalid gap even when pre/post values are equal.
        raw_no_gap = copy.deepcopy(raw_with_gaps)
        del raw_no_gap["series"][0]["gaps"]
        diff_res = diff_timelines(tl, Timeline.from_dict(raw_no_gap))
        self.assertFalse(diff_res["identical"])

        # Verify CLI `python -S -m vehicle_sil_control timeline window` (text & JSON) shows derived_invalid.
        with tempfile.TemporaryDirectory() as td:
            tl_path = pathlib.Path(td) / "derived_invalid.timeline.json"
            tl_path.write_text(json.dumps(raw_with_gaps), encoding="utf-8")
            env = {
                **os.environ,
                "PYTHONPATH": str(_REPO_ROOT / "python"),
            }
            proc_txt = subprocess.run(
                [
                    sys.executable,
                    "-S",
                    "-m",
                    "vehicle_sil_control",
                    "timeline",
                    "window",
                    str(tl_path),
                    "--from-ms",
                    "0",
                    "--to-ms",
                    "120",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_txt.returncode, 0, proc_txt.stderr)
            self.assertIn("[gaps=20 ms..60 ms derived_invalid (gen 1->1)]", proc_txt.stdout)
            self.assertIn("[gaps=20 ms..end derived_invalid (gen 1->none)]", proc_txt.stdout)

            proc_json = subprocess.run(
                [
                    sys.executable,
                    "-S",
                    "-m",
                    "vehicle_sil_control",
                    "timeline",
                    "window",
                    str(tl_path),
                    "--from-ms",
                    "0",
                    "--to-ms",
                    "120",
                    "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_json.returncode, 0, proc_json.stderr)
            parsed_win = json.loads(proc_json.stdout)
            self.assertEqual(parsed_win["series"][0]["gaps"][0]["kind"], "derived_invalid")
            self.assertEqual(parsed_win["series"][1]["gaps"][0]["kind"], "derived_invalid")
            self.assertIsNone(parsed_win["series"][1]["gaps"][0]["before_ms"])

    def test_summary_and_stats_gaps_count_reasons_cli_and_python_s(self) -> None:
        raw = _minimal_timeline(
            vehicle_sil_timeline=4,
            recorded_to_ms=200.0,
            variables=[
                {"name": "Engine.clean", "participant": "Engine", "type": "integer", "causality": "output", "watched": True},
                {"name": "Engine.multi", "participant": "Engine", "type": "real", "causality": "output", "watched": True},
                {"name": "Engine.empty", "participant": "Engine", "type": "real", "causality": "output", "watched": False},
            ],
            series=[
                {
                    "variable": "Engine.clean",
                    "source": "sampled",
                    "encoding": "changes",
                    "columns": ["at_ms", "value"],
                    "samples": 2,
                    "first_ms": 0.0,
                    "last_ms": 200.0,
                    "not_applied_from": None,
                    "points": [[0.0, 10], [50.0, 20]],
                },
                {
                    "variable": "Engine.multi",
                    "source": "sampled",
                    "encoding": "changes",
                    "columns": ["at_ms", "value"],
                    "samples": 5,
                    "first_ms": 0.0,
                    "last_ms": 200.0,
                    "not_applied_from": None,
                    "points": [[0.0, 1.0], [40.0, 2.0], [90.0, 3.0], [140.0, 4.0]],
                    "gaps": [
                        {
                            "after_ms": 10.0,
                            "before_ms": 40.0,
                            "kind": "peer_stopped",
                            "from_generation": 1,
                            "to_generation": 2,
                        },
                        {
                            "after_ms": 60.0,
                            "before_ms": 90.0,
                            "kind": "derived_invalid",
                            "from_generation": 2,
                            "to_generation": 2,
                        },
                        {
                            "after_ms": 110.0,
                            "before_ms": 140.0,
                            "kind": "derived_invalid",
                            "from_generation": 2,
                            "to_generation": 2,
                        },
                    ],
                },
            ],
        )

        tl = Timeline.from_dict(raw)
        summ = tl.summary()
        by_name = {item["name"]: item for item in summ["variables"]["items"]}

        # 0 gaps -> gaps_count == 0, gap_reasons == {}
        self.assertEqual(by_name["Engine.clean"]["gaps_count"], 0)
        self.assertEqual(by_name["Engine.clean"]["gap_reasons"], {})

        # Multiple gaps & multiple reasons -> exact count, deterministic sorted gap_reasons
        self.assertEqual(by_name["Engine.multi"]["gaps_count"], len(tl.series_gaps("Engine.multi")))
        self.assertEqual(by_name["Engine.multi"]["gaps_count"], 3)
        self.assertEqual(
            list(by_name["Engine.multi"]["gap_reasons"].items()),
            [("derived_invalid", 2), ("peer_stopped", 1)],
        )

        # series is None -> gaps_count == 0, gap_reasons == {}
        self.assertEqual(by_name["Engine.empty"]["gaps_count"], 0)
        self.assertEqual(by_name["Engine.empty"]["gap_reasons"], {})

        # Windowed stats() matches window() overlapping gaps exactly.
        win_full_mid = tl.window(from_ms=50.0, to_ms=100.0, variables=["Engine.multi"])
        st_mid = tl.stats(variables=["Engine.multi"], from_ms=50.0, to_ms=100.0)["items"][0]
        self.assertEqual(st_mid["gaps_count"], len(win_full_mid["series"][0]["gaps"]))
        self.assertEqual(st_mid["gaps_count"], 1)
        self.assertEqual(st_mid["gap_reasons"], {"derived_invalid": 1})

        # Boundary touch (to_ms == after_ms) does not overlap open interval (10, 40).
        st_before = tl.stats(variables=["Engine.multi"], from_ms=0.0, to_ms=10.0)["items"][0]
        win_before = tl.window(from_ms=0.0, to_ms=10.0, variables=["Engine.multi"])
        self.assertEqual(st_before["gaps_count"], len(win_before["series"][0].get("gaps", [])))
        self.assertEqual(st_before["gaps_count"], 0)
        self.assertEqual(st_before["gap_reasons"], {})

        # Wide sub-window intersecting all 3 gaps.
        st_all = tl.stats(variables=["Engine.multi"], from_ms=20.0, to_ms=120.0)["items"][0]
        self.assertEqual(st_all["gaps_count"], 3)
        self.assertEqual(list(st_all["gap_reasons"].items()), [("derived_invalid", 2), ("peer_stopped", 1)])

        # Half-open from_ms only / to_ms only.
        st_from = tl.stats(variables=["Engine.multi"], from_ms=90.0)["items"][0]
        self.assertEqual(st_from["gaps_count"], 1)
        self.assertEqual(st_from["gap_reasons"], {"derived_invalid": 1})

        st_to = tl.stats(variables=["Engine.multi"], to_ms=40.0)["items"][0]
        self.assertEqual(st_to["gaps_count"], 1)
        self.assertEqual(st_to["gap_reasons"], {"peer_stopped": 1})

        # _print_timeline_summary text formatting: byte-identical when 0 gaps, fallback when gap_reasons missing.
        synthetic_summary = {
            "file": "synth.timeline.json",
            "recorded_to_ms": 100.0,
            "time_step_ms": 10.0,
            "scenario": None,
            "variables": {
                "total": 4,
                "truncated": False,
                "items": [
                    {
                        "name": "A.zero",
                        "initial": 1,
                        "final": 2,
                        "min": 1,
                        "max": 2,
                        "changes": 1,
                        "last_change_ms": 10.0,
                        "points": 2,
                        "not_applied_count": 0,
                        "gaps_count": 0,
                        "gap_reasons": {},
                    },
                    {
                        "name": "A.noreason",
                        "initial": 1,
                        "final": 1,
                        "min": 1,
                        "max": 1,
                        "changes": 0,
                        "last_change_ms": None,
                        "points": 1,
                        "not_applied_count": 1,
                        "gaps_count": 2,
                        "gap_reasons": {},
                    },
                    {
                        "name": "A.none",
                        "initial": 1,
                        "final": 1,
                        "min": 1,
                        "max": 1,
                        "changes": 0,
                        "last_change_ms": None,
                        "points": 1,
                        "not_applied_count": 0,
                        "gaps_count": None,
                        "gap_reasons": {},
                    },
                    {
                        "name": "A.bool",
                        "initial": 1,
                        "final": 1,
                        "min": 1,
                        "max": 1,
                        "changes": 0,
                        "last_change_ms": None,
                        "points": 1,
                        "not_applied_count": 0,
                        "gaps_count": True,
                        "gap_reasons": {},
                    },
                ],
            },
            "events": {"total": 0, "recording": "disabled"},
            "can": {"total": 0, "recording": "disabled"},
        }
        buf_synth = io.StringIO()
        with contextlib.redirect_stdout(buf_synth):
            _print_timeline_summary(synthetic_summary)
        synth_lines = buf_synth.getvalue().splitlines()
        self.assertIn("  A.zero\t1 -> 2 [1..2]\tchanges=1 last=10 ms pts=2", synth_lines)
        self.assertIn("  A.noreason\t1 -> 1 [1..1]\tchanges=0 last=- pts=1 not_applied=1 gaps=2", synth_lines)
        self.assertIn("  A.none\t1 -> 1 [1..1]\tchanges=0 last=- pts=1", synth_lines)
        self.assertIn("  A.bool\t1 -> 1 [1..1]\tchanges=0 last=- pts=1", synth_lines)

        # CLI text + --json via `python -S -m vehicle_sil_control timeline summary` (zero gRPC).
        with tempfile.TemporaryDirectory() as tmp:
            tl_path = pathlib.Path(tmp) / "summary_gaps.timeline.json"
            tl_path.write_text(json.dumps(raw), encoding="utf-8")
            env = {**os.environ, "PYTHONPATH": str(_PYTHON_DIR)}

            proc_txt = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "summary", str(tl_path)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_txt.returncode, 0, proc_txt.stderr)
            lines_by_var = {}
            for line in proc_txt.stdout.splitlines():
                if line.startswith("  Engine."):
                    lines_by_var[line.strip().split("\t", 1)[0]] = line
            self.assertEqual(
                lines_by_var["Engine.clean"],
                "  Engine.clean\t10 -> 20 [10..20]\tchanges=1 last=50 ms pts=2",
            )
            self.assertNotIn("gaps=", lines_by_var["Engine.clean"])
            self.assertEqual(
                lines_by_var["Engine.empty"],
                "  Engine.empty\t- -> -\tchanges=0 last=- pts=0",
            )
            self.assertNotIn("gaps=", lines_by_var["Engine.empty"])
            self.assertEqual(
                lines_by_var["Engine.multi"],
                "  Engine.multi\t1 -> 4 [1..4]\tchanges=3 last=140 ms pts=4 gaps=3 (derived_invalid=2, peer_stopped=1)",
            )

            proc_json = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "summary", str(tl_path), "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc_json.returncode, 0, proc_json.stderr)
            parsed = json.loads(proc_json.stdout)
            json_by_name = {item["name"]: item for item in parsed["variables"]["items"]}
            self.assertEqual(json_by_name["Engine.clean"]["gaps_count"], 0)
            self.assertEqual(json_by_name["Engine.clean"]["gap_reasons"], {})
            self.assertEqual(json_by_name["Engine.empty"]["gaps_count"], 0)
            self.assertEqual(json_by_name["Engine.empty"]["gap_reasons"], {})
            self.assertEqual(json_by_name["Engine.multi"]["gaps_count"], 3)
            self.assertEqual(
                list(json_by_name["Engine.multi"]["gap_reasons"].items()),
                [("derived_invalid", 2), ("peer_stopped", 1)],
            )

            # Confirm stdlib-only import path loads zero grpc modules under python -S.
            probe = subprocess.run(
                [
                    sys.executable,
                    "-S",
                    "-c",
                    (
                        "import sys; from vehicle_sil_control import Timeline; "
                        f"s = Timeline.load({str(tl_path)!r}).summary(); "
                        "assert 'grpc' not in sys.modules; "
                        "assert s['variables']['items'][1]['gaps_count'] == 3"
                    ),
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(probe.returncode, 0, probe.stderr)


if __name__ == "__main__":
    unittest.main()
