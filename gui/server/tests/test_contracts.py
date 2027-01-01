"""Unit, schema-parity, live-producer, and cross-module parity tests for `vehicle_sil_gui.contracts`."""

from __future__ import annotations

import json
import math
import re
from pathlib import Path

import jsonschema
import pytest
from pydantic import ValidationError
from vehicle_sil_control import protocol

from vehicle_sil_gui import config_save, config_service, contracts as C, control, runtime, variables
from vehicle_sil_gui.launcher import InvalidRequest
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.server import route_specs
from vehicle_sil_gui.session import Limits as SessionLimits, Session
from vehicle_sil_gui.source import ListSample, OperationInfo, PeerInfo, TargetInfo
from vehicle_sil_gui.variables import Limits as VariableLimits, Rejected, Variables, Watch, check_watch

REPOSITORY = Path(__file__).resolve().parents[3]


# ------------------------------------------------------------ Strict coercion & numeric bounds


def test_huge_int_and_non_finite_speed_raise_validation_error_not_overflow() -> None:
    """`10**400`, `NaN`, `Inf`, `bool`, and out-of-range speeds produce ValidationError (never OverflowError)."""
    for bad in (10**400, -(10**400), math.nan, math.inf, -math.inf, 0, -1, 1e-7, 1_000_000.1, True, False, "fast", None):
        with pytest.raises(ValidationError):
            C.TIME_COMMAND_REQUEST_ADAPTER.validate_python(
                {"command": "speed", "value": bad, "run_id": "abc-1", "instance": "abc"}
            )
        with pytest.raises(ValidationError):
            C.RunRequest.model_validate({"file": "simulation.yaml", "speed": bad})

    for good in ("max", 1, 1_000_000, 0.000001, 1.5, 1_000_000.0):
        cmd, run_id, inst = C.parse_time_command_request(
            {"command": "speed", "value": good, "run_id": "abc-1", "instance": "abc"}
        )
        assert cmd["command"] == "speed" and run_id == "abc-1" and inst == "abc"
        req = C.RunRequest.model_validate({"file": "simulation.yaml", "speed": good})
        assert req.speed == good


def test_bool_and_float_are_rejected_for_strict_int_fields() -> None:
    for payload in (
        {"command": "step", "ms": True},
        {"command": "step", "ms": False},
        {"command": "step", "ms": 1.5},
        {"command": "step", "ms": "10"},
        {"command": "run_until", "at_ms": True},
        {"command": "pause", "id": True},
        {"command": "pause", "id": "7"},
    ):
        with pytest.raises(ValidationError):
            C.TIME_COMMAND_REQUEST_ADAPTER.validate_python(payload)

    for payload in (
        {"file": "a.yaml", "vehicle_sil_run_request": True},
        {"file": "a.yaml", "stop_at_ms": True},
        {"file": "a.yaml", "late_tolerance_ms": False},
        {"file": "a.yaml", "strict": 1},
        {"file": "a.yaml", "start_paused": 1},
    ):
        with pytest.raises(ValidationError):
            C.RunRequest.model_validate(payload)


def test_parse_strict_json_rejects_non_finite_and_deep_nesting(monkeypatch: pytest.MonkeyPatch) -> None:
    for raw in ("NaN", "Infinity", "-Infinity", '{"x": 1e999}'):
        with pytest.raises(ValueError):
            C.parse_strict_json(raw)
    assert C.parse_strict_json('{"a": 1, "b": 2.5}') == {"a": 1, "b": 2.5}

    def raise_recursion(*_args: object, **_kwargs: object) -> object:
        raise RecursionError("too deep")

    monkeypatch.setattr(json, "loads", raise_recursion)
    with pytest.raises(ValueError, match="too deep"):
        C.parse_strict_json("{}")
    with pytest.raises(ValueError, match="not JSON"):
        C.parse_json_object("{}")


# ------------------------------------------------------------ OmitOnly runtime & JSON Schema parity


def _collect_null_schemas(node: object, path: str = "") -> list[str]:
    found: list[str] = []
    if isinstance(node, dict):
        if node == {"type": "null"} or node.get("type") == "null":
            found.append(path)
        if "default" in node and node["default"] is None:
            found.append(f"{path}.default=null")
        for k, v in node.items():
            found.extend(_collect_null_schemas(v, f"{path}.{k}" if path else k))
    elif isinstance(node, list):
        for i, item in enumerate(node):
            found.extend(_collect_null_schemas(item, f"{path}[{i}]"))
    return found


def test_omit_only_fields_reject_null_at_runtime_and_emit_no_null_in_json_schema() -> None:
    for model, bad in (
        (C.RunRequest, {"file": "a.yaml", "variant": None}),
        (C.RunRequest, {"file": "a.yaml", "speed": None}),
        (C.RunRequest, {"file": "a.yaml", "disable": None}),
        (C.RunRequest, {"file": "a.yaml", "$schema": None}),
        (C.RunRequest, {"file": "a.yaml", "stop_at_ms": None}),
        (C.RunRequest, {"file": "a.yaml", "scenario": None}),
        (C.RunRequest, {"file": "a.yaml", "after_scenario": None}),
        (C.RunRequest, {"file": "a.yaml", "if_current": None}),
        (C.StopSessionRequest, {"run_id": "r1", "instance": "i1", "force": None}),
        (C.WriteRequest, {"run_id": "r1", "instance": None, "writes": {"E": {"x": 1}}}),
        (C.WriteRequest, {"run_id": "r1", "instance": "i1", "writes": {"E": {"x": 1}}, "late": None}),
        (C.WatchPayload, {"id": 1, "variables": "all", "period_ms": None}),
        (C.CliReadyMessage, {"vehicle_sil_gui": 6, "url": "http://127.0.0.1:8765/", "port": 8765, "pid": 1, "instance": "abc"}),
        (C.CliReadyMessage, {"vehicle_sil_gui": 7, "url": "http://127.0.0.1:8765/", "port": 8765, "pid": 1, "instance": "abc", "dev_url": None}),
        (C.CliReadyMessage, {"vehicle_sil_gui": 7, "url": "http://127.0.0.1:8765/", "port": 8765, "pid": 1, "instance": "abc", "auth": None}),
        (C.CanExportCreateRequest, {"format": None}),
        (C.CanExportCreateRequest, {"networks": None}),
        (C.CanExportCreateRequest, {"from_ms": None}),
        (C.CanExportCreateRequest, {"on_unsupported": None}),
        (C.ScenarioSaveRequest, {"file": "scenarios/a.yaml", "text": "x", "overwrite": None}),
        (C.CanCodecDecodeBatchRequest, {"items": [], "max_signals": None}),
    ):
        with pytest.raises(ValidationError):
            model.model_validate(bad)

    for model in (C.CheckFileRequest, C.StopSessionRequest, C.PrepareRequest, C.DescribeRequest, C.CliReadyMessage, C.CanExportCreateRequest):
        schema = model.model_json_schema(schema_generator=C.ContractJsonSchemaGenerator)
        jsonschema.Draft202012Validator.check_schema(schema)
        assert _collect_null_schemas(schema) == [], (model.__name__, schema)

    run_schema = C.RunRequest.model_json_schema(schema_generator=C.ContractJsonSchemaGenerator)
    jsonschema.Draft202012Validator.check_schema(run_schema)
    assert _collect_null_schemas(run_schema) == [
        "$defs.RunStartCondition.properties.run_id.anyOf[1]",
    ], run_schema
    assert "type" not in run_schema["properties"]["if_current"]

    err_schema = C.ErrorResponse.model_json_schema(schema_generator=C.ContractJsonSchemaGenerator)
    jsonschema.Draft202012Validator.check_schema(err_schema)
    assert "detail" in err_schema["$defs"]["ErrorBody"]["required"]

    save_schema = C.ConfigSaveRequest.model_json_schema(schema_generator=C.ContractJsonSchemaGenerator)
    jsonschema.Draft202012Validator.check_schema(save_schema)
    stamp_branches = save_schema["properties"]["stamp"]["anyOf"]
    assert any(b.get("pattern") == C.STAMP_PATTERN for b in stamp_branches)


# ------------------------------------------------------------ TimeCommand & WS schema drift checks


def test_time_command_and_ack_json_schemas_enforce_exact_contracts() -> None:
    req_schema = C.TIME_COMMAND_REQUEST_ADAPTER.json_schema(schema_generator=C.ContractJsonSchemaGenerator)
    ack_schema = C.TimeCommandAck.model_json_schema(schema_generator=C.ContractJsonSchemaGenerator)
    jsonschema.Draft202012Validator.check_schema(req_schema)
    jsonschema.Draft202012Validator.check_schema(ack_schema)
    assert _collect_null_schemas(req_schema) == []

    req_v = jsonschema.Draft202012Validator(req_schema)
    ack_v = jsonschema.Draft202012Validator(ack_schema)

    for good in (
        {"command": "pause", "run_id": "abc-1", "instance": "abc"},
        {"command": "resume", "id": 0, "run_id": "abc-1", "instance": "abc"},
        {"command": "step", "ms": 1, "id": 1 << 53, "run_id": "abc-1", "instance": "abc"},
        {"command": "step", "ms": 10, "if_time_epoch": 0, "wait": True, "wait_timeout_ms": 5000, "run_id": "abc-1", "instance": "abc"},
        {"command": "run_until", "at_ms": 0, "if_time_epoch": 42, "wait": True, "run_id": "abc-1", "instance": "abc"},
        {"command": "run_until", "at_ms": 0, "run_id": "abc-1", "instance": "abc"},
        {"command": "run_until", "at_ms": 10**12, "run_id": "abc-1", "instance": "abc"},
        {"command": "speed", "value": "max", "run_id": "abc-1", "instance": "abc"},
        {"command": "speed", "value": 0.000001, "run_id": "abc-1", "instance": "abc"},
        {"command": "speed", "value": 1000000, "id": 7, "run_id": "abc-1", "instance": "abc"},
    ):
        req_v.validate(good)

    for bad in (
        {"command": "pause"},
        {"command": "pause", "run_id": "1"},
        {"command": "pause", "instance": "0123456789abcdef"},
        {"command": "pause", "run_id": "", "instance": "0123456789abcdef"},
        {"command": "pause", "run_id": "1", "instance": ""},
        {"command": "pause", "run_id": None, "instance": "0123456789abcdef"},
        {"command": "stop", "run_id": "abc-1", "instance": "abc"},
        {"command": "pause", "ms": 10, "run_id": "abc-1", "instance": "abc"},
        {"command": "pause", "extra": 1, "run_id": "abc-1", "instance": "abc"},
        {"command": "step", "ms": 0, "run_id": "abc-1", "instance": "abc"},
        {"command": "step", "ms": 10**12 + 1, "run_id": "abc-1", "instance": "abc"},
        {"command": "step", "ms": True, "run_id": "abc-1", "instance": "abc"},
        {"command": "step", "ms": 1.5, "run_id": "abc-1", "instance": "abc"},
        {"command": "run_until", "at_ms": -1, "run_id": "abc-1", "instance": "abc"},
        {"command": "run_until", "at_ms": 10**12 + 1, "run_id": "abc-1", "instance": "abc"},
        {"command": "speed", "value": 0, "run_id": "abc-1", "instance": "abc"},
        {"command": "speed", "value": 1e-7, "run_id": "abc-1", "instance": "abc"},
        {"command": "speed", "value": 1_000_000.1, "run_id": "abc-1", "instance": "abc"},
        {"command": "speed", "value": "fast", "run_id": "abc-1", "instance": "abc"},
        {"command": "speed", "value": True, "run_id": "abc-1", "instance": "abc"},
        {"command": "pause", "id": -1, "run_id": "abc-1", "instance": "abc"},
        {"command": "pause", "id": (1 << 53) + 1, "run_id": "abc-1", "instance": "abc"},
        {"command": "pause", "id": True, "run_id": "abc-1", "instance": "abc"},
        {"command": "pause", "id": "7", "run_id": "abc-1", "instance": "abc"},
        {"command": "step", "ms": 10, "if_time_epoch": None, "run_id": "abc-1", "instance": "abc"},
        {"command": "step", "ms": 10, "if_time_epoch": -1, "run_id": "abc-1", "instance": "abc"},
        {"command": "step", "ms": 10, "if_time_epoch": True, "run_id": "abc-1", "instance": "abc"},
        {"command": "pause", "if_time_epoch": 0, "run_id": "abc-1", "instance": "abc"},
        {"command": "pause", "wait": None, "run_id": "abc-1", "instance": "abc"},
        {"command": "pause", "wait": 1, "run_id": "abc-1", "instance": "abc"},
        {"command": "pause", "wait": True, "wait_timeout_ms": None, "run_id": "abc-1", "instance": "abc"},
        {"command": "pause", "wait": True, "wait_timeout_ms": 0, "run_id": "abc-1", "instance": "abc"},
        {"command": "pause", "wait": True, "wait_timeout_ms": 60_001, "run_id": "abc-1", "instance": "abc"},
    ):
        with pytest.raises(jsonschema.ValidationError):
            req_v.validate(bad)

    with pytest.raises(ValidationError):
        C.TIME_COMMAND_REQUEST_ADAPTER.validate_python(
            {"command": "pause", "wait_timeout_ms": 1000, "run_id": "abc-1", "instance": "abc"}
        )

    ack_v.validate({"run_id": "abc-1", "command": {"command": "step", "ms": 25, "id": 3}})
    ack_v.validate({
        "run_id": "abc-1",
        "command": {"command": "step", "ms": 25, "if_time_epoch": 0},
        "decision": {
            "accepted": True,
            "command": "step",
            "id": 1_000_000_001,
            "seq": 9,
            "reason": None,
            "message": None,
            "ms": 25,
            "at_ms": 25,
            "time_epoch": 1,
        },
    })
    with pytest.raises(jsonschema.ValidationError):
        ack_v.validate({"run_id": "abc-1", "command": {"command": "step", "ms": 25, "run_id": "abc-1", "instance": "abc"}})
    with pytest.raises(jsonschema.ValidationError):
        ack_v.validate({"run_id": "abc-1", "command": {"command": "step", "ms": 25}, "decision": None})


def test_ws_command_event_enforces_all_six_conditional_rules() -> None:
    ws_schema = C.WsCommandEventMessage.model_json_schema(schema_generator=C.ContractJsonSchemaGenerator)
    jsonschema.Draft202012Validator.check_schema(ws_schema)
    ws_v = jsonschema.Draft202012Validator(ws_schema)

    base_ev = {
        "event": "command", "seq": 5, "t_ms": 100, "run": "abc-1",
        "command": "step", "source": "stdin", "accepted": True,
        "message": None, "reason": None, "id": 7,
    }
    for good in (
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "ms": 30, "at_ms": 30}},
        {"type": "event", "stream_seq": 11, "run_id": "abc-1",
         "event": {**base_ev, "command": "pause", "at_ms": 30}},
        {"type": "event", "stream_seq": 12, "run_id": "abc-1",
         "event": {**base_ev, "accepted": False, "reason": "not-paused", "message": "step works while paused"}},
        {"type": "event", "stream_seq": 13, "run_id": "abc-1",
         "event": {"event": "command", "seq": 7, "t_ms": 120, "command": None, "source": "stdin",
                   "accepted": False, "message": "wrong run", "reason": "run-changed",
                   "asked_run": "abc-0", "id": None}},
    ):
        C.WsCommandEventMessage.model_validate(good)
        ws_v.validate(good)

    for bad in (
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "reason": "not-paused"}},
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "asked_run": "abc-1"}},
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "command": None}},
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "command": "pause", "ms": 10}},
        {"type": "event", "stream_seq": 10, "run_id": "abc-1",
         "event": {**base_ev, "accepted": False, "reason": "not-paused", "ms": 10}},
        {"type": "event", "stream_seq": 10, "run_id": "abc-1",
         "event": {**base_ev, "accepted": False, "reason": "not-paused", "at_ms": 10}},
        {"type": "event", "stream_seq": 10, "run_id": "abc-1",
         "event": {k: v for k, v in base_ev.items() if k != "id"}},
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "source": "http"}},
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "id": -1}},
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "id": True}},
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "extra": 1, "event": base_ev},
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "extra": 1}},
    ):
        with pytest.raises(ValidationError):
            C.WsCommandEventMessage.model_validate(bad)
        with pytest.raises(jsonschema.ValidationError):
            ws_v.validate(bad)


def test_ws_server_event_adapter_rejects_malformed_known_events_and_allows_unknown() -> None:
    """Known Events v4 kinds cannot bypass validation through UnknownLauncherEvent; unknown kinds pass."""
    ws_schema = C.WS_SERVER_MESSAGE_ADAPTER.json_schema(schema_generator=C.ContractJsonSchemaGenerator)
    jsonschema.Draft202012Validator.check_schema(ws_schema)
    ws_v = jsonschema.Draft202012Validator(ws_schema)

    mystery = {"type": "event", "stream_seq": 4, "run_id": "r1", "event": {"event": "mystery", "seq": 1, "extra": 1}}
    C.WS_SERVER_MESSAGE_ADAPTER.validate_python(mystery)
    ws_v.validate(mystery)

    for bad in (
        {"type": "event", "stream_seq": 1, "run_id": "r1", "event": {"event": "time", "seq": 1, "sim_ms": "NOT_AN_INT"}},
        {"type": "event", "stream_seq": 2, "run_id": "r1", "event": {"event": "log", "seq": 2, "source": 123, "line": None}},
        {"type": "event", "stream_seq": 3, "run_id": "r1", "event": {"event": "command", "seq": 3, "accepted": "nope"}},
        {"type": "event", "stream_seq": 4, "run_id": "r1", "event": {"event": "phase", "phase": "running"}},
        {"type": "event", "stream_seq": 5, "run_id": "r1", "event": {"event": "phase", "seq": "bad", "phase": "running"}},
        {"type": "event", "stream_seq": 6, "run_id": "r1", "event": {"event": "phase", "seq": 1, "t_ms": "bad", "phase": "running"}},
        {"type": "event", "stream_seq": 7, "run_id": "r1", "event": {"event": "mystery", "extra": 1}},
        {
            "type": "event", "stream_seq": 10, "run_id": "abc-1",
            "event": {
                "event": "command", "seq": 5, "t_ms": 100, "run": "abc-1",
                "command": "pause", "source": "stdin", "accepted": True,
                "message": None, "reason": "not-paused", "ms": 10, "id": 7,
            },
        },
    ):
        with pytest.raises(ValidationError):
            C.WS_SERVER_MESSAGE_ADAPTER.validate_python(bad)
        with pytest.raises(jsonschema.ValidationError):
            ws_v.validate(bad)


# ------------------------------------------------------------ Live producer-to-contract validation


def test_live_producer_edge_cases_match_contract_models() -> None:
    """Covers real server outputs absent from static examples (failed_write int, non-finite real None,
    dropped-check stop_at_ms=None, and control_link preceding participant)."""
    # 1. OperationPeerResult.failed_write is a 0-based NonNegInt (not str)
    v = Variables("r1", lambda _: None)
    op_entry = v._operation(OperationInfo(
        seq=3,
        done=True,
        targets=[TargetInfo(peer="Engine", status="rejected", applied_at_ns=None, late=False,
                            reason="out of range", applied_writes=0, failed_write=0)],
    ))
    v._keep_operation(op_entry)
    C.WsOperationMessage.model_validate({"type": "operation", "stream_seq": 12, "run_id": "r1", **op_entry})
    C.VariablesSummary.model_validate(v.summary())
    with pytest.raises(ValidationError):
        C.OperationPeerResult.model_validate({**op_entry["peers"]["Engine"], "failed_write": "bad"})

    # 2. PeerValuesSnapshot.values carries None for non-finite real ECU values, and VariableSpec requires strict builtin
    v.on_peers([PeerInfo("Engine", "inc1", True, [
        {"name": "ecu.connected", "type": "bool", "role": "input", "unit": "", "min": None, "max": None,
         "step": None, "description": "", "enum": None, "builtin": True, "availability": None},
        {"name": "temp", "type": "real", "role": "output", "unit": "C", "min": None, "max": None,
         "step": None, "description": "", "enum": None, "builtin": False, "availability": None},
    ])], [])
    v.on_synced()
    summary = C.VariablesSummary.model_validate(v.summary())
    assert [(var.name, var.builtin) for var in summary.peers[0].variables] == [
        ("ecu.connected", True),
        ("temp", False),
    ]
    v.on_samples({"Engine": ListSample("inc1", 10_000_000, 1, [True, None])})
    values_msg = v.values_message(Watch(1, None, 0.02, 0.0, lambda _: None))
    assert values_msg["peers"]["Engine"]["values"]["temp"] is None
    C.WsValuesMessage.model_validate(values_msg)
    base_var = v.summary()["peers"][0]["variables"][0]
    ws_schema = C.WS_SERVER_MESSAGE_ADAPTER.json_schema(schema_generator=C.ContractJsonSchemaGenerator)
    ws_v = jsonschema.Draft202012Validator(ws_schema)
    for bad_var in (
        {k: val for k, val in base_var.items() if k != "builtin"},
        {**base_var, "builtin": None},
        {**base_var, "builtin": 1},
        {**base_var, "builtin": "true"},
    ):
        with pytest.raises(ValidationError):
            C.VariableSpec.model_validate(bad_var)
        bad_msg = {
            "type": "variables",
            "stream_seq": 1,
            "run_id": "r1",
            "variables": {
                **v.summary(),
                "peers": [{"name": "Engine", "connected": True, "variables": [bad_var]}],
            },
        }
        with pytest.raises(jsonschema.ValidationError):
            ws_v.validate(bad_msg)

    # 3. Session.summary() with dropped-check stop_at_ms=None AND control_link preceding participant (no state)
    sess = Session("r1", "simulation.yaml", [], None, False, limits=SessionLimits(object_bytes=120))
    sess.feed_event({"event": "check", "seq": 1, "check": {"stop_at_ms": None, "pad": "x" * 200}}, 260)
    sess.feed_event({"event": "control_link", "seq": 2, "name": "Engine", "state": "connected", "variables": 2}, 90)
    ws_summary = sess.summary(variables=False)
    assert ws_summary["stop_at_ms"] is None
    assert "state" not in ws_summary["participants"][0]
    C.SessionWsSummary.model_validate(ws_summary)
    C.SessionSummary.model_validate(sess.summary(variables=True))

    # 4. Sub-millisecond float scenario timings (start_ms, at_ms, end_ms, over_at_ms) match C++ w.real(...)
    sc_sess = Session("r2", "simulation.yaml", [], None, False, scenario="scenarios/throttle.yaml")
    sc_sess.feed_event({
        "event": "scenario_step", "seq": 1, "t_ms": 10, "index": 1, "status": "passed",
        "start_ms": 0.5, "at_ms": 10.25, "end_ms": 12.5,
    }, 120)
    sc_sess.feed_event({
        "event": "result", "seq": 2, "t_ms": 20,
        "result": {
            "result": "passed", "ok": True,
            "scenario": {
                "file": "scenarios/throttle.yaml", "name": "sub-ms", "status": "passed",
                "over_at_ms": 12.5,
                "steps": [{"index": 1, "status": "passed", "start_ms": 0.5, "at_ms": 10.25, "end_ms": 12.5}],
            },
        },
    }, 240)
    C.SessionSummary.model_validate(sc_sess.summary(variables=True))
    C.WS_SERVER_MESSAGE_ADAPTER.validate_python(sc_sess.message())


# ------------------------------------------------------------ Input compatibility


def test_input_compatibility_preserved() -> None:
    # POST /api/write accepts explicit at_ms: null (equivalent to omitting at_ms)
    v = Variables("r1", lambda _: None)
    v.on_peers([PeerInfo("Engine", "inc1", True, [
        {"name": "throttle", "type": "real", "role": "input", "unit": "%", "min": 0.0, "max": 100.0,
         "step": None, "description": "", "enum": None, "availability": None},
    ], connection_id=1)], [])
    v.on_synced()
    v.source = object()  # type: ignore[assignment]
    writes, targets, at_ns, late = v.check_write({
        "run_id": "r1",
        "writes": {"Engine": {"throttle": 50}},
        "targets": {"Engine": {"incarnation": "inc1", "connection_id": 1}},
        "at_ms": None,
    })
    assert writes == [("Engine", "throttle", 50.0)] and targets == {"Engine": ("inc1", 1)} and at_ns is None and late == "reject"

    # WS watch ignores unknown extra top-level and variable-item keys (matching auth/unwatch)
    limits = VariableLimits()
    watch_id, wanted, period_s = check_watch(
        {
            "type": "watch",
            "id": 7,
            "variables": [{"peer": "Engine", "name": "rpm", "extra_item": 1}],
            "period_ms": 100,
            "extra_top": True,
        },
        limits,
    )
    assert (watch_id, wanted, period_s) == (7, [("Engine", "rpm")], 0.1)

    # WS auth accepts nullable optional fields and ignores unknown keys (matching server.py)
    auth = C.WsAuthMessage.model_validate(
        {"type": "auth", "token": "tok", "instance": None, "run_id": None, "after_stream_seq": None, "extra": 1}
    )
    assert auth.token == "tok" and auth.run_id is None

    # Non-string scenario defers to resolve_scenario (invalid-path), while explicit null still fails invalid-field
    req, _ = C.validate_model_defer_file(C.RunRequest, {"file": "a.yaml", "scenario": 123})
    assert req.file == "a.yaml"
    with pytest.raises(ValidationError):
        C.validate_model_defer_file(C.RunRequest, {"file": "a.yaml", "scenario": None})


def test_write_response_operation_record_contract_and_openapi_schema() -> None:
    """WriteResponse accepts omitted or valid OperationRecord, rejects explicit null (OmitOnly),
    and publishes a non-nullable optional OperationRecord property in OpenAPI."""
    # Minimal and all_queued-only forms remain valid (e.g., evicted operation history).
    w_min = C.WriteResponse.model_validate({"run_id": "1", "operation": 1})
    assert w_min.all_queued is None and w_min.operation_record is None
    w_evicted = C.WriteResponse.model_validate({"run_id": "1", "operation": 2, "all_queued": False})
    assert w_evicted.operation_record is None

    # Partial receipt with per-peer rejection diagnostics validates cleanly.
    partial_rec = {
        "seq": 3,
        "state": "queued",
        "done": False,
        "peers": {
            "Engine": {
                "state": "queued",
                "applied_at_ms": None,
                "late": False,
                "reason": None,
                "applied_writes": None,
                "failed_write": None,
            },
            "Receiver": {
                "state": "rejected",
                "applied_at_ms": None,
                "late": False,
                "reason": "queue full",
                "applied_writes": 0,
                "failed_write": 0,
            },
        },
    }
    w_partial = C.WriteResponse.model_validate(
        {"run_id": "1", "operation": 3, "all_queued": False, "operation_record": partial_rec}
    )
    assert w_partial.operation_record is not None
    assert w_partial.operation_record.peers["Receiver"].reason == "queue full"
    assert w_partial.operation_record.peers["Receiver"].applied_writes == 0
    assert w_partial.operation_record.peers["Receiver"].failed_write == 0

    # OmitOnly rejects explicit null for operation_record and rejects malformed records.
    with pytest.raises(ValidationError):
        C.WriteResponse.model_validate({"run_id": "1", "operation": 3, "all_queued": False, "operation_record": None})
    with pytest.raises(ValidationError):
        C.WriteResponse.model_validate({"run_id": "1", "operation": 3, "operation_record": {"seq": 3}})

    # OpenAPI schema exposes optional non-nullable operation_record referencing OperationRecord.
    from vehicle_sil_gui.openapi import build_openapi_document
    doc = build_openapi_document()
    write_schema = doc["components"]["schemas"]["WriteResponse"]
    assert "operation_record" in write_schema["properties"]
    assert "operation_record" not in write_schema.get("required", [])
    op_prop = write_schema["properties"]["operation_record"]
    assert op_prop == {"$ref": "#/components/schemas/OperationRecord"}


def test_connection_target_in_use_by_integer_pids_and_openapi_schema() -> None:
    """ConnectionTarget.in_use_by accepts integer PID lists matching bridge responses and rejects strings/bools."""
    target = C.ConnectionTarget.model_validate({
        "value": "eth0",
        "label": "eth0",
        "detail": "up, connected; in use by a vehicle-sil bridge (process 4321)",
        "usable": True,
        "reason": None,
        "in_use": True,
        "in_use_by": [4321, 9001],
        "in_use_count": 2,
    })
    assert target.in_use_by == [4321, 9001]
    assert C.ConnectionTarget.model_validate({"value": "eth0", "usable": True, "in_use_by": []}).in_use_by == []
    assert C.ConnectionTarget.model_validate({"value": "eth0", "usable": True, "in_use_by": None}).in_use_by is None
    assert C.ConnectionTarget.model_validate({"value": "eth0", "usable": True}).in_use_by is None

    for bad_in_use_by in (["4321"], [True], [False], [4321.5], 4321, "4321"):
        with pytest.raises(ValidationError):
            C.ConnectionTarget.model_validate({"value": "eth0", "usable": True, "in_use_by": bad_in_use_by})

    from vehicle_sil_gui.openapi import build_openapi_document
    doc = build_openapi_document()
    prop = doc["components"]["schemas"]["ConnectionTarget"]["properties"]["in_use_by"]
    array_branches = [b for b in prop.get("anyOf", [prop]) if b.get("type") == "array"]
    assert len(array_branches) == 1, prop
    assert array_branches[0]["items"] == {"type": "integer"}, prop


# ------------------------------------------------------------ In-memory contract round-trip & ErrorCode catalog


def test_in_memory_protocol_fixtures_round_trip_typed_models() -> None:
    specs = route_specs()
    assert len(specs) == 46
    http_resp_models = {
        (spec.method, spec.path): spec.response_model
        for spec in specs
        if spec.response_model is not None
    }
    http_req_models = {
        (spec.method, spec.path): spec.request_model
        for spec in specs
        if spec.request_model is not None
    }

    ok_allow = {"ok": True, "reason": None, "message": None}
    allowed = {"start": ok_allow, "stop": ok_allow, "force": ok_allow, "save": {**ok_allow, "caution": None}}
    runtime_status = {"mode": "hot", "state": "ready", "config": "simulation.yaml", "reason": None, "message": None}
    variables_summary = {
        "state": "ready",
        "reason": None,
        "initial": {"state": "ready"},
        "peers": [{
            "name": "Engine",
            "connected": True,
            "step0_eligible": True,
            "variables": [{
                "name": "engine.demand", "type": "real", "role": "input", "writable": True, "builtin": False,
                "unit": "%", "min": 0.0, "max": 100.0, "step": None, "description": "", "enum": None,
                "availability": "active",
            }],
        }],
        "peers_omitted": 0,
        "variables_omitted": 0,
        "operations": [],
        "operations_from_seq": 0,
        "operations_open_omitted": 0,
    }
    check_payload = {
        "vehicle_sil_check": 2, "vehicle_sil": "0.1.0", "file": "simulation.yaml", "result": "passed",
        "strict": False, "errors": 0, "warnings": 0, "notes": 0, "stop_at_ms": None, "time_step_ms": 5,
        "participants": [], "networks": [], "findings": [], "scenario": None,
    }
    session_summary = {
        "id": "1", "run_t0_ms": 0, "file": "simulation.yaml", "speed": 1,
        "started_at": "2026-01-01T00:00:00.000Z", "ended_at": None, "state": "running",
        "launcher": {"pid": 10001, "running": True, "exit_code": None, "signal": None, "silent_s": None,
                     "mode": "cold", "process_alive": True},
        "stop": "none", "phase": "running", "last_seq": 2, "last_t_ms": 20,
        "time": {"event": "time", "seq": 2, "t_ms": 20, "sim_ms": 0, "actual_speed": None,
                 "late_steps": 0, "max_late_ms": 0, "slipped_ms": 0, "late_ms": 0},
        "check": check_payload, "registry": {"event": "registry", "seq": 1, "t_ms": 10, "uri": "silkit://127.0.0.1:8501"},
        "participants": [], "participants_omitted": 0, "findings": [], "findings_omitted": 0, "result": None, "log": {},
        "problems": [], "problems_omitted": 0, "variables": variables_summary, "scenario": None,
        "timeline_url": None, "intent": {},
        "can": {
            "state": "off", "reason": "not-requested", "networks": [],
            "total_frames": 0, "kept_frames": 0, "oldest_seq": None, "latest_seq": 0,
            "dropped": {"total": 0, "queue": 0, "stream": 0, "untimed": 0, "buffer": 0, "by_network": {}},
        },
        "last_command": None, "launcher_state": None, "allowed": allowed,
    }
    stamp = "a" * 64

    http_responses: dict[tuple[str, str], dict] = {
        ("GET", "/api/direct/candidates"): {"instance": "srv", "candidates": []},
        ("POST", "/api/direct/prepare"): {"version": "v", "peer": "Diag", "channels": []},
        ("POST", "/api/direct/start"): {"instance": "srv", "target": "D1"},
        ("GET", "/api/direct"): {"instance": "srv", "targets": []},
        ("POST", "/api/direct/stop-all"): {"instance": "srv", "results": []},
        ("GET", "/api/app"): {
            "vehicle_sil_gui": 7, "version": "0.1.0", "instance": "0123456789abcdef", "root": "/path/to/root",
            "initial_file": None,
            "launcher": {"path": "/path/to/vehicle_sil_launch", "usable": True, "problems": [],
                         "version": {"vehicle_sil_launch": 1, "vehicle_sil": "0.1.0",
                                     "formats": {"check": 2, "run": 3, "events": 4}, "features": ["events"]}},
            "limits": {
                "log_lines_per_source": 2000, "check_timeout_s": 120, "speed_min": 1e-6, "speed_max": 1000000.0, "speed_default": 1,
                "step_ms_max": 1000000000000, "watches": 16, "watch_variables": 2000, "watch_period_ms_min": 20,
                "watch_period_ms_max": 60000, "writes_per_request": 256, "write_at_ms_max": 1000000000000,
                "write_timeout_s": 5.0,
                "can": {
                    "max_frames": 4000, "max_frames_per_network": 4000, "max_bytes": 2097152,
                    "ws_batch_frames": 512, "ws_period_ms_min": 50, "ws_period_ms_default": 100,
                    "ws_period_ms_max": 5000,
                },
            },
        },
        ("GET", "/api/configs"): {
            "root": "/path/to/root",
            "files": [{"path": "simulation.yaml", "modified": "2026-01-01T00:00:00Z", "size": 320, "simulation": True}],
            "truncated": False,
        },
        ("GET", "/api/config"): {"file": "simulation.yaml", "text": "vehicle_sil_simulation: 3\n", "stamp": stamp},
        ("POST", "/api/config"): {"file": "simulation.yaml", "stamp": stamp},
        ("POST", "/api/check"): {"file": "simulation.yaml", "disable": [], "manual": [], "scenario": None, "exit_code": 0, "check": check_payload},
        ("POST", "/api/describe"): {"file": "simulation.yaml", "variant": None, "exit_code": 0, "check": check_payload},
        ("POST", "/api/connections"): {
            "file": "connect.yaml", "network": "ETH_EXT", "exit_code": 0,
            "connections": {
                "vehicle_sil_connections": 1, "vehicle_sil": "0.1.0", "file": "connect.yaml",
                "result": "listed",
                "networks": [{
                    "name": "ETH_EXT", "kind": "ethernet", "backend": "packet",
                    "list": {"targets": [{
                        "value": "fake1", "label": "fake1",
                        "detail": "up, connected; in use by a vehicle-sil bridge (process 4321)",
                        "usable": True, "reason": None,
                        "in_use": True, "in_use_by": [4321], "in_use_count": 1,
                    }]},
                }],
            },
        },
        ("POST", "/api/prepare"): {"instance": "0123456789abcdef"},
        ("POST", "/api/run"): {"instance": "0123456789abcdef", "run_id": "1"},
        ("POST", "/api/stop-session"): {"instance": "0123456789abcdef", "run_id": "1"},
        ("POST", "/api/time"): {"run_id": "1", "command": {"command": "step", "ms": 25, "id": 3}},
        ("POST", "/api/write"): {"run_id": "1", "operation": 1},
        ("GET", "/api/session"): {"instance": "0123456789abcdef", "session": session_summary, "allowed": allowed, "runtime": runtime_status},
        ("GET", "/api/runs/{run_id}/snapshot"): {
            "instance": "0123456789abcdef",
            "run_id": "1",
            "run_state": "paused",
            "sim_ms": 10,
            "sim_ns": 10_000_000,
            "time_epoch": 2,
            "holding": False,
            "reason": None,
            "peers": {
                "Engine": {
                    "status": "observed",
                    "connected": True,
                    "virtual_time": True,
                    "step_ns": 10_000_000,
                    "sample_period_ns": 10_000_000,
                    "sample_ms": 10,
                    "sample_ns": 10_000_000,
                    "sample_seq": 2,
                    "values": {"engine.demand": 50.0},
                    "availability": {"engine.demand": "active"},
                },
            },
        },
        ("POST", "/api/runs/{run_id}/step-and-read"): {
            "status": "ok",
            "instance": "0123456789abcdef",
            "run_id": "1",
            "time_epoch": 3,
            "all_writes_applied": True,
            "time": {
                "from_ms": 0,
                "to_ms": 10,
                "delta_ms": 10,
                "from_ns": 0,
                "to_ns": 10_000_000,
                "initial_hold": True,
            },
            "writes": {
                "Engine": {
                    "engine.demand": {
                        "status": "applied",
                        "peer": "Engine",
                        "name": "engine.demand",
                        "value": 50,
                        "seq": 1,
                        "applied_at_ms": 0,
                        "late": False,
                    },
                },
            },
            "readings": {
                "rpm": {
                    "status": "observed",
                    "peer": "Engine",
                    "name": "engine.speed",
                    "value": 1500.0,
                    "changed": True,
                    "availability": "active",
                    "sample_ms": 10,
                    "sample_ns": 10_000_000,
                    "sample_seq": 2,
                    "sample_updated": True,
                    "virtual_time": True,
                    "step_ns": 10_000_000,
                    "step_ms": 10,
                    "sample_period_ns": 10_000_000,
                    "sample_period_ms": 10,
                },
            },
            "staged_writes": None,
            "operation": {
                "seq": 1,
                "state": "applied",
                "done": True,
                "peers": {
                    "Engine": {
                        "state": "applied",
                        "applied_at_ms": 0,
                        "late": False,
                        "reason": None,
                        "applied_writes": 1,
                        "failed_write": None,
                    },
                },
            },
            "error": None,
        },
        ("GET", "/api/dashboard"): {"file": "simulation.yaml", "path": "simulation.dashboard.yaml", "found": False, "errors": [], "dashboard": None},
        ("GET", "/api/scenarios"): {"file": "simulation.yaml", "directory": "scenarios", "found": True, "scenarios": [], "truncated": False},
        ("POST", "/api/scenario"): {"file": "scenarios/saved.yaml", "stamp": stamp},
        ("GET", "/api/recording"): {"recording": None},
        ("GET", "/api/runs/{run_id}/can/summary"): {
            "format": 1,
            "retention": {
                "available": True,
                "recording": False,
                "closed": True,
                "clean_close": True,
                "max_bytes": 67108864,
                "retained_bytes": 1024,
                "chunk_count": 1,
                "total_frames": 10,
                "retained_frames": 10,
                "dropped_frames": 0,
                "untimed_dropped": 0,
                "oldest_seq": 1,
                "latest_seq": 10,
                "oldest_at_ns": 0,
                "latest_at_ns": 100_000_000,
                "oldest_ms": 0.0,
                "latest_ms": 100.0,
            },
            "networks": [
                {
                    "name": "CAN_A",
                    "total_frames": 10,
                    "dropped_frames": 0,
                    "untimed_dropped": 0,
                    "dropped_from_ns": None,
                    "dropped_before_ns": None,
                    "dropped_from_ms": None,
                    "dropped_before_ms": None,
                },
            ],
        },
        ("GET", "/api/runs/{run_id}/can/frames"): {
            "retention": {
                "available": True,
                "recording": False,
                "closed": True,
                "clean_close": True,
                "max_bytes": 67108864,
                "retained_bytes": 1024,
                "chunk_count": 1,
                "total_frames": 1,
                "retained_frames": 1,
                "dropped_frames": 0,
                "untimed_dropped": 0,
                "oldest_seq": 1,
                "latest_seq": 1,
                "oldest_at_ns": 10_000_000,
                "latest_at_ns": 10_000_000,
                "oldest_ms": 10.0,
                "latest_ms": 10.0,
            },
            "networks": ["CAN_A"],
            "items": [
                {
                    "seq": 1,
                    "at_ns": 10_000_000,
                    "at_ms": 10.0,
                    "network": "CAN_A",
                    "id": 0x123,
                    "id_hex": "0x123",
                    "extended": False,
                    "dlc": 2,
                    "data": "ABCD",
                    "rtr": False,
                    "fd": False,
                    "j1939": None,
                },
            ],
            "has_more": False,
            "scan_limited": False,
            "cursor_seq": None,
            "scanned_chunks": 1,
            "skipped_chunks": 0,
            "total_chunks_in_range": 1,
            "requested_evicted": False,
        },
        ("GET", "/api/runs/{run_id}/can/buckets"): {
            "retention": {
                "available": True,
                "recording": False,
                "closed": True,
                "clean_close": True,
                "max_bytes": 67108864,
                "retained_bytes": 1024,
                "chunk_count": 1,
                "total_frames": 10,
                "retained_frames": 10,
                "dropped_frames": 0,
                "untimed_dropped": 0,
                "oldest_seq": 1,
                "latest_seq": 10,
                "oldest_at_ns": 0,
                "latest_at_ns": 100_000_000,
                "oldest_ms": 0.0,
                "latest_ms": 100.0,
            },
            "from_ns": 0,
            "to_ns": 100_000_000,
            "from_ms": 0.0,
            "to_ms": 100.0,
            "buckets": [
                {"from_ns": 0, "to_ns": 50_000_000, "from_ms": 0.0, "to_ms": 50.0, "count": 5, "first_seq": 1, "last_seq": 5},
                {"from_ns": 50_000_000, "to_ns": 100_000_000, "from_ms": 50.0, "to_ms": 100.0, "count": 5, "first_seq": 6, "last_seq": 10},
            ],
            "approximate": False,
            "complete": True,
            "cursor_seq": None,
        },
        ("GET", "/api/runs/{run_id}/can/latest"): {
            "retention": {
                "available": True,
                "recording": False,
                "closed": True,
                "clean_close": True,
                "max_bytes": 67_108_864,
                "retained_bytes": 1024,
                "chunk_count": 1,
                "total_frames": 10,
                "retained_frames": 10,
                "dropped_frames": 0,
                "untimed_dropped": 0,
                "oldest_seq": 1,
                "latest_seq": 10,
                "oldest_at_ns": 0,
                "latest_at_ns": 100_000_000,
                "oldest_ms": 0.0,
                "latest_ms": 100.0,
            },
            "entries": [
                {
                    "latest": {
                        "seq": 10,
                        "at_ns": 100_000_000,
                        "at_ms": 100.0,
                        "network": "CAN0",
                        "id": 0x100,
                        "id_hex": "0x100",
                        "extended": False,
                        "dlc": 2,
                        "data": "AABB",
                        "rtr": False,
                        "fd": False,
                        "j1939": None,
                    },
                    "prev_data": "1122",
                    "prev_dlc": 2,
                    "count": 10,
                    "last_interval_ms": 10.0,
                    "last_at_ms": 100.0,
                },
            ],
            "overflow": 0,
        },
        ("GET", "/api/runs/{run_id}/can/j1939/messages"): {
            "retention": {
                "available": True,
                "recording": False,
                "closed": True,
                "clean_close": True,
                "max_bytes": 67_108_864,
                "retained_bytes": 1024,
                "chunk_count": 1,
                "total_frames": 4,
                "retained_frames": 4,
                "dropped_frames": 0,
                "untimed_dropped": 0,
                "oldest_seq": 1,
                "latest_seq": 4,
                "oldest_at_ns": 1_000_000,
                "latest_at_ns": 8_000_000,
                "oldest_ms": 1.0,
                "latest_ms": 8.0,
            },
            "networks": ["CAN1"],
            "items": [
                {
                    "seq": 1,
                    "first_seq": 1,
                    "last_seq": 4,
                    "at_ns": 8_000_000,
                    "at_ms": 8.0,
                    "started_at_ns": 1_000_000,
                    "started_at_ms": 1.0,
                    "ack_at_ns": None,
                    "ack_at_ms": None,
                    "network": "CAN1",
                    "transport": "bam",
                    "status": "complete",
                    "abort_reason": 0,
                    "priority": 7,
                    "pgn": 0xFECA,
                    "pgn_hex": "0xFECA",
                    "pdu1": False,
                    "sa": 0x21,
                    "sa_hex": "0x21",
                    "da": 0xFF,
                    "da_hex": "0xFF",
                    "da_kind": "global",
                    "length": 20,
                    "expected_length": 20,
                    "packets_expected": 3,
                    "packets_received": 3,
                    "frame_count": 4,
                    "retransmit_count": 0,
                    "conflicting_packets": 0,
                    "data": "101112131415161718191A1B1C1D1E1F20212223",
                },
            ],
            "has_more": False,
            "scan_limited": False,
            "cursor_at_ns": None,
            "cursor_seq": None,
            "scanned_chunks": 1,
            "skipped_chunks": 0,
            "total_chunks_in_range": 1,
            "requested_evicted": False,
            "skipped_non_j1939_frames": 0,
        },
        ("GET", "/api/runs/{run_id}/can/j1939/messages/{seq}"): {
            "retention": {
                "available": True,
                "recording": False,
                "closed": True,
                "clean_close": True,
                "max_bytes": 67_108_864,
                "retained_bytes": 1024,
                "chunk_count": 1,
                "total_frames": 4,
                "retained_frames": 4,
                "dropped_frames": 0,
                "untimed_dropped": 0,
                "oldest_seq": 1,
                "latest_seq": 4,
                "oldest_at_ns": 1_000_000,
                "latest_at_ns": 8_000_000,
                "oldest_ms": 1.0,
                "latest_ms": 8.0,
            },
            "networks": ["CAN1"],
            "found": True,
            "evicted": False,
            "partial_frames_evicted": False,
            "message": {
                "seq": 1,
                "first_seq": 1,
                "last_seq": 4,
                "at_ns": 8_000_000,
                "at_ms": 8.0,
                "started_at_ns": 1_000_000,
                "started_at_ms": 1.0,
                "ack_at_ns": None,
                "ack_at_ms": None,
                "network": "CAN1",
                "transport": "bam",
                "status": "complete",
                "abort_reason": 0,
                "priority": 7,
                "pgn": 0xFECA,
                "pgn_hex": "0xFECA",
                "pdu1": False,
                "sa": 0x21,
                "sa_hex": "0x21",
                "da": 0xFF,
                "da_hex": "0xFF",
                "da_kind": "global",
                "length": 20,
                "expected_length": 20,
                "packets_expected": 3,
                "packets_received": 3,
                "frame_count": 4,
                "retransmit_count": 0,
                "conflicting_packets": 0,
                "data": "101112131415161718191A1B1C1D1E1F20212223",
            },
            "frames": [
                {
                    "frame": {
                        "seq": 1,
                        "at_ns": 1_000_000,
                        "at_ms": 1.0,
                        "network": "CAN1",
                        "id": 0x1CECFF21,
                        "id_hex": "0x1CECFF21",
                        "extended": True,
                        "dlc": 8,
                        "data": "20140003FFCAFE00",
                        "rtr": False,
                        "fd": False,
                        "j1939": {
                            "priority": 7,
                            "pgn": 0xEC00,
                            "pgn_hex": "0xEC00",
                            "sa": 0x21,
                            "sa_hex": "0x21",
                            "da": 0xFF,
                            "da_hex": "0xFF",
                            "da_kind": "global",
                            "pdu1": True,
                        },
                    },
                    "role": "bam",
                    "tp_seq": None,
                    "retransmit": False,
                    "conflicting": False,
                    "bad_packet": False,
                    "from_responder": False,
                    "direction": "initiator",
                },
            ],
        },
        ("GET", "/api/can-monitor"): {"instance": "0123456789abcdef", "monitor": None},
        ("POST", "/api/can-monitor"): {
            "instance": "0123456789abcdef",
            "monitor": {
                "id": "can-monitor-1",
                "registry_uri": "silkit://127.0.0.1:8500",
                "networks": ["CAN1"],
                "participant_name": None,
                "state": "connecting",
                "error": None,
                "can": session_summary["can"],
            },
        },
        ("POST", "/api/can-monitor/stop"): {"instance": "0123456789abcdef", "monitor": None},
        ("GET", "/api/can-codecs"): {
            "instance": "0123456789abcdef",
            "available": True,
            "reason": None,
            "codec_revision": 1,
            "networks": {
                "CAN1": [
                    {
                        "id": "codec-1",
                        "network": "CAN1",
                        "filename": "engine.yaml",
                        "format": "yaml",
                        "source_kind": "file",
                        "origin": "user",
                        "file": "engine.yaml",
                        "message_count": 2,
                        "raw_count": 1,
                        "j1939_count": 1,
                    },
                ],
            },
            "items": [
                {
                    "id": "codec-1",
                    "network": "CAN1",
                    "filename": "engine.yaml",
                    "format": "yaml",
                    "source_kind": "file",
                    "origin": "user",
                    "file": "engine.yaml",
                    "message_count": 2,
                    "raw_count": 1,
                    "j1939_count": 1,
                },
            ],
            "sync_warnings": [],
        },
        ("POST", "/api/can-codecs/register"): {
            "instance": "0123456789abcdef",
            "codec_revision": 1,
            "codec": {
                "id": "codec-1",
                "network": "CAN1",
                "filename": "engine.yaml",
                "format": "yaml",
                "source_kind": "text",
                "origin": "user",
                "file": None,
                "message_count": 1,
                "raw_count": 1,
                "j1939_count": 0,
            },
            "warnings": [],
        },
        ("POST", "/api/can-codecs/unregister"): {
            "instance": "0123456789abcdef",
            "codec_revision": 2,
            "removed_ids": ["codec-1"],
        },
        ("POST", "/api/can-codecs/decode"): {
            "codec_revision": 1,
            "kind": "raw",
            "network": "CAN1",
            "matched": True,
            "status": "decoded",
            "transfer_status": None,
            "source_id": "codec-1",
            "filename": "engine.yaml",
            "definition": {
                "name": "EngineRaw",
                "comment": "",
                "match_kind": "raw",
                "pgn": None,
                "pgn_hex": None,
                "can_id": 0x100,
                "can_id_hex": "0x100",
                "extended": False,
                "sa": None,
                "da": None,
                "length": 8,
            },
            "payload_length": 8,
            "expected_length": None,
            "reason": None,
            "signals": [
                {
                    "name": "speed",
                    "state": "valid",
                    "raw": "1600",
                    "raw_hex": "0x640",
                    "physical": 200.0,
                    "unit": "rpm",
                    "enum_name": None,
                    "special_name": None,
                    "spn": 190,
                    "start_bit": 0,
                    "length": 16,
                    "byte_order": "little",
                    "signed": False,
                    "scale": 0.125,
                    "offset": 0.0,
                    "raw_min": "0",
                    "raw_max": "64000",
                    "comment": "",
                },
            ],
        },
        ("POST", "/api/can-codecs/decode-batch"): {
            "codec_revision": 1,
            "items": [
                {
                    "status": "decoded",
                    "transfer_status": None,
                    "source_id": "codec-1",
                    "message_name": "EngineRaw",
                    "total_signals": 1,
                    "error_count": 0,
                    "signals": [
                        {
                            "name": "speed",
                            "state": "valid",
                            "physical": 200.0,
                            "unit": "rpm",
                            "label": None,
                        },
                    ],
                },
                None,
            ],
        },
        ("POST", "/api/runs/{run_id}/peers/definitions"): {
            "instance": "i", "run_id": "1", "definitions": [
                {"definition_id": "id", "file": "peer.yaml", "sha256": "a" * 64, "saved": False, "peer": None},
            ],
        },
        ("POST", "/api/runs/{run_id}/peers/prepare"): {
            "instance": "i", "run_id": "1", "peer": "Diag", "selection_id": "s", "ports": {"Port": ["CAN0"]},
        },
        ("POST", "/api/runs/{run_id}/peers/attach"): {
            "instance": "i", "run_id": "1", "peer": "Diag", "connection_id": 5, "incarnation": "inc",
        },
        ("POST", "/api/runs/{run_id}/peers/start"): {
            "instance": "0123456789abcdef",
            "run_id": "1",
            "peer": "Engine",
            "connection_id": 2,
            "incarnation": "inc-2",
        },
        ("POST", "/api/runs/{run_id}/peers/stop"): {
            "instance": "0123456789abcdef",
            "run_id": "1",
            "peer": "Engine",
            "connection_id": 2,
            "incarnation": "inc-2",
            "forced": False,
        },
        ("POST", "/api/runs/{run_id}/can/exports"): {
            "instance": "0123456789abcdef",
            "run_id": "1",
            "export_id": "exp-1",
            "filename": "run-1.asc",
            "size_bytes": 128,
            "api_download_path": "api/runs/1/can/exports/exp-1",
            "download_url": "can-exports/ticket123/run-1.asc",
            "scope": {
                "format": "asc",
                "networks": ["CAN1"],
                "can_ids": None,
                "extended": None,
                "rtr": None,
                "fd": None,
                "pgns": None,
                "sas": None,
                "das": None,
                "da_kind": None,
                "from_ns": 1_000_000,
                "to_ns": 5_000_000,
                "on_unsupported": "error",
            },
            "report": {
                "format": "asc",
                "execution": {
                    "complete": True,
                    "matched_frames": 2,
                    "written_frames": 2,
                    "skipped_frames": 0,
                    "first_seq": 1,
                    "last_seq": 2,
                    "first_at_ns": 1_000_000,
                    "last_at_ns": 2_000_000,
                },
                "source_gaps": {
                    "may_have_gaps": False,
                    "clean_close": True,
                    "requested_evicted": False,
                    "matching_networks_have_untimed_drops": False,
                    "matching_networks_untimed_dropped": 0,
                    "recording_dropped_frames": 0,
                    "recording_untimed_dropped": 0,
                    "affected_networks": [],
                },
                "conversion": {
                    "has_value_or_frame_loss": False,
                    "value_losses": {},
                    "skipped_frames": 0,
                    "skipped_reasons": {},
                    "omitted_source_fields": ["seq"],
                    "assumed_target_defaults": ["header_epoch_date"],
                    "format_metadata": {"channel_map": {"1": "CAN1"}},
                },
            },
        },
    }
    assert set(http_responses) == set(http_resp_models)
    for route, payload in http_responses.items():
        validated = http_resp_models[route].model_validate(payload)
        http_resp_models[route].model_validate(validated.model_dump(mode="json", exclude_unset=True))

    # 24th route: GET /api/timeline/{run_id} validated against schema/timeline.schema.json
    timeline_schema = json.loads((REPOSITORY / "schema" / "timeline.schema.json").read_text(encoding="utf-8"))
    timeline_validator = jsonschema.validators.validator_for(timeline_schema)(timeline_schema)
    timeline_validator.validate({
        "vehicle_sil_timeline": 4, "vehicle_sil": "0.1.0", "file": "simulation.yaml",
        "variant": None, "params": [], "time_step_ms": 5,
        "scenario": {"file": "scenarios/a.yaml", "name": "a", "status": "passed", "over_at_ms": 100,
                     "end_ms": None},
        "recorded_to_ms": 100,
        "variables": [], "steps": [], "series": [], "lines": [], "findings": [],
        "limits": {"points_per_series": 100000, "points_total": 1000000, "dropped": []},
    })

    # ErrorResponse round-trip
    err_model = C.ErrorResponse.model_validate({"error": {"code": "already-running", "message": "busy", "detail": None}})
    C.ErrorResponse.model_validate(err_model.model_dump(mode="json"))

    # All HTTP request models (both file and text forms of POST /api/check + TimeCommandRequest)
    http_requests: dict[tuple[str, str], list[dict]] = {
        ("POST", "/api/direct/prepare"): [{"instance": "srv", "id": "a", "version": "v"}],
        ("POST", "/api/direct/start"): [{"instance": "srv", "id": "b", "version": "v"}],
        ("POST", "/api/direct/stop-all"): [{"instance": "srv", "targets": ["D1"]}],
        ("POST", "/api/config"): [{"file": "simulation.yaml", "text": "vehicle_sil_simulation: 3\n", "stamp": stamp}],
        ("POST", "/api/scenario"): [
            {"file": "scenarios/saved.yaml", "text": "vehicle_sil_scenario: 2\nsteps: []\n"},
            {"file": "scenarios/saved.yaml", "text": "vehicle_sil_scenario: 2\nsteps: []\n", "overwrite": True},
        ],
        ("POST", "/api/check"): [
            {"file": "simulation.yaml", "disable": ["Logger"]},
            {"file": "simulation.yaml", "text": "vehicle_sil_simulation: 3\n"},
        ],
        ("POST", "/api/describe"): [{"file": "simulation.yaml"}],
        ("POST", "/api/connections"): [{"file": "connect.yaml", "network": "ETH_EXT"}],
        ("POST", "/api/prepare"): [{"file": "simulation.yaml"}],
        ("POST", "/api/run"): [{"file": "simulation.yaml", "disable": [], "speed": "max", "start_paused": True}],
        ("POST", "/api/stop-session"): [{"run_id": "1", "instance": "0123456789abcdef", "force": False}],
        ("POST", "/api/time"): [{"command": "step", "ms": 25, "id": 1, "run_id": "1", "instance": "0123456789abcdef"}],
        ("POST", "/api/write"): [{
            "run_id": "1",
            "instance": "0123456789abcdef",
            "writes": {"Engine": {"engine.demand": 40}},
            "targets": {"Engine": {"incarnation": "1", "connection_id": 1}},
        }],
        ("POST", "/api/runs/{run_id}/step-and-read"): [
            {"instance": "0123456789abcdef", "step_ms": 10},
            {
                "instance": "0123456789abcdef",
                "run_until_ms": 20,
                "writes": {"Engine": {"engine.demand": 50}},
                "targets": {"Engine": {"incarnation": "1", "connection_id": 1}},
                "at_ms": 15,
                "late": "apply",
                "read": {"rpm": "Engine.engine.speed"},
                "staged_operation_seq": 1,
                "timeout_ms": 5000,
            },
        ],
        ("POST", "/api/can-monitor"): [{"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]}],
        ("POST", "/api/can-monitor/stop"): [{}],
        ("POST", "/api/can-codecs/register"): [
            {"network": "CAN1", "file": "codecs/engine.yaml"},
            {"network": "CAN1", "filename": "engine.dbc", "text": 'BO_ 256 M: 8 E\n', "format": "dbc", "mode": "raw"},
        ],
        ("POST", "/api/can-codecs/unregister"): [
            {"id": "codec-1"},
            {"network": "CAN1"},
            {"all": True},
        ],
        ("POST", "/api/can-codecs/decode"): [
            {"kind": "raw", "network": "CAN1", "can_id": 0x100, "extended": False, "rtr": False, "data": "4006000000000000"},
            {"kind": "j1939", "network": "CAN1", "pgn": 0xF004, "sa": 0x00, "da": None, "transport": "single", "status": "complete", "expected_length": 8, "data": "0000004006000000"},
        ],
        ("POST", "/api/can-codecs/decode-batch"): [
            {"items": []},
            {
                "items": [
                    {"kind": "raw", "network": "CAN1", "can_id": 0x100, "extended": False, "rtr": False, "data": "4006000000000000"},
                    {"kind": "j1939", "network": "CAN1", "pgn": 0xF004, "sa": 0x00, "da": None, "transport": "single", "status": "complete", "expected_length": 8, "data": "0000004006000000"},
                ],
                "max_signals": 8,
            },
        ],
        ("POST", "/api/runs/{run_id}/peers/definitions"): [{"instance": "i"}],
        ("POST", "/api/runs/{run_id}/peers/prepare"): [
            {"instance": "i", "definition_id": "id", "sha256": "a" * 64},
        ],
        ("POST", "/api/runs/{run_id}/peers/attach"): [
            {"instance": "i", "selection_id": "s", "assignments": {"Port": "CAN0"}},
        ],
        ("POST", "/api/runs/{run_id}/peers/start"): [
            {"instance": "0123456789abcdef", "peer": "Engine"},
            {
                "instance": "0123456789abcdef",
                "peer": "Engine",
                "keep_inputs": "all",
                "reset_inputs": ["engine.enabled"],
                "initial_inputs": {"engine.demand": 50.0, "engine.mode": "on"},
                "timeout_ms": 5000,
            },
            {
                "instance": "0123456789abcdef",
                "peer": "Engine",
                "keep_inputs": ["engine.demand"],
            },
        ],
        ("POST", "/api/runs/{run_id}/peers/stop"): [
            {
                "instance": "0123456789abcdef",
                "target": {"peer": "Engine", "incarnation": "1", "connection_id": 1},
            },
            {
                "instance": "0123456789abcdef",
                "target": {"peer": "Engine", "incarnation": "1", "connection_id": 1},
                "timeout_ms": 5000,
            },
        ],
        ("POST", "/api/runs/{run_id}/can/exports"): [
            {},
            {"format": "asc", "networks": ["CAN1"], "from_ms": 1.0, "to_ms": 5.0, "on_unsupported": "skip"},
        ],
    }
    assert set(http_requests) == set(http_req_models)
    for route, payloads in http_requests.items():
        for payload in payloads:
            if route == ("POST", "/api/time"):
                validated = C.TIME_COMMAND_REQUEST_ADAPTER.validate_python(payload)
                C.TIME_COMMAND_REQUEST_ADAPTER.validate_python(
                    C.TIME_COMMAND_REQUEST_ADAPTER.dump_python(validated, mode="json", exclude_none=True)
                )
            elif route == ("POST", "/api/check"):
                req_model = C.CheckTextRequest if "text" in payload else C.CheckFileRequest
                validated = req_model.model_validate(payload)
                req_model.model_validate(validated.model_dump(mode="json", exclude_none=True))
            elif route == ("POST", "/api/can-codecs/register"):
                req_model = C.CanCodecRegisterTextRequest if "text" in payload else C.CanCodecRegisterFileRequest
                validated = req_model.model_validate(payload)
                req_model.model_validate(validated.model_dump(mode="json", exclude_none=True))
            elif route == ("POST", "/api/can-codecs/decode"):
                validated = C.CAN_CODEC_DECODE_REQUEST_ADAPTER.validate_python(payload)
                C.CAN_CODEC_DECODE_REQUEST_ADAPTER.validate_python(
                    C.CAN_CODEC_DECODE_REQUEST_ADAPTER.dump_python(validated, mode="json", exclude_unset=True)
                )
            else:
                validated = http_req_models[route].model_validate(payload)
                http_req_models[route].model_validate(validated.model_dump(mode="json", exclude_none=True))

    # All 15 WS server frames + WsCommandEventMessage
    ws_server_frames: list[dict] = [
        {"type": "hello", "vehicle_sil_gui": 7, "version": "0.1.0", "instance": "0123456789abcdef",
         "stream_seq": 1, "session": session_summary, "allowed": allowed, "replay": None, "runtime": runtime_status},
        {"type": "synced", "stream_seq": 1, "run_id": "1", "last_seq": 2},
        {"type": "session", "stream_seq": 2, "session": {k: v for k, v in session_summary.items() if k != "variables"}},
        {"type": "event", "stream_seq": 3, "run_id": "1",
         "event": {"event": "command", "seq": 3, "t_ms": 30, "run": "1", "command": "step", "source": "stdin",
                   "accepted": True, "message": None, "reason": None, "ms": 25, "at_ms": 25, "id": 1}},
        {"type": "allowed", "stream_seq": 4, "run_id": "1", "allowed": allowed},
        {"type": "runtime", "stream_seq": 5, "runtime": runtime_status},
        {"type": "variables", "stream_seq": 6, "run_id": "1", "variables": variables_summary},
        {"type": "values", "watch_id": 1, "run_id": "1", "sim_ms": 25, "paused": True,
         "peers": {"Engine": {"sample_ms": 25, "values": {"engine.demand": 40}}}},
        {"type": "operation", "stream_seq": 7, "run_id": "1", "seq": 1, "state": "applied", "done": True,
         "peers": {"Engine": {"state": "applied", "applied_at_ms": 25, "late": False, "reason": None,
                              "applied_writes": 1, "failed_write": None}}},
        {"type": "availability", "stream_seq": 8, "run_id": "1", "peers": {"Engine": {"engine.demand": "inactive"}}},
        {"type": "dropped", "run_id": "1", "reason": "slow-client", "log": {"Engine": 10}, "at_least": [], "events": 0},
        {"type": "resync", "reason": "slow-client", "message": "queue full"},
        {"type": "error", "stream_seq": 9, "run_id": "1", "code": "bad-line", "message": "not json", "detail": None},
        {"type": "can_status", "stream_seq": 10, "run_id": "1", "can": session_summary["can"]},
        {"type": "can_frames", "run_id": "1", "networks": ["J1939_CAN"],
         "frames": [[1, 12.5, 0, 0x0CF00400, 1, 8, "0000001027000000"], [2, None, 0, 0x123, 0, 2, "AABB"]],
         "dropped": {"total": 0, "queue": 0, "stream": 0, "untimed": 0, "buffer": 0, "by_network": {}},
         "client_dropped": 0, "kept_frames": 2, "oldest_seq": 1, "latest_seq": 2, "has_more": False},
    ]
    assert len({m["type"] for m in ws_server_frames}) == 15
    for msg in ws_server_frames:
        validated = C.WS_SERVER_MESSAGE_ADAPTER.validate_python(msg)
        C.WS_SERVER_MESSAGE_ADAPTER.validate_python(
            C.WS_SERVER_MESSAGE_ADAPTER.dump_python(validated, mode="json", exclude_unset=True)
        )
        if msg["type"] == "event" and msg["event"].get("event") == "command":
            cmd_ev = C.WsCommandEventMessage.model_validate(msg)
            C.WsCommandEventMessage.model_validate(cmd_ev.model_dump(mode="json", exclude_unset=True))

    # All 5 WS client frames
    ws_client_frames: list[dict] = [
        {"type": "auth", "token": "secret", "instance": "0123456789abcdef", "run_id": "1", "after_stream_seq": 1},
        {"type": "watch", "id": 1, "variables": [{"peer": "Engine", "name": "engine.demand"}], "period_ms": 100},
        {"type": "unwatch", "id": 1},
        {"type": "watch_can", "after_seq": 0, "period_ms": 100},
        {"type": "unwatch_can"},
    ]
    assert {m["type"] for m in ws_client_frames} == {"auth", "watch", "unwatch", "watch_can", "unwatch_can"}
    for msg in ws_client_frames:
        validated = C.WS_CLIENT_MESSAGE_ADAPTER.validate_python(msg)
        C.WS_CLIENT_MESSAGE_ADAPTER.validate_python(
            C.WS_CLIENT_MESSAGE_ADAPTER.dump_python(validated, mode="json", exclude_unset=True)
        )

    # CliReadyMessage round-trip
    cli = C.CliReadyMessage.model_validate({
        "vehicle_sil_gui": 7, "url": "http://127.0.0.1:8765/", "port": 8765, "pid": 1234, "instance": "0123456789abcdef",
    })
    C.CliReadyMessage.model_validate(cli.model_dump(mode="json", exclude_none=True))


def test_http_error_codes_match_protocol_readme_tables() -> None:
    from conftest import manual_pages

    catalog = {code.value: status for code, status in C.HTTP_ERROR_CODES.items()}
    ws_codes = {code.value for code in C.ErrorCode if code.http_status is None}
    pages = manual_pages("gui/protocol/README.md")
    assert pages, "expected EN and JA protocol README pages"
    for page in pages:
        text = page.read_text(encoding="utf-8")
        doc_codes = {
            code: int(status)
            for status, code in re.findall(r"^\| (\d{3}) \| `([a-z-]+)` \|", text, re.MULTILINE)
        }
        assert catalog == doc_codes, f"{page.name} HTTP error table drifted from contracts.HTTP_ERROR_CODES"
        assert "`no-hello`" not in text, f"{page.name} still documents removed no-hello code"
        for code in sorted(ws_codes):
            assert f"`{code}`" in text, f"{page.name} is missing WebSocket/problem error code {code!r}"


# ------------------------------------------------------------ Events v4 & subprocess parsers


def test_validate_launcher_event_passthrough_and_bad_shapes() -> None:
    assert C.validate_launcher_event({"event": "future_metric", "seq": 1, "payload": [1, 2]}) is None
    assert C.validate_launcher_event({"event": "phase", "phase": "running", "future_key": 42}) is None
    assert C.validate_launcher_event({"event": "check", "check": {"participants": [{"name": "E"}], "extra": 1}}) is None
    assert C.validate_launcher_event({"event": "heartbeat", "seq": 2}) is None
    assert C.validate_launcher_event({"event": "can_status", "seq": 3, "state": "recording", "networks": ["CAN_A"]}) is None
    assert C.validate_launcher_event({
        "event": "can_batch", "seq": 4, "networks": ["CAN_A"],
        "frames": [[12.5, 0, 0x123, 0, 8, "0102030405060708"], [None, 0, 0x0CF00400, 1, 0, ""]],
    }) is None
    assert C.validate_launcher_event({
        "event": "can_dropped", "seq": 5, "count": 3, "queue": {"CAN_A": 1}, "stream": {"CAN_A": 2}, "untimed": {},
    }) is None

    for bad in (
        {"event": "run_start", "run": ""},
        {"event": "phase", "phase": 5},
        {"event": "check", "check": "not-an-object"},
        {"event": "check", "check": {"participants": [{"name": 1}]}},
        {"event": "registry", "uri": 123},
        {"event": "participant", "name": "E", "state": "running", "pid": True},
        {"event": "log", "source": None, "line": "hi"},
        {"event": "finding", "severity": "error", "message": 123},
        {"event": "time", "sim_ms": True},
        {"event": "log_dropped", "count": -1, "sources": {}},
        {"event": "log_dropped", "count": 1, "sources": {"E": True}},
        {"event": "command", "command": "step", "accepted": "yes"},
        {"event": "command", "command": "step", "accepted": True, "id": -1},
        {"event": "state", "rev": True, "allowed": {}},
        {"event": "result", "result": []},
        {"event": "control_link", "name": "E", "state": 1},
        {"event": "scenario_step", "index": 0, "status": "ok"},
        {"event": "can_status", "state": "unknown", "networks": []},
        {"event": "can_batch", "networks": ["CAN_A"], "frames": [[1.0, 1, 0x123, 0, 8, ""]]},
        {"event": "can_batch", "networks": ["CAN_A"], "frames": [[-1.0, 0, 0x123, 0, 8, ""]]},
        {"event": "can_dropped", "count": -1, "queue": {}, "stream": {}, "untimed": {}},
    ):
        reason = C.validate_launcher_event(bad)
        assert isinstance(reason, str) and reason, bad


def test_runtime_inspection_parsers_fail_closed() -> None:
    with pytest.raises(Refused) as exc:
        runtime.parse_file_only_check({"result": "passed", "participants": "bad", "hot_eligibility": {}})
    assert (exc.value.status, exc.value.code) == (502, "launcher-output")

    assert runtime.parse_prepare_event({"accepted": False, "status": {"eligibility": {}}, "metadata": {}}) is None
    insp = runtime.parse_prepare_event({
        "accepted": True,
        "status": {"eligibility": {"eligible": True}},
        "metadata": {"participants": ["E"], "networks": ["CAN0"], "file_sha256": "a" * 64},
        "findings": [],
    })
    assert insp is not None and insp.hot.hot and insp.participants == ["E"] and insp.networks == ["CAN0"]


# ------------------------------------------------------------ Dynamic VariableLimits & 413 text-too-large


def test_dynamic_variable_limits_and_config_save_413_precedence() -> None:
    limits = VariableLimits(watch_variables=1, period_ms_min=50, period_ms_max=100, writes_per_request=2)
    assert check_watch({"type": "watch", "id": 1, "variables": "all", "period_ms": 50}, limits) == (1, None, 0.05)
    with pytest.raises(Rejected) as e_period:
        check_watch({"id": 1, "variables": "all", "period_ms": 49}, limits)
    assert e_period.value.code == "invalid-watch" and "50 to 100" in str(e_period.value)
    with pytest.raises(Rejected) as e_vars:
        check_watch({"id": 1, "variables": [{"peer": "A", "name": "x"}, {"peer": "A", "name": "y"}]}, limits)
    assert e_vars.value.code == "invalid-watch" and "at most 1" in str(e_vars.value)

    variables = Variables("r1", lambda _: None, limits=limits)
    with pytest.raises(Rejected) as e_writes:
        variables.check_write({"writes": {"E": {"a": 1, "b": 2, "c": 3}}})
    assert e_writes.value.code == "invalid-field" and "at most 2" in str(e_writes.value)

    with pytest.raises(Refused) as e_big:
        config_save.save_request({"file": "a.yaml", "text": "あ" * 4, "stamp": None}, max_text=10)
    assert (e_big.value.status, e_big.value.code) == (413, "text-too-large")
    with pytest.raises(InvalidRequest) as e_surr:
        config_save.save_request({"file": "a.yaml", "text": "\ud800", "stamp": None}, max_text=10)
    assert e_surr.value.code == "invalid-field"


# ------------------------------------------------------------ Parity with stdlib-only vehicle_sil_control.protocol


def test_contracts_constants_and_request_fields_stay_in_sync() -> None:
    assert C.EVENTS_FORMAT == protocol.EVENTS_FORMAT
    assert C.SPEED_MIN == protocol.SPEED_MIN
    assert C.SPEED_MAX == protocol.SPEED_MAX
    assert C.STEP_MS_MAX == protocol.STEP_MS_MAX
    assert C.MAX_ID == protocol.MAX_ID
    assert C.TIME_COMMANDS == protocol.TIME_COMMANDS
    assert set(C.REQUEST_FIELDS) == set(C.model_allowed_fields(C.CheckFileRequest))
    assert set(C.RUN_FIELDS) == set(C.model_allowed_fields(C.RunRequest))
    assert set(C.RUN_FIELDS) == set(C.REQUEST_FIELDS) | {
        "if_current", "reset_from_current", "requires_step0", "peer", "initial_inputs", "expect_xl",
    }
    assert len(C.REQUEST_FIELDS) == len(set(C.REQUEST_FIELDS))
    assert len(C.RUN_FIELDS) == len(set(C.RUN_FIELDS))
    assert set(C.CHECK_FIELDS) == set(C.REQUEST_FIELDS) | {"text"}


def test_after_scenario_recording_end_ms_and_handover_state_contracts() -> None:
    for ok_req in (
        {"file": "a.yaml", "scenario": "scenarios/a.yaml", "after_scenario": "stop"},
        {"file": "a.yaml", "scenario": "scenarios/a.yaml", "after_scenario": "pause"},
    ):
        req = C.RunRequest.model_validate(ok_req)
        assert req.after_scenario == ok_req["after_scenario"]
        chk = C.CheckFileRequest.model_validate(ok_req)
        assert chk.after_scenario == ok_req["after_scenario"]

    for bad_req in (
        {"file": "a.yaml", "after_scenario": "hold"},
        {"file": "a.yaml", "after_scenario": 1},
        {"file": "a.yaml", "after_scenario": True},
        {"file": "a.yaml", "after_scenario": None},
    ):
        with pytest.raises(ValidationError):
            C.RunRequest.model_validate(bad_req)

    with pytest.raises(ValidationError):
        C.CheckTextRequest.model_validate({"file": "a.yaml", "text": "x", "after_scenario": "pause"})
    with pytest.raises(ValidationError):
        C.CheckTextRequest.model_validate({"file": "a.yaml", "text": "x", "record": ["Engine.engine.mode"]})
    with pytest.raises(ValidationError):
        C.CheckTextRequest.model_validate({"file": "a.yaml", "text": "x", "record_after_fail_ms": 300})
    with pytest.raises(ValidationError):
        C.CheckTextRequest.model_validate({"file": "a.yaml", "text": "x", "record_events": True})
    with pytest.raises(ValidationError):
        C.CheckTextRequest.model_validate({"file": "a.yaml", "text": "x", "record_can": True})

    rec_req = C.RunRequest.model_validate({"file": "a.yaml", "record": ["Engine.engine.mode", "Dashboard.speed"]})
    assert rec_req.record == ["Engine.engine.mode", "Dashboard.speed"]
    assert C.CheckFileRequest.model_validate({"file": "a.yaml", "record": []}).record == []
    assert C.SessionIntentSummary.model_validate({"record": ["Engine.engine.mode"]}).record == ["Engine.engine.mode"]
    for bad_rec in (
        {"file": "a.yaml", "record": None},
        {"file": "a.yaml", "record": "Engine.engine.mode"},
        {"file": "a.yaml", "record": [""]},
        {"file": "a.yaml", "record": [123]},
    ):
        with pytest.raises(ValidationError):
            C.RunRequest.model_validate(bad_rec)

    tail_req = C.RunRequest.model_validate({"file": "a.yaml", "scenario": "s.yaml", "record_after_fail_ms": 300})
    assert tail_req.record_after_fail_ms == 300
    assert C.CheckFileRequest.model_validate({"file": "a.yaml", "record_after_fail_ms": 600000}).record_after_fail_ms == 600000
    assert C.SessionIntentSummary.model_validate({"record_after_fail_ms": 1}).record_after_fail_ms == 1
    for bad_tail in (
        {"file": "a.yaml", "record_after_fail_ms": None},
        {"file": "a.yaml", "record_after_fail_ms": 0},
        {"file": "a.yaml", "record_after_fail_ms": -1},
        {"file": "a.yaml", "record_after_fail_ms": 600001},
        {"file": "a.yaml", "record_after_fail_ms": True},
        {"file": "a.yaml", "record_after_fail_ms": False},
        {"file": "a.yaml", "record_after_fail_ms": 300.0},
        {"file": "a.yaml", "record_after_fail_ms": "300"},
    ):
        with pytest.raises(ValidationError):
            C.RunRequest.model_validate(bad_tail)

    ev_req = C.RunRequest.model_validate({"file": "a.yaml", "record_events": True})
    assert ev_req.record_events is True
    assert C.CheckFileRequest.model_validate({"file": "a.yaml", "record_events": False}).record_events is False
    assert C.SessionIntentSummary.model_validate({"record_events": True}).record_events is True
    for bad_ev in (
        {"file": "a.yaml", "record_events": None},
        {"file": "a.yaml", "record_events": 1},
        {"file": "a.yaml", "record_events": 0},
        {"file": "a.yaml", "record_events": "true"},
    ):
        with pytest.raises(ValidationError):
            C.RunRequest.model_validate(bad_ev)

    can_req = C.RunRequest.model_validate({"file": "a.yaml", "record_can": True})
    assert can_req.record_can is True
    assert C.CheckFileRequest.model_validate({"file": "a.yaml", "record_can": False}).record_can is False
    assert C.SessionIntentSummary.model_validate({"record_can": True}).record_can is True
    for bad_can in (
        {"file": "a.yaml", "record_can": None},
        {"file": "a.yaml", "record_can": 1},
        {"file": "a.yaml", "record_can": 0},
        {"file": "a.yaml", "record_can": "true"},
    ):
        with pytest.raises(ValidationError):
            C.RunRequest.model_validate(bad_can)

    base_rec = {
        "run_id": "1",
        "file": "a.yaml",
        "state": "ended",
        "available": True,
        "reason": None,
        "writes": 1,
        "omitted": 0,
        "steps": 1,
        "yaml": "vehicle_sil_scenario: 2\n",
    }
    assert C.RecordingSummary.model_validate({**base_rec, "end_ms": 0}).end_ms == 0
    assert C.RecordingSummary.model_validate({**base_rec, "end_ms": 1200}).end_ms == 1200
    assert C.RecordingSummary.model_validate({**base_rec, "end_ms": C.STEP_MS_MAX}).end_ms == C.STEP_MS_MAX
    assert C.RecordingSummary.model_validate({**base_rec, "end_ms": None}).end_ms is None
    for bad_end in (True, -1, C.STEP_MS_MAX + 1, 12.5, "100"):
        with pytest.raises(ValidationError):
            C.RecordingSummary.model_validate({**base_rec, "end_ms": bad_end})

    base_sc = {
        "file": "scenarios/a.yaml",
        "name": "a",
        "status": "passed",
        "step_count": 1,
        "over_at_ms": 100,
        "steps": [],
        "steps_omitted": 0,
    }
    assert C.SessionScenarioSummary.model_validate({**base_sc, "handed_over": True}).handed_over is True
    with pytest.raises(ValidationError):
        C.SessionScenarioSummary.model_validate(base_sc)

    st_default = C.StateEvent.model_validate({"event": "state", "seq": 1, "rev": 1, "allowed": {}})
    assert st_default.handed_over is False and st_default.scenario_over_at_ms is None
    st_ho = C.StateEvent.model_validate({
        "event": "state", "seq": 2, "rev": 2, "allowed": {}, "handed_over": True, "scenario_over_at_ms": 500,
    })
    assert st_ho.handed_over is True and st_ho.scenario_over_at_ms == 500
    for bad_state in (
        {"event": "state", "seq": 1, "rev": 1, "allowed": {}, "handed_over": "yes"},
        {"event": "state", "seq": 1, "rev": 1, "allowed": {}, "handed_over": 1},
        {"event": "state", "seq": 1, "rev": 1, "allowed": {}, "scenario_over_at_ms": True},
        {"event": "state", "seq": 1, "rev": 1, "allowed": {}, "scenario_over_at_ms": -1},
        {"event": "state", "seq": 1, "rev": 1, "allowed": {}, "scenario_over_at_ms": 12.5},
    ):
        assert C.validate_launcher_event(bad_state) is not None
        with pytest.raises(ValidationError):
            C.LauncherStateSummary.model_validate(bad_state)


def test_scenario_provenance_and_case_contracts() -> None:
    # 1. ScenarioCallFrame & ScenarioStepSummary with provenance fields and without them
    frame = C.ScenarioCallFrame.model_validate({
        "file": "scenarios/cases.yaml",
        "line": 31,
        "name": "run check",
        "params": {"throttle": 50, "ok": True, "ratio": 0.5, "label": "定格"},
    })
    assert frame.line == 31 and frame.params["label"] == "定格"
    for bad_frame in (
        {"line": -1},
        {"line": True},
        {"params": {"x": None}},
        {"params": {"x": [1]}},
    ):
        with pytest.raises(ValidationError):
            C.ScenarioCallFrame.model_validate(bad_frame)

    step_with = C.ScenarioStepSummary.model_validate({
        "index": 1,
        "status": "skipped",
        "file": "scenarios/templates/check.yaml",
        "line": 22,
        "name": "定格: apply",
        "call_stack": [frame.model_dump()],
    })
    assert step_with.file == "scenarios/templates/check.yaml"
    assert step_with.name == "定格: apply"
    assert step_with.call_stack is not None and len(step_with.call_stack) == 1

    step_legacy = C.ScenarioStepSummary.model_validate({"index": 1, "status": "passed"})
    assert step_legacy.file is None and step_legacy.name is None and step_legacy.call_stack is None
    assert step_legacy.failure is None and step_legacy.can_evidence is None
    assert "failure" not in step_legacy.model_dump(exclude_unset=True)
    assert "can_evidence" not in step_legacy.model_dump(exclude_unset=True)

    # 1b. ScenarioStepSummary structured failure & can_evidence (OmitOnly rejects explicit None)
    for bad_null in (
        {"index": 1, "status": "failed", "failure": None},
        {"index": 1, "status": "passed", "can_evidence": None},
        {
            "index": 1,
            "status": "passed",
            "can_evidence": {"network": "CAN1", "kind": "raw", "matched_count": True, "signals": []},
        },
        {
            "index": 1,
            "status": "failed",
            "failure": {"at_ms": float("nan"), "code": "x", "conditions": [], "writes": []},
        },
    ):
        with pytest.raises(ValidationError):
            C.ScenarioStepSummary.model_validate(bad_null)

    step_structured = C.ScenarioStepSummary.model_validate({
        "index": 2,
        "status": "failed",
        "kind": "expect_can",
        "failure": {
            "at_ms": 150.0,
            "code": "scenario-failed",
            "conditions": [
                {
                    "variable": "Dashboard.speed",
                    "expected": [{"op": "ge", "value": 1500, "tolerance": None}],
                    "actual": 1200,
                    "sample_ms": 150.0,
                },
            ],
            "writes": [],
        },
        "can_evidence": {
            "network": "CAN1",
            "kind": "raw",
            "can_id": 0x123,
            "extended": False,
            "matched_count": 0,
            "signals": [],
        },
    })
    assert step_structured.failure is not None and len(step_structured.failure.conditions) == 1
    assert step_structured.failure.writes == []
    assert step_structured.can_evidence is not None and step_structured.can_evidence.matched_count == 0
    assert step_structured.can_evidence.signals == []

    # 2. SessionScenarioSummary with case present, None, or omitted
    base_sc = {
        "file": "scenarios/cases.yaml",
        "name": "load cases",
        "status": "passed",
        "step_count": 1,
        "over_at_ms": 100,
        "steps": [step_with.model_dump(exclude_unset=True)],
        "steps_omitted": 0,
        "handed_over": False,
    }
    assert C.SessionScenarioSummary.model_validate(base_sc).case is None
    assert C.SessionScenarioSummary.model_validate({**base_sc, "case": "定格"}).case == "定格"

    # 3. CheckObject with CheckScenario (case, cases, params, only, skipped_steps, unchecked_expects, end_ms)
    chk = C.CheckObject.model_validate({
        "result": "passed",
        "participants": [],
        "findings": [],
        "scenario": {
            "file": "scenarios/cases.yaml",
            "name": "load cases",
            "case": "定格",
            "cases": [
                {"name": "無負荷", "only": None},
                {"name": "定格", "only": ["medium"]},
                {"name": "上限直前", "only": None},
            ],
            "steps": 3,
            "only": ["medium"],
            "params": [{"name": "target_throttle", "value": 50, "from": "case"}],
            "skipped_steps": 1,
            "unchecked_expects": 1,
            "end_ms": 1000,
        },
    })
    assert chk.scenario is not None
    assert chk.scenario.case == "定格"
    assert [(c.name, c.only) for c in (chk.scenario.cases or [])] == [
        ("無負荷", None),
        ("定格", ["medium"]),
        ("上限直前", None),
    ]
    assert chk.scenario.params is not None and chk.scenario.params[0].from_ == "case"

    # 4. Session.summary() + Session.message() validation with template call_stack & case
    sess = Session("p1", "simulation.yaml", [], None, False, scenario="scenarios/cases.yaml")
    sess.feed_event({
        "event": "check", "seq": 1, "t_ms": 1,
        "check": {"result": "passed", "participants": [], "scenario": {
            "file": "scenarios/cases.yaml", "name": "load cases", "case": "無負荷", "steps": 1,
        }},
    }, 150)
    sess.feed_event({
        "event": "scenario_step", "seq": 2, "t_ms": 2,
        "index": 1, "file": "scenarios/templates/check.yaml", "line": 22, "kind": "set",
        "name": "無負荷: apply", "text": "set Engine.engine.throttle = 0", "status": "passed",
        "start_ms": 0, "at_ms": 0, "end_ms": 0, "code": None, "message": None,
        "call_stack": [{"file": "scenarios/cases.yaml", "line": 31, "name": "run check",
                        "params": {"throttle": 0}}],
    }, 280)
    C.SessionSummary.model_validate(sess.summary(variables=True))
    C.WS_SERVER_MESSAGE_ADAPTER.validate_python(sess.message())

    # 5. Distinct failed_line on ScenarioStepSummary and call_stack on FindingSummary
    nested_frames = [
        {"file": "scenarios/test (cold).yaml", "line": 4, "name": "call outer", "params": {"target": 999}},
        {"file": "scenarios/templates/outer (stage 1).yaml", "line": 5, "name": "call inner", "params": {"min_speed": 999}},
    ]
    failed_step = C.ScenarioStepSummary.model_validate({
        "index": 2, "status": "failed", "file": "scenarios/templates/inner.yaml",
        "line": 5, "failed_line": 9, "call_stack": nested_frames,
    })
    assert failed_step.line == 5 and failed_step.failed_line == 9
    with pytest.raises(ValidationError):
        C.ScenarioStepSummary.model_validate({"index": 2, "status": "failed", "line": 5, "failed_line": 0})
    finding_with_stack = C.FindingSummary.model_validate({
        "severity": "error", "code": "scenario-failed", "file": "scenarios/templates/inner.yaml",
        "line": 9, "message": "failed", "call_stack": nested_frames,
    })
    assert finding_with_stack.call_stack is not None and len(finding_with_stack.call_stack) == 2
    assert finding_with_stack.call_stack[0].file == "scenarios/test (cold).yaml"


def test_scenario_provenance_contracts_reject_lone_surrogates() -> None:
    for payload in (
        {"file": "bad\ud800.yaml", "line": 1, "name": "ok", "params": {}},
        {"file": "ok.yaml", "line": 1, "name": "bad\ud800", "params": {}},
        {"file": "ok.yaml", "line": 1, "name": "ok", "params": {"k\ud800": "v"}},
        {"file": "ok.yaml", "line": 1, "name": "ok", "params": {"k": "v\ud800"}},
    ):
        with pytest.raises(ValidationError):
            C.ScenarioCallFrame.model_validate(payload)
    for field in ("file", "name", "text", "status", "kind", "code", "message"):
        step = {"index": 1, "status": "passed", field: "bad\ud800"}
        with pytest.raises(ValidationError):
            C.ScenarioStepSummary.model_validate(step)


def test_gui_server_constants_match_schemas_and_shared_manifest() -> None:
    schema_dir = REPOSITORY / "schema"
    sim_schema = json.loads((schema_dir / "simulation.schema.json").read_text(encoding="utf-8"))
    req_schema = json.loads((schema_dir / "run-request.schema.json").read_text(encoding="utf-8"))
    manifest = json.loads((schema_dir / "shared-constants.json").read_text(encoding="utf-8"))

    max_millis = sim_schema["definitions"]["millis"]["maximum"]
    speed_range = req_schema["properties"]["speed"]["oneOf"][0]
    raf = req_schema["properties"]["record_after_fail_ms"]
    exit_codes = manifest["exit_codes"]

    assert C.SPEED_MIN == speed_range["minimum"]
    assert C.SPEED_MAX == speed_range["maximum"]
    assert C.STEP_MS_MAX == max_millis
    assert C.RECORD_AFTER_FAIL_MS_MIN == raf["minimum"]
    assert C.RECORD_AFTER_FAIL_MS_MAX == raf["maximum"]
    assert variables.AT_MS_MAX == max_millis
    assert control.SCENARIO_CLIENT == manifest["scenario_client"]
    assert config_service.USAGE_EXIT_CODE == exit_codes["usage"]
    assert runtime._FILE_ONLY_EXIT_CODES == {
        exit_codes["ok"],
        exit_codes["failed"],
        exit_codes["setup_failed"],
        exit_codes["usage"],
    }


def test_can_long_recording_contracts() -> None:
    # RunRequest.can_max_bytes bounds & type validation
    req_default = C.RunRequest.model_validate({"file": "simulation.yaml", "record_can": True})
    assert req_default.can_max_bytes is None
    for good in (C.CAN_MAX_BYTES_MIN, C.CAN_MAX_BYTES_DEFAULT, C.CAN_MAX_BYTES_MAX):
        req = C.RunRequest.model_validate({"file": "simulation.yaml", "record_can": True, "can_max_bytes": good})
        assert req.can_max_bytes == good
    for bad in (None, True, False, 0, C.CAN_MAX_BYTES_MIN - 1, C.CAN_MAX_BYTES_MAX + 1, 65536.5, "65536"):
        with pytest.raises(ValidationError):
            C.RunRequest.model_validate({"file": "simulation.yaml", "record_can": True, "can_max_bytes": bad})
    # B3: can_max_bytes requires record_can: true on RunRequest / CheckFileRequest
    for no_rec in (
        {"file": "simulation.yaml", "can_max_bytes": 131_072},
        {"file": "simulation.yaml", "record_can": False, "can_max_bytes": 131_072},
    ):
        with pytest.raises(ValidationError, match="record_can"):
            C.RunRequest.model_validate(no_rec)

    # SessionIntentSummary accepts can_max_bytes
    intent = C.SessionIntentSummary.model_validate({"record_can": True, "can_max_bytes": 131_072})
    assert intent.can_max_bytes == 131_072

    # CanStatusEvent optional max_bytes
    st_plain = C.CanStatusEvent.model_validate({
        "event": "can_status", "seq": 1, "t_ms": 1, "state": "recording", "networks": ["CAN_A"],
    })
    assert st_plain.max_bytes is None
    st_cap = C.CanStatusEvent.model_validate({
        "event": "can_status", "seq": 2, "t_ms": 2, "state": "recording", "networks": ["CAN_A"], "max_bytes": 67_108_864,
    })
    assert st_cap.max_bytes == 67_108_864

    # CanBatchEvent optional seqs (matching length accepted; mismatched length rejected)
    batch_ok = C.CanBatchEvent.model_validate({
        "event": "can_batch", "seq": 3, "t_ms": 3, "networks": ["CAN_A"],
        "frames": [[1.0, 0, 0x100, 0, 2, "AABB"], [2.0, 0, 0x101, 0, 1, "CC"]],
        "seqs": [101, 102],
    })
    assert batch_ok.seqs == [101, 102]
    with pytest.raises(ValidationError):
        C.CanBatchEvent.model_validate({
            "event": "can_batch", "seq": 4, "t_ms": 4, "networks": ["CAN_A"],
            "frames": [[1.0, 0, 0x100, 0, 2, "AABB"]],
            "seqs": [101, 102],
        })
    with pytest.raises(ValidationError):
        C.CanBatchEvent.model_validate({
            "event": "can_batch", "seq": 5, "t_ms": 5, "networks": ["CAN_A"],
            "frames": [[1.0, 0, 0x100, 0, 2, "AABB"]],
            "seqs": [0],
        })

    # Query response with J1939 decoded object and CAN FD frame
    retention = {
        "available": True, "recording": True, "closed": False, "clean_close": False,
        "max_bytes": 67_108_864, "retained_bytes": 4096, "chunk_count": 2,
        "total_frames": 900, "retained_frames": 801, "dropped_frames": 99, "untimed_dropped": 0,
        "oldest_seq": 100, "latest_seq": 900,
        "oldest_at_ns": 1_000_000, "latest_at_ns": 90_000_000, "oldest_ms": 1.0, "latest_ms": 90.0,
    }
    q = C.CanFramesQueryResponse.model_validate({
        "retention": retention,
        "networks": ["J1939_CAN"],
        "items": [{
            "seq": 500, "at_ns": 12_500_000, "at_ms": 12.5, "network": "J1939_CAN",
            "id": 0x0CF00400, "id_hex": "0x0CF00400", "extended": True,
            "dlc": 12, "data": "00" * 12, "rtr": False, "fd": True,
            "j1939": {
                "priority": 3, "pgn": 0xF004, "pgn_hex": "0xF004",
                "sa": 0x00, "sa_hex": "0x00", "da": None, "da_hex": None,
                "da_kind": "none", "pdu1": False,
            },
        }],
        "has_more": True, "scan_limited": True, "cursor_seq": 500,
        "scanned_chunks": 1, "skipped_chunks": 1, "total_chunks_in_range": 2,
        "requested_evicted": True,
    })
    assert q.items[0].j1939 is not None and q.items[0].j1939.pgn == 0xF004
    assert q.scan_limited is True and q.requested_evicted is True


def test_fault_event_v4_passthrough_and_ws_contract() -> None:
    populated = {
        "event": "fault",
        "seq": 10,
        "t_ms": 250,
        "run": "1",
        "index": 0,
        "placement": "can_bus_simulator",
        "network": "CAN_A",
        "participant": "Engine",
        "controller": "CAN1",
        "direction": "both",
        "requested_start_ms": 100,
        "requested_end_ms": 200,
        "effective_start_ms": 100,
        "effective_end_ms": 200,
        "end_reason": "scheduled_end",
        "drop_counts": {"tx_canceled": 4, "rx_suppressed": 7},
        "matched_controllers": 1,
    }
    nullable = {
        "event": "fault",
        "seq": 11,
        "t_ms": 251,
        "run": "1",
        "index": 1,
        "placement": "can_bus_simulator",
        "network": "CAN_A",
        "participant": "MissingEcu",
        "direction": "tx",
        "requested_start_ms": 150,
        "requested_end_ms": None,
        "effective_start_ms": None,
        "effective_end_ms": None,
        "end_reason": "run_ended",
        "drop_counts": {"tx_canceled": 0, "rx_suppressed": 0},
        "matched_controllers": 0,
    }
    omitted_end = {k: v for k, v in nullable.items() if k != "requested_end_ms"}
    omitted_end["seq"] = 12
    omitted_end["index"] = 2
    fallback_unmeasured = {
        **nullable,
        "seq": 13,
        "index": 3,
        "end_reason": "aborted",
        "drop_counts": {"tx_canceled": 0, "rx_suppressed": 0, "measured": False},
    }

    for stream_seq, ev in enumerate((populated, nullable, omitted_end, fallback_unmeasured), start=1):
        assert C.validate_launcher_event(ev) is None, ev
        ws_msg = {"type": "event", "stream_seq": stream_seq, "run_id": "1", "event": ev}
        validated = C.WS_SERVER_MESSAGE_ADAPTER.validate_python(ws_msg)
        dumped = C.WS_SERVER_MESSAGE_ADAPTER.dump_python(validated, mode="json", exclude_unset=True)
        C.WS_SERVER_MESSAGE_ADAPTER.validate_python(dumped)
        assert dumped["event"] == ev


def test_retained_timeline_summary_and_envelope_contracts() -> None:
    base = {
        "run_id": "inst-1",
        "timeline_url": "api/timeline/inst-1",
        "file": "simulation.yaml",
        "variant": "fast",
        "scenario": "scenarios/a.yaml",
        "scenario_name": "Step 0 check",
        "case": "idle",
        "params": {"limit": 10, "strict": True, "mode": "eco", "gain": 1.5},
        "status": "passed",
        "started_at": "2026-01-01T00:00:00.000Z",
        "ended_at": "2026-01-01T00:00:01.000Z",
        "ended_sim_ms": 0,
        "has_can_log": False,
    }
    parsed = C.RetainedTimelineSummary.model_validate(base)
    assert parsed.ended_sim_ms == 0
    assert parsed.has_can_log is False

    # Optional fields default to None when omitted; ended_sim_ms=None is allowed.
    minimal = {
        "run_id": "inst-2",
        "timeline_url": "api/timeline/inst-2",
        "file": "simulation.yaml",
        "status": "ended",
        "started_at": "2026-01-01T00:00:00.000Z",
        "ended_at": "2026-01-01T00:00:02.000Z",
        "has_can_log": True,
    }
    parsed_min = C.RetainedTimelineSummary.model_validate(minimal)
    assert parsed_min.ended_sim_ms is None and parsed_min.params is None

    # Invalid boundaries: negative / bool / float ended_sim_ms, invalid status, lone surrogates, extra field.
    for bad in (
        {**base, "ended_sim_ms": -1},
        {**base, "ended_sim_ms": True},
        {**base, "ended_sim_ms": 1.5},
        {**base, "status": "running"},
        {**base, "file": "bad\ud800.yaml"},
        {**base, "variant": "bad\ud800"},
        {**base, "scenario": "bad\ud800"},
        {**base, "scenario_name": "bad\ud800"},
        {**base, "case": "bad\ud800"},
        {**base, "params": {"bad\ud800": 1}},
        {**base, "params": {"ok": "bad\ud800"}},
        {**base, "extra_field": 1},
    ):
        with pytest.raises(ValidationError):
            C.RetainedTimelineSummary.model_validate(bad)

    # SessionResponse and WsHelloMessage default timelines to [] when omitted.
    allowed = {
        "start": {"ok": True, "reason": None, "message": None},
        "stop": {"ok": False, "reason": "not-running", "message": "none"},
        "force": {"ok": False, "reason": "not-running", "message": "none"},
        "save": {"ok": True, "reason": None, "message": None, "caution": None},
    }
    runtime = {"mode": "cold", "state": "idle", "config": None, "reason": None, "message": None}
    sr = C.SessionResponse.model_validate({"instance": "i1", "session": None, "allowed": allowed, "runtime": runtime})
    assert sr.timelines == []
    sr_with = C.SessionResponse.model_validate(
        {"instance": "i1", "session": None, "allowed": allowed, "runtime": runtime, "timelines": [base]}
    )
    assert len(sr_with.timelines) == 1

    hello = C.WsHelloMessage.model_validate({
        "type": "hello", "vehicle_sil_gui": 7, "version": "0.1.0", "instance": "i1",
        "stream_seq": 0, "session": None, "allowed": allowed, "replay": None, "runtime": runtime,
    })
    assert hello.timelines == []

    # WsSessionMessage.timelines is OmitOnly: omitted or list allowed, explicit null rejected.
    session_ws = {
        "id": "i1-1", "run_t0_ms": 0, "file": "simulation.yaml", "speed": 1,
        "started_at": "2026-01-01T00:00:00.000Z", "ended_at": None, "state": "running",
        "launcher": {"pid": 1, "running": True, "exit_code": None, "signal": None, "silent_s": None, "mode": "cold", "process_alive": True},
        "stop": "none", "phase": "running", "last_seq": None, "last_t_ms": None,
        "time": None, "check": None, "registry": None, "participants": [], "participants_omitted": 0,
        "findings": [], "findings_omitted": 0, "last_command": None, "launcher_state": None,
        "allowed": allowed, "result": None, "log": {}, "problems": [], "problems_omitted": 0,
        "scenario": None, "timeline_url": None, "intent": {},
        "can": {
            "state": "off", "reason": None, "networks": [], "total_frames": 0, "kept_frames": 0,
            "oldest_seq": None, "latest_seq": 0, "ring_log_backed": False,
            "dropped": {"total": 0, "queue": 0, "stream": 0, "untimed": 0, "buffer": 0, "by_network": {}},
        },
    }
    C.WsSessionMessage.model_validate({"type": "session", "stream_seq": 1, "session": session_ws})
    C.WsSessionMessage.model_validate({"type": "session", "stream_seq": 2, "session": session_ws, "timelines": []})
    C.WsSessionMessage.model_validate({"type": "session", "stream_seq": 3, "session": session_ws, "timelines": [base]})
    with pytest.raises(ValidationError, match="null is not allowed"):
        C.WsSessionMessage.model_validate({"type": "session", "stream_seq": 4, "session": session_ws, "timelines": None})

    schema = C.WsSessionMessage.model_json_schema(schema_generator=C.ContractJsonSchemaGenerator)
    assert "timelines" not in schema.get("required", [])
    assert schema["properties"]["timelines"].get("type") == "array"


def test_events_v4_time_epoch_paused_at_ns_and_run_snapshot_contracts() -> None:
    """Validates Events v4 `time_epoch`/`paused_at_ns`, peer metadata, values fields, and RunSnapshotResponse."""
    from fake_runtime import _RUN_STATE_KEYS, _validate_run_state
    from vehicle_sil_gui.openapi import build_openapi_document, build_ws_command_event_schema, build_ws_server_schema

    assert {"paused_at_ns", "time_epoch"} <= _RUN_STATE_KEYS

    ws_cmd_schema = build_ws_command_event_schema()
    ws_cmd_v = jsonschema.Draft202012Validator(ws_cmd_schema)
    ws_srv_schema = build_ws_server_schema()
    ws_srv_v = jsonschema.Draft202012Validator(ws_srv_schema)

    base_cmd = {
        "event": "command", "seq": 5, "t_ms": 100, "run": "inst-1-1",
        "command": "step", "source": "stdin", "accepted": True,
        "message": None, "reason": None, "ms": 10, "at_ms": 10, "id": 1,
    }
    # Accepted & refused command events accept integer time_epoch or omitted time_epoch
    for good_ev in (
        {**base_cmd, "time_epoch": 0},
        {**base_cmd, "time_epoch": 42},
        base_cmd,
        {
            "event": "command", "seq": 6, "t_ms": 110, "command": None, "source": "stdin",
            "accepted": False, "message": "outside run", "reason": "run-changed",
            "asked_run": "inst-1-0", "id": None,
        },
        {
            "event": "command", "seq": 7, "t_ms": 120, "run": "inst-1-1", "command": "step",
            "source": "stdin", "accepted": False, "message": "stale", "reason": "epoch-mismatch",
            "id": 2, "time_epoch": 3,
        },
    ):
        frame = {"type": "event", "stream_seq": 10, "run_id": "inst-1-1", "event": good_ev}
        C.WsCommandEventMessage.model_validate(frame)
        ws_cmd_v.validate(frame)
        C.InboundCommandEvent.model_validate(good_ev)

    # Explicit null, negative, bool, or unknown extra keys are rejected on _CommandEventBase
    for bad_ev in (
        {**base_cmd, "time_epoch": None},
        {**base_cmd, "time_epoch": -1},
        {**base_cmd, "time_epoch": True},
        {**base_cmd, "time_epoch": "3"},
        {**base_cmd, "time_epoch": 1, "unknown_extra": 123},
    ):
        frame = {"type": "event", "stream_seq": 10, "run_id": "inst-1-1", "event": bad_ev}
        with pytest.raises(ValidationError):
            C.WsCommandEventMessage.model_validate(frame)
        with pytest.raises(jsonschema.ValidationError):
            ws_cmd_v.validate(frame)

    with pytest.raises(ValidationError):
        C.InboundCommandEvent.model_validate({**base_cmd, "time_epoch": None})

    # StateEvent, WsStateEvent, LauncherStateSummary accept paused_at_ns and OmitNonNegInt time_epoch
    ok_item = {"ok": True, "reason": None, "message": None, "caution": None}
    allowed_map = {k: ok_item for k in ("pause", "resume", "step", "speed", "run_until", "stop", "write")}
    state_ev = {
        "event": "state", "seq": 2, "t_ms": 20, "run": "inst-1-1",
        "rev": 2, "phase": "running", "paused": True, "paused_at_ms": 10,
        "paused_at_ns": 10_000_000, "holding": False, "time_epoch": 3,
        "speed": 1, "pacing": "on-time", "stop": {"requests": 0, "by": None},
        "scenario": False, "handed_over": False, "scenario_over_at_ms": None,
        "allowed": allowed_map, "outside": [],
    }
    C.StateEvent.model_validate(state_ev)
    C.WsStateEvent.model_validate(state_ev)
    ws_srv_v.validate({"type": "event", "stream_seq": 4, "run_id": "inst-1-1", "event": state_ev})
    _validate_run_state(state_ev, envelope=True)
    summary_dict = {k: v for k, v in state_ev.items() if k not in ("event", "t_ms", "run")}
    C.LauncherStateSummary.model_validate(summary_dict)

    # Missing paused_at_ns / time_epoch rejected by fake_runtime._validate_run_state
    for missing_key in ("paused_at_ns", "time_epoch"):
        broken_rs = {k: v for k, v in state_ev.items() if k != missing_key}
        with pytest.raises(AssertionError):
            _validate_run_state(broken_rs, envelope=True)

    # Explicit null time_epoch rejected on StateEvent / WsStateEvent / LauncherStateSummary
    with pytest.raises(ValidationError):
        C.StateEvent.model_validate({**state_ev, "time_epoch": None})
    with pytest.raises(ValidationError):
        C.WsStateEvent.model_validate({**state_ev, "time_epoch": None})
    with pytest.raises(ValidationError):
        C.LauncherStateSummary.model_validate({**summary_dict, "time_epoch": None})

    # VariablePeer & PeerValuesSnapshot new fields validate in Pydantic and ws-server.schema.json
    peer = C.VariablePeer.model_validate({
        "name": "Engine", "connected": True, "step0_eligible": True,
        "virtual_time": True, "step_ns": 10_000_000, "sample_period_ns": 10_000_000,
        "variables": [],
    })
    assert (peer.virtual_time, peer.step_ns, peer.sample_period_ns) == (True, 10_000_000, 10_000_000)

    values_frame = {
        "type": "values", "watch_id": 1, "run_id": "inst-1-1",
        "sim_ms": 10, "sim_ns": 10_000_000, "time_epoch": 2, "paused": True,
        "peers": {
            "Engine": {
                "sample_ms": 10, "sample_ns": 10_000_000, "sample_seq": 2,
                "values": {"engine.speed": 1500.0},
            },
        },
    }
    C.WsValuesMessage.model_validate(values_frame)
    ws_srv_v.validate(values_frame)
    unconfirmed_values_frame = {
        "type": "values", "watch_id": 1, "run_id": "inst-1-1",
        "sim_ms": None, "sim_ns": None, "time_epoch": None, "paused": False,
        "peers": {},
    }
    C.WsValuesMessage.model_validate(unconfirmed_values_frame)
    ws_srv_v.validate(unconfirmed_values_frame)
    with pytest.raises(ValidationError):
        C.WsValuesMessage.model_validate({**values_frame, "time_epoch": -1})
    with pytest.raises(ValidationError):
        C.WsValuesMessage.model_validate({**values_frame, "sim_ns": "10000000"})

    # RunSnapshotResponse covers all 4 peer statuses and rejects unknown status or extra keys
    snap_payload = {
        "instance": "inst-1", "run_id": "inst-1-1", "run_state": "paused",
        "sim_ms": 10, "sim_ns": 10_000_000, "time_epoch": 2, "holding": False, "reason": None,
        "peers": {
            "Observed": {
                "status": "observed", "connected": True, "virtual_time": True,
                "step_ns": 10_000_000, "sample_period_ns": 10_000_000,
                "sample_ms": 10, "sample_ns": 10_000_000, "sample_seq": 2,
                "values": {"x": 1.0}, "availability": {"x": "active"},
            },
            "Waiting": {
                "status": "waiting", "connected": True, "virtual_time": True,
                "step_ns": 10_000_000, "sample_period_ns": 0,
                "sample_ms": None, "sample_ns": None, "sample_seq": None,
                "values": {}, "availability": {"x": "unknown"},
            },
            "Slow": {
                "status": "not-settled", "connected": True, "virtual_time": True,
                "step_ns": 10_000_000, "sample_period_ns": 0,
                "sample_ms": 0, "sample_ns": 0, "sample_seq": 1,
                "values": {"x": 0.5}, "availability": {"x": "active"},
            },
            "Dropped": {
                "status": "disconnected", "connected": False, "virtual_time": True,
                "step_ns": 10_000_000, "sample_period_ns": 0,
                "sample_ms": 0, "sample_ns": 0, "sample_seq": 1,
                "values": {"x": 0.5}, "availability": {"x": "inactive"},
            },
            "Ghost": {
                "status": "missing", "connected": False, "virtual_time": None,
                "step_ns": None, "sample_period_ns": None,
                "sample_ms": None, "sample_ns": None, "sample_seq": None,
                "values": {}, "availability": {},
            },
        },
    }
    C.RunSnapshotResponse.model_validate(snap_payload)
    with pytest.raises(ValidationError):
        C.RunSnapshotResponse.model_validate({**snap_payload, "extra": 1})
    with pytest.raises(ValidationError):
        C.RunSnapshotPeer.model_validate({**snap_payload["peers"]["Observed"], "status": "stale"})

    # ErrorCode catalog includes CAN_MONITOR_ACTIVE, NOT_PAUSED, SNAPSHOT_INCONSISTENT, SNAPSHOT_FAILED, SNAPSHOT_TIMEOUT
    assert C.ErrorCode.CAN_MONITOR_ACTIVE == "can-monitor-active"
    assert C.HTTP_ERROR_CODES[C.ErrorCode.CAN_MONITOR_ACTIVE] == 409
    assert C.ErrorCode.NOT_PAUSED == "not-paused"
    assert C.HTTP_ERROR_CODES[C.ErrorCode.NOT_PAUSED] == 409
    assert C.ErrorCode.SNAPSHOT_INCONSISTENT == "snapshot-inconsistent"
    assert C.HTTP_ERROR_CODES[C.ErrorCode.SNAPSHOT_INCONSISTENT] == 409
    assert C.ErrorCode.SNAPSHOT_UNAVAILABLE == "snapshot-unavailable"
    assert C.HTTP_ERROR_CODES[C.ErrorCode.SNAPSHOT_UNAVAILABLE] == 409
    assert C.ErrorCode.SNAPSHOT_FAILED == "snapshot-failed"
    assert C.HTTP_ERROR_CODES[C.ErrorCode.SNAPSHOT_FAILED] == 502
    assert C.ErrorCode.SNAPSHOT_TIMEOUT == "snapshot-timeout"
    assert C.HTTP_ERROR_CODES[C.ErrorCode.SNAPSHOT_TIMEOUT] == 504

    # OpenAPI 3.1 document exposes GET /api/runs/{run_id}/snapshot
    doc = build_openapi_document()
    op = doc["paths"]["/api/runs/{run_id}/snapshot"]["get"]
    assert op["operationId"] == "getRunSnapshot"
    assert op["tags"] == ["runs"]
    assert {"200", "400", "401", "403", "404", "409", "502", "503", "504"} <= set(op["responses"])

    # Step-and-read error codes, strict models, and OpenAPI registration
    assert C.ErrorCode.FUTURE_PAUSE == "future-pause"
    assert C.HTTP_ERROR_CODES[C.ErrorCode.FUTURE_PAUSE] == 409
    assert C.ErrorCode.STEP_IN_PROGRESS == "step-in-progress"
    assert C.HTTP_ERROR_CODES[C.ErrorCode.STEP_IN_PROGRESS] == 409
    assert C.ErrorCode.WRITE_IN_PROGRESS == "write-in-progress"
    assert C.HTTP_ERROR_CODES[C.ErrorCode.WRITE_IN_PROGRESS] == 409
    assert C.ErrorCode.INTERRUPTED == "interrupted"
    assert C.HTTP_ERROR_CODES[C.ErrorCode.INTERRUPTED] == 409
    assert C.ErrorCode.STEP_TIMEOUT == "step-timeout"
    assert C.HTTP_ERROR_CODES[C.ErrorCode.STEP_TIMEOUT] == 504
    assert C.ErrorCode.COMMAND_TIMEOUT == "command-timeout"
    assert C.HTTP_ERROR_CODES[C.ErrorCode.COMMAND_TIMEOUT] == 504

    C.ObservedReadingWire.model_validate({
        "status": "observed",
        "peer": "Engine",
        "name": "engine.speed",
        "value": 800.0,
        "changed": None,
        "availability": "active",
        "sample_ms": 10,
        "sample_ns": 10_000_000,
        "sample_seq": 1,
        "sample_updated": None,
        "virtual_time": True,
        "step_ns": 10_000_000,
        "step_ms": 10,
        "sample_period_ns": 10_000_000,
        "sample_period_ms": 10,
    })
    with pytest.raises(ValidationError):
        C.ObservedReadingWire.model_validate({
            "status": "observed",
            "peer": "Engine",
            "name": "engine.speed",
            "value": 800.0,
            "changed": 1,
            "availability": "active",
            "sample_ms": 10,
            "sample_ns": 10_000_000,
            "sample_seq": 1,
            "sample_updated": False,
            "virtual_time": True,
            "step_ns": 10_000_000,
            "step_ms": 10,
            "sample_period_ns": 10_000_000,
            "sample_period_ms": 10,
        })

    with pytest.raises(ValidationError):
        C.StepAndReadRequest.model_validate({"instance": "i1"})
    with pytest.raises(ValidationError):
        C.StepAndReadRequest.model_validate({"instance": "i1", "step_ms": 10, "run_until_ms": 20})
    with pytest.raises(ValidationError):
        C.StepAndReadRequest.model_validate({"instance": "i1", "step_ms": 10, "at_ms": 5})
    with pytest.raises(ValidationError):
        C.StepAndReadRequest.model_validate({"instance": "i1", "step_ms": 10, "timeout_ms": 60_001})
    with pytest.raises(ValidationError):
        C.StepAndReadRequest.model_validate({"instance": "i1", "step_ms": 10, "read": {"x": "NoDot"}})
    with pytest.raises(ValidationError):
        C.StepAndReadRequest.model_validate({"instance": "i1", "step_ms": 10, "extra_key": True})
    with pytest.raises(ValidationError):
        C.StepWindowWire.model_validate({
            "from_ms": 0, "to_ms": 10, "delta_ms": 10, "from_ns": 0, "to_ns": 10_000_000,
            "initial_hold": False, "time_epoch": 1,
        })
    with pytest.raises(ValidationError):
        C.StepAndReadInlineError.model_validate({"code": "write-not-applied", "message": "failed", "outcome": "refused"})
    with pytest.raises(ValidationError):
        C.StepAndReadErrorDetail.model_validate({"reason": "interrupted"})
    C.StepAndReadErrorDetail.model_validate({
        "mutated": True,
        "reason": "snapshot-failed",
        "operation": None,
        "phase": "snapshot",
        "instance": "i1",
        "run_id": "i1-1",
        "time_epoch": 2,
        "time": {
            "from_ms": 0,
            "to_ms": 10,
            "delta_ms": 10,
            "from_ns": 0,
            "to_ns": 10_000_000,
            "initial_hold": False,
        },
    })

    step_op = doc["paths"]["/api/runs/{run_id}/step-and-read"]["post"]
    assert step_op["operationId"] == "stepAndRead"
    assert step_op["tags"] == ["runs"]
    assert {"200", "400", "401", "403", "404", "409", "413", "415", "502", "503", "504"} <= set(step_op["responses"])
    assert "StepAndReadErrorDetail" in doc["components"]["schemas"]


def test_step_and_read_staged_operation_seq_uint64_bounds_and_nested_write_outcomes() -> None:
    """Validates uint64 bounds on staged_operation_seq and peer-nested writes/staged_writes wire schema."""
    uint64_max = (1 << 64) - 1
    req_max = C.StepAndReadRequest.model_validate({
        "instance": "i1",
        "step_ms": 10,
        "staged_operation_seq": uint64_max,
    })
    assert req_max.staged_operation_seq == uint64_max
    with pytest.raises(ValidationError):
        C.StepAndReadRequest.model_validate({
            "instance": "i1",
            "step_ms": 10,
            "staged_operation_seq": 1 << 64,
        })
    with pytest.raises(ValidationError):
        C.StepAndReadRequest.model_validate({
            "instance": "i1",
            "step_ms": 10,
            "staged_operation_seq": 0,
        })

    from vehicle_sil_gui.openapi import build_openapi_document

    doc = build_openapi_document()
    req_schema = doc["components"]["schemas"]["StepAndReadRequest"]
    seq_prop = req_schema["properties"]["staged_operation_seq"]
    int_branches = [b for b in seq_prop.get("anyOf", []) if b.get("type") == "integer"]
    assert len(int_branches) == 1
    assert int_branches[0]["minimum"] == 1
    assert int_branches[0]["maximum"] == uint64_max

    base_resp = {
        "status": "partial",
        "instance": "i1",
        "run_id": "1",
        "time_epoch": 2,
        "all_writes_applied": False,
        "time": {
            "from_ms": 0,
            "to_ms": 10,
            "delta_ms": 10,
            "from_ns": 0,
            "to_ns": 10_000_000,
            "initial_hold": False,
        },
        "writes": {
            "Engine": {
                "engine.throttle": {
                    "status": "not-applied",
                    "peer": "Engine",
                    "name": "engine.throttle",
                    "value": 10,
                    "seq": 2,
                    "applied_at_ms": None,
                    "late": False,
                    "reason": "invalid",
                    "peer_state": "invalid",
                },
            },
            "Engine.engine": {
                "throttle": {
                    "status": "applied",
                    "peer": "Engine.engine",
                    "name": "throttle",
                    "value": 20,
                    "seq": 2,
                    "applied_at_ms": 10,
                    "late": False,
                },
            },
        },
        "readings": {},
        "staged_writes": {
            "*": {
                "": {
                    "status": "unknown",
                    "peer": "*",
                    "name": "",
                    "value": None,
                    "seq": 99,
                    "applied_at_ms": None,
                    "late": False,
                    "reason": "operation not found",
                    "peer_state": "unknown",
                },
            },
        },
        "operation": None,
        "error": {
            "code": "write-not-applied",
            "message": "one or more writes were not applied",
            "outcome": "unknown",
        },
    }
    C.StepAndReadResponse.model_validate(base_resp)
    # Legacy flat writes dict must be rejected once writes is peer-nested.
    flat_resp = {
        **base_resp,
        "writes": {
            "Engine.engine.throttle": base_resp["writes"]["Engine"]["engine.throttle"],
        },
    }
    with pytest.raises(ValidationError):
        C.StepAndReadResponse.model_validate(flat_resp)


def test_run_request_if_current_and_check_request_separation() -> None:
    """Separates RunRequest (`if_current`) from CheckFileRequest and validates RunStartCondition."""
    from vehicle_sil_gui.openapi import build_openapi_document

    assert C.RunRequest is not C.CheckFileRequest
    assert issubclass(C.RunRequest, C.CheckFileRequest)

    for good_cond in (
        {"instance": "inst-1", "run_id": None},
        {"instance": "inst-1", "run_id": "inst-1-1"},
    ):
        cond = C.RunStartCondition.model_validate(good_cond)
        assert (cond.instance, cond.run_id) == (good_cond["instance"], good_cond["run_id"])
        req = C.RunRequest.model_validate({"file": "simulation.yaml", "if_current": good_cond})
        assert req.if_current == cond

    assert C.RunRequest.model_validate({"file": "simulation.yaml"}).if_current is None

    for bad_cond in (
        None,
        {},
        {"instance": "inst-1"},
        {"run_id": None},
        {"instance": "", "run_id": None},
        {"instance": "inst-1", "run_id": ""},
        {"instance": True, "run_id": None},
        {"instance": "inst-1", "run_id": 123},
        {"instance": "inst-1", "run_id": None, "extra": 1},
    ):
        with pytest.raises(ValidationError):
            C.RunRequest.model_validate({"file": "simulation.yaml", "if_current": bad_cond})

    # /api/check models reject `if_current`
    with pytest.raises(ValidationError):
        C.CheckFileRequest.model_validate({
            "file": "simulation.yaml",
            "if_current": {"instance": "inst-1", "run_id": None},
        })
    with pytest.raises(ValidationError):
        C.CheckTextRequest.model_validate({
            "file": "simulation.yaml",
            "text": "vehicle_sil_simulation: 3\n",
            "if_current": {"instance": "inst-1", "run_id": None},
        })

    doc = build_openapi_document()
    schemas = doc["components"]["schemas"]
    assert "if_current" in schemas["RunRequest"]["properties"]
    assert "if_current" not in schemas["CheckFileRequest"]["properties"]
    cond_schema = schemas["RunStartCondition"]
    assert set(cond_schema["required"]) == {"instance", "run_id"}
    assert cond_schema["additionalProperties"] is False
    run_id_branches = cond_schema["properties"]["run_id"]["anyOf"]
    assert {"type": "null"} in run_id_branches

    # `expect_xl` is accepted only on RunRequest with strict uint32 4-tuples and minProperties: 1.
    ok_expect = {"CAN1": [0, 0, 0, 0], "CAN2": [100, 1, 4294967295, 2]}
    req_xl = C.RunRequest.model_validate({"file": "simulation.yaml", "expect_xl": ok_expect})
    assert req_xl.expect_xl == ok_expect
    assert C.RunRequest.model_validate({"file": "simulation.yaml"}).expect_xl is None
    for bad_expect in (
        None,
        {},
        [],
        "CAN1",
        {"": [1, 2, 3, 4]},
        {"CAN1": [1, 2, 3]},
        {"CAN1": [1, 2, 3, 4, 5]},
        {"CAN1": [True, 0, 0, 0]},
        {"CAN1": [1.0, 0, 0, 0]},
        {"CAN1": [-1, 0, 0, 0]},
        {"CAN1": [4294967296, 0, 0, 0]},
        {"CAN1": "1,0,0,0"},
    ):
        with pytest.raises(ValidationError):
            C.RunRequest.model_validate({"file": "simulation.yaml", "expect_xl": bad_expect})
    with pytest.raises(ValidationError):
        C.CheckFileRequest.model_validate({"file": "simulation.yaml", "expect_xl": ok_expect})
    with pytest.raises(ValidationError):
        C.CheckTextRequest.model_validate({
            "file": "simulation.yaml",
            "text": "vehicle_sil_simulation: 3\n",
            "expect_xl": ok_expect,
        })
    assert "expect_xl" not in schemas["CheckFileRequest"]["properties"]
    xl_schema = schemas["RunRequest"]["properties"]["expect_xl"]
    assert xl_schema["type"] == "object"
    assert xl_schema["minProperties"] == 1
    assert xl_schema["propertyNames"] == {"minLength": 1}
    assert xl_schema["additionalProperties"] == {
        "type": "array",
        "minItems": 4,
        "maxItems": 4,
        "items": {"type": "integer", "minimum": 0, "maximum": 4294967295},
    }


def test_step_and_read_variable_ref_input_and_snapshot_missing_status_contracts() -> None:
    """Validates VariableRefInput dual-form StepAndReadRequest.read and RunSnapshotPeer 'missing' status."""
    from vehicle_sil_gui.openapi import build_openapi_document

    vref = C.VariableRefInput.model_validate({"peer": "ecu.left", "name": "eng.rpm"})
    assert (vref.peer, vref.name) == ("ecu.left", "eng.rpm")
    for bad_ref in (
        {"peer": "", "name": "rpm"},
        {"peer": "ecu.left", "name": ""},
        {"peer": "ecu.left"},
        {"name": "rpm"},
        {"peer": "ecu.left", "name": "rpm", "extra": 1},
        {"peer": 1, "name": "rpm"},
        {"peer": "ecu.left", "name": None},
    ):
        with pytest.raises(ValidationError):
            C.VariableRefInput.model_validate(bad_ref)

    req = C.StepAndReadRequest.model_validate({
        "instance": "i1",
        "step_ms": 10,
        "read": {
            "str_ref": "Engine.engine.speed",
            "obj_ref": {"peer": "ecu.left", "name": "rpm"},
            "obj_dot_var": {"peer": "ecu.right", "name": "eng.temp"},
        },
    })
    assert req.read is not None
    assert req.read["str_ref"] == "Engine.engine.speed"
    assert isinstance(req.read["obj_ref"], C.VariableRefInput)
    assert (req.read["obj_ref"].peer, req.read["obj_ref"].name) == ("ecu.left", "rpm")

    for bad_read in (
        {"": "Engine.rpm"},
        {"": {"peer": "Engine", "name": "rpm"}},
        {"x": "NoDot"},
        {"x": ".var"},
        {"x": "peer."},
        {"x": ""},
        {"x": 123},
        {"x": {"peer": "", "name": "rpm"}},
        {"x": {"peer": "ecu.left", "name": ""}},
        {"x": {"peer": "ecu.left", "name": "rpm", "extra": 1}},
    ):
        with pytest.raises(ValidationError):
            C.StepAndReadRequest.model_validate({"instance": "i1", "step_ms": 10, "read": bad_read})

    doc = build_openapi_document()
    schemas = doc["components"]["schemas"]
    assert "VariableRefInput" in schemas
    vref_schema = schemas["VariableRefInput"]
    assert set(vref_schema["required"]) == {"peer", "name"}
    assert vref_schema["additionalProperties"] is False
    assert "missing" in schemas["RunSnapshotPeer"]["properties"]["status"]["enum"]






