"""Live protocol conversations with the GUI server and the stand-in launcher, validated against
in-memory OpenAPI 3.1, Draft 2020-12 JSON Schemas, Events v4, Pydantic typed models, and explicit
semantic assertions.

The values that change from run to run (process IDs, times, the instance, the paths of this computer, counts
that depend on timing) are replaced with fixed ones before validation and optional export. Setting
`VEHICLE_SIL_EXPORT_PROTOCOL_EXAMPLES=<dir>` atomically writes the 60 canonical normalized JSON files into
`<dir>` (safe under pytest-xdist `-n 4`) for cross-layer TypeScript contract checks.
"""

from __future__ import annotations

import asyncio
from functools import lru_cache
import json
import os
import re
import shutil
import signal
import sys
import tempfile
from pathlib import Path

import jsonschema
import pytest
import yaml
from referencing import Registry
from referencing.jsonschema import DRAFT202012
from conftest import (CONFIGS, CONTROL_FEATURES, REPLAY, REPOSITORY, Client, gui_server, in_process_stub_gui, is_ended,
                      is_state, is_synced, manual_pages, run_stub_gui, until_async)
from fake_runtime import _validate_run_state, _validate_status_members, validate_events_v4_event
from vehicle_sil_gui import __version__, contracts as C
from vehicle_sil_gui.contracts import ErrorCode, HTTP_ERROR_CODES
from vehicle_sil_gui.launcher import REQUIRED_FEATURES
from vehicle_sil_gui.openapi import (ERROR_DESCRIPTIONS, TARGETS as OPENAPI_TARGETS,
                                     check_all as check_openapi_drift, default_protocol_dir,
                                     render_all as render_openapi_all, write_all as write_openapi_all)
from vehicle_sil_gui.server import route_specs

TIMELINE_SCHEMA_PATH = REPOSITORY / "schema" / "timeline.schema.json"
EXPORT_ENV = "VEHICLE_SIL_EXPORT_PROTOCOL_EXAMPLES"
POSIX = sys.platform != "win32"
SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+(?:-(?:rc|beta|alpha)\.\d+)?$")

EXAMPLES = {
    "app", "configs", "prepare", "timeline", "session-none", "session-running", "session-ended", "check-passed", "check-disabled",
    "check-failed", "error-check-failed", "run", "stop", "stop-force", "stop-ended",
    "error-unauthorized", "error-forbidden-host", "error-forbidden-origin", "error-cors-not-allowed",
    "error-not-found", "error-method-not-allowed", "error-too-large", "error-unsupported-media-type",
    "error-invalid-json", "error-invalid-field", "error-invalid-path", "error-outside-root",
    "error-not-a-configuration", "error-unknown-participant", "error-unsupported", "error-file-not-found",
    "error-already-running", "error-check-busy", "error-check-timeout", "error-launcher-output",
    "error-launcher-unusable", "error-launcher-start", "error-shutting-down", "error-too-many-connections",
    "error-not-running", "time", "ws-time", "ws-late", "ws-control-trouble",
    "ws-pass", "ws-log-dropped", "ws-participant-crash", "ws-launcher-crash", "ws-bad-lines", "ws-bad-types",
    "ws-orphan", "ws-stop", "ws-force-stop", "ws-replay", "ws-resume", "ws-dropped", "ws-slow-client",
    "ws-resync", "ws-unauthorized", "ws-large-fields", "ws-loose-fields", "ws-kept-limit",
    "write", "ws-variables", "ws-variables-failed", "error-unknown-variable", "error-not-writable", "error-session-changed",
    "error-variables-not-ready", "error-invalid-watch", "dashboard", "dashboard-errors", "dashboard-none",
    "scenarios", "check-scenario", "error-scenario-not-listed", "ws-scenario", "recording", "error-scenario-running",
    "check-manual", "ws-manual", "ws-allowed", "connections", "check-connect", "run-connect",
    "error-target-not-listed", "error-unknown-network", "ws-availability", "ws-can",
    "config", "check-text", "describe", "error-text-too-large", "error-config-too-large", "error-config-unreadable",
    "save-config", "error-commands-changed", "error-config-changed", "error-save-disabled",
}


# Of these, the files are kept for one or two of each shape and for those that the docs, the client library's
# tests and the screen's tests read. The others are of a shape a kept file has: they are compared by what they
# show (an error's status and code; how a conversation ends), not kept as files.


def last_session(example: dict) -> dict:
    return [m["session"] for m in example["server"] if m["type"] == "session"][-1]


def ended(result: str, interrupted_by=None, problems: dict | None = None, states: list | None = None):
    def check(example: dict) -> None:
        s = last_session(example)
        assert (s["state"], s["result"]["result"], s["result"]["interrupted_by"]) == ("ended", result, interrupted_by)
        assert {p["code"] for p in s["problems"]} == set(problems or {})
        for code, n in (problems or {}).items():
            assert sum(p["code"] == code for p in s["problems"]) >= n
            assert sum(m["type"] == "error" and m["code"] == code for m in example["server"]) >= n
        if states is not None:
            assert [q["state"] for q in s["participants"]] == states
    return check


def resumed(example: dict) -> None:
    kinds = [m["type"] for m in example["server"]]
    assert kinds[0] == "hello" and kinds[-1] == "synced" and set(kinds[1:-1]) == {"event"}
    after = example["client"][0]["after_stream_seq"]
    assert all(m["stream_seq"] > after for m in example["server"][1:-1])


SHOWN = {
    "session-none": lambda e: (e["status"], e["response"]["session"], e["response"]["allowed"]["start"]) ==
    (200, None, {"ok": True, "reason": None, "message": None}),
    "dashboard-none": lambda e: e["status"] == 200 and e["response"]["found"] is False
    and e["response"]["dashboard"] is None,
    "ws-bad-types": ended("passed", problems={"bad-event": 9}),
    "ws-orphan": ended("passed", problems={"output-left-open": 1}),
    "ws-stop": ended("stopped", "stop command", states=["ended", "ended", "ended"]),
    "ws-force-stop": ended("stopped", "stop command", states=["ended", "ended", "killed"]),
    "ws-resume": resumed,
    # an error: its HTTP status (also as the table of errors in gui/protocol/README.md says)
    "error-unauthorized": 401, "error-forbidden-host": 403, "error-forbidden-origin": 403,
    "error-cors-not-allowed": 403, "error-not-found": 404, "error-method-not-allowed": 405, "error-too-large": 413,
    "error-unsupported-media-type": 415, "error-invalid-json": 400, "error-invalid-field": 400,
    "error-invalid-path": 400, "error-outside-root": 400, "error-not-a-configuration": 400,
    "error-unknown-participant": 400, "error-unsupported": 400, "error-file-not-found": 404, "error-check-busy": 503,
    "error-check-timeout": 504, "error-launcher-output": 502, "error-launcher-unusable": 503,
    "error-launcher-start": 502, "error-shutting-down": 503, "error-too-many-connections": 503,
    "error-not-running": 409, "error-unknown-variable": 400, "error-variables-not-ready": 409,
    "error-unknown-network": 400, "error-text-too-large": 413, "error-config-too-large": 413,
    "error-config-changed": 409, "error-save-disabled": 403,
}


# The table of errors in gui/protocol/README.md and in its Japanese page: page -> {code: HTTP status}
ERROR_TABLES = {page.relative_to(REPOSITORY).as_posix():
                {code: int(status) for status, code in re.findall(r"^\| (\d{3}) \| `([a-z-]+)` \|",
                                                                  page.read_text(encoding="utf-8"), re.MULTILINE)}
                for page in manual_pages("gui/protocol/README.md")}


def shown(name: str, example: dict) -> None:
    """What an example that is not kept as a file shows: an error's status and code (its name after error-), and
    a message; for the others, what SHOWN says."""
    check = SHOWN[name]
    if isinstance(check, int):
        error = example["response"]["error"]
        code = name.removeprefix("error-")
        assert (example["status"], error["code"]) == (check, code), example
        assert isinstance(error["message"], str) and error["message"], example
        for page, table in ERROR_TABLES.items():
            assert table.get(code) == check, f"{page} says {code} is {table.get(code)}"
        return
    assert check(example) is not False, f"{name}: {json.dumps(example)[:2000]}"


@pytest.fixture(autouse=True)
def no_heartbeat(monkeypatch) -> None:
    """The examples are compared as they are: a heartbeat comes when the machine is slow, so the stand-in writes none,
    and while it waits for a command it does not run on (no time events that depend on timing)."""
    monkeypatch.setenv("REPLAY_HEARTBEAT_MS", "0")
    monkeypatch.setenv("REPLAY_RUN_ON", "0")
    monkeypatch.setenv("REPLAY_NO_SLEEPERS", "1")


class Normalizer:
    def __init__(self, gui, paths: dict[str, str] | None = None):
        self.pids: dict[int, int] = {}
        self.paths = {str(REPLAY): "/path/to/vehicle_sil_launch", str(CONFIGS): "/path/to/root",
                      f"127.0.0.1:{gui.port}": "127.0.0.1:8765", **(paths or {})}
        self.token = gui.token

    def __call__(self, value, key=None):
        if isinstance(value, dict):
            assert "snapshot_rev" not in value, value
            assert "problem_seq" not in value, value
            assert "event_seq" not in value, value
            out = {k: self(v, k) for k, v in value.items()}
            if "vehicle_sil_gui" in out and isinstance(out.get("version"), str):
                assert out["vehicle_sil_gui"] == 7, out
                assert out["version"] == __version__, out
                out["version"] = "<version>"
            if "vehicle_sil" in out and isinstance(out["vehicle_sil"], str):
                if "vehicle_sil_launch" in out:
                    assert out["vehicle_sil"] == __version__, out
                else:
                    assert SEMVER_RE.fullmatch(out["vehicle_sil"]), out["vehicle_sil"]
                out["vehicle_sil"] = "<version>"
            if isinstance(out.get("seq"), int) and "t_ms" in out:
                out["t_ms"] = out["seq"] * 10
            if isinstance(out.get("last_seq"), int) and "last_t_ms" in out:
                out["last_t_ms"] = out["last_seq"] * 10
            # How fast it went in real time (a time event, the result's timing)
            if "actual_speed" in out:
                out["actual_speed"] = None if out["actual_speed"] is None else 1.5
            if isinstance(out.get("wall_ms"), int):
                out["wall_ms"] = 1000
            if isinstance(out.get("paused_ms"), int) and out["paused_ms"] > 0:
                out["paused_ms"] = 500
            return out
        if isinstance(value, list):
            return [self(v) for v in value]
        if key == "pid" and isinstance(value, int):
            return self.pids.setdefault(value, 10001 + len(self.pids))
        if key == "instance" and isinstance(value, str):
            return "0123456789abcdef"
        if key in ("run_id", "id") and isinstance(value, str):
            m = re.fullmatch(r"[0-9a-f]{16}-(\d+)", value)
            if m:
                return m.group(1)
        if key in ("started_at", "ended_at") and isinstance(value, str):
            return "2026-01-01T00:00:00.000Z" if key == "started_at" else "2026-01-01T00:00:01.000Z"
        if key == "url" and isinstance(value, str) and value.startswith("panels/"):
            return re.sub(r"^panels/[^/]+/", "panels/<key>/", value)  # the server's panel key
        if key == "modified" and isinstance(value, str):
            return "2026-01-01T00:00:00Z"
        if isinstance(value, str):
            for real, fixed in self.paths.items():
                value = value.replace(real, fixed)
            value = value.replace(f"pid {self.pid_in_log(value)}", "pid 10099") if "pid " in value else value
            value = re.sub(r"\b[0-9a-f]{16}-(\d+)\b", r"\1", value)
            value = re.sub(r'"t_ms":\s*\d+', '"t_ms":0', value)  # a raw line in a problem's detail
            value = re.sub(r"127\.0\.0\.1:(?!8765\b)\d+", "127.0.0.1:8510", value)  # a run's control server
            # The file a scenario run's timeline is written to (in the server's temporary directory)
            value = re.sub(r"\S*vehicle-sil-gui-timelines-[^/\\]+[/\\][0-9a-f]+\.timeline\.json",
                           "/path/to/vehicle-sil-gui-timelines/run.timeline.json", value)
            assert self.token not in value, "the token must not appear in any response"
        return value

    @staticmethod
    def pid_in_log(text: str) -> str:
        import re
        m = re.search(r"pid (\d+)", text)
        return m.group(1) if m else "-"


_STREAM_SEQ_TYPES = frozenset({
    "hello", "synced", "session", "event", "allowed", "runtime",
    "variables", "operation", "availability", "can_status",
})

_NO_STREAM_SEQ_TYPES = frozenset({"values", "dropped", "resync", "can_frames"})

EXPORTED_EXAMPLES = frozenset(EXAMPLES - set(SHOWN))


@lru_cache(maxsize=1)
def _pydantic_route_models() -> tuple[dict[tuple[str, str], type], dict[tuple[str, str], object]]:
    specs = route_specs()
    resp_models = {
        (spec.method, spec.path): spec.response_model
        for spec in specs
        if spec.response_model is not None
    }
    req_models = {
        (spec.method, spec.path): spec.request_model
        for spec in specs
        if spec.request_model is not None
    }
    return resp_models, req_models


@lru_cache(maxsize=1)
def _rendered_protocol() -> dict[str, str]:
    return render_openapi_all()


@lru_cache(maxsize=1)
def _openapi_document() -> dict:
    return yaml.safe_load(_rendered_protocol()["openapi.yaml"])


@lru_cache(maxsize=1)
def _contract_validators() -> dict[str, jsonschema.Draft202012Validator]:
    rendered = _rendered_protocol()
    openapi_doc = _openapi_document()
    uri = "urn:vehicle-sil:gui:openapi"
    registry = Registry().with_resource(uri, DRAFT202012.create_resource(openapi_doc))
    validators: dict[str, jsonschema.Draft202012Validator] = {
        "TimeCommandRequest": jsonschema.Draft202012Validator(
            {"$ref": f"{uri}#/components/schemas/TimeCommandRequest"}, registry=registry
        ),
        "TimeCommandAck": jsonschema.Draft202012Validator(
            {"$ref": f"{uri}#/components/schemas/TimeCommandAck"}, registry=registry
        ),
        "ErrorResponse": jsonschema.Draft202012Validator(
            {"$ref": f"{uri}#/components/schemas/ErrorResponse"}, registry=registry
        ),
        "RunTarget": jsonschema.Draft202012Validator(
            {"$ref": f"{uri}#/components/schemas/RunTarget"}, registry=registry
        ),
        "WsCommandEvent": jsonschema.Draft202012Validator(
            json.loads(rendered["schemas/ws-command-event.schema.json"])
        ),
        "WsServerMessage": jsonschema.Draft202012Validator(
            json.loads(rendered["schemas/ws-server.schema.json"])
        ),
        "WsClientMessage": jsonschema.Draft202012Validator(
            json.loads(rendered["schemas/ws-client.schema.json"])
        ),
        "CliReadyMessage": jsonschema.Draft202012Validator(
            json.loads(rendered["schemas/cli-json.schema.json"])
        ),
        "Timeline": (
            lambda s: jsonschema.validators.validator_for(s)(s)
        )(json.loads(TIMELINE_SCHEMA_PATH.read_text(encoding="utf-8"))),
    }
    def _with_uri(schema: dict) -> dict:
        if isinstance(schema.get("$ref"), str) and schema["$ref"].startswith("#"):
            return {"$ref": f"{uri}{schema['$ref']}"}
        return schema

    for path, methods in openapi_doc["paths"].items():
        for method, op in methods.items():
            op_key = f"{method.upper()} {path}"
            if "requestBody" in op:
                req_schema = _with_uri(op["requestBody"]["content"]["application/json"]["schema"])
                validators[f"req:{op_key}"] = jsonschema.Draft202012Validator(req_schema, registry=registry)
            ok_content = op["responses"]["200"]["content"]
            if "application/json" in ok_content:
                resp_schema = _with_uri(ok_content["application/json"]["schema"])
                validators[f"resp:{op_key}"] = jsonschema.Draft202012Validator(resp_schema, registry=registry)
    return validators


def _assert_schema(validator: jsonschema.Draft202012Validator, instance: object, label: str) -> None:
    try:
        validator.validate(instance)
    except jsonschema.ValidationError as exc:
        raise AssertionError(f"{label}: schema validation failed: {exc.message}") from exc


def _openapi_route_path(raw_path: str) -> str:
    clean = "/" + raw_path.split("?", 1)[0].lstrip("/")
    if clean.startswith("/api/timeline/"):
        return "/api/timeline/{run_id}"
    return clean


def _validate_http_contracts(name: str, example: dict) -> None:
    if "request" not in example:
        return
    validators = _contract_validators()
    req = example["request"]
    method = req.get("method", "").upper()
    route_path = _openapi_route_path(req.get("path", ""))
    op_key = f"{method} {route_path}"
    status = example["status"]
    resp = example["response"]
    if status >= 400 and isinstance(resp, dict) and "error" in resp:
        _assert_schema(validators["ErrorResponse"], resp, f"{name} error response")
        op = _openapi_document()["paths"].get(route_path, {}).get(method.lower())
        if op is not None:
            assert str(status) in op["responses"], (name, op_key, status, sorted(op["responses"]))
        if status not in (400, 413, 415) and isinstance(req.get("body"), dict):
            req_v = validators.get(f"req:{op_key}")
            if req_v is not None:
                _assert_schema(req_v, req["body"], f"{name} request ({op_key})")
        return
    if status == 200:
        req_v = validators.get(f"req:{op_key}")
        if req_v is not None and isinstance(req.get("body"), dict):
            _assert_schema(req_v, req["body"], f"{name} request ({op_key})")
        resp_v = validators.get(f"resp:{op_key}")
        assert resp_v is not None, (name, f"missing OpenAPI response schema for {op_key}")
        _assert_schema(resp_v, resp, f"{name} response ({op_key})")
        if route_path == "/api/timeline/{run_id}":
            _assert_schema(validators["Timeline"], resp, f"{name} timeline schema")


def _validate_ws_event_payload(name: str, ev: object, *, is_live: bool = False) -> None:
    assert isinstance(ev, dict) and isinstance(ev.get("event"), str), (name, ev)
    assert type(ev.get("seq")) is int and ev["seq"] >= 0, (name, ev)
    if name == "ws-loose-fields":
        return
    kind = ev["event"]
    if is_live and kind != "mystery":
        validate_events_v4_event(ev)
    if kind == "run_start":
        assert "timeline" not in ev, (name, ev)
    elif kind == "state":
        _validate_run_state({k: v for k, v in ev.items() if k not in ("event", "seq", "t_ms", "run")}, envelope=False)
    elif kind == "result" and "status" in ev:
        assert isinstance(ev.get("launcher_ends"), bool), (name, ev)
        _validate_status_members(ev["status"], exact_keys=True)


def _validate_protocol_v5_example(name: str, example: dict, *, is_live: bool = False) -> None:
    """Validates HTTP/WS structural contracts via generated schemas and behavioral invariants (ordering/replay)."""
    _validate_http_contracts(name, example)
    if "server" not in example:
        return
    validators = _contract_validators()
    for idx, cmsg in enumerate(example.get("client", [])):
        _assert_schema(validators["WsClientMessage"], cmsg, f"{name} client[{idx}]")
    messages = example["server"]
    assert isinstance(messages, list) and messages, name
    in_replay = False
    hello_seq: int | None = None
    last_replay_seq: int | None = None
    last_live_seq: int | None = None
    for idx, msg in enumerate(messages):
        assert isinstance(msg, dict) and isinstance(msg.get("type"), str), (name, idx, msg)
        assert "snapshot_rev" not in msg and "problem_seq" not in msg and "event_seq" not in msg, (name, msg)
        mtype = msg["type"]
        if not (name == "ws-loose-fields" and mtype == "event"):
            _assert_schema(validators["WsServerMessage"], msg, f"{name} server[{idx}]")
        if mtype in _NO_STREAM_SEQ_TYPES:
            assert "stream_seq" not in msg, (name, msg)
        elif mtype in _STREAM_SEQ_TYPES:
            sseq = msg["stream_seq"]
            if mtype == "hello":
                hello_seq = sseq
                in_replay = True
                last_replay_seq = None
                last_live_seq = None
            elif mtype == "synced":
                if hello_seq is not None:
                    assert sseq >= hello_seq, (name, hello_seq, msg)
                if last_replay_seq is not None:
                    assert sseq >= last_replay_seq, (name, last_replay_seq, msg)
                in_replay = False
                last_live_seq = sseq
            elif in_replay:
                if hello_seq is not None:
                    assert sseq <= hello_seq, (name, hello_seq, msg)
                assert last_replay_seq is None or sseq > last_replay_seq, (name, last_replay_seq, msg)
                last_replay_seq = sseq
            else:
                assert last_live_seq is None or sseq > last_live_seq, (name, last_live_seq, msg)
                last_live_seq = sseq
        elif mtype == "error" and "stream_seq" in msg:
            sseq = msg["stream_seq"]
            if in_replay:
                if hello_seq is not None:
                    assert sseq <= hello_seq, (name, hello_seq, msg)
                assert last_replay_seq is None or sseq > last_replay_seq, (name, last_replay_seq, msg)
                last_replay_seq = sseq
            else:
                assert last_live_seq is None or sseq > last_live_seq, (name, last_live_seq, msg)
                last_live_seq = sseq

        if mtype == "event":
            _validate_ws_event_payload(name, msg["event"], is_live=is_live)
            if name != "ws-loose-fields" and msg["event"].get("event") == "command":
                _assert_schema(validators["WsCommandEvent"], msg, f"{name} server[{idx}] command event")
        elif mtype in ("hello", "session") and msg.get("session") and msg["session"].get("launcher_state") is not None:
            ls = msg["session"]["launcher_state"]
            _validate_run_state({k: v for k, v in ls.items() if k != "seq"}, envelope=False)


def _validate_pydantic_models(name: str, example: dict) -> None:
    """Validates HTTP request/response and WS client/server payloads against Pydantic typed models."""
    from pydantic import ValidationError

    if "server" in example:
        for idx, cmsg in enumerate(example.get("client", [])):
            if name in ("error-invalid-watch", "ws-variables") and cmsg.get("type") == "watch" and cmsg.get("period_ms") == 5:
                with pytest.raises(ValidationError):
                    C.WS_CLIENT_MESSAGE_ADAPTER.validate_python(cmsg)
            else:
                C.WS_CLIENT_MESSAGE_ADAPTER.validate_python(cmsg)
        for idx, msg in enumerate(example["server"]):
            C.WS_SERVER_MESSAGE_ADAPTER.validate_python(msg)
            if name != "ws-loose-fields" and msg.get("type") == "event" and msg["event"].get("event") == "command":
                C.WsCommandEventMessage.model_validate(msg)
        return
    if "request" not in example:
        return
    resp_models, req_models = _pydantic_route_models()
    req = example["request"]
    method = req["method"].upper()
    route_path = _openapi_route_path(req["path"])
    route = (method, route_path)
    status = example["status"]
    resp = example["response"]
    if status >= 400 and isinstance(resp, dict) and "error" in resp:
        C.ErrorResponse.model_validate(resp)
        return
    if status == 200:
        if route == ("GET", "/api/timeline/{run_id}"):
            _assert_schema(_contract_validators()["Timeline"], resp, f"{name} timeline model check")
        else:
            resp_models[route].model_validate(resp)
        if "body" in req and isinstance(req["body"], dict):
            if route == ("POST", "/api/time"):
                C.TIME_COMMAND_REQUEST_ADAPTER.validate_python(req["body"])
            elif route == ("POST", "/api/check"):
                req_model = C.CheckTextRequest if "text" in req["body"] else C.CheckFileRequest
                req_model.model_validate(req["body"])
            elif route in req_models:
                req_models[route].model_validate(req["body"])


def _assert_http_error(
    status: int, code: str, *, detail_keys: set[str] | None = None,
    detail_is_none: bool = False,
):
    def check(example: dict) -> None:
        assert example["status"] == status, example
        err = example["response"]["error"]
        assert err["code"] == code, example
        assert isinstance(err["message"], str) and err["message"], example
        for page, table in ERROR_TABLES.items():
            assert table.get(code) == status, f"{page} says {code} is {table.get(code)}"
        detail = err.get("detail")
        if detail_is_none:
            assert detail is None, example
        if detail_keys is not None:
            assert isinstance(detail, dict) and detail_keys <= set(detail.keys()), example
    return check


def _assert_check(
    file: str, result: str, exit_code: int, *,
    parts: list[tuple[str, bool, bool]] | None = None,
    has_scenario: bool = False,
    connect_target: tuple[str, str] | None = None,
    require_engine_vars: bool = False,
    min_errors: int = 0,
):
    def check(example: dict) -> None:
        assert example["status"] == 200, example
        resp = example["response"]
        assert (resp["file"], resp["exit_code"]) == (file, exit_code), resp
        chk = resp["check"]
        assert (chk["vehicle_sil_check"], chk["file"], chk["result"]) == (2, file, result), chk
        assert chk["errors"] >= min_errors, chk
        if parts is not None:
            assert [(p["name"], p["enabled"], p["manual"]) for p in chk["participants"]] == parts, chk["participants"]
        if has_scenario:
            assert isinstance(chk.get("scenario"), dict) and chk["scenario"]["steps"] >= 1, chk
        else:
            assert chk.get("scenario") is None, chk
        if connect_target is not None:
            net_name, target = connect_target
            net = next(n for n in chk["networks"] if n["name"] == net_name)
            assert net["outside"] is not None and net["outside"].get("target") == target, net
            assert chk.get("time_lock") is not None, chk
        if require_engine_vars:
            eng = next(p for p in chk["participants"] if p["name"] == "Engine")
            var_names = {v["name"] for v in eng["variables"]}
            assert {"ecu.connected", "engine.demand", "engine.speed", "engine.mode"} <= var_names, var_names
    return check


def _assert_app(example: dict) -> None:
    assert example["status"] == 200
    resp = example["response"]
    assert resp["vehicle_sil_gui"] == 7 and resp["instance"] == "0123456789abcdef"
    assert resp["root"] == "/path/to/root" and resp["initial_file"] is None
    launcher = resp["launcher"]
    assert launcher["usable"] is True and launcher["problems"] == []
    ver = launcher["version"]
    assert ver["vehicle_sil_launch"] == 1 and ver["formats"]["events"] == 4
    assert set(REQUIRED_FEATURES) <= set(ver["features"])
    assert "variables" not in resp
    assert resp["limits"]["log_lines_per_source"] == 2000


def _assert_configs(example: dict) -> None:
    assert example["status"] == 200
    resp = example["response"]
    assert resp["root"] == "/path/to/root" and resp["truncated"] is False
    paths = {entry["path"] for entry in resp["files"]}
    assert {"simulation.yaml", "forever.yaml", "check-error.yaml"} <= paths


def _assert_config(example: dict) -> None:
    assert example["status"] == 200
    resp = example["response"]
    assert resp["file"] == "simulation.yaml"
    assert "vehicle_sil_simulation: 3" in resp["text"]
    assert re.fullmatch(r"[0-9a-f]{64}", resp["stamp"])


def _assert_save_config(example: dict) -> None:
    assert example["status"] == 200
    resp = example["response"]
    assert resp["file"] == "simulation.yaml" and re.fullmatch(r"[0-9a-f]{64}", resp["stamp"])
    assert resp["stamp"] != example["request"]["body"]["stamp"]


def _assert_connections(example: dict) -> None:
    assert example["status"] == 200
    resp = example["response"]
    assert (resp["file"], resp["network"], resp["exit_code"]) == ("connect.yaml", "ETH_EXT", 0)
    conn = resp["connections"]
    assert (conn["vehicle_sil_connections"], conn["file"], conn["result"]) == (1, "connect.yaml", "listed")
    assert len(conn["networks"]) >= 1
    assert any(t["usable"] for n in conn["networks"] for t in n["list"]["targets"])


def _assert_dashboard(example: dict) -> None:
    assert example["status"] == 200
    resp = example["response"]
    assert (resp["file"], resp["path"], resp["found"], resp["errors"]) == (
        "simulation.yaml", "simulation.dashboard.yaml", True, [],
    )
    assert isinstance(resp["dashboard"], dict) and resp["dashboard"]["sections"]


def _assert_dashboard_errors(example: dict) -> None:
    assert example["status"] == 200
    resp = example["response"]
    assert (resp["file"], resp["path"], resp["found"], resp["dashboard"]) == (
        "bench.yaml", "bench.dashboard.yaml", True, None,
    )
    assert len(resp["errors"]) >= 2


def _assert_scenarios(example: dict) -> None:
    assert example["status"] == 200
    resp = example["response"]
    assert (resp["file"], resp["directory"], resp["found"], resp["truncated"]) == (
        "simulation.yaml", "scenarios", True, False,
    )
    assert {s["path"] for s in resp["scenarios"]} >= {"scenarios/fails.yaml", "scenarios/throttle.yaml"}


def _assert_recording(example: dict) -> None:
    assert example["status"] == 200
    rec = example["response"]["recording"]
    assert rec["available"] is True and rec["writes"] >= 1 and "engine.demand" in rec["yaml"]


def _assert_timeline(example: dict) -> None:
    assert example["status"] == 200
    resp = example["response"]
    assert (resp["vehicle_sil_timeline"], resp["file"]) == (4, "simulation.yaml")
    assert "stage" not in resp and "recorded_to_ms" in resp and "recorded_to_ms" not in resp["scenario"]
    assert resp["scenario"]["file"] == "scenarios/fails.yaml" and resp["scenario"]["status"] == "failed"
    assert len(resp["steps"]) == 3 and len(resp["variables"]) >= 2


def _assert_session_http(state: str, file: str, *, allowed_start: bool, result: str | None = None):
    def check(example: dict) -> None:
        assert example["status"] == 200
        resp = example["response"]
        assert resp["instance"] == "0123456789abcdef"
        assert resp["allowed"]["start"]["ok"] is allowed_start
        s = resp["session"]
        assert (s["state"], s["file"], s["launcher"]["running"]) == (state, file, state == "running")
        if result is None:
            assert s["result"] is None
        else:
            assert s["result"]["result"] == result
    return check


def _assert_run_ack(expected_file: str, *, expect_connect: bool = False):
    def check(example: dict) -> None:
        assert example["status"] == 200
        assert example["request"]["body"]["file"] == expected_file
        if expect_connect:
            assert example["request"]["body"].get("connect") == {"ETH_EXT": "fake0"}
        assert example["response"] == {"instance": "0123456789abcdef", "run_id": "1"}
    return check


def _assert_stop_ack(expected_force: bool):
    def check(example: dict) -> None:
        assert example["status"] == 200
        assert example["request"]["body"]["force"] is expected_force
        assert example["response"] == {"instance": "0123456789abcdef", "run_id": "1"}
    return check


def _ws_events(example: dict) -> list[dict]:
    return [m["event"] for m in example["server"] if m["type"] == "event"]


def _assert_ws_pass(example: dict) -> None:
    srv = example["server"]
    assert [m["type"] for m in srv[:2]] == ["hello", "synced"] and srv[0]["session"] is None
    ended("passed", states=["ended", "ended", "ended"])(example)
    ev_kinds = {e["event"] for e in _ws_events(example)}
    assert {"run_start", "check", "registry", "participant", "control_link", "phase", "state", "time", "log", "result"} <= ev_kinds
    s = last_session(example)
    assert s["result"]["ok"] is True and s["result"]["end"] == "completed" and len(s["result"]["participants"]) == 3


def _assert_ws_scenario(example: dict) -> None:
    ended("failed", states=["ended", "ended", "ended"])(example)
    steps = [e for e in _ws_events(example) if e["event"] == "scenario_step"]
    assert [(st["index"], st["status"]) for st in steps] == [(1, "running"), (1, "passed"), (2, "running"), (2, "failed")]
    assert steps[-1]["code"] == "scenario-failed"
    session_frames = [m for m in example["server"] if m["type"] == "session"]
    assert all("timelines" not in m for m in session_frames[:-1])
    end_frame = session_frames[-1]
    s = end_frame["session"]
    assert s["scenario"]["file"] == "scenarios/fails.yaml" and s["scenario"]["status"] == "failed"
    assert s["scenario"]["step_count"] == 3 and "timeline_url" not in s["scenario"]
    assert s["timeline_url"] == "api/timeline/1"
    assert len(end_frame["timelines"]) == 1
    assert end_frame["timelines"][0]["run_id"] == "1"
    assert end_frame["timelines"][0]["timeline_url"] == "api/timeline/1"
    assert end_frame["timelines"][0]["status"] == "failed"
    assert end_frame["timelines"][0]["ended_at"] == s["ended_at"]


def _assert_ws_manual(example: dict) -> None:
    ended("passed", states=["ended", "joined"])(example)
    manual_evs = [e for e in _ws_events(example) if e["event"] == "participant" and e.get("state") == "manual"]
    assert manual_evs and {"command", "working_directory", "command_line"} <= set(manual_evs[0])


def _assert_ws_time(example: dict) -> None:
    ended("stopped", "stop command", states=["ended", "ended", "disabled"])(example)
    cmds = [e for e in _ws_events(example) if e["event"] == "command"]
    assert any(c["command"] == "step" and c["accepted"] is True and c.get("ms") == 25 for c in cmds)
    assert sum(1 for c in cmds if c["accepted"] is False and c.get("reason") == "not-paused") == 1
    states = [e for e in _ws_events(example) if e["event"] == "state"]
    assert any(st["speed"] == "max" and st["paused"] is True for st in states)
    assert any(st["speed"] == 1 and st["paused"] is False for st in states)
    s = last_session(example)
    assert s["result"]["timing"]["speed"] == 1 and s["result"]["timing"]["time_step_ms"] == 5


def _assert_ws_late(example: dict) -> None:
    ended("stopped", "stop command", states=["ended", "ended"])(example)
    evs = _ws_events(example)
    assert any(e["event"] == "time" and e.get("late_ms") == 200 and e.get("slipped_ms") == 200 for e in evs)
    assert any(e["event"] == "time" and e.get("late_steps") == 1 and e.get("max_late_ms") == 200 for e in evs)
    assert any(e["event"] == "finding" and e.get("code") == "behind-real-time" for e in evs)
    assert last_session(example)["result"]["timing"] is not None


def _assert_ws_control_trouble(example: dict) -> None:
    ended("passed", states=["ended", "ended", "ended", "ended"])(example)
    links = [(e["name"], e["state"], e.get("version")) for e in _ws_events(example) if e["event"] == "control_link"]
    assert links == [
        ("Engine", "no_hello", None),
        ("Dashboard", "version_mismatch", 1),
        ("Gauge", "not_offered", None),
        ("Logger", "none", None),
    ]
    s = last_session(example)
    assert [p["control_link"]["state"] for p in s["participants"]] == ["no_hello", "version_mismatch", "not_offered", "none"]
    assert [p["control_link"]["state"] for p in s["result"]["participants"]] == ["no_hello", "version_mismatch", "not_offered", "none"]


def _assert_ws_launcher_crash(example: dict) -> None:
    s = last_session(example)
    assert (s["state"], s["launcher"]["running"], s["result"]) == ("ended", False, None)
    assert [p["state"] for p in s["participants"]] == ["joined", "joined", "started"]
    assert {p["code"] for p in s["problems"]} == {"launcher-stderr", "no-result"}
    err_codes = [m["code"] for m in example["server"] if m["type"] == "error"]
    assert "launcher-stderr" in err_codes and "no-result" in err_codes


def _assert_ws_bad_lines(example: dict) -> None:
    ended("passed", problems={"launcher-output": 2, "seq-gap": 1}, states=["ended", "ended", "ended"])(example)
    assert any(e["event"] == "mystery" for e in _ws_events(example))


def _assert_ws_log_dropped(example: dict) -> None:
    ended("passed", states=["ended", "ended", "ended"])(example)
    dropped_evs = [e for e in _ws_events(example) if e["event"] == "log_dropped"]
    assert dropped_evs and dropped_evs[0]["count"] > 0
    assert any(info["dropped"] > 0 for info in last_session(example)["log"].values())


def _assert_ws_large_fields(example: dict) -> None:
    ended("passed", problems={"kept-limit": 1}, states=["ended", "ended", "ended"])(example)
    eng = next(p for p in last_session(example)["participants"] if p["name"] == "Engine")
    assert eng["omitted_fields"] == ["command"]


def _assert_ws_loose_fields(example: dict) -> None:
    ended("passed", states=["ended", "ended", "ended"])(example)
    evs = _ws_events(example)
    assert any(e["event"] == "finding" and e.get("severity") == "note" and "code" not in e for e in evs)
    assert any(e["event"] == "participant" and e.get("signal") == 9 and e.get("message") == 123 for e in evs)
    assert any(e["event"] == "log" and "t_ms" not in e for e in evs)
    assert any(e["event"] == "registry" and e.get("uri") is None for e in evs)


def _assert_ws_variables(example: dict) -> None:
    ended("stopped", "stop command", states=["ended", "ended", "disabled"])(example)
    srv = example["server"]
    var_states = [m["variables"]["state"] for m in srv if m["type"] == "variables"]
    assert var_states[:2] == ["connecting", "ready"] and var_states[-1] == "ended"
    vals = [m for m in srv if m["type"] == "values"]
    assert any(m["sim_ms"] == 200 and m["paused"] is True and m["peers"]["Engine"]["values"]["engine.demand"] == 40 for m in vals)
    ops = [(m["seq"], m["state"], m["done"]) for m in srv if m["type"] == "operation"]
    assert ops == [(1, "queued", False), (1, "applied", True)]
    assert [m["code"] for m in srv if m["type"] == "error"] == ["invalid-watch"]


def _assert_ws_variables_failed(example: dict) -> None:
    srv = example["server"]
    assert [m["type"] for m in srv] == ["variables", "variables", "variables"]
    assert [m["variables"]["state"] for m in srv] == ["connecting", "connecting", "failed"]
    assert "cannot be reached" in (srv[1]["variables"]["reason"] or "")
    assert "cannot be reached" in (srv[2]["variables"]["reason"] or "")


def _assert_ws_availability(example: dict) -> None:
    srv = example["server"]
    assert [m["type"] for m in srv] == ["variables", "variables", "availability", "operation", "operation", "variables"]
    assert srv[2]["peers"]["Engine"] == {"engine.demand": "inactive", "engine.speed": "active"}
    assert (srv[3]["state"], srv[4]["state"], srv[4]["done"]) == ("queued", "applied", True)


def _assert_ws_can(example: dict) -> None:
    srv = example["server"]
    types = [m["type"] for m in srv]
    assert "can_status" in types and "can_frames" in types
    assert not any(m["type"] == "event" and m["event"]["event"] in ("can_status", "can_batch", "can_dropped") for m in srv)
    statuses = [m["can"]["state"] for m in srv if m["type"] == "can_status"]
    assert statuses[0] == "recording" and statuses[-1] == "ended"
    batches = [m for m in srv if m["type"] == "can_frames"]
    assert any(len(b["frames"]) >= 3 and b["networks"] == ["J1939_CAN"] for b in batches)
    assert any(c.get("type") == "watch_can" for c in example["client"])
    assert any(c.get("type") == "unwatch_can" for c in example["client"])


def _assert_ws_allowed(example: dict) -> None:
    srv = [m for m in example["server"] if m["type"] != "runtime"]
    assert [m["type"] for m in srv] == ["hello", "synced", "allowed", "allowed"]
    assert srv[0]["allowed"]["start"]["ok"] is True
    assert srv[2]["allowed"]["start"] == {"ok": False, "reason": "starting", "message": srv[2]["allowed"]["start"]["message"]}
    assert srv[3]["allowed"]["start"]["ok"] is True


def _assert_ws_replay(example: dict) -> None:
    srv = example["server"]
    assert srv[0]["type"] == "hello" and srv[-1]["type"] == "synced"
    assert srv[0]["session"]["state"] == "ended" and srv[0]["session"]["result"]["result"] == "passed"
    assert srv[0]["replay"] == {"after_stream_seq": None}
    assert len(srv) > 2 and all(m["type"] == "event" and m["event"]["event"] == "log" for m in srv[1:-1])


def _assert_ws_dropped(example: dict) -> None:
    srv = example["server"]
    assert [m["type"] for m in srv] == ["hello", "dropped", "event", "synced"]
    assert srv[0]["replay"] == {"after_stream_seq": 20}
    assert srv[1]["reason"] == "not-kept" and srv[1]["log"]
    assert srv[2]["event"]["event"] == "log"


def _assert_ws_kept_limit(example: dict) -> None:
    srv = example["server"]
    assert [m["type"] for m in srv] == ["hello", "synced"]
    s = srv[0]["session"]
    assert s["state"] == "ended" and s["findings_omitted"] > 0
    assert "participants" not in s["result"] and s["result"]["result"] == "passed"
    assert {p["detail"]["what"] for p in s["problems"] if p["code"] == "kept-limit"} >= {"findings", "result"}


def _assert_ws_resync(example: dict) -> None:
    srv = example["server"]
    assert len(srv) == 1 and srv[0]["type"] == "resync" and srv[0]["reason"] == "slow-client"


def _assert_ws_slow_client(example: dict) -> None:
    srv = example["server"]
    assert len(srv) == 1 and srv[0]["type"] == "dropped"
    assert srv[0]["reason"] == "slow-client" and srv[0]["log"] == {"Engine": 1000} and srv[0]["events"] == 0


def _assert_ws_unauthorized(example: dict) -> None:
    assert example["client"] == [{"type": "auth", "token": "wrong"}]
    srv = example["server"]
    assert len(srv) == 1 and srv[0]["type"] == "error" and srv[0]["code"] == "unauthorized"


def _assert_ws_invalid_watch(example: dict) -> None:
    assert len(example["client"]) == 1 and example["client"][0]["type"] == "watch"
    srv = example["server"]
    assert len(srv) == 1 and srv[0]["type"] == "error" and srv[0]["code"] == "invalid-watch"
    assert "stream_seq" not in srv[0]


SEMANTIC_CHECKS = {
    # 37 HTTP scenarios
    "app": _assert_app,
    "configs": _assert_configs,
    "prepare": lambda e: e["status"] == 200 and e["response"] == {"instance": "0123456789abcdef"},
    "timeline": _assert_timeline,
    "session-running": _assert_session_http("running", "ignore-stop.yaml", allowed_start=False),
    "session-ended": _assert_session_http("ended", "simulation.yaml", allowed_start=True, result="passed"),
    "check-passed": _assert_check("simulation.yaml", "passed", 0, parts=[("Engine", True, False), ("Dashboard", True, False), ("Logger", True, False)], require_engine_vars=True),
    "check-disabled": _assert_check("simulation.yaml", "passed", 0, parts=[("Engine", True, False), ("Dashboard", False, False), ("Logger", True, False)]),
    "check-failed": _assert_check("check-error.yaml", "failed", 1, parts=[("Engine", True, False), ("Dashboard", True, False), ("Logger", True, False)], min_errors=1),
    "check-manual": _assert_check("simulation.yaml", "passed", 0, parts=[("Engine", True, False), ("Dashboard", True, True), ("Logger", True, False)]),
    "check-scenario": _assert_check("simulation.yaml", "passed", 0, parts=[("Engine", True, False), ("Dashboard", True, False), ("Logger", True, False)], has_scenario=True),
    "check-connect": _assert_check("connect.yaml", "passed", 0, parts=[("Engine", True, False), ("Dashboard", True, False)], connect_target=("ETH_EXT", "fake0")),
    "check-text": _assert_check("simulation.yaml", "passed", 0, parts=[("Engine", True, False), ("Dashboard", True, False), ("Logger", True, False)], require_engine_vars=True),
    "describe": _assert_check("simulation.yaml", "passed", 0, parts=[("Engine", True, False), ("Dashboard", True, False), ("Logger", True, False)]),
    "config": _assert_config,
    "save-config": _assert_save_config,
    "connections": _assert_connections,
    "scenarios": _assert_scenarios,
    "dashboard": _assert_dashboard,
    "dashboard-errors": _assert_dashboard_errors,
    "recording": _assert_recording,
    "run": _assert_run_ack("ignore-stop.yaml"),
    "run-connect": _assert_run_ack("connect.yaml", expect_connect=True),
    "stop": _assert_stop_ack(False),
    "stop-force": _assert_stop_ack(True),
    "stop-ended": _assert_stop_ack(False),
    "time": lambda e: e["status"] == 200 and e["response"] == {"run_id": "1", "command": {"command": "step", "ms": 25}},
    "write": lambda e: e["status"] == 200 and e["response"] == {
        "run_id": "1",
        "operation": 1,
        "all_queued": True,
        "operation_record": {
            "seq": 1,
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
            },
        },
    },
    "error-already-running": _assert_http_error(409, "already-running", detail_is_none=True),
    "error-check-failed": _assert_http_error(422, "check-failed", detail_keys={"result", "findings"}),
    "error-commands-changed": _assert_http_error(403, "commands-changed", detail_keys={"result", "commands", "findings"}),
    "error-config-unreadable": _assert_http_error(422, "config-unreadable", detail_is_none=True),
    "error-not-writable": _assert_http_error(400, "not-writable", detail_keys={"peer", "name"}),
    "error-scenario-not-listed": _assert_http_error(400, "scenario-not-listed", detail_is_none=True),
    "error-scenario-running": _assert_http_error(409, "scenario-running", detail_is_none=True),
    "error-session-changed": _assert_http_error(409, "session-changed", detail_is_none=True),
    "error-target-not-listed": _assert_http_error(400, "target-not-listed", detail_keys={"network", "target", "check"}),
    # 24 WS scenarios
    "ws-pass": _assert_ws_pass,
    "ws-scenario": _assert_ws_scenario,
    "ws-manual": _assert_ws_manual,
    "ws-time": _assert_ws_time,
    "ws-late": _assert_ws_late,
    "ws-control-trouble": _assert_ws_control_trouble,
    "ws-participant-crash": ended("failed", states=["ended", "failed", "ended"]),
    "ws-launcher-crash": _assert_ws_launcher_crash,
    "ws-bad-lines": _assert_ws_bad_lines,
    "ws-log-dropped": _assert_ws_log_dropped,
    "ws-large-fields": _assert_ws_large_fields,
    "ws-loose-fields": _assert_ws_loose_fields,
    "ws-variables": _assert_ws_variables,
    "ws-variables-failed": _assert_ws_variables_failed,
    "ws-availability": _assert_ws_availability,
    "ws-can": _assert_ws_can,
    "ws-allowed": _assert_ws_allowed,
    "ws-replay": _assert_ws_replay,
    "ws-dropped": _assert_ws_dropped,
    "ws-kept-limit": _assert_ws_kept_limit,
    "ws-resync": _assert_ws_resync,
    "ws-slow-client": _assert_ws_slow_client,
    "ws-unauthorized": _assert_ws_unauthorized,
    "error-invalid-watch": _assert_ws_invalid_watch,
}


def _atomic_export(export_dir: Path, name: str, example: dict) -> None:
    export_dir.mkdir(parents=True, exist_ok=True)
    text = json.dumps(example, indent=2, ensure_ascii=False) + "\n"
    fd, tmp_name = tempfile.mkstemp(dir=export_dir, prefix=f".{name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
        os.replace(tmp_name, export_dir / f"{name}.json")
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def check_example(name: str, example: dict, gui, paths: dict[str, str] | None = None) -> None:
    assert name in EXAMPLES, f"{name}: add it to EXAMPLES"
    example = Normalizer(gui, paths)(example)
    _validate_protocol_v5_example(name, example, is_live=True)
    _validate_pydantic_models(name, example)
    if name in SHOWN:
        shown(name, example)
        return
    assert name in SEMANTIC_CHECKS, f"{name}: add semantic assertion to SEMANTIC_CHECKS"
    assert SEMANTIC_CHECKS[name](example) is not False, f"{name}: {json.dumps(example)[:2000]}"
    export_raw = os.environ.get(EXPORT_ENV, "").strip()
    if export_raw:
        _atomic_export(Path(export_raw), name, example)


def http(description: str, method: str, path: str, body, status: int, response: dict) -> dict:
    request = {"method": method, "path": path}
    if body is not None:
        request["body"] = body
    return {"description": description, "request": request, "status": status, "response": response}


def ws(description: str, client: list[dict], server: list[dict]) -> dict:
    return {"description": description, "client": [{**m, "token": "<token>"} if "token" in m else m for m in client],
            "server": server}


def test_exported_examples_inventory() -> None:
    assert len(EXPORTED_EXAMPLES) == 61
    assert EXPORTED_EXAMPLES.isdisjoint(SHOWN)
    assert EXPORTED_EXAMPLES | set(SHOWN) == EXAMPLES
    assert set(SEMANTIC_CHECKS) == EXPORTED_EXAMPLES


# ---------------------------------------------------------------- HTTP


def test_dashboard_examples(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    example = REPOSITORY / "examples" / "ecu_main"
    for name in ("simulation.yaml", "forever.yaml"):
        shutil.copy(CONFIGS / name, root / name)
    shutil.copy(CONFIGS / "simulation.yaml", root / "bench.yaml")
    shutil.copy(example / "simulation.dashboard.yaml", root / "simulation.dashboard.yaml")
    shutil.copytree(example / "panels", root / "panels")
    (root / "bench.dashboard.yaml").write_text(
        "vehicle_sil_dashboard: 2\nsections:\n  - title: Engine\n    items:\n      - variable: speed\n"
        "      - variable: Engine.engine.speed\n        colour: red\n", encoding="utf-8")
    async def talk(c: Client) -> None:
        gui = c.gui
        for name, file, text in (
                ("dashboard", "simulation.yaml", "The dashboard file next to a configuration, as the server "
                                                 "checked it (the example of examples/ecu_main)."),
                ("dashboard-errors", "bench.yaml", "A dashboard file with mistakes: each with its line, "
                                                   "where, and what to do (no dashboard)."),
                ("dashboard-none", "forever.yaml", "No dashboard file: the screen lays out the variables "
                                                   "by itself."),
        ):
            path = f"api/dashboard?file={file}"
            status, body = await c.get(path)
            assert status == 200, body
            check_example(name, http(text, "GET", path, None, status, body), gui, {str(root): "/path/to/root"})
    run_stub_gui(talk, tmp_path, root=root)


def test_http_examples(tmp_path: Path) -> None:
    # Slow steps, so that the summary read right after the first step is always the same.
    async def talk(c: Client) -> None:
        gui = c.gui
        for name, path, text in (("app", "api/app", "The server, the launcher it found, and the limits."),
                                 ("configs", "api/configs", "The configuration files under the root."),
                                 ("session-none", "api/session", "No run since the server started.")):
            status, body = await c.get(path)
            check_example(name, http(text, "GET", path, None, status, body), gui)
        prep_req = {"file": "simulation.yaml"}
        status, body = await c.post("api/prepare", prep_req)
        check_example("prepare", http("Warm up the persistent runtime for a configuration when eligible.",
                                      "POST", "api/prepare", prep_req, status, body), gui)
        for name, req, text in (
                ("check-passed", {"file": "simulation.yaml", "disable": []}, "A check that passed."),
                ("check-disabled", {"file": "simulation.yaml", "disable": ["Dashboard"]},
                 "A check with one participant left out."),
                ("check-failed", {"file": "check-error.yaml", "disable": []},
                 "A check that found an error (still status 200: the check ran)."),
                ("check-manual", {"file": "simulation.yaml", "disable": [], "manual": ["Dashboard"]},
                 "A check with one participant that the user starts (manual): its manual is true, and a note "
                 "participant-manual."),
        ):
            status, body = await c.post("api/check", req)
            check_example(name, http(text, "POST", "api/check", req, status, body), gui)
        req = {"file": "check-error.yaml", "disable": []}
        status, body = await c.post("api/run", req)
        check_example("error-check-failed", http("A start whose check found an error: no run is started, and "
                                                 "detail.findings are the check's findings.", "POST",
                                                 "api/run", req, status, body), gui)
        for code, path, req, kw, text in (
                ("unauthorized", "api/check", {"file": "simulation.yaml"}, {"token": "wrong"},
                 "No token, or a wrong one."),
                ("forbidden-host", "api/check", {"file": "simulation.yaml"}, {"host": "localhost:8765"},
                 "A Host that is not 127.0.0.1:<port> (DNS rebinding, or localhost)."),
                ("forbidden-origin", "api/run", {"file": "simulation.yaml"}, {"origin": "http://evil.example"},
                 "A request from another page."),
                ("outside-root", "api/check", {"file": "../secret.yaml"}, {}, "A path that leaves the root."),
                ("invalid-path", "api/check", {"file": "sub\\simulation.yaml"}, {},
                 "A path that is not root-relative with /."),
                ("not-a-configuration", "api/check", {"file": "notes.txt"}, {}, "Not a .yaml or .yml file."),
                ("file-not-found", "api/check", {"file": "missing.yaml"}, {}, "No such file under the root."),
                ("unknown-participant", "api/check", {"file": "simulation.yaml", "disable": ["Nobody"]}, {},
                 "A participant name that the check of the file does not have."),
                ("invalid-field", "api/run", {"file": "simulation.yaml", "speed": 0}, {},
                 "A field of the wrong type or out of range."),
        ):
            status, body = await c.post(path, req, **kw)
            assert body["error"]["code"] == code, body
            check_example(f"error-{code}", http(text, "POST", path, req, status, body), gui)
        status, body = await c.post("api/check", raw=b"{not json")
        check_example("error-invalid-json", http("A body that is not a JSON object.", "POST", "api/check",
                                                 "{not json", status, body), gui)
        status, body = await c.post("api/check", raw=b"file=simulation.yaml",
                                    content_type="application/x-www-form-urlencoded")
        check_example("error-unsupported-media-type", http("A body that is not JSON (a form).", "POST",
                                                           "api/check", "file=simulation.yaml", status, body), gui)
        status, body = await c.post("api/run", raw=b'{"file": "' + b"x" * 70_000 + b'"}')
        check_example("error-too-large", http("A body larger than 64 KiB (of api/check: 6 MiB + 64 KiB).", "POST",
                                              "api/run", "(70 kB)", status, body), gui)
        status, body = await c.get("api/nothing")
        check_example("error-not-found", http("No such API.", "GET", "api/nothing", None, status, body), gui)
        async with c.http.request("OPTIONS", f"{gui.base}/api/run", headers=gui.headers()) as r:
            check_example("error-cors-not-allowed", http("OPTIONS (a CORS preflight).", "OPTIONS", "api/run",
                                                         None, r.status, await r.json()), gui)
        async with c.http.post(f"{gui.base}/index.html", headers={"Origin": gui.origin}) as r:
            check_example("error-method-not-allowed", http("Not GET on a file of the screen.", "POST",
                                                           "index.html", None, r.status, await r.json()), gui)

        sock = await c.ws()
        await sock.until(is_synced)
        # ignore-stop.yaml: Logger does not end when asked, so the run is still there when the second stop comes
        req = {"file": "ignore-stop.yaml", "disable": []}
        status, run_ack = await c.post("api/run", req)
        check_example("run", http("Start a run: the summary of the new run.", "POST", "api/run", req, status,
                                  run_ack), gui)
        status, body = await c.post("api/run", req)
        check_example("error-already-running", http("Start while a run is starting or running.", "POST",
                                                    "api/run", req, status, body), gui)
        await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time")
        status, body = await c.get("api/session")
        check_example("session-running", http("A run that is running (the summary).", "GET", "api/session",
                                              None, status, body), gui)
        stop_req = {"run_id": run_ack["run_id"], "instance": run_ack["instance"], "force": False}
        status, body = await c.post("api/stop-session", stop_req)
        check_example("stop", http("Ask the run to stop in order (force false; again: nothing more).", "POST",
                                   "api/stop-session", stop_req, status, body), gui)
        # The second stop when the launcher has asked Logger to stop and waits for it: the summary then has
        # every line up to there (the stand-in hurries them out after the first stop), whatever the timing.
        await sock.until(lambda m: m["type"] == "event" and m["event"]["event"] == "participant"
                         and m["event"].get("state") == "stop_requested")
        force_req = {"run_id": run_ack["run_id"], "instance": run_ack["instance"], "force": True}
        status, body = await c.post("api/stop-session", force_req)
        check_example("stop-force", http("Ask the run to stop without waiting (a second stop to the launcher).",
                                         "POST", "api/stop-session", force_req, status, body), gui)
        await sock.until(is_ended)
        await sock.close()
        status, body = await c.post("api/stop-session", stop_req)
        check_example("stop-ended", http("Stop when the run has ended: the summary, not an error.", "POST",
                                         "api/stop-session", stop_req, status, body), gui)
        time_ended_req = {"command": "pause", "run_id": run_ack["run_id"], "instance": run_ack["instance"]}
        status, body = await c.post("api/time", time_ended_req)
        assert body["error"]["code"] == "not-running", body
        check_example("error-not-running", http("A time command for a run that has ended.", "POST",
                                                "api/time", time_ended_req, status, body), gui)
    run_stub_gui(talk, tmp_path, env={"REPLAY_TICK_MS": "600"})


def test_the_error_of_a_feature_that_the_launcher_lacks(tmp_path: Path) -> None:
    no_can_monitor = ",".join(f for f in REQUIRED_FEATURES) + ",check-variables,serve,check-file-only,serve-prepare"
    async def talk(c: Client) -> None:
        gui = c.gui
        req = {"registry_uri": "silkit://127.0.0.1:8500", "networks": ["CAN1"]}
        status, body = await c.post("api/can-monitor", req)
        check_example("error-unsupported", http("A request that requires an optional launcher feature "
                                                "(can-monitor) that this launcher lacks.", "POST",
                                                "api/can-monitor", req, status, body), gui)
    run_stub_gui(talk, tmp_path, env={"REPLAY_FEATURES": no_can_monitor})


def test_connect_examples(tmp_path: Path) -> None:
    """Where a network can be connected, a check and a run connected there, and a target that was not listed."""
    tools = {str(REPLAY.parent): "/path/to/tools"}  # where the stand-in launcher says the bridges are
    async def talk(c: Client) -> None:
        gui = c.gui
        req = {"file": "connect.yaml", "connect": {"ETH_EXT": "fake0"}, "stop_at_ms": 1000}
        status, body = await c.post("api/check", req)
        check_example("error-target-not-listed", http(
            "A target that the last list of that network (POST api/connections) did not give as usable: here, "
            "no list was made yet.", "POST", "api/check", req, status, body), gui)
        status, body = await c.post("api/connections", {"file": "connect.yaml", "network": "NOPE"})
        check_example("error-unknown-network", http("A network that the last check of the file does not have.",
                                                    "POST", "api/connections",
                                                    {"file": "connect.yaml", "network": "NOPE"}, status, body),
                      gui)
        lreq = {"file": "connect.yaml", "network": "ETH_EXT"}
        status, body = await c.post("api/connections", lreq)
        check_example("connections", http(
            "Where ETH_EXT can be connected on this computer (the launcher's connections --json of that network "
            "only). The targets with usable: true are the values that connect may give it.", "POST",
            "api/connections", lreq, status, body), gui, tools)
        status, body = await c.post("api/check", req)
        check_example("check-connect", http(
            "A check with ETH_EXT connected to a listed target: networks[].outside says where, and time_lock "
            "reports the pause and step restriction.", "POST", "api/check", req, status, body), gui, tools)
        sock = await c.ws()
        await sock.until(is_synced)
        status, body = await c.post("api/run", req)
        check_example("run-connect", http("Start a run with ETH_EXT connected to a listed target.", "POST",
                                          "api/run", req, status, body), gui, tools)
        await sock.until(is_ended)
    run_stub_gui(talk, tmp_path)


def test_config_text_examples(tmp_path: Path) -> None:
    """The text of a configuration file, the check of an unsaved text, and describing the executables again. The
    launcher is text_launcher.py (the check of the saved file, played; the options of saved descriptions)."""
    root = tmp_path / "root"
    shutil.copytree(CONFIGS, root)
    (root / "latin1.yaml").write_bytes("vehicle_sil_simulation: 3\n# caf\u00e9\n".encode("latin-1"))
    (root / "large.yaml").write_bytes(b"vehicle_sil_simulation: 3\n" + b"#" * (1024 * 1024))
    paths = {str(root): "/path/to/root"}
    async def talk(c: Client) -> None:
        gui = c.gui
        path = "api/config?file=simulation.yaml"
        status, body = await c.get(path)
        check_example("config", http("The text of a configuration file as it is saved, and the SHA-256 of its "
                                     "bytes.", "GET", path, None, status, body), gui, paths)
        # An edit that the check does not show (the stand-in plays the saved file's check)
        req = {"file": "simulation.yaml", "text": body["text"] + "# edited on the screen, not saved yet\n"}
        status, body = await c.post("api/check", req)
        check_example("check-text", http(
            "A check of an unsaved text of simulation.yaml: no process is started (the launcher takes each "
            "executable's --describe output from what the check of the saved file saved).", "POST", "api/check",
            req, status, body), gui, paths)
        req = {"file": "simulation.yaml"}
        status, body = await c.post("api/describe", req)
        check_example("describe", http("Describe the executables of the saved file again, for the next checks "
                                       "of its text.", "POST", "api/describe", req, status, body), gui, paths)
        req = {"file": "simulation.yaml", "text": "#" * (1024 * 1024 + 1)}
        status, body = await c.post("api/check", req)
        check_example("error-text-too-large", http("A text larger than 1 MiB as UTF-8.", "POST", "api/check",
                                                   {**req, "text": "(1 MiB + 1 byte)"}, status, body), gui, paths)
        for name, file, text in (("error-config-too-large", "large.yaml", "A file larger than 1 MiB."),
                                 ("error-config-unreadable", "latin1.yaml",
                                  "A configuration file that is not UTF-8 text.")):
            path = f"api/config?file={file}"
            status, body = await c.get(path)
            check_example(name, http(text, "GET", path, None, status, body), gui, paths)
        # Saving: read, edit, save with the stamp that was read
        status, body = await c.get("api/config?file=simulation.yaml")
        read = body
        req = {"file": "simulation.yaml", "text": read["text"] + "# saved from the screen\n", "stamp": read["stamp"]}
        status, body = await c.post("api/config", req)
        check_example("save-config", http(
            "Save an edited text of simulation.yaml with the stamp that GET api/config gave: the launcher's check "
            "says that it runs the same commands as the saved file, so it is saved by default. The answer has the "
            "stamp of what was saved.", "POST", "api/config", req, status, body), gui, paths)
        stamp = body["stamp"]
        text = req["text"].replace("[engine/vehicle_sil_engine_ecu]", "[engine/vehicle_sil_engine_ecu, --verbose]")
        req = {"file": "simulation.yaml", "text": text, "stamp": stamp}
        status, body = await c.post("api/config", req)
        check_example("error-commands-changed", http(
            "An edit that changes the commands that run, to a server started without --allow-command-changes: "
            "the message has the launcher's finding, and detail is its check (result, commands, findings).",
            "POST", "api/config", req, status, body), gui, paths)
        req = {**req, "stamp": read["stamp"]}
        status, body = await c.post("api/config", req)
        check_example("error-config-changed", http("A stamp that is no longer the file's.", "POST",
                                                   "api/config", req, status, body), gui, paths)
    run_stub_gui(talk, tmp_path, root=root, launcher=REPLAY.parent / "text_launcher.py")
    async def talk_no_save(c: Client) -> None:
        gui = c.gui
        req = {"file": "simulation.yaml", "text": "vehicle_sil_simulation: 3\n", "stamp": "0" * 64}
        status, body = await c.post("api/config", req)
        check_example("error-save-disabled", http("A server started with --no-save.", "POST", "api/config",
                                                  req, status, body), gui, paths)
    run_stub_gui(talk_no_save, tmp_path, root=root, launcher=REPLAY.parent / "text_launcher.py", save=False)


def test_errors_of_the_launcher_and_of_load(tmp_path: Path) -> None:
    async def talk_timeout(c: Client) -> None:
        req = {"file": "simulation.yaml"}
        status, body = await c.post("api/check", req)
        check_example("error-check-timeout", http("A check that did not end in time (--check-timeout).",
                                                  "POST", "api/check", req, status, body), c.gui)
    run_stub_gui(talk_timeout, tmp_path, env={"REPLAY_CHECK_DELAY_MS": "500"}, check_timeout_s=0.2)
    async def talk(c: Client) -> None:
        gui = c.gui
        req = {"file": "check-garbage.yaml"}
        status, body = await c.post("api/check", req)
        check_example("error-launcher-output", http("check --json wrote no check object.", "POST",
                                                    "api/check", req, status, body), gui)
        req = {"file": "simulation.yaml"}
        replies = await asyncio.gather(*(c.post("api/check", req) for _ in range(8)))
        status, body = next((s, b) for s, b in replies if s == 503)
        check_example("error-check-busy", http("Too many checks waiting for the one that runs.", "POST",
                                               "api/check", req, status, body), gui)
        socks = [await c.ws() for _ in range(32)]
        for sock in socks:
            await sock.until(is_synced)
        status, body = await c.get("ws")
        check_example("error-too-many-connections", http("A WebSocket over the limit (the handshake's answer).",
                                                         "GET", "ws", None, status, body), gui)
        for s in socks:
            await s.close()
    run_stub_gui(talk, tmp_path, env={"REPLAY_CHECK_DELAY_MS": "100"})


@pytest.mark.skipif(not POSIX, reason="file modes and signals")
def test_errors_of_a_launcher_that_changed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    launcher = tmp_path / "vehicle_sil_launch"
    launcher.write_text(f"#!{sys.executable}\n" + REPLAY.read_text())
    launcher.chmod(0o755)
    paths = {str(launcher): "/path/to/vehicle_sil_launch"}
    async def talk(c: Client) -> None:
        from vehicle_sil_gui.launcher import Launcher as LauncherCls

        gui = c.gui
        real_probe = LauncherCls.probe
        armed = True

        async def chmod_after_probe(self: LauncherCls) -> None:
            nonlocal armed
            await real_probe(self)
            if armed:
                armed = False
                launcher.chmod(0o644)  # became non-executable after probe succeeded

        monkeypatch.setattr(LauncherCls, "probe", chmod_after_probe)
        req = {"file": "simulation.yaml"}
        status, body = await c.post("api/check", req)
        monkeypatch.setattr(LauncherCls, "probe", real_probe)
        check_example("error-launcher-start", http("The launcher could not be started.", "POST", "api/check",
                                                   req, status, body), gui, paths)
        launcher.write_text(f"#!{sys.executable}\nimport json\n"
                            "print(json.dumps({'vehicle_sil_launch': 1, 'features': ['events']}))\n")
        launcher.chmod(0o755)
        status, body = await c.post("api/check", req)
        check_example("error-launcher-unusable", http("The launcher was replaced by one this GUI cannot use.",
                                                      "POST", "api/check", req, status, body), gui, paths)
    run_stub_gui(talk, tmp_path, launcher=launcher)
    from vehicle_sil_gui import run_manager as run_manager_mod
    monkeypatch.setattr(run_manager_mod, "ESCALATE_WAIT_S", 0.1)
    async def run_shutting_down() -> None:
        async with in_process_stub_gui(tmp_path, stop_timeout_s=5.0) as (gui, server, c):
            sock = await c.ws()
            await sock.until(is_synced)
            await c.post("api/run", {"file": "ignore-stop.yaml"})
            await sock.until(lambda m: m.get("event", {}).get("event") == "time")
            shutdown_task = asyncio.create_task(server.shutdown())

            async def ending() -> bool:
                return (await c.post("api/check", {"file": "../outside.yaml"}))[0] == 503
            assert await until_async(ending)
            req = {"file": "simulation.yaml"}
            status, body = await c.post("api/run", req)
            check_example("error-shutting-down", http("A run asked for while the server is ending.", "POST",
                                                      "api/run", req, status, body), gui)
            await server.shutdown()  # hurry escalation so teardown is instant
            await shutdown_task
    asyncio.run(run_shutting_down())


# ---------------------------------------------------------------- WebSocket


SCENARIOS = {
    "pass": ("simulation.yaml", "A run that passes: hello with no session, then everything of the run."),
    "participant-crash": ("participant-crash.yaml", "A required participant fails while running."),
    "launcher-crash": ("launcher-crash.yaml", "The launcher dies without a result: the launcher's exit in the "
                                              "summary, then no-result."),
    "bad-lines": ("bad-lines.yaml", "The launcher writes lines that are not events, an unknown event and a gap "
                                    "in seq: errors from the server, the unknown event passed on."),
    "bad-types": ("bad-types.yaml", "The launcher writes known events whose fields have the wrong types: each is "
                                    "reported (bad-event) and not passed on; the run goes on."),
    "log-dropped": ("log-dropped.yaml", "The launcher could not write some log lines (its reader was slow): a "
                                        "log_dropped event where they were, counted in the summary's log."),
    "large-fields": ("large-fields.yaml", "A participant event larger than 4 KiB (a long command): the event is "
                                          "passed on whole; the summary keeps the participant without the command "
                                          "and names it in omitted_fields (kept-limit, once)."),
    "control-trouble": ("control-trouble.yaml", "The control links: Engine does not say hello (no_hello), Dashboard "
                                                "says hello in another version (version_mismatch), Gauge does not "
                                                "offer its variables (not_offered, a note of the check), Logger has "
                                                "none; the control_link events before running, kept in the summary's "
                                                "participants (control_link), the warnings at the end."),
    "manual": ("manual.yaml", "A run with a participant that the user starts (manual: true in the file): the "
                              "participant event of state manual (command, working_directory, command_line) instead "
                              "of started, then joined when the user has started it; at the end the launcher's log "
                              "says that it has not left the simulation (the launcher does not end it)."),
    "loose-fields": ("loose-fields.yaml", "Known events whose fields that the server does not check are missing or "
                                          "of other types (a finding with only severity and message, a registry "
                                          "with uri null, a participant with a number as signal and message, a log "
                                          "without t_ms): passed on, and kept in the summary, as they are."),
}


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_ws_scenario_examples(tmp_path: Path, scenario: str) -> None:
    file, description = SCENARIOS[scenario]
    async def talk(c: Client) -> None:
        gui = c.gui
        sock = await c.ws()
        await sock.until(is_synced)
        intent: dict[str, object] = {"file": file}
        if file != "participant-crash.yaml":
            intent["stop_at_ms"] = 1000
        _, started = await c.post("api/run", intent)
        await sock.until(is_ended)
        check_example(f"ws-{scenario}", ws(description, sock.sent, sock.received), gui)
        if scenario == "pass":
            again = await c.ws()
            await again.until(is_synced)
            check_example("ws-replay", ws("A screen that connects after the run: the summary in hello, then "
                                          "the kept log lines, then synced.", again.sent, again.received), gui)
            logs = [m["stream_seq"] for m in sock.received if m.get("event", {}).get("event") == "log"]
            resumed = await c.ws({
                "instance": started["instance"],
                "run_id": started["run_id"],
                "after_stream_seq": logs[-1] - 1,
            })
            await resumed.until(is_synced)
            check_example("ws-resume", ws("A screen that reconnects and says what it already has: the summary, "
                                          "then only the log lines after after_stream_seq.", resumed.sent,
                                          resumed.received), gui)
            status, body = await c.get("api/session")
            check_example("session-ended", http("The summary after the run ended.", "GET", "api/session",
                                                None, status, body), gui)
    run_stub_gui(talk, tmp_path)


def test_ws_allowed_example(tmp_path: Path) -> None:
    async def talk(c: Client) -> None:
        gui = c.gui
        sock = await c.ws()
        await sock.until(is_synced)
        await c.post("api/run", {"file": "check-error.yaml"})  # refused by its check: no run is started
        await sock.until(lambda m: m["type"] == "allowed" and m["allowed"]["start"]["ok"])
        check_example("ws-allowed", ws("What the server accepts changed with no session message to carry it: a "
                                       "start begins (start is starting), then fails (start is ok again). Each "
                                       "`allowed` has a stream_seq that goes up with each change.", sock.sent,
                                       sock.received), gui)
    run_stub_gui(talk, tmp_path)


def is_time(**fields):
    return lambda m: m["type"] == "event" and m["event"]["event"] == "time" and \
        all(m["event"].get(k) == v for k, v in fields.items())


def test_ws_time_examples(tmp_path: Path) -> None:
    # Slow steps, so that a command sent right after the time event it waits for lands before the next step.
    async def talk(c: Client) -> None:
        gui = c.gui
        sock = await c.ws()
        await sock.until(is_synced)
        _, started = await c.post("api/run", {"file": "forever.yaml", "disable": ["Logger"], "speed": "max",
                                              "start_paused": True})
        await sock.until_stands(0)
        target = {"run_id": started["run_id"], "instance": started["instance"]}
        req = {"command": "step", "ms": 25, **target}
        status, body = await c.post("api/time", req)
        check_example("time", http("A time command: passed on to the launcher at once (what it did comes as its "
                                   "command and time events).", "POST", "api/time", req, status, body), gui)
        await sock.until_stands(25)
        await c.post("api/time", {"command": "speed", "value": 1, **target})
        await sock.until_stands(speed=1)
        await c.post("api/time", {"command": "resume", **target})
        await sock.until(is_state(paused=False))
        await c.post("api/time", {"command": "step", "ms": 100, **target})
        await sock.until(lambda m: m.get("event", {}).get("event") == "command")
        await c.post("api/time", {"command": "pause", **target})
        await sock.until_stands()
        await c.post("api/stop-session", {**target, "force": False})
        await sock.until(is_ended)
        await sock.close()
        check_example("ws-time", ws("Started paused at the speed max: a step of 25 ms (the launcher rounds it up "
                                    "to its time step: ms 30), the speed 1, resume, a step it refuses (not "
                                    "paused), pause, stop.", sock.sent, sock.received), gui)
    run_stub_gui(talk, tmp_path, env={"REPLAY_TICK_MS": "600"})


def variables_only(messages: list[dict]) -> list[dict]:
    """A conversation without what comes in an order of its own: the launcher's events (they come by another way
    than the variables), the values while it runs, and the first word of an operation (`sent`, which the news of
    it being queued may overtake)."""
    return [m for m in messages if m["type"] != "event" and not (m["type"] == "values" and not m["paused"])
            and not (m["type"] == "operation" and m["state"] == "sent")]


def test_variables_examples(tmp_path: Path, control_env: dict) -> None:
    async def talk(c: Client) -> None:
        gui = c.gui
        sock = await c.ws()
        await sock.until(is_synced)
        _, started = await c.post("api/run", {"file": "forever.yaml", "disable": ["Logger"], "start_paused": True})
        sid, instance = started["run_id"], started["instance"]
        await sock.until(lambda m: m["type"] == "variables" and m["variables"]["state"] == "ready")
        await sock.send({"type": "watch", "id": 1, "period_ms": 100,
                         "variables": [{"peer": "Engine", "name": "engine.demand"},
                                       {"peer": "Engine", "name": "engine.speed"}]})
        await sock.until(lambda m: m["type"] == "values" and m["paused"])
        eng_targets = await c.targets(["Engine"])
        req = {"run_id": sid, "instance": instance, "writes": {"Engine": {"engine.demand": 40, "engine.mode": "on"}}, "targets": eng_targets}
        status, body = await c.post("api/write", req)
        check_example("write", http("A write: checked against the schema, given to the run's control server, "
                                    "and answered once every target ECU has queued or settled it (its final "
                                    "outcome comes as operation messages).", "POST", "api/write", req,
                                    status, body), gui)
        await sock.until(lambda m: m["type"] == "operation" and m["state"] == "queued")
        await c.post("api/time", {"command": "step", "ms": 200, "run_id": sid, "instance": instance})
        await sock.until(lambda m: m["type"] == "values" and m["paused"] and m["sim_ms"] == 200)
        if not any(m["type"] == "operation" and m["done"] for m in sock.received):
            await sock.until(lambda m: m["type"] == "operation" and m["done"])
        status, body = await c.get("api/recording")
        check_example("recording", http("The writes of the run that were applied, as a scenario's YAML (the "
                                        "server writes no file: the screen saves the text).", "GET",
                                        "api/recording", None, status, body), gui)
        for code, req, text in (
                ("unknown-variable", {"run_id": sid, "instance": instance, "writes": {"Engine": {"engine.torque": 1}}, "targets": eng_targets},
                 "A variable the run does not have."),
                ("not-writable", {"run_id": sid, "instance": instance, "writes": {"Engine": {"engine.speed": 900}}, "targets": eng_targets},
                 "An output cannot be written."),
                ("session-changed", {"run_id": f"{instance}-2", "instance": instance, "writes": {"Engine": {"engine.demand": 1}}, "targets": eng_targets},
                 "A write meant for another run than the one that is running (it was sent while one run ended "
                 "and the next began): nothing is written.")):
            status, body = await c.post("api/write", req)
            check_example(f"error-{code}", http(text, "POST", "api/write", req, status, body), gui)
        await sock.send({"type": "watch", "id": 2, "variables": "all", "period_ms": 5})
        got = await sock.until(lambda m: m["type"] == "error")
        check_example("error-invalid-watch", ws("A watch that is wrong: an error for this connection, which "
                                                "goes on.", sock.sent[-1:], got[-1:]), gui)
        await sock.send({"type": "unwatch", "id": 1})
        await c.post("api/stop-session", {"run_id": sid, "instance": instance, "force": False})
        await sock.until(is_ended)
        await sock.close()
        check_example("ws-variables", ws(
            "A run with variables, started paused: the schema (variables), a watch of two variables, a write "
            "before the first step, a step of 200 ms, the end. Left out here: the launcher's events, the values "
            "sent while it ran (paused false), and the operation's first state (sent).",
            sock.sent, variables_only(sock.received)), gui)
    run_stub_gui(talk, tmp_path, env={**control_env, "REPLAY_TICK_MS": "100"})


def test_availability_example(tmp_path: Path, control_env: dict) -> None:
    async def talk(c: Client) -> None:
        gui = c.gui
        sock = await c.ws()
        await sock.until(is_synced)
        _, started = await c.post("api/run", {"file": "forever.yaml", "start_paused": True})
        sid, instance = started["run_id"], started["instance"]
        ready = await sock.until(lambda m: m["type"] == "variables" and m["variables"]["state"] == "ready")
        engine = {v["name"]: v for p in ready[-1]["variables"]["peers"] if p["name"] == "Engine"
                  for v in p["variables"]}
        assert [engine[n]["availability"] for n in ("ecu.connected", "engine.demand", "engine.speed")] == \
            ["active", "unknown", "unknown"]
        await c.post("api/time", {"command": "step", "ms": 100, "run_id": sid, "instance": instance})
        told = await sock.until(lambda m: m["type"] == "availability")
        assert told[-1]["peers"]["Engine"] == {"engine.demand": "inactive", "engine.speed": "active"}
        await sock.until_stands(100)
        # A variable that is not in use is written as any other.
        status, _ = await c.post("api/write", {"run_id": sid, "instance": instance, "writes": {"Engine": {"engine.demand": 40}}, "targets": await c.targets(["Engine"])})
        assert status == 200
        await c.post("api/time", {"command": "step", "ms": 100, "run_id": sid, "instance": instance})
        done = await sock.until(lambda m: m["type"] == "operation" and m["done"])
        assert done[-1]["state"] == "applied"
        await c.post("api/stop-session", {"run_id": sid, "instance": instance, "force": False})
        await sock.until(is_ended)
        await sock.close()
        shown = [m for m in sock.received if m["type"] in ("variables", "availability") or
                 (m["type"] == "operation" and m["state"] != "sent")]
        check_example("ws-availability", ws(
            "A run whose ECUs report whether they use some variables (the stand-in's engine.demand and "
            "engine.speed, unknown until the first step): each variable of the summary has its availability, an "
            "availability message tells the change after the first step, and a write to a variable that is not in "
            "use is applied as any other. Only the variables, availability and operation messages are shown "
            "(not the operation's first state, sent).", sock.sent, shown), gui)
    run_stub_gui(talk, tmp_path, env={**control_env, "REPLAY_TICK_MS": "100", "REPLAY_AVAILABILITY": "1"})


def test_can_example(tmp_path: Path) -> None:
    async def talk(c: Client) -> None:
        gui = c.gui
        sock = await c.ws()
        await sock.until(is_synced)
        await sock.send({"type": "watch_can", "after_seq": 0, "period_ms": 50})
        status, started = await c.post("api/run", {"file": "simulation.yaml", "record_can": True})
        assert status == 200, started
        await sock.until(lambda m: m["type"] == "can_frames" and len(m["frames"]) >= 3)
        await sock.send({"type": "unwatch_can"})
        if not any(is_ended(m) for m in sock.received):
            await c.post("api/stop-session", {
                "run_id": started["run_id"],
                "instance": started["instance"],
                "force": False,
            })
            await sock.until(is_ended)
        await sock.close()
        check_example("ws-can", ws(
            "Opt-in live CAN trace: a run started with record_can: true emits can_status transitions "
            "(recording -> ended) to all clients and throttled can_frames batches only to clients that "
            "sent watch_can, without flooding generic event frames.",
            sock.sent, sock.received), gui)
    run_stub_gui(talk, tmp_path)


def test_scenario_examples(tmp_path: Path, control_env: dict) -> None:
    async def talk(c: Client) -> None:
        gui = c.gui
        path = "api/scenarios?file=simulation.yaml"
        status, body = await c.get(path)
        check_example("scenarios", http("The scenario files of a configuration: the .yaml and .yml files in "
                                        "scenarios next to it.", "GET", path, None, status, body), gui)
        req = {"file": "simulation.yaml", "disable": [], "scenario": "scenarios/throttle.yaml"}
        status, body = await c.post("api/check", req)
        check_example("check-scenario", http("A check with a scenario: the check's scenario (its name and "
                                             "number of steps); its mistakes are findings with the scenario's "
                                             "file and line.", "POST", "api/check", req, status, body), gui)
        req = {"file": "simulation.yaml", "scenario": "forever.yaml"}
        status, body = await c.post("api/check", req)
        check_example("error-scenario-not-listed", http("A scenario that GET api/scenarios does not list for "
                                                        "this configuration.", "POST", "api/check", req, status,
                                                        body), gui)
        sock = await c.ws()
        await sock.until(is_synced)
        _, started = await c.post("api/run", {"file": "simulation.yaml", "scenario": "scenarios/fails.yaml"})
        await sock.until(is_ended)
        check_example("ws-scenario", ws("A run with a scenario whose second step fails: scenario_step events as "
                                        "the steps run and end, the finding scenario-failed with the scenario's "
                                        "file and line, the timeline file (--timeline: the launcher has the "
                                        "feature timeline), the run's end; the summary keeps the steps in "
                                        "scenario and has top-level timeline_url at the end.",
                                        sock.sent, sock.received), gui)
        tl_path = f"api/timeline/{started['run_id']}"
        status, body = await c.get(tl_path)
        check_example("timeline", http("The recorded timeline JSON of a completed scenario run.",
                                       "GET", tl_path, None, status, body), gui)
    run_stub_gui(talk, tmp_path)
    # At speed 0.001 its second step runs for minutes: the scenario still runs when the write comes, however slow
    # the machine.
    env = {**control_env, "REPLAY_FEATURES": CONTROL_FEATURES}
    async def talk_control(c: Client) -> None:
        gui = c.gui
        sock = await c.ws()
        await sock.until(is_synced)
        _, started = await c.post("api/run", {"file": "forever.yaml", "disable": ["Logger"],
                                              "scenario": "scenarios/throttle.yaml", "speed": 0.001})
        await sock.until(lambda m: m["type"] == "variables" and m["variables"]["state"] == "ready")
        req = {"run_id": started["run_id"], "instance": started["instance"],
               "writes": {"Engine": {"engine.demand": 40}}, "targets": await c.targets(["Engine"])}
        status, body = await c.post("api/write", req)
        check_example("error-scenario-running", http("A write while the run plays a scenario (a launcher with "
                                                     "scenario-control reads the variables then, and nothing "
                                                     "writes them).", "POST", "api/write", req, status, body),
                      gui)
        await c.post("api/stop-session", {"run_id": started["run_id"], "instance": started["instance"], "force": False})
        await sock.until(is_ended)
    run_stub_gui(talk_control, tmp_path, env=env)


def test_variables_failed_examples(tmp_path: Path, control_env: dict) -> None:
    async def talk(c: Client) -> None:
        gui = c.gui
        sock = await c.ws()
        await sock.until(is_synced)
        _, started = await c.post("api/run", {"file": "forever.yaml", "disable": ["Logger"]})
        await sock.until(lambda m: m["type"] == "variables" and m["variables"]["reason"])
        req = {"run_id": started["run_id"], "instance": started["instance"],
               "writes": {"Engine": {"engine.demand": 40}}, "targets": {"Engine": {"incarnation": "1", "connection_id": 1}}}
        status, body = await c.post("api/write", req)
        check_example("error-variables-not-ready", http("A write while the variables cannot be read (the reason "
                                                        "is the summary's variables.reason).", "POST",
                                                        "api/write", req, status, body), gui)
        await c.post("api/stop-session", {"run_id": started["run_id"], "instance": started["instance"], "force": False})
        await sock.until(is_ended)
        await sock.close()
        told = [m for m in sock.received if m["type"] == "variables"]
        check_example("ws-variables-failed", ws(
            "The run's control server cannot be reached: the run goes on, and the variables say why (only the "
            "variables messages are shown; while the server tries again, the same message is not sent twice).",
            sock.sent, told), gui)
    run_stub_gui(talk, tmp_path, env={**control_env, "REPLAY_CONTROL": "unreachable"})


def test_ws_late_example(tmp_path: Path) -> None:
    async def talk(c: Client) -> None:
        gui = c.gui
        sock = await c.ws()
        await sock.until(is_synced)
        _, started = await c.post("api/run", {"file": "late.yaml", "speed": 1})
        await sock.until(is_time(late_steps=1, late_ms=0))
        await c.post("api/stop-session", {"run_id": started["run_id"], "instance": started["instance"], "force": False})
        await sock.until(is_ended)
        await sock.close()
        check_example("ws-late", ws("A run at speed 1 whose third step starts 200 ms late: a time event while it "
                                    "stands (late_ms), the counts after it, the warning behind-real-time and the "
                                    "result's timing.", sock.sent, sock.received), gui)
    run_stub_gui(talk, tmp_path, env={"REPLAY_TICK_MS": "600"})


def test_ws_stop_examples(tmp_path: Path) -> None:
    # Slow steps, so that a stop sent right after "running" always lands in the first step.
    async def talk(c: Client) -> None:
        gui = c.gui
        for scenario, file, stops, text in (
                ("stop", "forever.yaml", [{}], "Stopping a run in order."),
                ("force-stop", "ignore-stop.yaml", [{}, {"force": True}],
                 "A launcher that waits after the stop; force stops it without waiting."),
        ):
            sock = await c.ws()
            await sock.until(is_synced)
            _, started = await c.post("api/run", {"file": file})
            await sock.until(lambda m: m.get("event", {}).get("phase") == "running")
            for n, body in enumerate(stops):
                await c.post("api/stop-session", {
                    "run_id": started["run_id"],
                    "instance": started["instance"],
                    "force": bool(body.get("force", False)),
                })
                if n + 1 < len(stops):
                    # The launcher has taken the stop (its command event) before the next one: on a slow
                    # machine a time event already on its way could come first.
                    await sock.until(lambda m: m.get("event", {}).get("event") == "command")
            await sock.until(is_ended)
            await sock.close()
            check_example(f"ws-{scenario}", ws(text, sock.sent, sock.received), gui)
    run_stub_gui(talk, tmp_path, env={"REPLAY_TICK_MS": "600"})


@pytest.mark.skipif(not POSIX, reason="kills the process left behind by pid")
def test_ws_orphan_example(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from vehicle_sil_gui import process
    monkeypatch.setattr(process, "OUTPUT_GRACE_S", 0.15)
    async def talk(c: Client) -> int:
        sock = await c.ws()
        await sock.until(is_synced)
        await c.post("api/run", {"file": "orphan.yaml", "stop_at_ms": 1000})
        await sock.until(is_ended)
        check_example("ws-orphan", ws("The launcher has exited, but a process it started holds its output: the "
                                      "server stops reading after a short time (output-left-open).",
                                      sock.sent, sock.received), c.gui)
        line = next(m["event"]["line"] for m in sock.received
                    if "left a process behind" in m.get("event", {}).get("line", ""))
        return int(line.rsplit(" ", 1)[1])
    orphan = run_stub_gui(talk, tmp_path, env={"REPLAY_ORPHAN_S": "30"})
    try:
        os.kill(orphan, signal.SIGKILL)
    except ProcessLookupError:
        pass


def test_ws_dropped_example(tmp_path: Path) -> None:
    async def talk(c: Client) -> None:
        gui = c.gui
        sock = await c.ws()
        await sock.until(is_synced)
        _, started = await c.post("api/run", {"file": "flood.yaml", "stop_at_ms": 1000})
        await sock.until(is_ended)
        await sock.close()
        resumed = await c.ws({
            "instance": started["instance"],
            "run_id": started["run_id"],
            "after_stream_seq": 20,
        })
        got = await resumed.until(is_synced)
        hello, dropped = got[0], got[1]
        first = got[2]
        check_example("ws-dropped", ws("A screen that reconnects after more log lines than the server keeps: "
                                       "dropped (lines from after_stream_seq on that are not sent), then the kept "
                                       "lines (here only the first of them, and the end).",
                                       resumed.sent, [hello, dropped, first, got[-1]]), gui)
    run_stub_gui(talk, tmp_path, env={"REPLAY_FLOOD": "2100"})


def test_ws_kept_limit_example(tmp_path: Path) -> None:
    # More findings than the summary keeps, and a result over its 4 MiB limit: the result in the summary is cut to
    # its short plain fields (no participants, findings or check).
    async def talk(c: Client) -> None:
        gui = c.gui
        live = await c.ws()
        await live.until(is_synced)
        await c.post("api/run", {"file": "large-result.yaml", "stop_at_ms": 1000})
        await live.until(is_ended, timeout=120)
        await live.close()
        later = await c.ws()
        got = await later.until(is_synced)
        hello, synced = got[0], got[-1]
        summary = hello["session"]
        assert summary["findings_omitted"] > 0 and "participants" not in summary["result"], summary["result"]
        assert {p["detail"]["what"] for p in summary["problems"] if p["code"] == "kept-limit"} >= \
            {"findings", "result"}
        hello = {**hello, "session": {**summary, "findings": summary["findings"][:2]}}
        check_example("ws-kept-limit", ws("A screen that connects after a run with more findings than the summary "
                                          "keeps and a result larger than 4 MiB: in the summary, the result has "
                                          "only its short plain fields, and the findings are counted in "
                                          "findings_omitted (here the findings are cut to the first two, and "
                                          "the log lines between hello and synced are left out).",
                                          later.sent, [hello, synced]), gui)
    run_stub_gui(talk, tmp_path, env={"REPLAY_FLOOD": "40000"})


@pytest.mark.parametrize("kind", ["slow-client", "resync"])
def test_ws_slow_client_examples(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str) -> None:
    # A screen that cannot receive while the launcher floods: log lines are dropped for it (dropped); findings
    # cannot be, so its queue is emptied and it is sent everything again (resync). Run GuiServer in-process and
    # gate the slow socket's Hub send callback (scaling hub.SEND_TIMEOUT_S with the test timeout) so shedding
    # does not race OS loopback TCP buffer auto-tuning (SO_SNDBUF/SO_RCVBUF) or the unscaled per-frame send
    # timeout.
    import aiohttp
    from aiohttp.test_utils import TestServer
    from conftest import Gui, scaled
    import vehicle_sil_gui.hub as hub_module
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.server import GuiServer, Options

    file = "flood.yaml" if kind == "slow-client" else "finding-flood.yaml"
    report = tmp_path / "replay-slow.txt"
    monkeypatch.setenv("REPLAY_FLOOD", str(hub_module.QUEUE_LIMIT + 2000))
    monkeypatch.setenv("REPLAY_TICK_MS", "10")
    monkeypatch.setenv("REPLAY_REPORT", str(report))
    monkeypatch.delenv("REPLAY_FAULT", raising=False)
    monkeypatch.delenv("REPLAY_CASE", raising=False)
    monkeypatch.setattr(hub_module, "SEND_TIMEOUT_S", max(hub_module.SEND_TIMEOUT_S, scaled(120)))

    def ended_or_resynced_ended(m: dict) -> bool:
        return (
            m["type"] in ("session", "hello")
            and isinstance(m.get("session"), dict)
            and m["session"].get("state") == "ended"
        )

    async def talk() -> None:
        launcher = Launcher(REPLAY)
        await launcher.probe()
        server = GuiServer(Options(root=CONFIGS, launcher=launcher, port=0, token="test-token"))
        test_server = TestServer(server.app(), host="127.0.0.1")
        await test_server.start_server()
        assert test_server.port is not None
        server.hosts = {f"127.0.0.1:{test_server.port}"}
        server.origins = {f"http://127.0.0.1:{test_server.port}"}
        gui = Gui(
            proc=None,
            port=test_server.port,
            token="test-token",
            url=f"http://127.0.0.1:{test_server.port}/#token=test-token",
            stderr=tmp_path / ".err",
        )
        gate = asyncio.Event()
        try:
            async with aiohttp.ClientSession() as http:
                c = Client(gui, http)
                slow = await c.ws()
                await slow.until(is_synced)
                assert len(server.ws.hub.clients) == 1
                slow_client = next(iter(server.ws.hub.clients))
                real_send = slow_client.send

                async def gated_send(text: str) -> None:
                    await gate.wait()
                    await real_send(text)

                slow_client.send = gated_send  # type: ignore[method-assign]
                fast = await c.ws()
                await fast.until(is_synced)
                status, body = await c.post("api/run", {"file": file, "stop_at_ms": 1000})
                assert status == 200, body
                await fast.until(ended_or_resynced_ended, timeout=120)
                if kind == "slow-client":
                    assert slow_client.sheds >= 1 and slow_client.resyncs == 0
                else:
                    assert slow_client.resyncs >= 1
                gate.set()
                if kind == "slow-client":
                    got = await slow.until(
                        lambda m: m["type"] == "dropped" and m.get("reason") == "slow-client",
                        timeout=120,
                    )
                else:
                    got = await slow.until(lambda m: m["type"] == "resync", timeout=120)
                message = got[-1]
                if kind == "slow-client":
                    assert message["reason"] == "slow-client" and message["log"].get("Engine", 0) > 0
                    await slow.until(is_ended, timeout=120)
                    message = {**message, "log": {"Engine": 1000}, "events": 0}
                else:
                    resynced = await slow.until(is_synced, timeout=120)
                    assert resynced[0]["type"] == "hello" and resynced[0]["session"]["state"] == "ended"
                check_example(f"ws-{kind}", ws("What a screen that reads too slowly gets (one message; the numbers "
                                               "are examples).", [], [message]), gui)
                await slow.close()
                await fast.close()
        finally:
            gate.set()
            await server.shutdown()
            await test_server.close()

    asyncio.run(talk())
    mistakes = report.read_text(encoding="utf-8") if report.exists() else ""
    assert not mistakes, f"the stand-in launcher ended on a mistake:\n{mistakes}"


def test_ws_unauthorized_example(tmp_path: Path) -> None:
    async def talk(c: Client) -> None:
        gui = c.gui
        sock = await c.ws({"token": "wrong"})
        sock.sent[0]["token"] = "wrong"
        got = await sock.until(lambda m: True)
        check_example("ws-unauthorized", {"description": "A wrong token: an error, then the server closes "
                                                         "the connection with code 4401.",
                                          "client": sock.sent, "server": got}, gui)
    run_stub_gui(talk, tmp_path)


def _sample_allowed() -> dict:
    ok = {"ok": True, "reason": None, "message": None}
    return {"start": ok, "stop": {"ok": False, "reason": "not-running", "message": "not running"},
            "force": {"ok": False, "reason": "not-running", "message": "not running"},
            "save": {**ok, "caution": None}}


def _sample_launcher_state() -> dict:
    ok = {"ok": True, "reason": None, "message": None, "caution": None}
    return {
        "rev": 1, "seq": 5, "phase": "running", "paused": False, "paused_at_ms": None,
        "paused_at_ns": None, "holding": False, "time_epoch": 0,
        "speed": 1, "pacing": "on-time", "stop": {"requests": 0, "by": None}, "scenario": False,
        "handed_over": False, "scenario_over_at_ms": None, "outside": [],
        "allowed": {
            "pause": ok, "resume": {**ok, "ok": False, "reason": "not-paused", "message": "not paused"},
            "step": {**ok, "ok": False, "reason": "not-paused", "message": "not paused", "min_ms": 1, "max_ms": 10**12},
            "run_until": {**ok, "ok": False, "reason": "not-paused", "message": "not paused"},
            "speed": {**ok, "min": 1e-6, "max": 1000000.0},
            "stop": ok, "write": ok,
        },
    }


def _sample_ended_session(*, with_scenario: bool = False) -> dict:
    scenario = None
    if with_scenario:
        scenario = {
            "file": "scenarios/fails.yaml", "name": "speed too high", "step_count": 1, "steps_omitted": 0,
            "status": "failed", "over_at_ms": 100, "handed_over": False,
            "steps": [{"index": 1, "line": 5, "kind": "set", "text": "set Engine.engine.demand = 50",
                       "status": "passed", "start_ms": 0, "at_ms": 0, "end_ms": 0, "code": None, "message": None}],
        }
    return {
        "id": "1", "run_t0_ms": 0, "file": "simulation.yaml", "speed": 1, "intent": {},
        "started_at": "2026-01-01T00:00:00.000Z", "ended_at": "2026-01-01T00:00:01.000Z",
        "state": "ended",
        "launcher": {"pid": 10001, "running": False, "exit_code": 0, "signal": None, "silent_s": None,
                     "mode": "cold", "process_alive": False},
        "stop": "none", "phase": "ended", "last_seq": 10, "last_t_ms": 100,
        "time": {"event": "time", "seq": 9, "t_ms": 90, "sim_ms": 1000, "actual_speed": None,
                 "late_steps": 0, "max_late_ms": 0, "slipped_ms": 0, "late_ms": 0},
        "check": {"vehicle_sil_check": 2, "vehicle_sil": "<version>", "file": "simulation.yaml", "result": "passed",
                  "strict": False, "errors": 0, "warnings": 0, "notes": 0, "stop_at_ms": 1000, "time_step_ms": 5,
                  "participants": [], "networks": [], "findings": [], "scenario": None},
        "registry": {"event": "registry", "seq": 2, "t_ms": 20, "uri": "silkit://127.0.0.1:8501"},
        "participants": [], "participants_omitted": 0, "findings": [], "findings_omitted": 0,
        "result": {"vehicle_sil_run": 3, "vehicle_sil": "<version>", "result": "passed", "end": "completed",
                   "ok": True, "message": "ok", "errors": 0, "warnings": 0, "notes": 0, "simulation": "ended",
                   "interrupted_by": None, "timing": None, "participants": [], "findings": [], "check": None,
                   "scenario": None, "timeline": None},
        "log": {}, "problems": [], "problems_omitted": 0, "scenario": scenario,
        "timeline_url": "api/timeline/1" if with_scenario else None,
        "can": {
            "state": "off", "reason": "not-requested", "networks": [],
            "total_frames": 0, "kept_frames": 0, "oldest_seq": None, "latest_seq": 0,
            "dropped": {"total": 0, "queue": 0, "stream": 0, "untimed": 0, "buffer": 0, "by_network": {}},
        },
        "last_command": None, "launcher_state": _sample_launcher_state(), "allowed": _sample_allowed(),
    }


def test_protocol_v5_validators_catch_drift() -> None:
    """Negative tests ensuring Protocol v5 validators detect unknown/missing types, bad order, and nested drift."""
    import copy

    allowed = _sample_allowed()
    starting_allowed = {**allowed, "start": {"ok": False, "reason": "starting", "message": "starting"}}
    allowed_ex = {
        "client": [{"type": "auth", "token": "<token>"}],
        "server": [
            {"type": "hello", "vehicle_sil_gui": 7, "version": "<version>", "instance": "0123456789abcdef",
             "stream_seq": 0, "session": None, "allowed": allowed, "replay": None,
             "runtime": {"mode": "cold", "state": "idle", "config": None, "reason": None, "message": None}},
            {"type": "synced", "stream_seq": 0, "run_id": None, "last_seq": None},
            {"type": "allowed", "stream_seq": 1, "run_id": None, "allowed": starting_allowed},
            {"type": "allowed", "stream_seq": 2, "run_id": None, "allowed": allowed},
        ],
    }
    _validate_protocol_v5_example("ws-allowed", allowed_ex)

    # Unknown message type
    bad_unknown = copy.deepcopy(allowed_ex)
    bad_unknown["server"].append({"type": "mystery_msg", "stream_seq": 99})
    with pytest.raises(AssertionError):
        _validate_protocol_v5_example("ws-allowed", bad_unknown)

    # Non-monotonic stream_seq after synced
    bad_seq = copy.deepcopy(allowed_ex)
    bad_seq["server"][-1]["stream_seq"] = bad_seq["server"][-2]["stream_seq"]
    with pytest.raises(AssertionError):
        _validate_protocol_v5_example("ws-allowed", bad_seq)

    # Corrupted nested allowed.save.caution
    bad_nested = copy.deepcopy(allowed_ex)
    del bad_nested["server"][0]["allowed"]["save"]["caution"]
    with pytest.raises(AssertionError):
        _validate_protocol_v5_example("ws-allowed", bad_nested)

    # ws-allowed semantic check catches altered allowed payload values
    bad_allowed = copy.deepcopy(allowed_ex)
    bad_allowed["server"][2]["allowed"]["start"]["ok"] = True
    with pytest.raises(AssertionError):
        _assert_ws_allowed(bad_allowed)

    # in-replay error stream_seq monotonicity
    ended_sess = _sample_ended_session()
    replay_ex = {
        "client": [{"type": "auth", "token": "<token>"}],
        "server": [
            {"type": "hello", "vehicle_sil_gui": 7, "version": "<version>", "instance": "0123456789abcdef",
             "stream_seq": 10, "session": {**ended_sess, "variables": {"state": "ended", "reason": None,
             "initial": {"state": "failed", "code": "ended", "peer": None, "reason": None}, "peers": [],
             "peers_omitted": 0, "variables_omitted": 0, "operations": [], "operations_from_seq": 0,
             "operations_open_omitted": 0}}, "allowed": allowed, "replay": {"after_stream_seq": None},
             "runtime": {"mode": "cold", "state": "idle", "config": None, "reason": None, "message": None}},
            {"type": "event", "stream_seq": 5, "run_id": "1",
             "event": {"event": "log", "seq": 5, "t_ms": 50, "source": "Engine", "line": "hi"}},
            {"type": "synced", "stream_seq": 10, "run_id": "1", "last_seq": 10},
        ],
    }
    _validate_protocol_v5_example("ws-replay", replay_ex)
    bad_replay = copy.deepcopy(replay_ex)
    bad_replay["server"].insert(2, {
        "type": "error", "stream_seq": bad_replay["server"][1]["stream_seq"],
        "run_id": "1", "code": "bad-line", "message": "x", "detail": None,
    })
    with pytest.raises(AssertionError):
        _validate_protocol_v5_example("ws-replay", bad_replay)

    # session.launcher_state missing nested caution is rejected
    pass_ex = {
        "client": [{"type": "auth", "token": "<token>"}],
        "server": [
            {"type": "session", "stream_seq": 10, "session": copy.deepcopy(ended_sess)},
        ],
    }
    _validate_protocol_v5_example("ws-pass", pass_ex)
    bad_pass = copy.deepcopy(pass_ex)
    del bad_pass["server"][0]["session"]["launcher_state"]["allowed"]["pause"]["caution"]
    with pytest.raises(AssertionError):
        _validate_protocol_v5_example("ws-pass", bad_pass)


def test_openapi_and_schemas_have_no_drift(tmp_path: Path) -> None:
    """Offline OpenAPI and JSON Schema export is deterministic and writes all expected targets."""
    assert default_protocol_dir() == REPOSITORY / "build" / "gui-protocol"
    rendered = render_openapi_all()
    assert set(rendered) == set(OPENAPI_TARGETS) == {
        "openapi.yaml",
        "schemas/ws-server.schema.json",
        "schemas/ws-client.schema.json",
        "schemas/ws-command-event.schema.json",
        "schemas/cli-json.schema.json",
    }
    written = write_openapi_all(tmp_path)
    assert len(written) == len(OPENAPI_TARGETS)
    problems = check_openapi_drift(tmp_path)
    assert problems == [], "\n".join(problems)


def test_cli_json_schema_validates_readiness(tmp_path: Path) -> None:
    """Real `vehicle-sil-gui --json` stdout (`gui.info`) conforms to cli-json.schema.json across modes."""
    validator = _contract_validators()["CliReadyMessage"]
    with gui_server(tmp_path) as gui:
        assert gui.info is not None
        validator.validate(gui.info)
        assert gui.info["pid"] == gui.proc.pid and isinstance(gui.info["instance"], str) and gui.info["instance"]
        assert "auth" not in gui.info and "dev_url" not in gui.info
    with gui_server(tmp_path, args=("--no-auth",)) as gui:
        assert gui.info is not None
        validator.validate(gui.info)
        assert gui.info.get("auth") is False
    with gui_server(tmp_path, args=("--dev-origin", "http://127.0.0.1:4200")) as gui:
        assert gui.info is not None
        validator.validate(gui.info)
        assert isinstance(gui.info.get("dev_url"), str) and gui.info["dev_url"].startswith("http://127.0.0.1:4200")
    for bad in (
        {"vehicle_sil_gui": 6, "url": "http://127.0.0.1:8765/", "port": 8765, "pid": 1, "instance": "abc"},
        {"vehicle_sil_gui": 7, "url": "http://127.0.0.1:8765/", "port": 8765, "pid": 1, "instance": "abc", "auth": True},
        {"vehicle_sil_gui": 7, "url": "http://127.0.0.1:8765/", "port": 8765, "pid": 1, "instance": "abc", "auth": None},
        {"vehicle_sil_gui": 7, "url": "http://127.0.0.1:8765/", "port": 0, "pid": 1, "instance": "abc"},
        {"vehicle_sil_gui": 7, "url": "http://127.0.0.1:8765/", "port": 8765, "pid": 0, "instance": "abc"},
        {"vehicle_sil_gui": 7, "url": "http://127.0.0.1:8765/", "port": 8765, "pid": 1, "instance": ""},
        {"vehicle_sil_gui": 7, "url": "http://127.0.0.1:8765/", "port": 8765, "pid": 1, "instance": "abc", "extra": 1},
    ):
        with pytest.raises(jsonschema.ValidationError):
            validator.validate(bad)


def test_protocol_contract_schemas_are_valid() -> None:
    """openapi.yaml (all 46 routes) and all 4 schemas/*.schema.json pass Draft 2020-12 schema checks."""
    openapi_doc = _openapi_document()
    assert openapi_doc["openapi"] == "3.1.0"
    routes = route_specs()
    assert len(routes) == 46
    for spec in routes:
        op = openapi_doc["paths"][spec.path][spec.method.lower()]
        assert op["operationId"] == spec.operation_id
        expected_statuses = {"200", *(str(s) for s in spec.error_statuses)}
        assert expected_statuses <= set(op["responses"].keys()), (spec.path, spec.method)
    assert "502" in openapi_doc["paths"]["/api/write"]["post"]["responses"]
    assert "bearerAuth" in openapi_doc["components"]["securitySchemes"]
    for schema_name, schema in openapi_doc["components"]["schemas"].items():
        jsonschema.Draft202012Validator.check_schema(schema)
    rendered = _rendered_protocol()
    for rel in (
        "schemas/ws-server.schema.json",
        "schemas/ws-client.schema.json",
        "schemas/ws-command-event.schema.json",
        "schemas/cli-json.schema.json",
    ):
        jsonschema.Draft202012Validator.check_schema(json.loads(rendered[rel]))


def test_protocol_contract_schemas_catch_drift() -> None:
    """Negative and positive checks proving OpenAPI and WS command schemas enforce exact wire contracts."""
    validators = _contract_validators()
    req_v = validators["TimeCommandRequest"]
    ack_v = validators["TimeCommandAck"]
    ws_v = validators["WsCommandEvent"]

    # Valid TimeCommandRequest shapes: targeted with required run_id & instance
    t = {"run_id": "abc-1", "instance": "abc"}
    for good in (
        {"command": "pause", **t},
        {"command": "resume", "id": 0, **t},
        {"command": "step", "ms": 1, "id": 1 << 53, **t},
        {"command": "run_until", "at_ms": 0, **t},
        {"command": "run_until", "at_ms": 10**12, **t},
        {"command": "speed", "value": "max", **t},
        {"command": "speed", "value": 0.000001, **t},
        {"command": "speed", "value": 1000000, "id": 7, **t},
    ):
        req_v.validate(good)

    # Invalid TimeCommandRequest shapes: missing/single target, bad ranges, bad types, extra fields
    for bad in (
        {"command": "pause"},
        {"command": "pause", "run_id": "1"},
        {"command": "pause", "instance": "0123456789abcdef"},
        {"command": "pause", "run_id": "", "instance": "0123456789abcdef"},
        {"command": "pause", "run_id": "1", "instance": ""},
        {"command": "pause", "run_id": None, "instance": "0123456789abcdef"},
        {"command": "stop", **t},
        {"command": "pause", "ms": 10, **t},
        {"command": "pause", "extra": 1, **t},
        {"command": "step", "ms": 0, **t},
        {"command": "step", "ms": -5, **t},
        {"command": "step", "ms": 10**12 + 1, **t},
        {"command": "step", "ms": True, **t},
        {"command": "step", "ms": 1.5, **t},
        {"command": "run_until", "at_ms": -1, **t},
        {"command": "run_until", "at_ms": 10**12 + 1, **t},
        {"command": "speed", "value": 0, **t},
        {"command": "speed", "value": 1e-7, **t},
        {"command": "speed", "value": 1_000_000.1, **t},
        {"command": "speed", "value": "fast", **t},
        {"command": "speed", "value": True, **t},
        {"command": "pause", "id": -1, **t},
        {"command": "pause", "id": (1 << 53) + 1, **t},
        {"command": "pause", "id": True, **t},
        {"command": "pause", "id": "7", **t},
    ):
        with pytest.raises(jsonschema.ValidationError, match="."):
            req_v.validate(bad)

    # TimeCommandAck must not echo run_id/instance inside command
    ack_v.validate({"run_id": "abc-1", "command": {"command": "step", "ms": 25, "id": 3}})
    with pytest.raises(jsonschema.ValidationError):
        ack_v.validate({"run_id": "abc-1", "command": {"command": "step", "ms": 25, "run_id": "abc-1", "instance": "abc"}})

    # RunTarget enforces both non-empty strings with no extra keys
    target_v = validators["RunTarget"]
    target_v.validate({"run_id": "abc-1", "instance": "abc"})
    for bad_target in (
        {"run_id": "abc-1"},
        {"instance": "abc"},
        {"run_id": "", "instance": "abc"},
        {"run_id": "abc-1", "instance": "abc", "extra": 1},
    ):
        with pytest.raises(jsonschema.ValidationError):
            target_v.validate(bad_target)

    # Valid WS command events (accepted, refused, launcher-level refused with asked_run)
    for good_ws in (
        {
            "type": "event",
            "stream_seq": 10,
            "run_id": "abc-1",
            "event": {
                "event": "command", "seq": 5, "t_ms": 100, "run": "abc-1",
                "command": "step", "source": "stdin", "accepted": True,
                "message": None, "reason": None, "ms": 30, "at_ms": 30, "id": 7,
            },
        },
        {
            "type": "event",
            "stream_seq": 11,
            "run_id": "abc-1",
            "event": {
                "event": "command", "seq": 6, "t_ms": 110, "run": "abc-1",
                "command": "step", "source": "stdin", "accepted": False,
                "message": "step works while paused", "reason": "not-paused", "id": 8,
            },
        },
        {
            "type": "event",
            "stream_seq": 12,
            "run_id": "abc-1",
            "event": {
                "event": "command", "seq": 7, "t_ms": 120,
                "command": None, "source": "stdin", "accepted": False,
                "message": "wrong run", "reason": "run-changed", "asked_run": "abc-0", "id": None,
            },
        },
    ):
        ws_v.validate(good_ws)

    # Invalid WS command events
    base_ev = {
        "event": "command", "seq": 5, "t_ms": 100, "run": "abc-1",
        "command": "step", "source": "stdin", "accepted": True,
        "message": None, "reason": None, "id": 7,
    }
    for bad_ws in (
        # accepted: true with non-null reason
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "reason": "not-paused"}},
        # accepted: true with asked_run (only emitted on launcher-level refusals)
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "asked_run": "abc-1"}},
        # accepted: true with null command
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "command": None}},
        # ms present on a non-step command
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "command": "pause", "ms": 10}},
        # accepted: false with ms or at_ms
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "accepted": False, "reason": "not-paused", "ms": 10}},
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "accepted": False, "reason": "not-paused", "at_ms": 10}},
        # missing required id
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {k: v for k, v in base_ev.items() if k != "id"}},
        # unknown source
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "source": "http"}},
        # invalid id type/range
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "id": -1}},
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "id": True}},
        # extra key on envelope or event
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "extra": 1, "event": base_ev},
        {"type": "event", "stream_seq": 10, "run_id": "abc-1", "event": {**base_ev, "extra": 1}},
    ):
        with pytest.raises(jsonschema.ValidationError):
            ws_v.validate(bad_ws)

    # Request schema precision: required instance, non-empty writes and unique participant lists
    write_v = validators["req:POST /api/write"]
    for bad_write in (
        {"run_id": "abc-1", "writes": {"Engine": {"engine.demand": 1}}},
        {"run_id": "abc-1", "instance": "abc", "writes": {}},
        {"run_id": "abc-1", "instance": "abc", "writes": {"Engine": {}}},
    ):
        with pytest.raises(jsonschema.ValidationError):
            write_v.validate(bad_write)
    for route_key in ("req:POST /api/prepare", "req:POST /api/run", "req:POST /api/check"):
        for field in ("disable", "enable", "manual"):
            with pytest.raises(jsonschema.ValidationError):
                validators[route_key].validate({"file": "simulation.yaml", field: ["A", "A"]})

    # POST /api/run accepts `if_current: {instance, run_id: str | null}` while POST /api/check forbids it.
    run_v = validators["req:POST /api/run"]
    check_v = validators["req:POST /api/check"]
    run_v.validate({"file": "simulation.yaml", "if_current": {"instance": "abc", "run_id": None}})
    run_v.validate({"file": "simulation.yaml", "if_current": {"instance": "abc", "run_id": "abc-1"}})
    for bad_run in (
        {"file": "simulation.yaml", "if_current": None},
        {"file": "simulation.yaml", "if_current": {"instance": "abc"}},
        {"file": "simulation.yaml", "if_current": {"instance": "", "run_id": None}},
        {"file": "simulation.yaml", "if_current": {"instance": "abc", "run_id": ""}},
        {"file": "simulation.yaml", "if_current": {"instance": "abc", "run_id": None, "extra": 1}},
    ):
        with pytest.raises(jsonschema.ValidationError):
            run_v.validate(bad_run)
    with pytest.raises(jsonschema.ValidationError):
        check_v.validate({"file": "simulation.yaml", "if_current": {"instance": "abc", "run_id": None}})

    # POST /api/runs/{run_id}/step-and-read accepts mixed "<peer>.<var>" and VariableRefInput {peer, name}
    step_v = validators["req:POST /api/runs/{run_id}/step-and-read"]
    step_v.validate({
        "instance": "abc",
        "step_ms": 10,
        "read": {
            "a": "Engine.engine.speed",
            "b": {"peer": "ecu.left", "name": "rpm"},
        },
    })
    for bad_step_read in (
        {"instance": "abc", "step_ms": 10, "read": {"a": ""}},
        {"instance": "abc", "step_ms": 10, "read": {"a": {"peer": "", "name": "rpm"}}},
        {"instance": "abc", "step_ms": 10, "read": {"a": {"peer": "ecu.left", "name": ""}}},
        {"instance": "abc", "step_ms": 10, "read": {"a": {"peer": "ecu.left", "name": "rpm", "extra": 1}}},
        {"instance": "abc", "step_ms": 10, "read": {"a": 123}},
    ):
        with pytest.raises(jsonschema.ValidationError):
            step_v.validate(bad_step_read)

    # GET /api/runs/{run_id}/snapshot response accepts status="missing"
    snap_v = validators["resp:GET /api/runs/{run_id}/snapshot"]
    snap_v.validate({
        "instance": "abc",
        "run_id": "abc-1",
        "run_state": "paused",
        "sim_ms": 10,
        "sim_ns": 10_000_000,
        "time_epoch": 2,
        "holding": False,
        "reason": None,
        "peers": {
            "Ghost": {
                "status": "missing",
                "connected": False,
                "virtual_time": None,
                "step_ns": None,
                "sample_period_ns": None,
                "sample_ms": None,
                "sample_ns": None,
                "sample_seq": None,
                "values": {},
                "availability": {},
            },
        },
    })

    # WS server schema precision: seq/t_ms on all launcher events, tightened summaries, non-empty availability, float scenario ms
    ws_srv_v = validators["WsServerMessage"]
    for bad_ev_frame in (
        {"type": "event", "stream_seq": 2, "run_id": "abc-1", "event": {"event": "phase", "phase": "running"}},
        {"type": "event", "stream_seq": 2, "run_id": "abc-1", "event": {"event": "phase", "seq": "bad", "phase": "running"}},
        {"type": "event", "stream_seq": 2, "run_id": "abc-1", "event": {"event": "phase", "seq": 1, "t_ms": "bad", "phase": "running"}},
        {"type": "event", "stream_seq": 2, "run_id": "abc-1", "event": {"event": "check", "seq": 1, "check": {"participants": []}}},
        {"type": "event", "stream_seq": 2, "run_id": "abc-1", "event": {"event": "result", "seq": 1, "result": {}}},
        {"type": "availability", "stream_seq": 2, "run_id": "abc-1", "peers": {}},
    ):
        with pytest.raises(jsonschema.ValidationError):
            ws_srv_v.validate(bad_ev_frame)

    import copy
    end_sess = {"type": "session", "stream_seq": 20, "session": _sample_ended_session(with_scenario=True)}
    # Sub-millisecond float scenario timings are accepted by both WS and HTTP session schemas
    end_sess["session"]["scenario"]["over_at_ms"] = 12.5
    end_sess["session"]["scenario"]["steps"][0]["start_ms"] = 0.5
    end_sess["session"]["scenario"]["steps"][0]["at_ms"] = 10.25
    end_sess["session"]["scenario"]["steps"][0]["end_ms"] = 12.5
    ws_srv_v.validate(end_sess)
    # Missing required nested summary fields are rejected directly by ws-server.schema.json
    for mutate in (
        lambda s: s["time"].pop("event"),
        lambda s: s["registry"].clear(),
        lambda s: s["result"].clear(),
    ):
        broken = copy.deepcopy(end_sess)
        mutate(broken["session"])
        with pytest.raises(jsonschema.ValidationError):
            ws_srv_v.validate(broken)


def test_openapi_error_descriptions_match_http_error_codes() -> None:
    """Every HTTP status and error code in contracts.HTTP_ERROR_CODES (except router-level static 405)
    must appear under its matching status in openapi.ERROR_DESCRIPTIONS without extras or omissions."""
    static_only_statuses = {405}
    codes_for_405 = {code for code, status in HTTP_ERROR_CODES.items() if status in static_only_statuses}
    assert codes_for_405 == {ErrorCode.METHOD_NOT_ALLOWED}

    expected_statuses = {status for status in HTTP_ERROR_CODES.values() if status not in static_only_statuses}
    assert set(ERROR_DESCRIPTIONS) == expected_statuses

    for status, description in ERROR_DESCRIPTIONS.items():
        expected_codes = {code.value for code, st in HTTP_ERROR_CODES.items() if st == status}
        described_codes = set(re.findall(r"`([a-z][a-z0-9-]*)`", description))
        assert described_codes == expected_codes, (status, described_codes, expected_codes)
