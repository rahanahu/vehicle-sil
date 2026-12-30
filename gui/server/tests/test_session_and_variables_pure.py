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
