# SPDX-License-Identifier: MIT
"""Schema and launcher contract tests for timeline outputs (schema/timeline.schema.json)."""

from __future__ import annotations

import copy
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
import sys

_SCHEMA_TESTS_DIR = str(Path(__file__).resolve().parent)
if _SCHEMA_TESTS_DIR not in sys.path:
    sys.path.insert(0, _SCHEMA_TESTS_DIR)

from _schema_support import (
    EXAMPLE_DIR,
    LAUNCH,
    ROOT,
    SCENARIO_CONFIG,
    TIMELINE,
    TIMELINE_PAGE_FIXTURES,
    TIMELINE_REFERENCES,
    _launcher_env,
    needs_launcher,
    problems,
)


class TimelineSchema(unittest.TestCase):
    maxDiff = None

    def test_every_key_is_described(self):
        def walk(node, where):
            for key, value in node.get("properties", {}).items():
                self.assertTrue(value.get("description"), f"timeline.schema.json: {where}{key} has no description")
                walk(value, f"{where}{key}.")
                if isinstance(value.get("items"), dict):
                    walk(value["items"], f"{where}{key}[].")
        walk(TIMELINE, "")

    def test_every_key_is_required(self):
        # Every key of the file is always there (null when it does not apply), except path-scoped optional
        # provenance/conditional fields so existing timeline records stay valid unchanged.
        may_be_left_out = {
            ("", "events"),
            ("", "can_frames"),
            ("", "recording"),
            ("", "can_log"),
            ("", "faults"),
            ("", "peer_generations"),
            ("scenario.", "case"),
            ("scenario.", "failed_at_ms"),
            ("scenario.", "code"),
            ("scenario.", "message"),
            ("scenario.", "failed_file"),
            ("scenario.", "failed_line"),
            ("scenario.", "failed_name"),
            ("scenario.", "failed_call_stack"),
            ("scenario.", "parallel_groups"),
            ("scenario.parallel_groups.", "name"),
            ("scenario.parallel_groups.", "file"),
            ("scenario.parallel_groups.", "call_stack"),
            ("variables.", "recorded"),
            ("steps.", "file"),
            ("steps.", "failed_line"),
            ("steps.", "name"),
            ("steps.", "expect_skipped"),
            ("steps.", "condition"),
            ("steps.condition.samples.", "availability"),
            ("steps.condition.samples.", "availability_ms"),
            ("steps.", "can_evidence"),
            ("steps.", "parallel"),
            ("steps.", "issued"),
            ("steps.can_evidence.", "message"),
            ("steps.can_evidence.", "can_id"),
            ("steps.can_evidence.", "extended"),
            ("steps.can_evidence.", "pgn"),
            ("steps.can_evidence.", "sa"),
            ("steps.can_evidence.", "da"),
            ("steps.can_evidence.", "at_ms"),
            ("steps.can_evidence.", "started_at_ms"),
            ("steps.can_evidence.", "observable_at_ms"),
            ("steps.can_evidence.", "ack_at_ms"),
            ("steps.can_evidence.", "seq"),
            ("steps.can_evidence.", "first_seq"),
            ("steps.can_evidence.", "last_seq"),
            ("steps.", "call_stack"),
            ("steps.watch.conditions.", "availability"),
            ("steps.watch.conditions.", "transition"),
            ("steps.watch.conditions.compare.", "variable"),
            ("steps.watch.", "combinator"),
            ("steps.failure.conditions.", "compared"),
            ("steps.failure.conditions.", "expected_availability"),
            ("steps.failure.conditions.", "actual_availability"),
            ("steps.failure.conditions.", "availability_ms"),
            ("steps.failure.conditions.", "availability_since_ms"),
            ("steps.failure.conditions.", "availability_reason"),
            ("steps.failure.conditions.", "expected_transition"),
            ("steps.failure.conditions.", "previous"),
            ("steps.failure.conditions.", "previous_sample_ms"),
            ("steps.failure.conditions.", "transition_reason"),
            ("steps.failure.conditions.expected.", "variable"),
            ("steps.failure.writes.", "expected_apply_ms"),
            ("steps.failure.writes.", "actual_apply_ms"),
            ("series.", "availability"),
            ("series.", "gaps"),
            ("events.", "generation"),
            ("events.", "generation_reset"),
            ("allOf.then.", "events"),
            ("lines.", "file"),
            ("findings.", "call_stack"),
            ("can_frames.", "rtr"),
            ("can_frames.", "fd"),
            ("faults.", "controller"),
            ("faults.", "requested_end_ms"),
            ("faults.drop_counts.", "measured"),
            ("limits.", "availability_per_series"),
            ("limits.", "availability_total"),
            ("limits.", "availability_dropped"),
            ("limits.", "events_per_participant"),
            ("limits.", "events_total"),
            ("limits.", "events_dropped"),
            ("limits.", "can_frames_per_network"),
            ("limits.", "can_frames_total"),
            ("limits.", "can_dropped"),
            ("can_log.", "bytes"),
            ("can_log.", "sha256"),
        }

        def walk(node, where):
            if isinstance(node, dict):
                if "properties" in node:
                    optional = {
                        (where, key)
                        for key in set(node["properties"]) - set(node.get("required", []))
                    } - may_be_left_out
                    self.assertEqual(optional, set(), f"timeline.schema.json: {where or 'the file'} does not require "
                                     f"{sorted(k for _, k in optional)}: the launcher writes every key, so add them to required "
                                     "(and null to their type, if they may be null)")
                for key, value in node.items():
                    walk(value, f"{where}{key}." if key not in ("properties", "items") else where)
            elif isinstance(node, list):
                for value in node:
                    walk(value, where)
        walk(TIMELINE, "")

    def test_the_references_are_valid(self):
        files = sorted(TIMELINE_REFERENCES.glob("*.timeline.json"))
        self.assertGreater(len(files), 3, f"{TIMELINE_REFERENCES} has no timeline files any more")
        for path in files:
            self.assertEqual(problems(TIMELINE, json.loads(path.read_text(encoding="utf-8"))), [],
                             f"{path.relative_to(ROOT)} is not valid for schema/timeline.schema.json: the launcher "
                             "wrote it, so correct the schema (and docs/simulation-run.md)")

    def test_the_fixtures_of_the_timeline_page_are_valid(self):
        files = sorted(TIMELINE_PAGE_FIXTURES.glob("*.timeline.json"))
        self.assertGreater(len(files), 0, f"{TIMELINE_PAGE_FIXTURES} has no timeline files any more")
        for path in files:
            self.assertEqual(problems(TIMELINE, json.loads(path.read_text(encoding="utf-8"))), [],
                             f"{path.relative_to(ROOT)} is not valid for schema/timeline.schema.json: correct the "
                             "fixture, so that the page is tested on what the launcher can write")

    def test_a_file_with_a_mistake_is_not_valid(self):
        good = json.loads((TIMELINE_REFERENCES / "fails_beside.timeline.json").read_text(encoding="utf-8"))

        def changed(change) -> list[str]:
            data = json.loads(json.dumps(good))
            change(data)
            return problems(TIMELINE, data)

        self.assertEqual(changed(lambda d: None), [])

        def failed_step(data) -> dict:
            return next(step for step in data["steps"] if step["failure"] is not None)

        mistakes = {
            "another format version": lambda d: d.update(vehicle_sil_timeline=2),
            "format version 1": lambda d: d.update(vehicle_sil_timeline=1),
            "format version 5": lambda d: d.update(vehicle_sil_timeline=5),
            "no series": lambda d: d.pop("series"),
            "a point that is no pair": lambda d: d["series"][0]["points"].append([10]),
            "a time that is a text": lambda d: d["series"][0]["points"].append(["10", 1]),
            "a step without its watch": lambda d: d["steps"][0].pop("watch"),
            "a variable that is an index": lambda d: d["series"][0].update(variable=0),
            "no recorded_to_ms": lambda d: d.pop("recorded_to_ms"),
            "a line without its variable": lambda d: d["lines"][0].pop("variable"),
            "a line whose step is a text": lambda d: d["lines"][0].update(step="1"),
            "a shape without its type": lambda d: d["lines"][-1].update(shape={"to": 1}),
            "step lines that are no positions": lambda d: d["steps"][0].update(lines=["0"]),
            "columns that are no names": lambda d: d["series"][0].update(columns=[0, 1, 2]),
            "writes of a failed step without their variable": lambda d: failed_step(d)["failure"].update(
                writes=[{"at_ms": 20, "value": 13, "point": 2, "applied": False, "reason": None}]),
            "writes of a failed step that do not say whether they were applied": lambda d: failed_step(d)["failure"].update(
                writes=[{"variable": "Body.level", "at_ms": 20, "value": 13, "point": 2, "reason": None}]),
            "a failed step without its writes": lambda d: failed_step(d)["failure"].pop("writes"),
            "a failed write that is not an index": lambda d: failed_step(d)["failure"].update(write={"variable": "Body.level"}),
            "a line whose end is a text": lambda d: d["lines"][0].update(to_ms="never"),
            # Every key is always there, null when it does not apply.
            "no lines, in the file and in the steps": lambda d: (d.pop("lines"), [step.pop("lines") for step in d["steps"]]),
            "no time_step_ms": lambda d: d.pop("time_step_ms"),
            "a series without its columns": lambda d: d["series"][0].pop("columns"),
            "a series without not_applied_from": lambda d: d["series"][0].pop("not_applied_from"),
            "a series without samples": lambda d: d["series"][0].pop("samples"),
            "a variable without its unit": lambda d: d["variables"][0].pop("unit"),
            "a step without its message": lambda d: d["steps"][0].pop("message"),
            "a call_stack frame without params": lambda d: d["steps"][0].update(
                call_stack=[{"file": "a.yaml", "line": 3, "name": None}]),
            "a call_stack frame without file": lambda d: d["steps"][0].update(
                call_stack=[{"line": 3, "name": None, "params": {}}]),
            "a step name that is a number": lambda d: d["steps"][0].update(name=123),
            "a step file that is a number": lambda d: d["steps"][0].update(file=123),
            "a step failed_line of zero": lambda d: failed_step(d).update(failed_line=0),
            "a step failed_line that is a text": lambda d: failed_step(d).update(failed_line="9"),
            "a finding call_stack frame without params": lambda d: d["findings"].append(
                {
                    "severity": "error", "code": "scenario-failed", "file": "inner.yaml", "line": 9,
                    "participant": None, "network": None, "message": "failed", "detail": None,
                    "call_stack": [{"file": "test (cold).yaml", "line": 4, "name": None}],
                }
            ),
            "a line file that is a number": lambda d: d["lines"][0].update(file=123),
            "a watch compare variable that is a number": lambda d: failed_step(d)["watch"]["conditions"][0]["compare"][0].update(
                value=None, variable=123),
            "a failed compared entry without sample_ms": lambda d: failed_step(d)["failure"]["conditions"][0].update(
                compared=[{"variable": "Body.other", "value": 1}]),
            "a failed compared entry whose variable is a number": lambda d: failed_step(d)["failure"]["conditions"][0].update(
                compared=[{"variable": 0, "value": 1, "sample_ms": 10}]),
            "a variable recorded flag that is a text": lambda d: d["variables"][0].update(recorded="yes"),
            "scenario that is a string": lambda d: d.update(scenario="manual"),
            "top-level recorded_to_ms that is a string": lambda d: d.update(recorded_to_ms="200"),
            "negative recorded_to_ms": lambda d: d.update(recorded_to_ms=-1),
            "fault entry missing network_kind": lambda d: d.update(faults=[{
                "index": 0, "placement": "can_bus_simulator", "network": "J1939_CAN", "participant": "Engine",
                "direction": "tx", "requested_start_ms": 300, "requested_end_ms": 700,
                "effective_start_ms": 300, "effective_end_ms": 700,
                "end_reason": "scheduled_end", "drop_counts": {"tx_canceled": 4, "rx_suppressed": 0},
                "matched_controllers": 1,
            }]),
            "fault entry with invalid network_kind": lambda d: d.update(faults=[{
                "index": 0, "placement": "ecu_gate", "network": "FLEX0", "network_kind": "flexray", "participant": "Engine",
                "direction": "tx", "requested_start_ms": 300, "requested_end_ms": 700,
                "effective_start_ms": 300, "effective_end_ms": 700,
                "end_reason": "cleared", "drop_counts": {"tx_canceled": 0, "rx_suppressed": 0},
                "matched_controllers": 1,
            }]),
            "fault entry missing requested_start_ms": lambda d: d.update(faults=[{
                "index": 0, "placement": "can_bus_simulator", "network": "J1939_CAN", "network_kind": "can", "participant": "Engine",
                "direction": "tx", "requested_end_ms": 700, "effective_start_ms": 300, "effective_end_ms": 700,
                "end_reason": "scheduled_end", "drop_counts": {"tx_canceled": 4, "rx_suppressed": 0},
                "matched_controllers": 1,
            }]),
            "fault entry with negative tx_canceled": lambda d: d.update(faults=[{
                "index": 0, "placement": "can_bus_simulator", "network": "J1939_CAN", "network_kind": "can", "participant": "Engine",
                "direction": "tx", "requested_start_ms": 300, "requested_end_ms": 700,
                "effective_start_ms": 300, "effective_end_ms": 700,
                "end_reason": "scheduled_end", "drop_counts": {"tx_canceled": -1, "rx_suppressed": 0},
                "matched_controllers": 1,
            }]),
            "fault entry with null drop_counts object": lambda d: d.update(faults=[{
                "index": 0, "placement": "ecu_gate", "network": "J1939_CAN", "network_kind": "can", "participant": "Engine",
                "direction": "rx", "requested_start_ms": 300, "requested_end_ms": 700,
                "effective_start_ms": 300, "effective_end_ms": 700,
                "end_reason": "cleared", "drop_counts": None,
                "matched_controllers": 1,
            }]),
            "fault entry with null tx_canceled": lambda d: d.update(faults=[{
                "index": 0, "placement": "ecu_gate", "network": "J1939_CAN", "network_kind": "can", "participant": "Engine",
                "direction": "rx", "requested_start_ms": 300, "requested_end_ms": 700,
                "effective_start_ms": 300, "effective_end_ms": 700,
                "end_reason": "cleared", "drop_counts": {"tx_canceled": None, "rx_suppressed": None},
                "matched_controllers": 1,
            }]),
            "fault entry with non-boolean drop_counts.measured": lambda d: d.update(faults=[{
                "index": 0, "placement": "ecu_gate", "network": "J1939_CAN", "network_kind": "can", "participant": "Engine",
                "direction": "rx", "requested_start_ms": 300, "requested_end_ms": 700,
                "effective_start_ms": 300, "effective_end_ms": 700,
                "end_reason": "cleared", "drop_counts": {"tx_canceled": 0, "rx_suppressed": 0, "measured": "no"},
                "matched_controllers": 1,
            }]),
            "recording with non-boolean events": lambda d: d.update(recording={"events": "yes"}),
            "recording missing events": lambda d: d.update(recording={}),
            "can_log with negative bytes": lambda d: d.update(can_log={
                "format": 1, "max_bytes": 65536, "total_frames": 1, "retained_frames": 1,
                "dropped_frames": 0, "untimed_dropped": 0, "oldest_seq": 1, "latest_seq": 1,
                "oldest_ms": 10, "latest_ms": 10, "bytes": -1,
            }),
            "can_log with uppercase sha256": lambda d: d.update(can_log={
                "format": 1, "max_bytes": 65536, "total_frames": 1, "retained_frames": 1,
                "dropped_frames": 0, "untimed_dropped": 0, "oldest_seq": 1, "latest_seq": 1,
                "oldest_ms": 10, "latest_ms": 10, "sha256": "A" * 64,
            }),
            "can_log with short sha256": lambda d: d.update(can_log={
                "format": 1, "max_bytes": 65536, "total_frames": 1, "retained_frames": 1,
                "dropped_frames": 0, "untimed_dropped": 0, "oldest_seq": 1, "latest_seq": 1,
                "oldest_ms": 10, "latest_ms": 10, "sha256": "a" * 63,
            }),
            "can_evidence missing matched_count": lambda d: d["steps"][0].update(can_evidence={
                "network": "J1939_CAN", "kind": "j1939", "signals": [],
            }),
            "can_evidence negative matched_count": lambda d: d["steps"][0].update(can_evidence={
                "network": "J1939_CAN", "kind": "j1939", "matched_count": -1, "signals": [],
            }),
            "can_evidence zero seq": lambda d: d["steps"][0].update(can_evidence={
                "network": "J1939_CAN", "kind": "raw", "seq": 0, "matched_count": 1, "signals": [],
            }),
            "can_evidence out-of-range sa": lambda d: d["steps"][0].update(can_evidence={
                "network": "J1939_CAN", "kind": "j1939", "pgn": 0xEF00, "sa": 256, "matched_count": 1, "signals": [],
            }),
            "can_evidence signal missing matched": lambda d: d["steps"][0].update(can_evidence={
                "network": "J1939_CAN", "kind": "j1939", "matched_count": 1,
                "signals": [{"name": "Speed", "expected": "eq 1000", "actual": "1000 rpm", "state": "valid"}],
            }),
            "parallel_groups entry missing status": lambda d: d["scenario"].update(
                parallel_groups=[{"group": 1, "line": 4, "origin_ms": 0, "join_ms": 3000}]),
            "parallel_groups entry with group zero": lambda d: d["scenario"].update(
                parallel_groups=[{"group": 0, "line": 4, "origin_ms": 0, "join_ms": 3000, "status": "passed"}]),
            "step parallel coordinate with branch zero": lambda d: d["steps"][0].update(
                parallel={"group": 1, "branch": 0, "leaf": 1}),
            "step issued as string": lambda d: d["steps"][0].update(issued="true"),
            "failed write expected_apply_ms as string": lambda d: failed_step(d)["failure"].update(
                writes=[{"variable": "Body.level", "at_ms": 20, "value": 13, "point": 2, "applied": True,
                         "reason": "apply time mismatch", "expected_apply_ms": "20", "actual_apply_ms": 16}]),
            "failed write actual_apply_ms as string": lambda d: failed_step(d)["failure"].update(
                writes=[{"variable": "Body.level", "at_ms": 20, "value": 13, "point": 2, "applied": True,
                         "reason": "apply time mismatch", "expected_apply_ms": 20, "actual_apply_ms": "16"}]),
            "peer_generations on format 3 timeline": lambda d: d.update(
                vehicle_sil_timeline=3,
                peer_generations=[{"participant": "Body", "generation": 1, "first_step_ms": 0, "first_step_origin": "zero", "reconnects": 0}],
            ),
            "empty peer_generations on format 3 timeline": lambda d: d.update(
                vehicle_sil_timeline=3,
                peer_generations=[],
            ),
            "series gaps on format 3 timeline": lambda d: (
                d.update(vehicle_sil_timeline=3),
                d["series"][0].update(
                    gaps=[{"after_ms": 30, "before_ms": 80, "kind": "disconnected", "from_generation": 1, "to_generation": 1}]
                ),
            ),
            "empty series gaps on format 3 timeline": lambda d: (
                d.update(vehicle_sil_timeline=3),
                d["series"][0].update(gaps=[]),
            ),
            "peer_generations entry missing reconnects": lambda d: d.update(
                vehicle_sil_timeline=4,
                peer_generations=[{"participant": "Body", "generation": 1, "first_step_ms": 0, "first_step_origin": "zero"}],
            ),
            "peer_generations entry with empty participant": lambda d: d.update(
                vehicle_sil_timeline=4,
                peer_generations=[{"participant": "", "generation": 1, "first_step_ms": 0, "first_step_origin": "zero", "reconnects": 0}],
            ),
            "peer_generations entry with generation zero": lambda d: d.update(
                vehicle_sil_timeline=4,
                peer_generations=[{"participant": "Body", "generation": 0, "first_step_ms": 0, "first_step_origin": "zero", "reconnects": 0}],
            ),
            "peer_generations entry with negative first_step_ms": lambda d: d.update(
                vehicle_sil_timeline=4,
                peer_generations=[{"participant": "Body", "generation": 1, "first_step_ms": -1, "first_step_origin": "zero", "reconnects": 0}],
            ),
            "peer_generations entry with negative reconnects": lambda d: d.update(
                vehicle_sil_timeline=4,
                peer_generations=[{"participant": "Body", "generation": 1, "first_step_ms": 0, "first_step_origin": "zero", "reconnects": -1}],
            ),
            "series gap missing kind": lambda d: (
                d.update(vehicle_sil_timeline=4),
                d["series"][0].update(
                    gaps=[{"after_ms": 30, "before_ms": 80, "from_generation": 1, "to_generation": 2}]
                ),
            ),
            "series gap with negative after_ms": lambda d: (
                d.update(vehicle_sil_timeline=4),
                d["series"][0].update(
                    gaps=[{"after_ms": -1, "before_ms": 80, "kind": "disconnected", "from_generation": 1, "to_generation": 1}]
                ),
            ),
            "series gap with empty kind": lambda d: (
                d.update(vehicle_sil_timeline=4),
                d["series"][0].update(
                    gaps=[{"after_ms": 30, "before_ms": 80, "kind": "", "from_generation": 1, "to_generation": 2}]
                ),
            ),
            "series gap with from_generation zero": lambda d: (
                d.update(vehicle_sil_timeline=4),
                d["series"][0].update(
                    gaps=[{"after_ms": 30, "before_ms": 80, "kind": "generation_changed", "from_generation": 0, "to_generation": 2}]
                ),
            ),
            "series gap with to_generation zero": lambda d: (
                d.update(vehicle_sil_timeline=4),
                d["series"][0].update(
                    gaps=[{"after_ms": 30, "before_ms": 80, "kind": "generation_changed", "from_generation": 1, "to_generation": 0}]
                ),
            ),
            "event generation on format 3 timeline": lambda d: d.update(
                vehicle_sil_timeline=3,
                events=[{"at_ms": 10, "participant": "Body", "level": "info", "text": "started", "generation": 1}],
            ),
            "event generation zero on format 4 timeline": lambda d: d.update(
                vehicle_sil_timeline=4,
                events=[{"at_ms": 10, "participant": "Body", "level": "info", "text": "started", "generation": 0}],
            ),
            "event generation negative on format 4 timeline": lambda d: d.update(
                vehicle_sil_timeline=4,
                events=[{"at_ms": 10, "participant": "Body", "level": "info", "text": "started", "generation": -1}],
            ),
            "event generation string on format 4 timeline": lambda d: d.update(
                vehicle_sil_timeline=4,
                events=[{"at_ms": 10, "participant": "Body", "level": "info", "text": "started", "generation": "1"}],
            ),
            "event generation null on format 4 timeline": lambda d: d.update(
                vehicle_sil_timeline=4,
                events=[{"at_ms": 10, "participant": "Body", "level": "info", "text": "started", "generation": None}],
            ),
            "event generation boolean on format 4 timeline": lambda d: d.update(
                vehicle_sil_timeline=4,
                events=[{"at_ms": 10, "participant": "Body", "level": "info", "text": "started", "generation": True}],
            ),
            "event generation float on format 4 timeline": lambda d: d.update(
                vehicle_sil_timeline=4,
                events=[{"at_ms": 10, "participant": "Body", "level": "info", "text": "started", "generation": 1.5}],
            ),
        }
        for what, change in mistakes.items():
            self.assertNotEqual(changed(change), [], f"the schema passes a timeline with {what}")
        # Manual-run timeline (scenario: null + top-level recorded_to_ms, empty steps & lines) is valid,
        # while malformed manual shapes are rejected.
        manual_good = {
            "vehicle_sil_timeline": 3,
            "vehicle_sil": "0.4.0",
            "file": "simulation.yaml",
            "variant": None,
            "params": [],
            "time_step_ms": 5,
            "scenario": None,
            "recorded_to_ms": 200,
            "variables": [
                {
                    "name": "Engine.engine.speed",
                    "participant": "Engine",
                    "type": "real",
                    "causality": "output",
                    "unit": "rpm",
                    "min": 0,
                    "max": 8000,
                    "items": [],
                    "ecu_step_ms": 10,
                    "written": False,
                    "watched": False,
                    "recorded": True,
                }
            ],
            "steps": [],
            "series": [
                {
                    "variable": "Engine.engine.speed",
                    "source": "sampled",
                    "encoding": "changes",
                    "columns": ["at_ms", "value"],
                    "samples": 20,
                    "first_ms": 0,
                    "last_ms": 190,
                    "not_applied_from": None,
                    "points": [[0, 800]],
                }
            ],
            "lines": [],
            "findings": [],
            "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
        }
        self.assertEqual(problems(TIMELINE, manual_good), [])
        manual_null = copy.deepcopy(manual_good)
        manual_null["recorded_to_ms"] = None
        manual_null["series"][0].update(samples=0, first_ms=None, last_ms=None, points=[])
        self.assertEqual(problems(TIMELINE, manual_null), [])
        manual_bad_rec = copy.deepcopy(manual_good)
        manual_bad_rec["recorded_to_ms"] = "200"
        self.assertNotEqual(problems(TIMELINE, manual_bad_rec), [])
        manual_bad_sc = copy.deepcopy(manual_good)
        manual_bad_sc["scenario"] = {}
        self.assertNotEqual(problems(TIMELINE, manual_bad_sc), [])
        # What a later version may add is no mistake: keys, and values of the open lists.
        additions = {
            "intentional stop trailing gap on sampled and written series": lambda d: (
                d.update(vehicle_sil_timeline=4),
                d["series"][0].update(
                    gaps=[
                        {
                            "after_ms": 30,
                            "before_ms": None,
                            "kind": "ecu_stopped",
                            "from_generation": 1,
                            "to_generation": None,
                        }
                    ]
                ),
            ),
            "incomplete scenario with scenario-first-step-unobserved on scenario and unfinished step": lambda d: (
                d["scenario"].update(
                    status="incomplete",
                    over_at_ms=None,
                    code="scenario-first-step-unobserved",
                    message="Engine first step was not observed",
                ),
                d["steps"][0].update(
                    status="unfinished",
                    code="scenario-first-step-unobserved",
                    message="Engine first step was not observed",
                    failure=None,
                ),
            ),
            "format version 4 with peer_generations, series gaps, and event generations": lambda d: (
                d.update(
                    vehicle_sil_timeline=4,
                    peer_generations=[
                        {
                            "participant": "Body",
                            "generation": 1,
                            "first_step_ms": 0.0,
                            "first_step_origin": "zero",
                            "reconnects": 1,
                        },
                        {
                            "participant": "Body",
                            "generation": 2,
                            "first_step_ms": None,
                            "first_step_origin": "unknown",
                            "reconnects": 0,
                        },
                    ],
                    events=[
                        {"at_ms": 10.0, "participant": "Body", "level": "info", "text": "boot", "generation": 1},
                        {"at_ms": 80.0, "participant": "Body", "level": "warning", "text": "restarted", "generation": 2},
                        {"at_ms": 90.0, "participant": "Body", "level": "info", "text": "without generation"},
                    ],
                ),
                d["series"][0].update(
                    gaps=[
                        {
                            "after_ms": 30.0,
                            "before_ms": 80.0,
                            "kind": "generation_changed",
                            "from_generation": 1,
                            "to_generation": 2,
                        },
                        {
                            "after_ms": 120.0,
                            "before_ms": None,
                            "kind": "schema_incompatible",
                            "from_generation": 2,
                            "to_generation": None,
                        },
                    ]
                ),
            ),
            "derived_invalid closed and trailing gaps on sampled series": lambda d: (
                d.update(vehicle_sil_timeline=4),
                d["series"][0].update(
                    gaps=[
                        {
                            "after_ms": 20.0,
                            "before_ms": 60.0,
                            "kind": "derived_invalid",
                            "from_generation": 1,
                            "to_generation": 1,
                        },
                        {
                            "after_ms": 80.0,
                            "before_ms": None,
                            "kind": "derived_invalid",
                            "from_generation": 1,
                            "to_generation": None,
                        },
                    ]
                ),
            ),
            "format version 3 with events omitting generation": lambda d: d.update(
                vehicle_sil_timeline=3,
                events=[{"at_ms": 10.0, "participant": "Body", "level": "info", "text": "legacy event"}],
            ),
            "a key it does not know": lambda d: d.update(notes=[]),
            "an extra recorded flag on a variable": lambda d: d["variables"][0].update(recorded=True),
            "scenario case and step/line provenance": lambda d: (
                d["scenario"].update(case="nominal"),
                d["steps"][0].update(
                    file="templates/init.yaml",
                    name="init",
                    call_stack=[{"file": "scenario.yaml", "line": 10, "name": "call init", "params": {"ms": 50, "ok": True}}],
                ),
                d["lines"][0].update(file="templates/init.yaml"),
            ),
            "distinct failed_line and nested finding call_stack": lambda d: (
                failed_step(d).update(
                    file="scenarios/templates/inner.yaml",
                    line=5,
                    failed_line=9,
                    call_stack=[
                        {"file": "scenarios/test (cold).yaml", "line": 4, "name": "call outer", "params": {"target": 999}},
                        {"file": "scenarios/templates/outer (stage 1).yaml", "line": 5, "name": "call inner", "params": {"min_speed": 999}},
                    ],
                ),
                d["findings"].append(
                    {
                        "severity": "error", "code": "scenario-failed", "file": "scenarios/templates/inner.yaml", "line": 9,
                        "participant": None, "network": None, "message": "failed", "detail": None,
                        "call_stack": [
                            {"file": "scenarios/test (cold).yaml", "line": 4, "name": "call outer", "params": {"target": 999}},
                            {"file": "scenarios/templates/outer (stage 1).yaml", "line": 5, "name": "call inner", "params": {"min_speed": 999}},
                        ],
                    }
                ),
            ),
            "a variable-to-variable watch and failed compared entries": lambda d: (
                failed_step(d)["watch"]["conditions"][0]["compare"][0].update(value=None, variable="Body.other"),
                failed_step(d)["failure"]["conditions"][0].update(
                    compared=[
                        {"variable": "Body.other", "value": 1800, "sample_ms": 20},
                        {"variable": "Body.unseen", "value": None, "sample_ms": None},
                    ]
                ),
            ),
            "a kind of line and a base_source it does not know": lambda d: d["lines"][0].update(kind="hold", base_source="given"),
            "a key of a shape it does not know": lambda d: d["lines"][-1]["shape"].update(steepness=2),
            "a source it does not know": lambda d: d["series"][0].update(source="computed", encoding="minmax"),
            "a third column of a point": lambda d: d["series"][0]["points"].append([10, 1, 2]),
            # A dither: a line of no step and without an end, and the columns of its input's points.
            "a line of no step that has no end": lambda d: d["lines"][0].update(kind="dither", step=None, to_ms=None, base=None,
                                                                              base_source=None),
            "the columns of a series": lambda d: d["series"][0].update(columns=["at_ms", "value", "base"]),
            # Writes that failed without one of them known as the reason, and whether one was applied not known.
            "the writes of a failed step": lambda d: failed_step(d)["failure"].update(
                write=None, writes=[{"variable": "Body.ratio", "at_ms": 20, "value": 0.6, "point": 2, "applied": None, "reason": None},
                                    {"variable": "Body.level", "at_ms": 20, "value": 13, "point": 2, "applied": False, "reason": None}]),
            "faults with scheduled and open-ended entries": lambda d: d.update(faults=[
                {
                    "index": 0, "placement": "can_bus_simulator", "network": "J1939_CAN", "network_kind": "can", "participant": "Engine",
                    "controller": "J1939_CAN", "direction": "tx", "requested_start_ms": 300, "requested_end_ms": 700,
                    "effective_start_ms": 300, "effective_end_ms": 700, "end_reason": "scheduled_end",
                    "drop_counts": {"tx_canceled": 4, "rx_suppressed": 0}, "matched_controllers": 1,
                },
                {
                    "index": 1, "placement": "ecu_gate", "network": "LIN_BODY", "network_kind": "lin", "participant": "Body",
                    "direction": "both", "requested_start_ms": 500, "requested_end_ms": None,
                    "effective_start_ms": None, "effective_end_ms": None, "end_reason": "run_ended",
                    "drop_counts": {"tx_canceled": 0, "rx_suppressed": 0}, "matched_controllers": 0,
                },
                {
                    "index": 2, "placement": "ecu_gate", "network": "ETH_BACKBONE", "network_kind": "ethernet", "participant": "Gateway",
                    "direction": "rx", "requested_start_ms": 200,
                    "effective_start_ms": 200, "effective_end_ms": 450, "end_reason": "cleared",
                    "drop_counts": {"tx_canceled": 0, "rx_suppressed": 0, "measured": False}, "matched_controllers": 1,
                },
                {
                    "index": 3, "placement": "ecu_gate", "network": "J1939_CAN", "network_kind": "can", "participant": "Pump",
                    "direction": "rx", "requested_start_ms": 2500, "requested_end_ms": 3500,
                    "effective_start_ms": 2500.0, "effective_end_ms": 3500.0, "end_reason": "cleared",
                    "drop_counts": {"tx_canceled": 0, "rx_suppressed": 0, "measured": True}, "matched_controllers": 1,
                },
            ]),
            "recording with events disabled": lambda d: d.update(recording={"events": False}),
            "recording with events enabled and empty": lambda d: d.update(recording={"events": True}, events=[]),
            "can_log with bytes and sha256": lambda d: d.update(can_log={
                "format": 1, "max_bytes": 65536, "total_frames": 2, "retained_frames": 2,
                "dropped_frames": 0, "untimed_dropped": 0, "oldest_seq": 1, "latest_seq": 2,
                "oldest_ms": 10.0, "latest_ms": 20.0, "bytes": 512, "sha256": "0123456789abcdef" * 4,
            }),
            "step with J1939 can_evidence": lambda d: d["steps"][0].update(
                kind="expect_can",
                can_evidence={
                    "network": "J1939_CAN", "kind": "j1939", "message": "SpeedResp",
                    "pgn": 0xEF00, "sa": 0x10, "da": 0x20,
                    "at_ms": 35.0, "started_at_ms": 20.0, "observable_at_ms": 40.0, "ack_at_ms": 40.0,
                    "first_seq": 12, "last_seq": 15, "matched_count": 2,
                    "signals": [
                        {"name": "Speed", "expected": "near 3469 ± 5", "actual": "3469 rpm", "state": "valid", "matched": True},
                    ],
                },
            ),
            "step with Raw CAN can_evidence": lambda d: d["steps"][0].update(
                kind="expect_can",
                can_evidence={
                    "network": "CAN1", "kind": "raw", "message": "RawStd11",
                    "can_id": 0x123, "extended": False,
                    "at_ms": 60.0, "observable_at_ms": 60.0, "seq": 99, "matched_count": 1,
                    "signals": [
                        {"name": "Counter", "expected": "eq 42", "actual": "7", "state": "valid", "matched": False},
                    ],
                },
            ),
            "step with unmatched timeout can_evidence": lambda d: d["steps"][0].update(
                kind="expect_can",
                can_evidence={
                    "network": "J1939_CAN", "kind": "j1939", "pgn": 0xEF00,
                    "matched_count": 0, "signals": [],
                },
            ),
            "parallel scenario with parallel_groups, leaf coordinates, issued flags, and apply-time evidence": lambda d: (
                d["scenario"].update(
                    parallel_groups=[
                        {
                            "group": 1,
                            "name": "boom and arm",
                            "file": "templates/op.yaml",
                            "line": 4,
                            "origin_ms": 0,
                            "join_ms": 3000,
                            "status": "failed",
                            "call_stack": [{"file": "main.yaml", "line": 10, "name": "run op", "params": {"ms": 3000}}],
                        },
                        {
                            "group": 2,
                            "line": 15,
                            "origin_ms": None,
                            "join_ms": None,
                            "status": "not_run",
                        },
                    ]
                ),
                d["steps"][0].update(parallel={"group": 1, "branch": 1, "leaf": 1}, issued=True),
                d["steps"][-1].update(issued=False),
                failed_step(d)["failure"].update(
                    writes=[
                        {
                            "variable": "Body.level",
                            "at_ms": 20,
                            "value": 13,
                            "point": 2,
                            "applied": True,
                            "reason": "applied at 16 ms instead of expected 20 ms",
                            "expected_apply_ms": 20,
                            "actual_apply_ms": 16,
                        },
                        {
                            "variable": "Body.other",
                            "at_ms": 20,
                            "value": 1,
                            "point": None,
                            "applied": None,
                            "reason": "cancelled (applied count unknown)",
                            "expected_apply_ms": 20,
                            "actual_apply_ms": None,
                        },
                    ]
                ),
            ),
        }
        for what, change in additions.items():
            self.assertEqual(changed(change), [], f"the schema refuses a timeline with {what}")

    def test_python_timeline_loader_reads_parallel_timeline(self):
        good = json.loads((TIMELINE_REFERENCES / "fails_beside.timeline.json").read_text(encoding="utf-8"))
        failed = next(step for step in good["steps"] if step["failure"] is not None)
        good["scenario"]["parallel_groups"] = [
            {"group": 1, "name": "boom and arm", "line": 4, "origin_ms": 0, "join_ms": 3000, "status": "failed"},
            {"group": 2, "line": 18, "origin_ms": None, "join_ms": None, "status": "not_run"},
        ]
        good["steps"][0]["parallel"] = {"group": 1, "branch": 1, "leaf": 1}
        for i, step in enumerate(good["steps"]):
            step["issued"] = i < len(good["steps"]) - 1
        failed["failure"]["writes"] = [
            {
                "variable": "Body.level",
                "at_ms": 20,
                "value": 13,
                "point": None,
                "applied": True,
                "reason": "applied at 16 ms instead of expected 20 ms",
                "expected_apply_ms": 20,
                "actual_apply_ms": 16,
            },
            {
                "variable": "Body.level",
                "at_ms": 20,
                "value": 14,
                "point": None,
                "applied": None,
                "reason": "cancelled (applied count unknown)",
                "expected_apply_ms": 20,
                "actual_apply_ms": None,
            },
        ]
        self.assertEqual(problems(TIMELINE, good), [])

        with tempfile.TemporaryDirectory(prefix="vehicle-sil-parallel-tl-") as directory:
            path = Path(directory) / "parallel.timeline.json"
            path.write_text(json.dumps(good, indent=2) + "\n", encoding="utf-8")
            proc = subprocess.run(
                [
                    sys.executable,
                    "-S",
                    "-c",
                    "import sys; sys.path.insert(0, sys.argv[1]); "
                    "from vehicle_sil_control import Timeline; "
                    "tl = Timeline.load(sys.argv[2]); "
                    "assert tl.scenario is not None and tl.scenario['status'] == 'failed'; "
                    "raw = tl.to_dict(); "
                    "assert len(raw['steps']) == int(sys.argv[3]); "
                    "assert raw['scenario']['parallel_groups'][0]['join_ms'] == 3000; "
                    "assert raw['steps'][0]['parallel'] == {'group': 1, 'branch': 1, 'leaf': 1}; "
                    "assert raw['steps'][0]['issued'] is True; "
                    "assert raw['steps'][-1]['issued'] is False",
                    str(ROOT / "python"),
                    str(path),
                    str(len(good["steps"])),
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=30,
            )
            self.assertEqual(proc.returncode, 0, f"Timeline.load failed:\n{proc.stdout}\n{proc.stderr}")
            cli = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "summary", str(path)],
                env={"PYTHONPATH": str(ROOT / "python")},
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=30,
            )
            self.assertEqual(cli.returncode, 0, f"timeline CLI failed:\n{cli.stdout}\n{cli.stderr}")

    def test_python_timeline_loader_roundtrips_v4_gaps_and_generations(self):
        good = json.loads((TIMELINE_REFERENCES / "fails_beside.timeline.json").read_text(encoding="utf-8"))
        good["vehicle_sil_timeline"] = 4
        good["peer_generations"] = [
            {"participant": "Body", "generation": 1, "first_step_ms": 0.0, "first_step_origin": "zero", "reconnects": 1},
            {"participant": "Body", "generation": 2, "first_step_ms": None, "first_step_origin": "unknown", "reconnects": 0},
        ]
        good["series"][0]["gaps"] = [
            {
                "after_ms": 30.0,
                "before_ms": 80.0,
                "kind": "generation_changed",
                "from_generation": 1,
                "to_generation": 2,
            }
        ]
        good["events"] = [
            {"at_ms": 10.0, "participant": "Body", "level": "info", "text": "boot", "generation": 1},
            {"at_ms": 80.0, "participant": "Body", "level": "warning", "text": "boot", "generation": 2},
            {"at_ms": 90.0, "participant": "Body", "level": "info", "text": "untagged"},
        ]
        self.assertEqual(problems(TIMELINE, good), [])

        with tempfile.TemporaryDirectory(prefix="vehicle-sil-v4-tl-") as directory:
            path = Path(directory) / "v4.timeline.json"
            out_path = Path(directory) / "v4_rt.timeline.json"
            path.write_text(json.dumps(good, indent=2) + "\n", encoding="utf-8")
            proc = subprocess.run(
                [
                    sys.executable,
                    "-S",
                    "-c",
                    "import json, pathlib, sys; sys.path.insert(0, sys.argv[1]); "
                    "from vehicle_sil_control import Timeline; "
                    "tl = Timeline.load(sys.argv[2]); "
                    "assert tl.source_format == 4; "
                    "assert len(tl.peer_generations()) == 2; "
                    "raw = tl.to_dict(); "
                    "assert raw['vehicle_sil_timeline'] == 4; "
                    "pathlib.Path(sys.argv[3]).write_text(json.dumps(raw), encoding='utf-8')",
                    str(ROOT / "python"),
                    str(path),
                    str(out_path),
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=30,
            )
            self.assertEqual(proc.returncode, 0, f"Timeline v4 roundtrip failed:\n{proc.stdout}\n{proc.stderr}")
            roundtripped = json.loads(out_path.read_text(encoding="utf-8"))
        self.assertEqual(problems(TIMELINE, roundtripped), [])
        self.assertEqual(roundtripped["peer_generations"], good["peer_generations"])
        self.assertEqual(roundtripped["series"][0]["gaps"], good["series"][0]["gaps"])
        self.assertEqual(roundtripped["events"], good["events"])

    def test_generation_numeric_contract_and_forget_peer_gen1(self):
        base = json.loads((TIMELINE_REFERENCES / "fails_beside.timeline.json").read_text(encoding="utf-8"))
        base["vehicle_sil_timeline"] = 4
        max_safe = (1 << 53) - 1
        above_safe = 1 << 53

        # (a) Schema keeps Draft-07 integer >= 1 (no maximum; 1.0 counts as integer) for events[] and peer_generations[].
        for accepted in (1, 1.0, max_safe, above_safe):
            doc = copy.deepcopy(base)
            doc["peer_generations"] = [
                {
                    "participant": "Body",
                    "generation": accepted,
                    "first_step_ms": 0.0,
                    "first_step_origin": "zero",
                    "reconnects": 0,
                }
            ]
            doc["events"] = [
                {"at_ms": 10.0, "participant": "Body", "level": "info", "text": "ok", "generation": accepted},
            ]
            with self.subTest(accepted=accepted):
                self.assertEqual(problems(TIMELINE, doc), [])

        for rejected in (0, -1, 1.5, True):
            ev_doc = copy.deepcopy(base)
            ev_doc["events"] = [
                {"at_ms": 10.0, "participant": "Body", "level": "info", "text": "bad", "generation": rejected},
            ]
            pg_doc = copy.deepcopy(base)
            pg_doc["peer_generations"] = [
                {
                    "participant": "Body",
                    "generation": rejected,
                    "first_step_ms": 0.0,
                    "first_step_origin": "zero",
                    "reconnects": 0,
                }
            ]
            with self.subTest(rejected=rejected):
                self.assertNotEqual(problems(TIMELINE, ev_doc), [])
                self.assertNotEqual(problems(TIMELINE, pg_doc), [])

        # (b) Unregistered peer explicit ForgetPeer deletion followed by same-name gen 1 rejoin is valid.
        rejoin_doc = copy.deepcopy(base)
        rejoin_doc["events"] = [
            {"at_ms": 10.0, "participant": "TempPeer", "level": "info", "text": "joined", "generation": 1},
            {"at_ms": 20.0, "participant": "TempPeer", "level": "warning", "text": "disconnected", "generation": 1},
            {"at_ms": 30.0, "participant": "TempPeer", "level": "info", "text": "joined", "generation": 1},
        ]
        self.assertEqual(problems(TIMELINE, rejoin_doc), [])

        # (c) Python Timeline.load -> to_dict() -> json.dumps emits 1 and 2**53 - 1 without fractional parts
        # and validates cleanly against the schema after json.loads.
        interop_doc = copy.deepcopy(base)
        interop_doc["peer_generations"] = [
            {
                "participant": "Body",
                "generation": 1,
                "first_step_ms": 0.0,
                "first_step_origin": "zero",
                "reconnects": 0,
            },
            {
                "participant": "Body",
                "generation": max_safe,
                "first_step_ms": 20.0,
                "first_step_origin": "unknown",
                "reconnects": 0,
            },
        ]
        interop_doc["events"] = [
            {"at_ms": 10.0, "participant": "Body", "level": "info", "text": "g1", "generation": 1},
            {"at_ms": 20.0, "participant": "Body", "level": "info", "text": "gmax", "generation": max_safe},
        ]
        with tempfile.TemporaryDirectory(prefix="vehicle-sil-v4-interop-") as directory:
            in_path = Path(directory) / "interop.timeline.json"
            out_path = Path(directory) / "interop_rt.timeline.json"
            in_path.write_text(json.dumps(interop_doc), encoding="utf-8")
            proc = subprocess.run(
                [
                    sys.executable,
                    "-S",
                    "-c",
                    "import json, pathlib, sys; sys.path.insert(0, sys.argv[1]); "
                    "from vehicle_sil_control import Timeline; "
                    "tl = Timeline.load(sys.argv[2]); "
                    "raw = tl.to_dict(); "
                    "pathlib.Path(sys.argv[3]).write_text(json.dumps(raw), encoding='utf-8')",
                    str(ROOT / "python"),
                    str(in_path),
                    str(out_path),
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=30,
            )
            self.assertEqual(proc.returncode, 0, f"Timeline v4 interop roundtrip failed:\n{proc.stdout}\n{proc.stderr}")
            serialized = out_path.read_text(encoding="utf-8")
        for literal in (
            '"generation": 1,',
            f'"generation": {max_safe},',
            '"generation": 1}',
            f'"generation": {max_safe}}}',
        ):
            self.assertIn(literal, serialized)
        self.assertNotIn(f"{max_safe}.", serialized)
        reparsed = json.loads(serialized)
        self.assertEqual(problems(TIMELINE, reparsed), [])
        self.assertEqual([ev["generation"] for ev in reparsed["events"]], [1, max_safe])
        self.assertTrue(all(type(ev["generation"]) is int for ev in reparsed["events"]))
        self.assertEqual([pg["generation"] for pg in reparsed["peer_generations"]], [1, max_safe])
        self.assertTrue(all(type(pg["generation"]) is int for pg in reparsed["peer_generations"]))

    def test_event_generation_reset_schema_and_roundtrip(self):
        base = json.loads((TIMELINE_REFERENCES / "fails_beside.timeline.json").read_text(encoding="utf-8"))
        base["vehicle_sil_timeline"] = 4
        max_safe = (1 << 53) - 1
        above_safe = 1 << 53

        # (a) Draft-07 accepts integer >= 1 (1, 1.0, 2**53 - 1, 2**53) when generation is present.
        for accepted in (1, 1.0, max_safe, above_safe):
            doc = copy.deepcopy(base)
            doc["events"] = [
                {
                    "at_ms": 10.0,
                    "participant": "TempPeer",
                    "level": "info",
                    "text": "rejoined",
                    "generation": 1,
                    "generation_reset": accepted,
                }
            ]
            with self.subTest(accepted=accepted):
                self.assertEqual(problems(TIMELINE, doc), [])

        # (b) Draft-07 rejects invalid types/ranges, missing generation dependency, and format 3.
        for rejected in (0, -1, 1.5, True, None, "1"):
            doc = copy.deepcopy(base)
            doc["events"] = [
                {
                    "at_ms": 10.0,
                    "participant": "TempPeer",
                    "level": "info",
                    "text": "bad",
                    "generation": 1,
                    "generation_reset": rejected,
                }
            ]
            with self.subTest(rejected=rejected):
                self.assertNotEqual(problems(TIMELINE, doc), [])

        missing_gen = copy.deepcopy(base)
        missing_gen["events"] = [
            {"at_ms": 10.0, "participant": "TempPeer", "level": "info", "text": "no-gen", "generation_reset": 1}
        ]
        self.assertNotEqual(problems(TIMELINE, missing_gen), [])

        for fmt3_ev in (
            {"at_ms": 10.0, "participant": "TempPeer", "level": "info", "text": "fmt3", "generation_reset": 1},
            {
                "at_ms": 10.0,
                "participant": "TempPeer",
                "level": "info",
                "text": "fmt3",
                "generation": 1,
                "generation_reset": 1,
            },
        ):
            fmt3_doc = copy.deepcopy(base)
            fmt3_doc["vehicle_sil_timeline"] = 3
            fmt3_doc["events"] = [fmt3_ev]
            with self.subTest(fmt3_ev=fmt3_ev):
                self.assertNotEqual(problems(TIMELINE, fmt3_doc), [])

        # (c) Python Timeline.load -> to_dict() -> json.dumps -> json.loads round-trips cleanly against schema.
        interop_doc = copy.deepcopy(base)
        interop_doc["events"] = [
            {"at_ms": 10.0, "participant": "TempPeer", "level": "info", "text": "pre", "generation": 1},
            {
                "at_ms": 20.0,
                "participant": "TempPeer",
                "level": "info",
                "text": "post",
                "generation": 1,
                "generation_reset": 1,
            },
            {
                "at_ms": 30.0,
                "participant": "TempPeer",
                "level": "info",
                "text": "max",
                "generation": 1,
                "generation_reset": max_safe,
            },
        ]
        with tempfile.TemporaryDirectory(prefix="vehicle-sil-v4-reset-") as directory:
            in_path = Path(directory) / "reset.timeline.json"
            out_path = Path(directory) / "reset_rt.timeline.json"
            in_path.write_text(json.dumps(interop_doc), encoding="utf-8")
            proc = subprocess.run(
                [
                    sys.executable,
                    "-S",
                    "-c",
                    "import json, pathlib, sys; sys.path.insert(0, sys.argv[1]); "
                    "from vehicle_sil_control import Timeline; "
                    "tl = Timeline.load(sys.argv[2]); "
                    "raw = tl.to_dict(); "
                    "pathlib.Path(sys.argv[3]).write_text(json.dumps(raw), encoding='utf-8')",
                    str(ROOT / "python"),
                    str(in_path),
                    str(out_path),
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=30,
            )
            self.assertEqual(proc.returncode, 0, f"Timeline v4 generation_reset roundtrip failed:\n{proc.stdout}\n{proc.stderr}")
            serialized = out_path.read_text(encoding="utf-8")
        self.assertIn('"generation_reset": 1}', serialized)
        self.assertIn(f'"generation_reset": {max_safe}}}', serialized)
        self.assertNotIn(f"{max_safe}.", serialized)
        reparsed = json.loads(serialized)
        self.assertEqual(problems(TIMELINE, reparsed), [])
        self.assertNotIn("generation_reset", reparsed["events"][0])
        self.assertEqual(reparsed["events"][1]["generation_reset"], 1)
        self.assertEqual(reparsed["events"][2]["generation_reset"], max_safe)
        self.assertTrue(all(type(ev["generation_reset"]) is int for ev in reparsed["events"][1:]))


@needs_launcher
class TimelineOfARun(unittest.TestCase):
    maxDiff = None

    def test_the_timeline_of_the_example_is_valid(self):
        example = Path(EXAMPLE_DIR)
        with tempfile.TemporaryDirectory(prefix="vehicle-sil-timeline-") as directory:
            out = Path(directory) / "throttle_step.timeline.json"
            proc = subprocess.run([LAUNCH, "run", "simulation.yaml", "--scenario", "scenarios/throttle_step.yaml",
                                   "--timeline", str(out)], cwd=example, capture_output=True, text=True,
                                  encoding="utf-8", stdin=subprocess.DEVNULL, timeout=120)
            self.assertEqual(proc.returncode, 0, f"the example's scenario did not pass:\n{proc.stdout[-2000:]}\n"
                                                 f"{proc.stderr[-2000:]}")
            data = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(problems(TIMELINE, data), [],
                         "the timeline file of a run is not valid for schema/timeline.schema.json: correct the schema, "
                         "or the launcher if it writes what docs/simulation-run.md does not say")
        self.assertEqual(data["scenario"]["status"], "passed")
        self.assertEqual({(s["variable"], s["source"]) for s in data["series"]},
                         {("Engine.engine.throttle", "written"), ("Engine.engine.speed", "sampled"),
                          ("Dashboard.dashboard.engine_speed", "sampled")})
        self.assertTrue(all(s["points"] for s in data["series"]))

    def test_the_timeline_of_the_example_with_a_dither_is_valid(self):
        example = Path(EXAMPLE_DIR)
        with tempfile.TemporaryDirectory(prefix="vehicle-sil-timeline-") as directory:
            out = Path(directory) / "throttle_dither.timeline.json"
            proc = subprocess.run([LAUNCH, "run", "simulation.yaml", "--scenario", "scenarios/throttle_dither.yaml",
                                   "--timeline", str(out)], cwd=example, capture_output=True, text=True,
                                  encoding="utf-8", stdin=subprocess.DEVNULL, timeout=120)
            self.assertEqual(proc.returncode, 0, f"the example's scenario did not pass:\n{proc.stdout[-2000:]}\n"
                                                 f"{proc.stderr[-2000:]}")
            data = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(problems(TIMELINE, data), [],
                         "the timeline file of a run with a dither is not valid for schema/timeline.schema.json: correct the "
                         "schema, or the launcher if it writes what docs/simulation-run.md does not say")
        # The dither is a line of no step and without an end, and its input's points have their base.
        dithers = [line for line in data["lines"] if line["kind"] == "dither"]
        self.assertEqual([(line["step"], line["to_ms"], line["shape"] is None) for line in dithers],
                         [(None, None, False), (6, None, True)])
        throttle = next(s for s in data["series"] if s["source"] == "written")
        self.assertEqual(throttle["columns"], ["at_ms", "value", "base"])
        self.assertTrue(all(len(point) == 3 for point in throttle["points"]))

    def test_the_timeline_of_a_template_and_case_run_is_valid(self):
        example = Path(EXAMPLE_DIR).resolve()
        launcher_exe = str(Path(LAUNCH).resolve())
        with tempfile.TemporaryDirectory(prefix="vehicle-sil-timeline-tpl-") as directory:
            work = Path(directory)
            (work / "sim.yaml").write_text(SCENARIO_CONFIG.replace("@DIR@", str(example)), encoding="utf-8", newline="\n")
            templates = work / "scenarios" / "templates"
            templates.mkdir(parents=True)
            (templates / "inner.yaml").write_text(
                "vehicle_sil_scenario_template: 2\n"
                "parameters:\n"
                "  lvl: { type: integer }\n"
                "steps:\n"
                "  - name: skipped absent step\n"
                "    set: { Engine.engine.turbo: 1 }\n"
                "  - name: wait ready\n"
                "    wait_until: { Engine.engine.speed: { ge: 0 } }\n"
                "    timeout_ms: 100\n"
                "  - name: dither throttle\n"
                "    dither: { Engine.engine.throttle: { square: { amplitude: 5, period_ms: 40 } } }\n"
                "  - name: set near edge\n"
                "    set: { Engine.engine.throttle: \"${lvl}\" }\n"
                "  - after_ms: 20\n"
                "    expect: { Engine.engine.speed: { ge: 0 } }\n",
                encoding="utf-8",
                newline="\n",
            )
            (templates / "outer.yaml").write_text(
                "vehicle_sil_scenario_template: 2\n"
                "parameters:\n"
                "  target: { type: integer }\n"
                "steps:\n"
                "  - name: call inner\n"
                "    template: inner.yaml\n"
                "    params: { lvl: \"${target}\" }\n",
                encoding="utf-8",
                newline="\n",
            )
            (work / "scenarios" / "nested_grid.yaml").write_text(
                "vehicle_sil_scenario: 2\n"
                "params: { target: 50 }\n"
                "cases:\n"
                "  c_grid: { params: { target: 99 } }\n"
                "steps:\n"
                "  - name: call outer\n"
                "    template: templates/outer.yaml\n"
                "    params: { target: \"${target}\" }\n",
                encoding="utf-8",
                newline="\n",
            )
            chk = subprocess.run(
                [launcher_exe, "check", "sim.yaml", "--variant", "small", "--scenario", "scenarios/nested_grid.yaml",
                 "--case", "c_grid", "--json"],
                cwd=work, capture_output=True, text=True, encoding="utf-8", stdin=subprocess.DEVNULL, timeout=120,
            )
            self.assertEqual(chk.returncode, 0, f"check failed:\n{chk.stdout[-2000:]}\n{chk.stderr[-2000:]}")
            chk_data = json.loads(chk.stdout)
            after_lines = [
                ln for ln in chk_data["scenario"]["lines"]
                if ln.get("after_file") == "scenarios/templates/inner.yaml" and isinstance(ln.get("after_line"), int)
            ]
            self.assertTrue(after_lines, f"expected after_file/after_line on post-wait template lines: {chk_data['scenario']['lines']}")

            out = work / "nested_grid.timeline.json"
            proc = subprocess.run(
                [launcher_exe, "run", "sim.yaml", "--variant", "small", "--speed", "max",
                 "--scenario", "scenarios/nested_grid.yaml", "--case", "c_grid", "--timeline", str(out)],
                cwd=work, capture_output=True, text=True, encoding="utf-8", stdin=subprocess.DEVNULL, timeout=120,
            )
            self.assertEqual(proc.returncode, 1, f"expected out-of-range dither failure:\n{proc.stdout[-2000:]}\n{proc.stderr[-2000:]}")
            data = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(problems(TIMELINE, data), [],
                         "the timeline file of a template+case run is not valid for schema/timeline.schema.json")
        self.assertEqual(data["scenario"]["case"], "c_grid")
        self.assertTrue(any(st["status"] == "skipped" for st in data["steps"]))
        self.assertTrue(any(
            st.get("file") == "scenarios/templates/inner.yaml" and len(st.get("call_stack", [])) == 2
            for st in data["steps"]
        ))
        self.assertTrue(any(ln.get("file") == "scenarios/templates/inner.yaml" for ln in data["lines"]))
        self.assertTrue(any(s.get("not_applied_from") is not None for s in data["series"]))

    def test_the_timeline_of_variable_comparisons_is_valid(self):
        example = Path(EXAMPLE_DIR)
        with tempfile.TemporaryDirectory(prefix="vehicle-sil-timeline-") as directory:
            out = Path(directory) / "speed_tracking.timeline.json"
            proc = subprocess.run([LAUNCH, "run", "simulation.yaml", "--scenario", "scenarios/speed_tracking.yaml",
                                   "--timeline", str(out)], cwd=example, capture_output=True, text=True,
                                  encoding="utf-8", stdin=subprocess.DEVNULL, timeout=120)
            self.assertEqual(proc.returncode, 0, f"speed_tracking.yaml did not pass:\n{proc.stdout[-2000:]}\n"
                                                 f"{proc.stderr[-2000:]}")
            data = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(problems(TIMELINE, data), [],
                         "the timeline file of speed_tracking.yaml is not valid for schema/timeline.schema.json")
        self.assertEqual(data["scenario"]["status"], "passed")
        var_compares = [
            comp
            for step in data["steps"]
            if step["watch"] is not None
            for cond in step["watch"]["conditions"]
            for comp in cond["compare"]
            if "variable" in comp
        ]
        self.assertGreaterEqual(len(var_compares), 4)
        self.assertTrue(all(comp["value"] is None for comp in var_compares))

    def test_the_timeline_of_single_layer_any_is_valid(self):
        example = Path(EXAMPLE_DIR)
        with tempfile.TemporaryDirectory(prefix="vehicle-sil-timeline-any-") as directory:
            out = Path(directory) / "speed_bounds_any.timeline.json"
            proc = subprocess.run(
                [LAUNCH, "run", "simulation.yaml", "--scenario", "scenarios/speed_bounds_any.yaml",
                 "--timeline", str(out)],
                cwd=example, capture_output=True, text=True, encoding="utf-8", stdin=subprocess.DEVNULL, timeout=120,
            )
            self.assertEqual(proc.returncode, 0, f"speed_bounds_any.yaml did not pass:\n{proc.stdout[-2000:]}\n"
                                                 f"{proc.stderr[-2000:]}")
            data = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(problems(TIMELINE, data), [],
                             "the timeline file of speed_bounds_any.yaml is not valid for schema/timeline.schema.json")
            self.assertEqual(data["scenario"]["status"], "passed")
            any_watches = [
                step["watch"] for step in data["steps"]
                if step["watch"] is not None and step["watch"].get("combinator") == "any"
            ]
            self.assertEqual(len(any_watches), 3)
            # Validate stdlib-only python -S CLI loads the real emitted timeline cleanly.
            env = {**os.environ, "PYTHONPATH": str(ROOT / "python")}
            cli = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "summary", str(out), "--json"],
                env=env, capture_output=True, text=True, encoding="utf-8", stdin=subprocess.DEVNULL, timeout=60,
            )
            self.assertEqual(cli.returncode, 0, cli.stderr)
            summary = json.loads(cli.stdout)
            self.assertEqual(summary["scenario"]["status"], "passed")

            # Also validate a real failing same-variable 2-branch any: timeline against schema & CLI.
            fail_scen = Path(directory) / "any_fail.yaml"
            fail_scen.write_text(
                "vehicle_sil_scenario: 2\n"
                "name: any fail\n"
                "steps:\n"
                "  - at_ms: 0\n"
                "    set: { Engine.engine.throttle: 50 }\n"
                "  - at_ms: 20\n"
                "    expect:\n"
                "      any:\n"
                "        - Engine.engine.speed: { lt: 10 }\n"
                "        - Engine.engine.speed: { gt: 9000 }\n",
                encoding="utf-8",
            )
            fail_out = Path(directory) / "any_fail.timeline.json"
            proc_fail = subprocess.run(
                [LAUNCH, "run", "simulation.yaml", "--scenario", str(fail_scen), "--timeline", str(fail_out)],
                cwd=example, capture_output=True, text=True, encoding="utf-8", stdin=subprocess.DEVNULL, timeout=120,
            )
            self.assertEqual(proc_fail.returncode, 1, proc_fail.stdout[-2000:])
            fail_data = json.loads(fail_out.read_text(encoding="utf-8"))
            self.assertEqual(problems(TIMELINE, fail_data), [],
                             "failing any: timeline is not valid for schema/timeline.schema.json")
            self.assertEqual(fail_data["steps"][1]["watch"]["combinator"], "any")
            fail_conds = fail_data["steps"][1]["failure"]["conditions"]
            self.assertEqual([c["condition"] for c in fail_conds], [0, 1])
            cli_fail = subprocess.run(
                [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "summary", str(fail_out), "--json"],
                env=env, capture_output=True, text=True, encoding="utf-8", stdin=subprocess.DEVNULL, timeout=60,
            )
            self.assertEqual(cli_fail.returncode, 0, cli_fail.stderr)
            self.assertEqual(json.loads(cli_fail.stdout)["scenario"]["status"], "failed")

            # Invalid watch.combinator value is rejected by timeline.schema.json.
            bad = copy.deepcopy(data)
            bad["steps"][1]["watch"]["combinator"] = "xor"
            self.assertNotEqual(problems(TIMELINE, bad), [])

    def test_the_timeline_of_a_manual_run_is_valid(self):
        example = Path(EXAMPLE_DIR)
        with tempfile.TemporaryDirectory(prefix="vehicle-sil-timeline-manual-") as directory:
            out = Path(directory) / "manual.timeline.json"
            proc = subprocess.run(
                [LAUNCH, "run", "simulation.yaml", "--stop-at-ms", "200",
                 "--record", "Engine.engine.speed", "--record", "Dashboard.dashboard.engine_speed",
                 "--timeline", str(out)],
                cwd=example, capture_output=True, text=True, encoding="utf-8",
                stdin=subprocess.DEVNULL, timeout=120,
            )
            self.assertEqual(proc.returncode, 0, f"manual timeline run failed:\n{proc.stdout[-2000:]}\n{proc.stderr[-2000:]}")
            data = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(problems(TIMELINE, data), [],
                         "the timeline file of a manual run is not valid for schema/timeline.schema.json")
        self.assertIsNone(data["scenario"])
        self.assertEqual(data["recorded_to_ms"], 200)
        self.assertEqual(data["steps"], [])
        self.assertEqual(data["lines"], [])
        self.assertEqual([v["name"] for v in data["variables"]],
                         ["Engine.engine.speed", "Dashboard.dashboard.engine_speed"])
        self.assertTrue(all(not v["written"] and not v["watched"] and v.get("recorded") is True for v in data["variables"]))
        self.assertTrue(all(s["source"] == "sampled" and s["points"] for s in data["series"]))

    def test_the_timeline_with_record_events_and_can_is_valid(self):
        import hashlib

        example = Path(EXAMPLE_DIR)
        with tempfile.TemporaryDirectory(prefix="vehicle-sil-timeline-events-can-") as directory:
            scen_out = Path(directory) / "disconnect.timeline.json"
            scen_canlog = Path(directory) / "disconnect.timeline.canlog"
            proc = subprocess.run(
                [LAUNCH, "run", "simulation.yaml", "--scenario", "scenarios/engine_disconnect.yaml",
                 "--record-events", "--record-can", "--timeline", str(scen_out)],
                cwd=example, capture_output=True, text=True, encoding="utf-8",
                stdin=subprocess.DEVNULL, timeout=120,
            )
            self.assertEqual(proc.returncode, 0, f"engine_disconnect --record-events --record-can failed:\n{proc.stdout[-2000:]}\n{proc.stderr[-2000:]}")
            scen_data = json.loads(scen_out.read_text(encoding="utf-8"))
            scen_raw_canlog = scen_canlog.read_bytes()

            man_out = Path(directory) / "manual_events_can.timeline.json"
            man_canlog = Path(directory) / "manual_events_can.timeline.canlog"
            proc2 = subprocess.run(
                [LAUNCH, "run", "simulation.yaml", "--stop-at-ms", "350",
                 "--record-events", "--record-can", "--timeline", str(man_out)],
                cwd=example, capture_output=True, text=True, encoding="utf-8",
                stdin=subprocess.DEVNULL, timeout=120,
            )
            self.assertEqual(proc2.returncode, 0, f"manual --record-events --record-can failed:\n{proc2.stdout[-2000:]}\n{proc2.stderr[-2000:]}")
            man_data = json.loads(man_out.read_text(encoding="utf-8"))
            man_raw_canlog = man_canlog.read_bytes()

        self.assertEqual(problems(TIMELINE, scen_data), [],
                         "scenario --record-events --record-can timeline is not valid for schema/timeline.schema.json")
        self.assertIsInstance(scen_data.get("events"), list)
        self.assertGreater(len(scen_data["events"]), 0)
        self.assertEqual(scen_data["limits"]["events_per_participant"], 2000)
        self.assertEqual(scen_data["limits"]["events_total"], 5000)
        self.assertEqual(scen_data["limits"]["events_dropped"], [])
        self.assertIsInstance(scen_data.get("can_frames"), list)
        self.assertGreater(len(scen_data["can_frames"]), 0)
        self.assertEqual(scen_data["limits"]["can_frames_per_network"], 10000)
        self.assertEqual(scen_data["limits"]["can_frames_total"], 20000)
        self.assertEqual(scen_data["limits"]["can_dropped"], [])
        self.assertIn("can_log", scen_data)
        self.assertEqual(scen_data["can_log"]["bytes"], len(scen_raw_canlog))
        self.assertEqual(scen_data["can_log"]["sha256"], hashlib.sha256(scen_raw_canlog).hexdigest())

        self.assertEqual(problems(TIMELINE, man_data), [],
                         "manual --record-events --record-can timeline is not valid for schema/timeline.schema.json")
        self.assertIsNone(man_data["scenario"])
        self.assertEqual(man_data["recorded_to_ms"], 350)
        self.assertEqual(man_data["variables"], [])
        self.assertEqual(man_data["series"], [])
        self.assertGreater(len(man_data["events"]), 0)
        self.assertGreater(len(man_data["can_frames"]), 0)
        self.assertIn("can_log", man_data)
        self.assertEqual(man_data["can_log"]["bytes"], len(man_raw_canlog))
        self.assertEqual(man_data["can_log"]["sha256"], hashlib.sha256(man_raw_canlog).hexdigest())

        # Synthetic events_dropped, can_dropped + optional rtr/fd flags pass schema; malformed entries fail schema.
        with_drop = copy.deepcopy(man_data)
        with_drop["limits"]["events_dropped"] = [{
            "participant": "Engine",
            "dropped": 3,
            "dropped_from_ms": 0,
            "dropped_before_ms": 250,
            "agent_dropped": 1,
        }]
        with_drop["can_frames"].append({
            "at_ms": 100,
            "network": "J1939_CAN",
            "id": 0x123,
            "extended": False,
            "dlc": 4,
            "data": "",
            "rtr": True,
        })
        with_drop["can_frames"].append({
            "at_ms": 101,
            "network": "J1939_CAN",
            "id": 0x124,
            "extended": False,
            "dlc": 12,
            "data": "0102030405060708090A0B0C",
            "fd": True,
        })
        with_drop["limits"]["can_dropped"] = [{
            "network": "J1939_CAN",
            "dropped": 5,
            "dropped_from_ms": 0,
            "dropped_before_ms": 250,
            "untimed_dropped": 2,
        }]
        self.assertEqual(problems(TIMELINE, with_drop), [])
        bad_event = copy.deepcopy(man_data)
        bad_event["events"] = [{"at_ms": "not-a-number", "participant": "Engine", "level": "info", "text": "x"}]
        self.assertTrue(problems(TIMELINE, bad_event))
        bad_can = copy.deepcopy(man_data)
        bad_can["can_frames"] = [{
            "at_ms": 0,
            "network": "J1939_CAN",
            "id": 0x123,
            "extended": False,
            "dlc": 2,
            "data": "abcd",  # lowercase hex rejected by schema pattern
        }]
        self.assertTrue(problems(TIMELINE, bad_can))

    def test_the_timeline_with_faults_is_valid(self):
        example = Path(EXAMPLE_DIR)
        with tempfile.TemporaryDirectory(prefix="vehicle-sil-timeline-faults-") as directory:
            scen = Path(directory) / "fault_disconnect.yaml"
            scen.write_text(
                "vehicle_sil_scenario: 2\n"
                "name: live timeline faults schema check\n"
                "faults:\n"
                "  - network: J1939_CAN\n"
                "    participant: Engine\n"
                "    direction: tx\n"
                "    from_ms: 300\n"
                "    until_ms: 750\n"
                "steps:\n"
                "  - at_ms: 200\n"
                "    expect: { Dashboard.dashboard.engine_lost: false }\n"
                "  - at_ms: 300\n"
                "    expect: { Dashboard.dashboard.engine_lost: true }\n"
                "    within_ms: 450\n"
                "  - after_ms: 0\n"
                "    expect: { Dashboard.dashboard.engine_lost: false }\n"
                "    within_ms: 500\n",
                encoding="utf-8",
                newline="\n",
            )
            out = Path(directory) / "faults.timeline.json"
            proc = subprocess.run(
                [LAUNCH, "run", "simulation.yaml", "--scenario", str(scen),
                 "--record-can", "--timeline", str(out)],
                cwd=example, capture_output=True, text=True, encoding="utf-8",
                stdin=subprocess.DEVNULL, timeout=120, env=_launcher_env(),
            )
            self.assertEqual(proc.returncode, 0, f"run with faults failed:\n{proc.stdout[-2000:]}\n{proc.stderr[-2000:]}")
            data = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(problems(TIMELINE, data), [],
                         "live run timeline with faults[] failed schema/timeline.schema.json")
        self.assertEqual(len(data.get("faults", [])), 1)
        f0 = data["faults"][0]
        self.assertEqual(f0["placement"], "can_bus_simulator")
        self.assertEqual(f0["end_reason"], "scheduled_end")
        self.assertEqual(f0["matched_controllers"], 1)
        self.assertGreater(f0["drop_counts"]["tx_canceled"], 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
