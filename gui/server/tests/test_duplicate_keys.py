"""Duplicate JSON key rejection across GUI server REST entry points (G11)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from conftest import Client, is_ended, is_synced, is_variables, run_stub_gui
from vehicle_sil_gui.contracts import StepAndReadErrorDetail, parse_json_object


def _is_operation(seq: int, state: str):
    return lambda m: m["type"] == "operation" and m["seq"] == seq and m["state"] == state


# ------------------------------------------------------------ Unit tests: parse_json_object


@pytest.mark.parametrize("allow_non_finite", [False, True])
@pytest.mark.parametrize(
    ("raw", "expected_key"),
    [
        # Both key orders with different values
        ('{"force":true,"force":false}', "force"),
        ('{"force":false,"force":true}', "force"),
        ('{"run_id":"r1","run_id":"r2"}', "run_id"),
        ('{"run_id":"r2","run_id":"r1"}', "run_id"),
        ('{"command":"pause","command":"resume"}', "command"),
        ('{"command":"resume","command":"pause"}', "command"),
        ('{"ms":10,"ms":50}', "ms"),
        ('{"ms":50,"ms":10}', "ms"),
        # Identical values
        ('{"force":false,"force":false}', "force"),
        ('{"ms":10,"ms":10}', "ms"),
        ('{"writes":{"Engine":{"engine.demand":10,"engine.demand":10}}}', "engine.demand"),
        # Escape-decoded collisions
        (r'{"\u0066orce":true,"force":false}', "force"),
        (r'{"force":false,"\u0066orce":true}', "force"),
        (r'{"com\u006dand":"pause","command":"resume"}', "command"),
        (r'{"m\u0073":10,"ms":50}', "ms"),
        (r'{"writes":{"Engine":{"engine.\u0064emand":10,"engine.demand":20}}}', "engine.demand"),
        (r'{"writes":{"Engine":{"engine.demand":20,"engine.\u0064emand":10}}}', "engine.demand"),
        # Nested duplicates: duplicate peer in writes, duplicate input in writes[peer], duplicate in array object
        ('{"writes":{"Engine":{"engine.demand":10},"Engine":{"engine.mode":"on"}}}', "Engine"),
        ('{"writes":{"Engine":{"engine.demand":10,"engine.demand":20}}}', "engine.demand"),
        ('{"writes":{"Engine":{"engine.demand":20,"engine.demand":10}}}', "engine.demand"),
        ('{"items":[{"a":1,"a":2}]}', "a"),
        # Edge-case key names: empty key, escaped quotes/backslashes, lone surrogate
        ('{"":1,"":2}', ""),
        (r'{"a\"b":1,"a\u0022b":2}', 'a"b'),
        (r'{"\ud800":1,"\ud800":2}', "\ud800"),
    ],
)
def test_parse_json_object_rejects_duplicate_keys(
    allow_non_finite: bool, raw: str, expected_key: str
) -> None:
    with pytest.raises(ValueError, match="duplicate JSON key") as exc_info:
        parse_json_object(raw, allow_non_finite=allow_non_finite)
    msg = str(exc_info.value)
    assert len(msg) < 400
    assert repr(expected_key) in msg
    # Message must be safely JSON-serializable even for lone-surrogate keys.
    assert json.dumps({"message": msg})


def test_parse_json_object_truncates_huge_duplicate_key_and_preserves_siblings_and_malformed() -> None:
    huge = "k" * 500
    raw_huge = f'{{"{huge}":1,"{huge}":2}}'
    with pytest.raises(ValueError, match="duplicate JSON key") as exc_info:
        parse_json_object(raw_huge, allow_non_finite=True)
    assert len(str(exc_info.value)) < 200
    assert "..." in str(exc_info.value)

    # Identical keys in separate sibling objects are valid.
    sib_raw = '{"writes":{"ECU1":{"a":1,"b":2},"ECU2":{"a":3,"b":4}},"items":[{"x":1},{"x":2}]}'
    expected_sib = {
        "writes": {"ECU1": {"a": 1, "b": 2}, "ECU2": {"a": 3, "b": 4}},
        "items": [{"x": 1}, {"x": 2}],
    }
    assert parse_json_object(sib_raw, allow_non_finite=False) == expected_sib
    assert parse_json_object(sib_raw, allow_non_finite=True) == expected_sib

    # Existing malformed-JSON and non-object diagnostics stay unchanged.
    for bad in (b"{not json", b"", b"\xff\xfe"):
        with pytest.raises(ValueError, match="^the body is not JSON$"):
            parse_json_object(bad, allow_non_finite=True)
        with pytest.raises(ValueError, match="^the body is not JSON$"):
            parse_json_object(bad, allow_non_finite=False)

    for non_obj in (b"[1, 2]", b"123", b'"text"', b"null"):
        with pytest.raises(ValueError, match="^the body must be a JSON object$"):
            parse_json_object(non_obj, allow_non_finite=True)

    # Non-finite behavior stays distinct: rejected when allow_non_finite=False, allowed when True.
    with pytest.raises(ValueError, match="^the body is not JSON$"):
        parse_json_object(b'{"x": NaN}', allow_non_finite=False)
    parsed_nf = parse_json_object(b'{"x": NaN}', allow_non_finite=True)
    assert list(parsed_nf.keys()) == ["x"]


# ------------------------------------------------------------ HTTP E2E tests (stub launcher)


def test_http_rejects_duplicate_keys_with_zero_side_effects_across_operations(tmp_path: Path) -> None:
    async def talk(c: Client) -> None:
        _, app = await c.get("api/app")
        inst = app["instance"]
        ws = await c.ws()

        # 1. Duplicate keys on POST api/run (both orders, identical, escaped, nested params) -> 0 runs started.
        for raw_run in (
            '{"file":"simulation.yaml","start_paused":true,"start_paused":false}',
            '{"file":"simulation.yaml","start_paused":false,"start_paused":true}',
            '{"file":"simulation.yaml","start_paused":true,"start_paused":true}',
            r'{"file":"simulation.yaml","\u0073tart_paused":true,"start_paused":false}',
            '{"file":"simulation.yaml","params":{"rpm":1000,"rpm":2000}}',
        ):
            status, body = await c.post("api/run", raw=raw_run.encode("utf-8"))
            assert status == 400 and body["error"]["code"] == "invalid-json", raw_run
            assert "duplicate JSON key" in body["error"]["message"]
            assert len(body["error"]["message"]) < 400

        _, sess_before = await c.get("api/session")
        assert sess_before["session"] is None

        # Existing malformed-JSON diagnostics still work on api/run.
        st_bad, body_bad = await c.post("api/run", raw=b"{not json")
        assert (st_bad, body_bad["error"]["code"]) == (400, "invalid-json")
        assert body_bad["error"]["message"] == "the body is not JSON"

        # Immediately following valid POST api/run starts exactly 1 run.
        st_run, started = await c.post("api/run", {"file": "forever.yaml", "start_paused": True})
        assert st_run == 200, started
        sid = started["run_id"]
        await ws.until(is_variables("ready"))
        await ws.until_stands(0)

        # 2. Duplicate keys on POST api/write (writes[peer] var name both orders/same/escaped, duplicate peer, top-level)
        #    -> 400 invalid-json, 0 write operations.
        for raw_write in (
            f'{{"run_id":"{sid}","instance":"{inst}","writes":{{"Engine":{{"engine.demand":10,"engine.demand":25}}}}}}',
            f'{{"run_id":"{sid}","instance":"{inst}","writes":{{"Engine":{{"engine.demand":25,"engine.demand":10}}}}}}',
            f'{{"run_id":"{sid}","instance":"{inst}","writes":{{"Engine":{{"engine.demand":10,"engine.demand":10}}}}}}',
            f'{{"run_id":"{sid}","instance":"{inst}","writes":{{"Engine":{{"engine.\\u0064emand":10,"engine.demand":25}}}}}}',
            f'{{"run_id":"{sid}","instance":"{inst}","writes":{{"Engine":{{"engine.demand":10}},"Engine":{{"engine.mode":"on"}}}}}}',
            f'{{"run_id":"{sid}","run_id":"{sid}","instance":"{inst}","writes":{{"Engine":{{"engine.demand":10}}}}}}',
            f'{{"run_id":"{sid}","instance":"{inst}","writes":{{"Engine":{{"engine.demand":NaN,"engine.demand":10}}}}}}',
        ):
            status, body = await c.post("api/write", raw=raw_write.encode("utf-8"))
            assert status == 400 and body["error"]["code"] == "invalid-json", raw_write
            assert "duplicate JSON key" in body["error"]["message"]

        _, sess = await c.get("api/session")
        assert sess["session"]["variables"]["operations"] == []
        assert sess["session"]["launcher_state"]["paused_at_ms"] == 0

        # Non-finite without duplicate key still returns invalid-field (existing behavior preserved).
        st_nf, body_nf = await c.post(
            "api/write",
            raw=f'{{"run_id":"{sid}","instance":"{inst}","writes":{{"Engine":{{"engine.demand":NaN}}}}}}'.encode(),
        )
        assert (st_nf, body_nf["error"]["code"]) == (400, "invalid-field")

        # Immediately following valid multi-input write across two peers (including identical key names
        # in separate sibling peer objects, such as ecu.connected) executes exactly 1 operation.
        st_w, w_ok = await c.post(
            "api/write",
            {
                "run_id": sid,
                "instance": inst,
                "writes": {
                    "Engine": {"engine.demand": 15, "engine.mode": "on", "ecu.connected": True},
                    "Dashboard": {"dashboard.demand": 5, "ecu.connected": True},
                },
                "targets": await c.targets(["Engine", "Dashboard"]),
            },
        )
        assert st_w == 200 and w_ok["operation"] == 1, w_ok
        await ws.until(_is_operation(1, "queued"))
        _, sess = await c.get("api/session")
        assert len(sess["session"]["variables"]["operations"]) == 1

        # 3. Duplicate keys on POST api/time (command, ms, run_id: both orders, same value, escaped)
        #    -> 400 invalid-json, 0 time advances (paused_at_ms stays 0).
        for raw_time in (
            f'{{"run_id":"{sid}","instance":"{inst}","command":"step","ms":10,"ms":50}}',
            f'{{"run_id":"{sid}","instance":"{inst}","command":"step","ms":50,"ms":10}}',
            f'{{"run_id":"{sid}","instance":"{inst}","command":"step","ms":10,"ms":10}}',
            f'{{"run_id":"{sid}","instance":"{inst}","command":"step","m\\u0073":10,"ms":50}}',
            f'{{"run_id":"{sid}","instance":"{inst}","command":"pause","command":"resume"}}',
            f'{{"run_id":"{sid}","instance":"{inst}","command":"resume","command":"pause"}}',
            f'{{"run_id":"{sid}","instance":"{inst}","com\\u006dand":"pause","command":"resume"}}',
            f'{{"run_id":"{sid}","run_id":"other","instance":"{inst}","command":"step","ms":10}}',
        ):
            status, body = await c.post("api/time", raw=raw_time.encode("utf-8"))
            assert status == 400 and body["error"]["code"] == "invalid-json", raw_time
            assert "duplicate JSON key" in body["error"]["message"]

        _, sess = await c.get("api/session")
        assert sess["session"]["launcher_state"]["paused_at_ms"] == 0

        # Immediately following valid step advances time once to 20 ms.
        st_t, t_ok = await c.post("api/time", {"run_id": sid, "instance": inst, "command": "step", "ms": 20})
        assert st_t == 200, t_ok
        await ws.until_stands(20)
        _, sess = await c.get("api/session")
        assert sess["session"]["launcher_state"]["paused_at_ms"] == 20

        # 4. Duplicate keys on POST api/stop-session (force both orders, same value, escaped, run_id)
        #    -> 400 invalid-json, 0 stops (session still running, stop.requests == 0).
        for raw_stop in (
            f'{{"run_id":"{sid}","instance":"{inst}","force":true,"force":false}}',
            f'{{"run_id":"{sid}","instance":"{inst}","force":false,"force":true}}',
            f'{{"run_id":"{sid}","instance":"{inst}","force":false,"force":false}}',
            f'{{"run_id":"{sid}","instance":"{inst}","\\u0066orce":true,"force":false}}',
            f'{{"run_id":"{sid}","run_id":"other","instance":"{inst}","force":false}}',
            f'{{"run_id":"other","run_id":"{sid}","instance":"{inst}","force":false}}',
        ):
            status, body = await c.post("api/stop-session", raw=raw_stop.encode("utf-8"))
            assert status == 400 and body["error"]["code"] == "invalid-json", raw_stop
            assert "duplicate JSON key" in body["error"]["message"]

        _, sess = await c.get("api/session")
        assert sess["session"]["state"] == "running"
        assert sess["session"]["launcher_state"]["stop"]["requests"] == 0

        # 5. Direct parse_json_object routes also reject duplicate keys (can-monitor/stop and can/exports).
        for path, raw_direct in (
            ("api/can-monitor/stop", '{"a":1,"a":2}'),
            (f"api/runs/{sid}/can/exports", '{"format":"asc","format":"asc"}'),
        ):
            status, body = await c.post(path, raw=raw_direct.encode("utf-8"))
            assert status == 400 and body["error"]["code"] == "invalid-json", path
            assert "duplicate JSON key" in body["error"]["message"]

        # Immediately following valid stop ends the run with exactly 1 stop request.
        st_s, s_ok = await c.post("api/stop-session", {"run_id": sid, "instance": inst, "force": False})
        assert st_s == 200, s_ok
        got = await ws.until(is_ended)
        assert got[-1]["session"]["state"] == "ended"
        assert got[-1]["session"]["launcher_state"]["stop"]["requests"] == 1

    run_stub_gui(talk, tmp_path, env={"REPLAY_CONTROL": "1"})


def test_step_and_read_rejects_duplicate_keys_with_mutated_false_and_allows_sibling_objects(
    tmp_path: Path,
) -> None:
    async def talk(c: Client) -> None:
        _, app = await c.get("api/app")
        inst = app["instance"]
        ws = await c.ws()
        await ws.until(is_synced)
        st_run, started = await c.post("api/run", {"file": "forever.yaml", "start_paused": True})
        assert st_run == 200, started
        run_id = started["run_id"]
        await ws.until(is_variables("ready"))
        await ws.until_stands(0)
        # Step once past initial hold so baseline snapshot matches settled paused state at 10 ms.
        st_init, init_body = await c.post("api/time", {"run_id": run_id, "instance": inst, "command": "step", "ms": 10})
        assert st_init == 200, init_body
        await ws.until_stands(10)

        # Duplicate top-level key and duplicate nested key in writes -> 400 invalid-json with mutated=False.
        for raw in (
            f'{{"instance":"{inst}","step_ms":10,"step_ms":20}}',
            f'{{"instance":"{inst}","step_ms":20,"step_ms":10}}',
            f'{{"instance":"{inst}","step_ms":10,"step_ms":10}}',
            f'{{"instance":"{inst}","step_ms":10,"writes":{{"Engine":{{"engine.demand":1,"engine.demand":2}}}}}}',
            f'{{"instance":"{inst}","step_ms":10,"writes":{{"Engine":{{"engine.\\u0064emand":1,"engine.demand":2}}}}}}',
            f'{{"instance":"{inst}","step_ms":10,"writes":{{"Engine":{{"engine.demand":1}},"Engine":{{"engine.mode":"on"}}}}}}',
        ):
            status, body = await c.post(
                f"api/runs/{run_id}/step-and-read",
                raw=raw.encode("utf-8"),
            )
            assert status == 400 and body["error"]["code"] == "invalid-json", raw
            assert "duplicate JSON key" in body["error"]["message"]
            detail = StepAndReadErrorDetail.model_validate(body["error"]["detail"])
            assert detail.mutated is False
            assert detail.reason == "invalid-json"
            assert detail.phase == "validate"

        _, sess = await c.get("api/session")
        assert sess["session"]["launcher_state"]["paused_at_ms"] == 10
        assert sess["session"]["variables"]["operations"] == []

        # Immediately following valid step-and-read with identical key names across sibling peer objects
        # executes exactly once and advances time from 10 ms to 30 ms.
        t_json = json.dumps(await c.targets(["Engine", "Dashboard"]), separators=(",", ":"))
        sib_raw = (
            f'{{"instance":"{inst}","step_ms":20,'
            '"writes":{"Engine":{"engine.demand":25,"ecu.connected":true},"Dashboard":{"dashboard.demand":10,"ecu.connected":true}},'
            f'"targets":{t_json},'
            '"read":{"eng":"Engine.engine.demand"}}'
        )
        status, body = await c.post(
            f"api/runs/{run_id}/step-and-read",
            raw=sib_raw.encode("utf-8"),
        )
        assert status == 200, body
        assert body["status"] == "ok"
        assert body["time"]["from_ms"] == 10 and body["time"]["to_ms"] == 30
        _, sess_after = await c.get("api/session")
        assert sess_after["session"]["launcher_state"]["paused_at_ms"] == 30
        assert len(sess_after["session"]["variables"]["operations"]) == 1

        await c.post("api/stop-session", {"run_id": run_id, "instance": inst, "force": False})
        await ws.until(is_ended)

    run_stub_gui(talk, tmp_path, env={"REPLAY_CONTROL": "1"})
