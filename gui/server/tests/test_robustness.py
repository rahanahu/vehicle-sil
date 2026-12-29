"""Input that a correct client or launcher would not send: events with fields of the wrong type, odd requests
that must not become a 500, connections that never authenticate, and the parts of the checks that aiohttp does
(fixed here so that an upgrade that changes them is noticed)."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import aiohttp
import pytest
from conftest import Client, is_ended, is_synced, raw_http, run_stub_gui, scaled, until_async

POSIX = sys.platform != "win32"


def event_messages(messages: list[dict], kind: str) -> list[dict]:
    return [m["event"] for m in messages if m["type"] == "event" and m["event"]["event"] == kind]


# ---------------------------------------------------------------- events of the wrong shape


def test_events_with_wrong_types_do_not_stop_the_reading(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        sock = await c.ws()
        await sock.until(is_synced)
        assert (await c.post("api/run", {"file": "bad-types.yaml", "stop_at_ms": 1000}))[0] == 200
        got = await sock.until(is_ended, timeout=15)
        end = got[-1]["session"]
        assert end["result"]["result"] == "passed"
        codes = [m["code"] for m in got if m["type"] == "error"]
        assert codes.count("bad-event") == 9, codes
        assert end["check"]["participants"][0]["name"] == "Engine"  # the good check was kept, not the bad one
        assert [p["state"] for p in end["participants"]] == ["ended"] * 3
        assert not any(e.get("source") is None for e in event_messages(got, "log"))  # bad events are not passed
    run_stub_gui(main, tmp_path)


def test_a_number_that_is_not_finite_does_not_stop_the_reading(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        gui = c.gui
        sock = await c.ws()
        await sock.until(is_synced)
        assert (await c.post("api/run", {"file": "simulation.yaml", "stop_at_ms": 1000}))[0] == 200
        got = await sock.until(is_ended, timeout=15)
        end = got[-1]["session"]
        assert end["result"]["result"] == "passed" and end["phase"] == "ended"
        codes = [m["code"] for m in got if m["type"] == "error"]
        assert codes.count("launcher-output") == 2 and "seq-gap" in codes, codes
        assert event_messages(got, "time")[-1]["sim_ms"] == 1000
        async with c.http.get(f"{gui.base}/api/session", headers=gui.headers()) as r:
            text = await r.text()

        def refuse(name: str) -> None:
            raise ValueError(name)
        assert json.loads(text, parse_constant=refuse)["session"]["state"] == "ended"  # what a browser reads
        again = await c.ws()
        hello = (await again.until(is_synced))[0]
        assert hello["type"] == "hello" and hello["session"]["result"]["result"] == "passed"
    run_stub_gui(main, tmp_path, env={"REPLAY_FAULT": "non-finite"})


# ---------------------------------------------------------------- requests that were a 500


def test_odd_input_is_a_4xx_with_the_usual_headers(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        gui = c.gui
        host = f"127.0.0.1:{gui.port}".encode()
        good = b"Host: " + host + b"\r\nOrigin: http://" + host + b"\r\nAuthorization: Bearer " + gui.token.encode() + \
            b"\r\nContent-Type: application/json\r\n"

        async def post(path: bytes, body: bytes, headers: bytes = good) -> bytes:
            return await asyncio.to_thread(
                raw_http, gui.port,
                b"POST " + path + b" HTTP/1.1\r\n" + headers + b"Content-Length: " +
                str(len(body)).encode() + b"\r\nConnection: close\r\n\r\n" + body,
            )

        answers = {
            "token bytes that are not UTF-8": await asyncio.to_thread(
                raw_http, gui.port,
                b"GET /api/app HTTP/1.1\r\nHost: " + host +
                b"\r\nAuthorization: Bearer \xff\xfe\r\nConnection: close\r\n\r\n",
            ),
            "a speed of 401 digits": await post(b"/api/run", b'{"file":"simulation.yaml","speed":1' + b"0" * 400 + b"}"),
            "a lone surrogate in file": await post(b"/api/run", b'{"file":"sim\\ud800.yaml"}'),
            "a lone surrogate in a name": await post(b"/api/check", b'{"file":"simulation.yaml","disable":["\\udc80"]}'),
        }
        for what, answer in answers.items():
            status = int(answer.split(b" ", 2)[1])
            assert 400 <= status < 500, (what, answer[:200])
            assert b"Content-Security-Policy:" in answer and b"nosniff" in answer, what
            assert b'"error"' in answer, what

        ws = await c.http.ws_connect(f"ws://127.0.0.1:{gui.port}/ws", headers={"Origin": gui.origin})
        await ws.send_str('{"type":"auth","token":"\\ud800"}')
        msg = await ws.receive()
        assert msg.type == aiohttp.WSMsgType.TEXT and json.loads(msg.data)["code"] == "unauthorized"
        msg = await ws.receive()
        assert msg.type == aiohttp.WSMsgType.CLOSE and msg.data == 4401
    run_stub_gui(main, tmp_path)


# ---------------------------------------------------------------- connections


def test_unauthenticated_websockets_cannot_keep_the_screen_out(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from vehicle_sil_gui import ws_gateway as ws_gateway_mod
    monkeypatch.setattr(ws_gateway_mod, "AUTH_TIMEOUT_S", 0.2)

    async def main(c: Client) -> None:
        gui = c.gui
        url = f"ws://127.0.0.1:{gui.port}/ws"
        socks = [await c.http.ws_connect(url, headers={"Origin": gui.origin}) for _ in range(40)]  # never refused
        msg = await socks[0].receive(timeout=scaled(5))  # the oldest made room
        assert msg.type == aiohttp.WSMsgType.CLOSE and msg.data == 1013 and msg.extra == "too-many-unauthenticated"
        screen = await c.ws()
        hello = (await screen.until(is_synced))[0]
        assert hello["type"] == "hello"
        msg = await socks[-1].receive(timeout=scaled(10))  # no auth in time: closed
        assert msg.type == aiohttp.WSMsgType.CLOSE and msg.data == 4401 and msg.extra == "auth-timeout"
        for s in socks:
            await s.close()
        await screen.close()
    run_stub_gui(main, tmp_path)


def test_authenticated_websockets_have_a_limit(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        screens = []
        for _ in range(32):
            screens.append(await c.ws())
            await screens[-1].until(is_synced)
        with pytest.raises(aiohttp.WSServerHandshakeError) as refused:
            await c.ws()
        assert refused.value.status == 503
        await screens[0].close()
        made: list = []

        async def room() -> bool:  # once the server has seen the close
            try:
                made.append(await c.ws())
                return True
            except aiohttp.WSServerHandshakeError as e:
                if e.status != 503:
                    raise
                return False
        assert await until_async(room)
        again = made[0]
        assert (await again.until(is_synced))[0]["type"] == "hello"
        for s in screens[1:] + [again]:
            await s.close()
    run_stub_gui(main, tmp_path)


def test_auth_fields_must_be_counts(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        sock = await c.ws()
        await sock.until(is_synced)
        _, r1 = await c.post("api/run", {"file": "simulation.yaml", "stop_at_ms": 1000})
        await sock.until(is_ended)
        for auth in ({"run_id": True, "after_stream_seq": 5}, {"run_id": r1["run_id"], "after_stream_seq": -3},
                     {"run_id": r1["run_id"], "after_stream_seq": 2.5}):
            again = await c.ws(auth)
            got = await again.until(is_synced)
            assert got[0]["replay"]["after_stream_seq"] is None, auth
    run_stub_gui(main, tmp_path)


# ---------------------------------------------------------------- what aiohttp checks for this server


def test_the_checks_that_aiohttp_makes(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        gui = c.gui
        host = f"127.0.0.1:{gui.port}".encode()
        auth = b"Authorization: Bearer " + gui.token.encode() + b"\r\n"

        async def status(request: bytes) -> int:
            raw = await asyncio.to_thread(raw_http, gui.port, request + b"Connection: close\r\n\r\n")
            return int(raw.split(b" ", 2)[1])

        assert await status(b"GET /api/app HTTP/1.0\r\n" + auth) == 403  # no Host
        assert await status(b"GET /api/app HTTP/1.1\r\n" + auth) == 400  # no Host (aiohttp)
        # Two Host headers: aiohttp answers 400 before this server sees the request (it relies on that).
        assert await status(b"GET /api/app HTTP/1.1\r\n" + auth + b"Host: " + host + b"\r\nHost: evil.example\r\n") == 400
        assert await status(b"GET /api/app HTTP/1.1\r\n" + auth + b"Host: " + host + b"\r\nHost: " + host + b"\r\n") == 400
        assert await status(b"GET /api/app HTTP/1.1\r\n" + auth + b"Host: evil.example\r\nHost: " + host + b"\r\n") == 400
        # The Host header decides, not the request line (a browser cannot forge Host).
        assert await status(b"GET http://evil.example/api/app HTTP/1.1\r\n" + auth + b"Host: " + host + b"\r\n") == 200
        assert await status(b"GET http://" + host + b"/api/app HTTP/1.1\r\n" + auth + b"Host: evil.example\r\n") == 403
        for path in (b"/%61pi/app", b"/api%2Fapp", b"/api/app/", b"/api/app;x", b"/api/../api/app"):
            assert await status(b"GET " + path + b" HTTP/1.1\r\nHost: " + host + b"\r\n") in (401, 404), path
        for path in (b"//api/app", b"/x/../api/app", b"/./api/app", b"/api"):
            assert await status(b"GET " + path + b" HTTP/1.1\r\nHost: " + host + b"\r\n") == 404, path
    run_stub_gui(main, tmp_path)


# ---------------------------------------------------------------- names that look like options


def test_a_field_that_the_request_does_not_take_is_refused_not_ignored(tmp_path: Path) -> None:
    """A field that is ignored would leave its sender believing it had an effect: api/check and api/run answer 400
    invalid-field and name every unknown field and the fields they take (shared intent fields, plus text on api/check
    and if_current on api/run). The keys of the launcher's side of a run (control, timeline, log_dir) are among the
    unknown ones."""
    takes_all = ("file, $schema, vehicle_sil_run_request, scenario, case, after_scenario, variant, params, disable, enable, "
                 "manual, record, record_after_fail_ms, record_events, record_can, can_max_bytes, strict, connect, time_policy, speed, start_paused, stop_at_ms, late_tolerance_ms")

    async def main(c: Client) -> None:
        for path, takes in (("api/check", takes_all + ", text"), ("api/run", takes_all + ", if_current, reset_from_current, requires_step0, peer, initial_inputs, expect_xl")):
            status, body = await c.post(path, {"file": "simulation.yaml", "varient": "b"})
            assert (status, body["error"]["code"]) == (400, "invalid-field"), body
            assert body["error"]["message"] == f"{path} takes no 'varient': the fields it takes are {takes}"
            status, body = await c.post(path, {"file": "simulation.yaml", "zeta": 1, "alpha": 2})
            assert (status, body["error"]["code"]) == (400, "invalid-field"), body
            assert "no 'alpha', 'zeta':" in body["error"]["message"]
        status, body = await c.post("api/check", {"file": "simulation.yaml", "if_current": {"instance": "i", "run_id": None}})
        assert (status, body["error"]["code"]) == (400, "invalid-field"), body
        assert body["error"]["message"] == f"api/check takes no 'if_current': the fields it takes are {takes_all}, text"
        for key, value in (("control", 0), ("timeline", "x.json"), ("log_dir", "logs"), ("events", True),
                           ("timeout_ms", 5), ("-x", 1)):  # the launcher's side: this server decides them
            for path in ("api/check", "api/run"):
                status, body = await c.post(path, {"file": "simulation.yaml", key: value})
                assert (status, body["error"]["code"]) == (400, "invalid-field"), (path, key, body)
                assert f"'{key}'" in body["error"]["message"]
        status, body = await c.get("api/session")
        assert body["session"] is None  # nothing was started
        status, body = await c.post("api/check", {"file": "simulation.yaml", "disable": [], "manual": [],
                                                  "vehicle_sil_run_request": 1})
        assert status == 200, body  # the fields it takes are as before
    run_stub_gui(main, tmp_path)


# ---------------------------------------------------------------- lines the server no longer has


def test_a_reconnection_is_told_how_many_lines_were_dropped(tmp_path: Path) -> None:
    async def main(c: Client) -> None:
        sock = await c.ws()
        await sock.until(is_synced)
        _, r1 = await c.post("api/run", {"file": "flood.yaml", "stop_at_ms": 1000})
        run_id = r1["run_id"]
        live = await sock.until(is_ended)
        engine_msgs = [
            m for m in live
            if m["type"] == "event" and m["event"]["event"] == "log" and m["event"]["source"] == "Engine"
        ]
        for after_seq in (50, engine_msgs[-2500]["stream_seq"] - 1, engine_msgs[-100]["stream_seq"] - 1):
            again = await c.ws({"run_id": run_id, "after_stream_seq": after_seq})
            got = await again.until(is_synced)
            missing = [m["event"] for m in engine_msgs[:-2000] if m["stream_seq"] > after_seq]
            dropped = [m for m in got if m["type"] == "dropped"]
            if missing:
                assert got[1]["type"] == "dropped" and got[1]["reason"] == "not-kept"
                assert dropped[0]["log"]["Engine"] == len(missing) and dropped[0]["at_least"] == []
            else:
                assert not dropped
            replayed = [e for e in event_messages(got, "log") if e["source"] == "Engine"]
            assert replayed == [m["event"] for m in engine_msgs[-2000:] if m["stream_seq"] > after_seq]
            assert all(m["event"]["event"] == "log" for m in got if m["type"] == "event")
            await again.close()
    run_stub_gui(main, tmp_path, env={"REPLAY_FLOOD": "5000"})
