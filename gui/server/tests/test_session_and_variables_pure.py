"""Focused unit tests for pure helpers in `session_projection`, `session_logs`, `variables_state`, `variables_ops`."""

from __future__ import annotations

import ast
import math
from pathlib import Path

import pytest

from vehicle_sil_gui import (
    session,
    session_logs,
    session_projection,
    variables,
    variables_ops,
    variables_state,
)
from vehicle_sil_gui.source import OperationInfo, SnapshotInfo, TargetInfo, TimeInfo


def test_pure_session_and_variables_modules_do_not_import_asyncio_or_process() -> None:
    pkg_dir = Path(__file__).resolve().parents[1] / "src" / "vehicle_sil_gui"
    for mod_name in ("session_projection", "session_logs", "variables_state", "variables_ops"):
        tree = ast.parse((pkg_dir / f"{mod_name}.py").read_text(encoding="utf-8"))
        imported: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                if node.module:
                    imported.add(node.module.split(".")[0])
                else:
                    imported.update(alias.name for alias in node.names)
        assert not (imported & {"asyncio", "process", "subprocess"}), f"{mod_name} imported I/O modules: {imported}"


def test_session_and_variables_preserve_reexports_and_monkeypatch_anchors() -> None:
    for sym in (
        "SHARED_LOG", "ENVELOPE", "MAX_COUNT", "ESSENTIAL", "SERVER_PROBLEMS", "SILENT_AFTER_S",
        "STDERR", "STOP_NONE", "STOP_REQUESTED", "STOP_FORCED", "NO_VARIABLES", "Limits",
        "check_timing", "now_iso", "_DroppedSeqs", "_Log", "_Staging", "Session", "json",
    ):
        assert hasattr(session, sym), f"missing session.{sym}"

    for sym in (
        "AT_MS_MAX", "CONNECTING", "READY", "FAILED", "ENDED", "NS_PER_MS",
        "INT64_MIN", "INT64_MAX", "EXACT", "TYPES", "ROLES", "FINAL", "FORGOTTEN_OPEN",
        "STANDING_READ_S", "READ_FAILURES", "TOLD_TOGETHER_S",
        "Limits", "Rejected", "cut", "_Read", "_Peer", "Watch", "check_watch",
        "_is_count", "_peer_rank", "_finite_or_none", "_check_value", "Variables", "asyncio",
    ):
        assert hasattr(variables, sym), f"missing variables.{sym}"


def test_session_projection_small_event_budget_and_check_classification() -> None:
    kept, msg = session_projection.fit_small_event(
        "registry", {"uri": "silkit://127.0.0.1:8500", "extra": "x" * 200}, None, 100,
    )
    assert kept is not None and kept["uri"] == "silkit://127.0.0.1:8500"
    assert kept["omitted_fields"] == ["extra"] and msg is not None

    too_big, msg = session_projection.fit_small_event("registry", {"uri": "u" * 200}, None, 50)
    assert too_big is None and msg is not None

    assert session_projection.classify_check_decision(
        {"event": "check", "check": {"result": "passed"}}, "sim.yaml",
    ) == ("passed", {"result": "passed"})
    verdict, payload = session_projection.classify_check_decision(
        {"event": "result", "result": {"result": "usage", "message": "bad flag"}}, "sim.yaml",
    ) or ("", None)
    assert verdict == "failed" and isinstance(payload, dict) and payload["findings"][0]["file"] == "sim.yaml"
    assert session_projection.classify_check_decision({"event": "phase", "phase": "running"}, "sim.yaml") == (
        "settled", None,
    )
    assert session_projection.classify_check_decision({"event": "phase", "phase": "checking"}, "sim.yaml") is None

    assert session_projection.extract_ended_sim_ms({"simulation": "not_started", "timing": {"sim_ms": 10}}) is None
    assert session_projection.extract_ended_sim_ms({"simulation": "ran", "timing": {"sim_ms": 42}}) == 42
    assert session_projection.summarize_oversized_result({"ok": True, "big": "x" * 2000, "nested": {"a": 1}}) == {
        "ok": True,
    }


def test_session_projection_scenario_sanitization_and_merge() -> None:
    stack = session_projection.sanitize_call_stack(
        ["skip-me", {"file": "a.yaml", "line": 3, "name": "fn", "params": {"ok": 1, "nan": float("nan"), "b": True}}],
        50,
    )
    assert stack == [{"file": "a.yaml", "line": 3, "name": "fn", "params": {"ok": 1, "b": True}}]

    prev = {"index": 1, "file": "sc.yaml", "name": "step1", "failed_line": 9, "call_stack": stack}
    kept_fail = session_projection.sanitize_scenario_step({"index": 1, "status": "failed"}, prev, 50)
    assert kept_fail["failed_line"] == 9 and kept_fail["file"] == "sc.yaml" and kept_fail["call_stack"] == stack
    kept_pass = session_projection.sanitize_scenario_step({"index": 1, "status": "passed"}, prev, 50)
    assert kept_pass["failed_line"] is None

    sanitized = session_projection.sanitize_scenario_params(
        [
            {"name": "p1", "value": 2, "from": "cli", "type": "int", "description": "desc"},
            {"name": "p2", "value": "x", "from": "default"},
        ],
        50,
    )
    assert sanitized == [
        {"name": "p1", "value": 2, "from": "cli"},
        {"name": "p2", "value": "x", "from": "default"},
    ]
    summary = session_projection.build_scenario_summary(
        scenario="sc.yaml",
        name="S",
        case=None,
        step_count=1,
        steps={},
        steps_omitted=0,
        status=None,
        over_at_ms=None,
        handed_over=False,
        params=sanitized,
    )
    assert summary is not None
    assert summary["params"] == sanitized
    assert summary["params"][0] is not sanitized[0]


def test_session_projection_step_failure_and_can_evidence_preservation_and_bounds() -> None:
    # 1. Absent / null / non-object omits failure and can_evidence keys completely (never fabricates None).
    plain = session_projection.sanitize_scenario_step({"index": 1, "status": "passed"}, None, 100)
    assert "failure" not in plain and "can_evidence" not in plain
    nulls = session_projection.sanitize_scenario_step(
        {"index": 1, "status": "failed", "failure": None, "can_evidence": None}, None, 100,
    )
    assert "failure" not in nulls and "can_evidence" not in nulls
    non_obj = session_projection.sanitize_scenario_step(
        {"index": 1, "status": "failed", "failure": ["bad"], "can_evidence": "bad"}, None, 100,
    )
    assert "failure" not in non_obj and "can_evidence" not in non_obj

    # 2. Empty arrays and zero matched_count are strictly preserved when present.
    empty_ev_step = session_projection.sanitize_scenario_step(
        {
            "index": 2,
            "kind": "expect_can",
            "status": "failed",
            "failure": {"at_ms": 200.0, "code": "scenario-failed", "conditions": [], "writes": []},
            "can_evidence": {
                "network": "CAN1",
                "kind": "raw",
                "can_id": 0x123,
                "extended": False,
                "matched_count": 0,
                "signals": [],
            },
        },
        None,
        100,
    )
    assert empty_ev_step["failure"] == {
        "at_ms": 200.0,
        "code": "scenario-failed",
        "conditions": [],
        "writes": [],
    }
    assert empty_ev_step["can_evidence"] == {
        "network": "CAN1",
        "kind": "raw",
        "can_id": 0x123,
        "extended": False,
        "matched_count": 0,
        "signals": [],
    }

    # 3. Carry-forward rules: failure carries forward ONLY while status == "failed", drops on non-failed;
    #    can_evidence carries forward on partial update.
    partial_failed = session_projection.sanitize_scenario_step(
        {"index": 2, "status": "failed"}, empty_ev_step, 100,
    )
    assert partial_failed["failure"] == empty_ev_step["failure"]
    assert partial_failed["can_evidence"] == empty_ev_step["can_evidence"]

    partial_passed = session_projection.sanitize_scenario_step(
        {"index": 2, "status": "passed"}, empty_ev_step, 100,
    )
    assert "failure" not in partial_passed
    assert partial_passed["can_evidence"] == empty_ev_step["can_evidence"]

    # Non-failed step with failure payload also omits failure.
    passed_with_failure = session_projection.sanitize_scenario_step(
        {"index": 2, "status": "passed", "failure": {"at_ms": 1, "code": "x", "conditions": [], "writes": []}},
        None,
        100,
    )
    assert "failure" not in passed_with_failure

    # 4. Rich failure (conditions + compared + availability + transition + writes) & J1939 can_evidence.
    rich_step = session_projection.sanitize_scenario_step(
        {
            "index": 3,
            "status": "failed",
            "failure": {
                "at_ms": 150.5,
                "code": "scenario-failed",
                "conditions": [
                    {
                        "variable": "Dashboard.speed",
                        "expected": [
                            {"op": "near", "value": None, "variable": "Engine.speed", "tolerance": 50.0},
                            {"op": "eq", "value": False, "tolerance": None},
                        ],
                        "actual": 0,
                        "sample_ms": 150.0,
                        "compared": [{"variable": "Engine.speed", "value": 1800, "sample_ms": 150.0}],
                        "expected_availability": "active",
                        "actual_availability": "inactive",
                        "availability_ms": 150.0,
                        "availability_since_ms": 100.0,
                        "availability_reason": "mismatch",
                        "expected_transition": "rising",
                        "previous": 1200,
                        "previous_sample_ms": 140.0,
                        "transition_reason": "mismatch",
                    },
                ],
                "writes": [
                    {
                        "variable": "Engine.throttle",
                        "at_ms": 50.0,
                        "value": 50,
                        "applied": False,
                        "reason": "late",
                        "expected_apply_ms": 50.0,
                        "actual_apply_ms": 60.0,
                    },
                ],
            },
            "can_evidence": {
                "network": "CAN1",
                "kind": "j1939",
                "message": "EEC1",
                "pgn": 61444,
                "sa": 0,
                "da": 255,
                "at_ms": 120.0,
                "started_at_ms": 100.0,
                "observable_at_ms": 120.0,
                "ack_at_ms": 125.0,
                "first_seq": 10,
                "last_seq": 12,
                "matched_count": 2,
                "signals": [
                    {"name": "EngineSpeed", "expected": ">= 1500", "actual": "1200", "state": "ok", "matched": False},
                ],
            },
        },
        None,
        100,
    )
    assert rich_step["failure"]["conditions"][0]["actual"] == 0
    assert rich_step["failure"]["conditions"][0]["expected"][1]["value"] is False
    assert rich_step["failure"]["conditions"][0]["compared"][0]["variable"] == "Engine.speed"
    assert rich_step["failure"]["conditions"][0]["expected_availability"] == "active"
    assert rich_step["failure"]["conditions"][0]["expected_transition"] == "rising"
    assert rich_step["failure"]["writes"][0]["expected_apply_ms"] == 50.0
    assert rich_step["can_evidence"]["pgn"] == 61444
    assert rich_step["can_evidence"]["signals"][0]["matched"] is False

    # 5. Adversarial inputs: NaN/Inf, bool-as-number, lone surrogates, non-object elements, 10,000-element arrays.
    huge_conditions = ["bad", 123, {"variable": 99}] + [
        {
            "variable": f"V.x_{i}\ud800",
            "expected": [
                "not-a-dict",
                {"op": "ge", "value": float("nan"), "tolerance": float("inf")},
                {"op": "eq", "value": True, "tolerance": True},
            ],
            "actual": float("-inf"),
            "sample_ms": True,
        }
        for i in range(10_000)
    ]
    huge_writes = ["bad", {"variable": None}] + [
        {
            "variable": f"W.y_{i}\udc00",
            "at_ms": float("nan"),
            "value": float("inf"),
            "applied": 1,
            "reason": "r" * 200,
            "expected_apply_ms": True,
            "actual_apply_ms": float("-inf"),
        }
        for i in range(10_000)
    ]
    adv_failure = session_projection.sanitize_step_failure(
        {
            "at_ms": float("nan"),
            "code": "bad\ud800code",
            "conditions": huge_conditions,
            "writes": huge_writes,
        },
        30,
    )
    assert adv_failure is not None
    assert adv_failure["at_ms"] is None
    assert "\ud800" not in adv_failure["code"]
    assert len(adv_failure["conditions"]) == session_projection.MAX_FAILURE_CONDITIONS
    assert len(adv_failure["writes"]) == session_projection.MAX_FAILURE_WRITES
    c0 = adv_failure["conditions"][0]
    assert "\ud800" not in c0["variable"]
    assert c0["actual"] is None and c0["sample_ms"] is None
    assert c0["expected"][0]["value"] is None and c0["expected"][0]["tolerance"] is None
    assert c0["expected"][1]["value"] is True and c0["expected"][1]["tolerance"] is None
    w0 = adv_failure["writes"][0]
    assert "\udc00" not in w0["variable"]
    assert w0["at_ms"] is None and w0["value"] is None and w0["applied"] is None
    assert w0["expected_apply_ms"] is None and w0["actual_apply_ms"] is None
    assert w0["reason"].endswith("more characters)")

    # Bool matched_count rejected; NaN/Inf/bool optional timestamps dropped; huge signals capped & surrogates cleaned.
    assert session_projection.sanitize_can_evidence(
        {"network": "CAN1", "kind": "raw", "matched_count": True, "signals": []}, 30,
    ) is None
    assert session_projection.sanitize_can_evidence(
        {"network": "CAN1", "kind": "raw", "matched_count": -1, "signals": []}, 30,
    ) is None
    huge_signals = ["junk", {"name": "no-bool", "matched": 1}] + [
        {
            "name": f"Sig_{i}\ud800",
            "expected": "x" * 100,
            "actual": "y\udc00",
            "state": "ok",
            "matched": (i % 2 == 0),
        }
        for i in range(10_000)
    ]
    adv_ev = session_projection.sanitize_can_evidence(
        {
            "network": "CAN\ud800",
            "kind": "raw",
            "can_id": True,
            "extended": 1,
            "at_ms": float("inf"),
            "started_at_ms": True,
            "observable_at_ms": float("nan"),
            "ack_at_ms": 12.5,
            "seq": False,
            "matched_count": 0,
            "signals": huge_signals,
        },
        30,
    )
    assert adv_ev is not None
    assert "\ud800" not in adv_ev["network"]
    assert "can_id" not in adv_ev and "extended" not in adv_ev and "seq" not in adv_ev
    assert "at_ms" not in adv_ev and "started_at_ms" not in adv_ev and "observable_at_ms" not in adv_ev
    assert adv_ev["ack_at_ms"] == 12.5
    assert adv_ev["matched_count"] == 0
    assert len(adv_ev["signals"]) == session_projection.MAX_CAN_EVIDENCE_SIGNALS
    assert "\ud800" not in adv_ev["signals"][0]["name"]
    assert "\udc00" not in adv_ev["signals"][0]["actual"]

    # 6. Malformed failure / can_evidence missing required arrays are rejected (never fabricated)
    #    and never overwrite a previously valid failure / can_evidence on partial update.
    for bad_failure in (
        {},
        {"bogus": 1},
        {"conditions": []},
        {"writes": []},
        {"conditions": "bad", "writes": 123},
        {"conditions": None, "writes": []},
    ):
        assert session_projection.sanitize_step_failure(bad_failure, 100) is None
        omitted = session_projection.sanitize_scenario_step(
            {"index": 2, "status": "failed", "failure": bad_failure}, None, 100,
        )
        assert "failure" not in omitted
        preserved = session_projection.sanitize_scenario_step(
            {"index": 2, "status": "failed", "failure": bad_failure}, rich_step, 100,
        )
        assert preserved["failure"] == rich_step["failure"]

    for bad_ev in (
        {"network": "CAN1", "kind": "raw", "matched_count": 0},
        {"network": "CAN1", "kind": "raw", "matched_count": 0, "signals": None},
        {"network": "CAN1", "kind": "raw", "matched_count": 0, "signals": "bad"},
        {"network": "CAN1", "kind": "raw", "matched_count": 0, "signals": {}},
    ):
        assert session_projection.sanitize_can_evidence(bad_ev, 100) is None
        omitted_ev = session_projection.sanitize_scenario_step(
            {"index": 2, "status": "failed", "can_evidence": bad_ev}, None, 100,
        )
        assert "can_evidence" not in omitted_ev
        preserved_ev = session_projection.sanitize_scenario_step(
            {"index": 2, "status": "failed", "can_evidence": bad_ev}, rich_step, 100,
        )
        assert preserved_ev["can_evidence"] == rich_step["can_evidence"]

    # 7. Explicit null on partial update preserves prior valid failure/can_evidence on failed steps
    #    (matching TS mergeStep parity), while non-failed transition still clears failure.
    partial_null_failed = session_projection.sanitize_scenario_step(
        {"index": 3, "status": "failed", "failure": None, "can_evidence": None}, rich_step, 100,
    )
    assert partial_null_failed["failure"] == rich_step["failure"]
    assert partial_null_failed["can_evidence"] == rich_step["can_evidence"]

    partial_null_passed = session_projection.sanitize_scenario_step(
        {"index": 3, "status": "passed", "failure": None, "can_evidence": None}, rich_step, 100,
    )
    assert "failure" not in partial_null_passed
    assert partial_null_passed["can_evidence"] == rich_step["can_evidence"]


def test_session_logs_store_eviction_shared_bucket_and_replay_dedup() -> None:
    limits = session_projection.Limits(log_lines_per_source=2, log_sources=1, log_bytes=10_000)
    store = session_logs._LogStore(limits)
    store.keep_log({"event": "log", "source": "A", "text": "1"}, 20, 1, record_ring=True)
    store.keep_log({"event": "log", "source": "B", "text": "2"}, 20, 2, record_ring=True)
    assert store.log_key("A") == "A" and store.log_key("B") == session_logs.SHARED_LOG
    store.keep_marker({"event": "log_dropped", "sources": {"A": 3, "B": 4}}, 30, 3, record_ring=True)
    dropped, events = store.replay("run-1", 0)
    assert dropped is None
    assert [e["stream_seq"] for e in events] == [1, 2, 3]  # marker shared across A and * emitted once

    st = session_logs._Staging()
    store.keep_log({"event": "log", "source": "A", "text": "3"}, 20, 4, record_ring=False)
    store.keep_log({"event": "log", "source": "A", "text": "4"}, 20, 5, record_ring=False)
    store.snapshot_and_clear_for_staging(st)
    assert store.total_bytes == 0 and st.prestart_counts
    notices = store.apply_prestart_dropped(st, run_id="run-1", prestart_seq=10)
    assert len(notices) == 1 and notices[0]["type"] == "dropped"
    store.clamp_prestart_seq(8)
    assert all(log.prestart_seq <= 8 for log in store.logs.values())


def test_variables_ops_value_validation_and_operation_lifecycle() -> None:
    enum_entry = {"name": "mode", "type": "enum", "enum": [{"name": "OFF", "value": 0}, {"name": "ON", "value": 1}]}
    assert variables_ops.check_value("Ecu", enum_entry, "ON", {}) == "ON"
    assert variables_ops.check_value("Ecu", enum_entry, 0, {}) == 0
    with pytest.raises(variables_state.Rejected) as bad_item:
        variables_ops.check_value("Ecu", enum_entry, "BOGUS", {})
    assert (bad_item.value.status, bad_item.value.code) == (400, "invalid-field")
    with pytest.raises(variables_state.Rejected):
        variables_ops.check_value("Ecu", enum_entry, True, {})

    int_entry = {"name": "rpm", "type": "integer", "min": 0, "max": 8000}
    assert variables_ops.check_value("Ecu", int_entry, 1500.0, {}) == 1500
    with pytest.raises(variables_state.Rejected):
        variables_ops.check_value("Ecu", int_entry, math.nan, {})
    with pytest.raises(variables_state.Rejected):
        variables_ops.check_value("Ecu", int_entry, 9000, {})

    real_entry = {"name": "free", "type": "real", "min": None, "max": None}
    assert variables_ops.check_value("Ecu", real_entry, 10 ** 308, {}) == 1e308
    assert variables_ops.check_value("Ecu", real_entry, -(10 ** 308), {}) == -1e308
    with pytest.raises(variables_state.Rejected) as real_ovf:
        variables_ops.check_value("Ecu", real_entry, 10 ** 309, {})
    assert (real_ovf.value.status, real_ovf.value.code) == (400, "invalid-field")
    assert variables_state.finite_or_none(10 ** 400) is None
    assert variables_state.normalize_variable(
        {"name": "mode", "type": "enum", "role": "input", "enum": [("x" * 256, 0)]}, variables_state.Limits(),
    ) is not None
    assert variables_state.normalize_variable(
        {"name": "mode", "type": "enum", "role": "input", "enum": [("x" * 257, 0)]}, variables_state.Limits(),
    ) is None

    op1 = OperationInfo(
        seq=1,
        targets=[TargetInfo(peer="A", status="queued"), TargetInfo(peer="B", status="sent")],
        done=False,
    )
    merged = variables_ops.merge_operation(None, op1, lambda s: s)
    assert merged["state"] == "sent" and not merged["done"]
    # Regression from queued -> sent must be ignored while B advances to applied.
    op2 = OperationInfo(
        seq=1,
        targets=[TargetInfo(peer="A", status="sent"), TargetInfo(peer="B", status="applied", applied_at_ns=5_000_000)],
        done=False,
    )
    merged2 = variables_ops.merge_operation(merged, op2, lambda s: s)
    assert merged2["peers"]["A"]["state"] == "queued" and merged2["peers"]["B"]["applied_at_ms"] == 5

    closed = variables_ops.close_open_operation(merged2)
    assert closed["done"] is True and closed["state"] == "mixed" and closed["peers"]["A"]["state"] == "unknown"

    ops: dict[int, dict] = {}
    forgotten_open: set[int] = set()
    fmax = -1
    fmax = variables_ops.record_operation(
        ops, {"seq": 1, "state": "sent", "done": False, "peers": {}},
        max_operations=1, forgotten_open=forgotten_open, forgotten_max=fmax,
    )
    fmax = variables_ops.record_operation(
        ops, {"seq": 2, "state": "sent", "done": False, "peers": {}},
        max_operations=1, forgotten_open=forgotten_open, forgotten_max=fmax,
    )
    assert fmax == 1 and forgotten_open == {1}
    assert not variables_ops.operation_confirmed(ops, 1, forgotten_max=fmax, forgotten_open=forgotten_open)


def test_variables_state_snapshot_merge_and_watch_values() -> None:
    s1 = SnapshotInfo(
        time=TimeInfo(now_ns=20_000_000, running=False, paused=True, ended=False), consistent=True, samples={"A": None},
    )
    s2 = SnapshotInfo(
        time=TimeInfo(now_ns=10_000_000, running=False, paused=True, ended=False), consistent=True, samples={"B": None},
    )
    earliest, samples, standing = variables_state.merge_snapshot_reads([s1, s2])
    assert earliest.now_ns == 10_000_000 and set(samples) == {"A", "B"} and standing is False

    class _FakeSample:
        incarnation = "i1"
        sequence = 1
        time_ns = 30_000_000
        count = 1

        def decode(self, types: list[str]) -> list[object]:
            return [1200]

    peer = variables_state._Peer("A")
    peer.incarnation = "i1"
    peer.connected = True
    peer.types = ["integer"]
    peer.slots = [{"name": "rpm"}]
    peer.index = {"rpm": {"name": "rpm"}}
    peer.sample = _FakeSample()  # type: ignore[assignment]
    peer.read = variables_state._Read(now_ns=30_000_000, standing=True, epoch=4, at=1.0)
    watch = variables_state.Watch(id=7, wanted=[("A", "rpm")], period_s=0.1, now=0.0, render=lambda _: None)
    msg = variables_state.build_values_message(
        watch, run_id="r-1", schema_version=1, state_version=2,
        state=variables_state.READY, epoch=4, time=None, peers={"A": peer},
    )
    assert msg == {
        "type": "values", "watch_id": 7, "run_id": "r-1",
        "sim_ms": 30, "sim_ns": 30_000_000, "time_epoch": 0, "paused": True,
        "peers": {
            "A": {
                "sample_ms": 30, "sample_ns": 30_000_000, "sample_connection_id": 0,
                "sample_seq": 1, "values": {"rpm": 1200},
            }
        },
    }
