"""The ECUs' variables through the GUI server: the schema, watches, writes and their results, with the stand-in
launcher and its stand-in for the control server (fake_control.py), and what a run without one looks like."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
import sys
from pathlib import Path

import pytest
from conftest import Client, is_ended, is_synced, is_variables, run_stub_gui, scaled

ENGINE = {"peer": "Engine", "name": "engine.demand"}


def is_values(watch: int = 1, **fields):
    return lambda m: m["type"] == "values" and m["watch_id"] == watch and all(m.get(k) == v for k, v in fields.items())


def is_time(**fields):
    return lambda m: m["type"] == "event" and m["event"]["event"] == "time" and \
        all(m["event"].get(k) == v for k, v in fields.items())


def is_operation(seq: int, state: str):
    return lambda m: m["type"] == "operation" and m["seq"] == seq and m["state"] == state


async def start(c: Client, file: str = "forever.yaml", **body) -> tuple:
    ws = await c.ws()
    await ws.until(is_synced)
    status, started = await c.post("api/run", {"file": file, **body})
    assert status == 200, started
    _, s_body = await c.get("api/session")
    return ws, s_body["session"]


def test_a_launcher_without_a_control_server_is_rejected_at_startup(tmp_path: Path) -> None:
    from conftest import gui_server
    from vehicle_sil_gui.launcher import REQUIRED_FEATURES
    without_ctrl = ",".join(f for f in REQUIRED_FEATURES if f != "control-server")
    with gui_server(tmp_path, env={"REPLAY_FEATURES": without_ctrl}, expect_start=False) as gui:
        assert gui.proc.returncode == 2
        err = gui.stderr_text()
        assert "control-server" in err and "to fix it:" in err
        assert "linux-gcc-control" in err or "windows-mingw-control" in err


def test_watch_write_and_result(tmp_path: Path, control_env: dict) -> None:
    async def talk(c: Client) -> None:
        _, app = await c.get("api/app")
        assert "variables" not in app
        instance = app["instance"]
        ws, session = await start(c, start_paused=True)
        assert session["variables"]["state"] in ("connecting", "ready")
        if session["variables"]["state"] != "ready":
            got = await ws.until(is_variables("ready"))
            schema = got[-1]["variables"]
        else:
            schema = session["variables"]
        assert [p["name"] for p in schema["peers"]] == ["Engine", "Dashboard"]
        by_name = {v["name"]: v for v in schema["peers"][0]["variables"]}
        demand, speed, mode = by_name["engine.demand"], by_name["engine.speed"], by_name["engine.mode"]
        assert by_name["ecu.connected"]["writable"] is True
        assert by_name["ecu.connected"]["builtin"] is True
        assert demand == {"name": "engine.demand", "type": "real", "role": "input", "writable": True,
                          "builtin": False, "unit": "%", "min": 0, "max": 100, "step": None,
                          "description": "requested level", "enum": None, "availability": "active"}
        assert (speed["role"], speed["writable"], speed["builtin"], speed["type"]) == \
            ("output", False, False, "integer")
        assert mode["enum"] == [{"name": "off", "value": 0}, {"name": "on", "value": 1}]
        # Standing still before the first step: no sample yet, and that is complete.
        await ws.send({"type": "watch", "id": 1, "variables": "all", "period_ms": 20})
        first = (await ws.until(is_values(paused=True)))[-1]
        assert first == {"type": "values", "watch_id": 1, "run_id": session["id"], "sim_ms": 0,
                         "sim_ns": 0, "time_epoch": 0, "paused": True, "peers": {}}
        # Required instance guard: missing, bad, or stale instance is refused before any write.
        eng_t = await c.targets(["Engine"])
        missing_inst = await c.post("api/write", {"run_id": session["id"], "writes": {"Engine": {"engine.demand": 1}}, "targets": eng_t})
        assert (missing_inst[0], missing_inst[1]["error"]["code"]) == (400, "invalid-field")
        bad_inst = await c.post("api/write", {"run_id": session["id"], "instance": "", "writes": {"Engine": {"engine.demand": 1}}, "targets": eng_t})
        assert (bad_inst[0], bad_inst[1]["error"]["code"]) == (400, "invalid-field")
        stale_inst = await c.post("api/write", {"run_id": session["id"], "instance": "stale-inst", "writes": {"Engine": {"engine.demand": 1}}, "targets": eng_t})
        assert (stale_inst[0], stale_inst[1]["error"]["code"]) == (409, "session-changed")
        # A write before the start, a parameter too: queued, then applied in the first step.
        status, body = await c.post("api/write", {"run_id": session["id"], "instance": instance, "writes": {"Engine": {"engine.demand": 40, "engine.mode": "on"}}, "targets": eng_t})
        assert status == 200 and body == {
            "run_id": session["id"],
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
        }
        await ws.until(is_operation(1, "queued"))
        # It stands still before the first step: the phase is still waiting, and no time event has come.
        _, body = await c.get("api/session")
        assert (body["session"]["phase"], body["session"]["time"]) == ("waiting", None)
        status, _ = await c.post("api/time", {"command": "step", "ms": 200, "run_id": session["id"], "instance": instance})
        assert status == 200
        # GetSnapshot and the operation stream can reach the socket in either order.
        stopped = applied = None

        def got_both(m: dict) -> bool:
            nonlocal stopped, applied
            if m.get("run_id") != session["id"]:
                return False
            if stopped is None and is_values(1, paused=True, sim_ms=200)(m):
                stopped = m
            if applied is None and m["type"] == "operation" and m["seq"] == 1:
                if m["done"] or m["state"] == "applied":
                    applied = m
            return stopped is not None and applied is not None

        await ws.until(got_both)
        assert applied["state"] == "applied"
        assert applied["done"] is True and applied["peers"] == {
            "Engine": {"state": "applied", "applied_at_ms": 0, "late": False, "reason": None, "applied_writes": 2,
                       "failed_write": None}}
        # Standing still at 200: every step that began before it is in (and the one that begins there has
        # run too), for every peer.
        assert stopped["sim_ns"] == 200_000_000
        assert stopped["peers"] == {
            "Engine": {
                "sample_ms": 200, "sample_ns": 200_000_000, "sample_connection_id": 1, "sample_seq": 2,
                "values": {"ecu.connected": True, "engine.demand": 40.0, "engine.speed": 600, "engine.mode": 1},
            },
            "Dashboard": {
                "sample_ms": 200, "sample_ns": 200_000_000, "sample_connection_id": 2, "sample_seq": 2,
                "values": {"ecu.connected": True, "dashboard.demand": 0.0, "dashboard.speed": 200, "dashboard.mode": 0},
            },
        }
        # Nothing that was sent on the way called another time paused.
        assert {(m["sim_ms"]) for m in ws.received if m["type"] == "values" and m["paused"]} == {0, 200}
        # A check meanwhile starts another process: the connection to the control server goes on.
        status, body = await c.post("api/check", {"file": "simulation.yaml", "disable": []})
        assert status == 200 and body["check"]["result"] == "passed"
        # A watch of one variable, replaced under the same id; a second watch.
        await ws.send({"type": "watch", "id": 1, "variables": [ENGINE], "period_ms": 50})
        await ws.send({"type": "watch", "id": 2, "variables": [{"peer": "Dashboard", "name": "dashboard.speed"},
                                                               {"peer": "Nobody", "name": "x"}]})
        one = (await ws.until(is_values(1)))[-1]
        two = (await ws.until(is_values(2)))[-1]
        assert one["peers"] == {
            "Engine": {
                "sample_ms": 200, "sample_ns": 200_000_000, "sample_connection_id": 1,
                "sample_seq": 2, "values": {"engine.demand": 40.0},
            },
        }
        assert two["peers"] == {
            "Dashboard": {
                "sample_ms": 200, "sample_ns": 200_000_000, "sample_connection_id": 2,
                "sample_seq": 2, "values": {"dashboard.speed": 200},
            },
        }
        await ws.send({"type": "unwatch", "id": 2})
        # A screen opened now has the schema and the operation in hello.
        late = await c.ws()
        hello = (await late.until(is_synced))[0]["session"]["variables"]
        assert hello["state"] == "ready"
        assert hello["operations"] == [{k: v for k, v in applied.items() if k not in ("type", "run_id", "stream_seq")}]
        await late.close()
        await c.post("api/stop-session", {"run_id": session["id"], "instance": instance, "force": False})
        got = await ws.until(is_ended)
        assert [m["variables"]["state"] for m in got if m["type"] == "variables"] == ["ended"]
        assert not [m for m in got if m["type"] == "values" and m["watch_id"] == 2]
        # After the end the last values are still there for a new watch, once.
        await ws.send({"type": "watch", "id": 3, "variables": [ENGINE]})
        last = (await ws.until(is_values(3)))[-1]
        assert last["paused"] is False and last["peers"]["Engine"]["values"] == {"engine.demand": 40.0}
        await ws.close()
    run_stub_gui(talk, tmp_path, env=control_env)


# ---------------------------------------------------------------- the token, the limits, what goes wrong


def collapsed(states: list[str]) -> list[str]:
    """The states without the ones that only repeat the one before (the same state told again with other peers)."""
    return [x for i, x in enumerate(states) if i == 0 or x != states[i - 1]]


def test_the_token_of_the_control_server_stays_in_its_file(tmp_path: Path, control_env: dict) -> None:
    temp = tmp_path / "temp"  # the server's own temporary directory: what is left in it is this server's
    temp.mkdir()
    env = {**control_env, "TMPDIR": str(temp), "TEMP": str(temp), "TMP": str(temp)}
    async def talk(c: Client) -> None:
        gui = c.gui
        _, app = await c.get("api/app")
        ws, session = await start(c, start_paused=True)
        got = await ws.until(is_variables("ready"))
        cred_files = list(temp.glob("vehicle-sil-gui-control-*"))
        assert len(cred_files) == 1 and cred_files[0].parent.resolve() == temp.resolve()
        server = next(m["event"] for m in got if m["type"] == "event" and m["event"]["event"] == "control_server")
        assert re.fullmatch(r"127\.0\.0\.1:\d+", server["address"]) and server["credentials"] is True
        await c.post("api/stop-session", {"run_id": session["id"], "instance": app["instance"], "force": False})
        got += await ws.until(is_ended)
        # Whatever the screens were sent has neither token.
        text = json.dumps(ws.received) + json.dumps((await c.get("api/session"))[1])
        assert gui.token not in text and "operator" not in text
        assert collapsed([m["variables"]["state"] for m in got if m["type"] == "variables"]) == \
            ["connecting", "ready", "ended"]
    run_stub_gui(talk, tmp_path, env=env)
    assert not list(temp.glob("vehicle-sil-gui-control-*"))


@pytest.mark.parametrize("trouble, wait_for, states, reason", [
    ("wrong-token", "failed", ["connecting", "failed"], "refused this GUI server (UNAUTHENTICATED"),
    ("bad-address", "failed", ["connecting", "failed"], "an address that is not 127.0.0.1:<port>"),
    ("unreachable", "connecting", ["connecting", "failed"], "cannot be reached until the run ended"),
    ("closes", "connecting", ["connecting", "ready", "connecting", "ended"], "was lost before the run ended"),
])
def test_trouble_with_the_control_server_leaves_the_run_alone(tmp_path: Path, control_env: dict, trouble: str,
                                                              wait_for: str, states: list[str], reason: str) -> None:
    # Each state is waited for before the next thing is done: the order is the test's, not the clock's.
    async def talk(c: Client) -> None:
        gui = c.gui
        _, app = await c.get("api/app")
        ws, session = await start(c, start_paused=True)
        target = {"run_id": session["id"], "instance": app["instance"]}
        await ws.send({"type": "watch", "id": 1, "variables": "all"})
        if trouble == "closes":  # the control server ends after the third step
            await ws.until(is_variables("ready"))
            await c.post("api/time", {"command": "resume", **target})
        # the trouble shows: the state, with a reason
        got = await ws.until(lambda m: m["type"] == "variables" and m["variables"]["state"] == wait_for
                             and m["variables"]["reason"])
        assert gui.token not in got[-1]["variables"]["reason"]
        syn_eng = {"Engine": {"incarnation": "1", "connection_id": 1}}
        if trouble != "closes":
            status, body = await c.post("api/write", {**target, "writes": {"Engine": {"engine.demand": 1}}, "targets": syn_eng})
            assert (status, body["error"]["code"]) == (409, "variables-not-ready")
            await c.post("api/time", {"command": "resume", **target})
        # the run itself goes on as without variables
        await ws.until(lambda m: m["type"] == "event" and m["event"]["event"] == "time" and m["event"]["sim_ms"] > 300)
        await c.post("api/stop-session", {**target, "force": False})
        got = await ws.until(is_ended)
        assert got[-1]["session"]["result"]["result"] == "stopped"
        told = [m["variables"] for m in ws.received if m["type"] == "variables"]
        assert collapsed([v["state"] for v in told]) == states
        assert reason in told[-1]["reason"] and gui.token not in json.dumps(ws.received)
        if trouble != "closes":
            assert not [m for m in ws.received if m["type"] == "values"]
        status, body = await c.post("api/write", {**target, "writes": {"Engine": {"engine.demand": 1}}, "targets": syn_eng})
        assert (status, body["error"]["code"]) == (409, "not-running")
        _, app = await c.get("api/app")
        assert "variables" not in app
    run_stub_gui(talk, tmp_path, env={**control_env, "REPLAY_CONTROL": trouble})


def test_a_write_while_the_variables_cannot_be_reached_is_refused_with_the_reason(tmp_path: Path, control_env) -> None:
    async def talk(c: Client) -> None:
        _, app = await c.get("api/app")
        ws, session = await start(c)
        target = {"run_id": session["id"], "instance": app["instance"]}
        await ws.until(lambda m: m["type"] == "variables" and m["variables"]["reason"])
        status, body = await c.post("api/write", {**target, "writes": {"Engine": {"engine.demand": 1}}, "targets": {"Engine": {"incarnation": "1", "connection_id": 1}}})
        assert (status, body["error"]["code"]) == (409, "variables-not-ready")
        assert "cannot be reached" in body["error"]["message"]
        await c.post("api/stop-session", {**target, "force": False})
        await ws.until(is_ended)
    run_stub_gui(talk, tmp_path, env={**control_env, "REPLAY_CONTROL": "unreachable"})


def test_the_launcher_dying_ends_the_variables_and_the_open_operations(tmp_path: Path, control_env: dict) -> None:
    async def talk(c: Client) -> None:
        _, app = await c.get("api/app")
        ws, session = await start(c, start_paused=True)
        target = {"run_id": session["id"], "instance": app["instance"]}
        await ws.until(is_variables("ready"))
        status, body = await c.post("api/write", {**target, "writes": {"Engine": {"engine.demand": 5}}, "targets": await c.targets(["Engine"]), "at_ms": 100000})
        assert status == 200
        await ws.until(is_operation(body["operation"], "queued"))
        await c.post("api/time", {"command": "resume", **target})
        got = await ws.until(is_ended)
        end = next(m for m in got if m["type"] == "operation" and m["done"])
        assert end["state"] == "unknown" and end["peers"]["Engine"]["reason"] == "the run ended before the result came"
        last = [m["variables"] for m in got if m["type"] == "variables"][-1]
        assert last["state"] == "ended" and last["operations"][-1]["state"] == "unknown"
        assert got[-1]["session"]["launcher"]["exit_code"] == 70
        status, _ = await c.get("api/app")  # the server goes on
        assert status == 200
    run_stub_gui(talk, tmp_path, env={**control_env, "REPLAY_FAULT": "launcher-crash"})


def test_writes_that_are_wrong_are_refused_before_they_reach_the_launcher(tmp_path: Path, control_env: dict) -> None:
    async def talk(c: Client) -> None:
        _, app = await c.get("api/app")
        ws, session = await start(c, start_paused=True)
        await ws.until(is_variables("ready"))
        target = {"run_id": session["id"], "instance": app["instance"]}
        eng_t = await c.targets(["Engine"])
        t_eng_b = json.dumps(eng_t).encode("utf-8")
        t_both_b = json.dumps({**eng_t, "Body": {"incarnation": "b", "connection_id": 1}}).encode("utf-8")
        t_nobody_b = json.dumps({"Nobody": {"incarnation": "n", "connection_id": 1}}).encode("utf-8")
        sid = session["id"].encode("utf-8")
        inst = app["instance"].encode("utf-8")
        for raw, t_b, code in ((b'{"writes": {"Engine": {"engine.demand": NaN}}}', t_eng_b, "invalid-field"),
                               (b'{"writes": {"Engine": {"engine.demand": Infinity}}}', t_eng_b, "invalid-field"),
                               (b'{"writes": {"Engine": {"engine.demand": 1e999}}}', t_eng_b, "invalid-field"),
                               (b'{"writes": {"Engine": {"engine.demand": 1' + b"0" * 400 + b'}}}', t_eng_b, "invalid-field"),
                               (b'{"writes": {"Engine": {"engine.demand": 100.01}}}', t_eng_b, "invalid-field"),
                               (b'{"writes": {"Engine": {"engine.speed": 1}}}', t_eng_b, "not-writable"),
                               (b'{"writes": {"Engine": {"engine.nothing": 1}}}', t_eng_b, "unknown-variable"),
                               (b'{"writes": {"Nobody": {"x": 1}}}', t_nobody_b, "unknown-variable"),
                               (b'{"writes": {"Engine": {"engine.mode": "sideways"}}}', t_eng_b, "invalid-field"),
                               (b'{"writes": {"Engine": {"engine.mode": "sideways"}, "Body": {"body.demand": 5}}}', t_both_b, "invalid-field"),
                               (b'{"writes": {"Engine": {"engine.demand": 1}}, "at_ms": -5}', t_eng_b, "invalid-field"),
                               (b'[1]', None, "invalid-json"), (b'{"writes"', None, "invalid-json")):
            # with the run's id and instance in front: the target is the right one, what follows is wrong
            payload = raw if t_b is None else raw.replace(b'{"writes"', b'{"run_id": "%s", "instance": "%s", "targets": %s, "writes"' % (sid, inst, t_b))
            status, body = await c.post("api/write", raw=payload)
            assert (status, body["error"]["code"]) == (400, code), raw[:60]
            assert len(body["error"]["message"]) < 400
        # None of them became an operation (all-or-nothing across peers); and the checks of every API hold here too.
        _, body = await c.get("api/session")
        assert body["session"]["variables"]["operations"] == []
        # Valid enum item names pass pre-validation and forward as PeerWrite.item to the Hub.
        status, body = await c.post("api/write", {**target, "writes": {"Engine": {"engine.mode": "on"}}, "targets": eng_t})
        assert status == 200
        await ws.until(is_operation(body["operation"], "queued"))
        ok = {**target, "writes": {"Engine": {"engine.demand": 1}}, "targets": eng_t}
        assert (await c.post("api/write", ok, token="wrong"))[0] == 401
        assert (await c.post("api/write", ok, origin="http://evil.example"))[0] == 403
        assert (await c.post("api/write", ok, origin=None))[0] == 403
        assert (await c.post("api/write", ok, host="evil.example"))[0] == 403
        assert (await c.post("api/write", ok, content_type="text/plain"))[0] == 415
        assert (await c.get("api/write"))[0] == 404
        status, body = await c.post("api/write", raw=(b'{"run_id": "%s", "instance": "%s", "writes": {"Engine": {"' % (sid, inst)) + b"x" * 70000 + b'": 1}}}')
        assert (status, body["error"]["code"]) == (413, "too-large")
        # A parameter after the first step, as the second write: the control server's answer, as the
        # operation's result, with how many writes took effect and which one was refused.
        await c.post("api/time", {"command": "step", "ms": 100, **target})
        await ws.until_stands(100)
        status, body = await c.post("api/write", {**target,
                                                  "writes": {"Engine": {"engine.demand": 1, "engine.mode": 1}}, "targets": eng_t})
        assert status == 200
        got = await ws.until(is_operation(body["operation"], "invalid"))
        refused = got[-1]["peers"]["Engine"]
        assert "parameter" in refused["reason"]
        assert (refused["applied_writes"], refused["failed_write"]) == (0, 1)

        # Standing still at 100, the step that begins at 100 has run: a write for 100 (or earlier) is too
        # late: at the next step it is refused, or made when asked so; a write for 101 is in time.
        status, late = await c.post("api/write", {**target, "writes": {"Engine": {"engine.demand": 2}}, "targets": eng_t, "at_ms": 100})
        status, apply = await c.post("api/write", {**target, "writes": {"Engine": {"engine.demand": 3}}, "targets": eng_t, "at_ms": 0,
                                                   "late": "apply"})
        status, timely = await c.post("api/write", {**target, "writes": {"Engine": {"engine.demand": 9}}, "targets": eng_t, "at_ms": 101})
        await ws.until(is_operation(timely["operation"], "queued"))
        await c.post("api/time", {"command": "step", "ms": 100, **target})
        await ws.until(is_operation(timely["operation"], "applied"))
        done = {m["seq"]: m["peers"]["Engine"] for m in ws.received if m["type"] == "operation" and m["done"]}
        assert done[late["operation"]] == {"state": "late", "applied_at_ms": None, "late": True,
                                           "reason": "its time had passed", "applied_writes": 0, "failed_write": None}
        assert done[apply["operation"]] == {"state": "applied", "applied_at_ms": 200, "late": True, "reason": None,
                                            "applied_writes": 1, "failed_write": None}
        assert done[timely["operation"]] == {"state": "applied", "applied_at_ms": 200, "late": False,
                                             "reason": None, "applied_writes": 1, "failed_write": None}
        await c.post("api/stop-session", {"run_id": session["id"], "instance": app["instance"], "force": False})
        await ws.until(is_ended)
    run_stub_gui(talk, tmp_path, env=control_env)


def test_api_write_waits_for_queued_without_blocking_other_ecus_over_grpc(tmp_path: Path, control_env: dict) -> None:
    import fake_control
    from fake_runtime import in_process_gui
    from vehicle_sil_gui import control
    from vehicle_sil_gui.variables import Limits as VariableLimits

    root = tmp_path / "root"
    root.mkdir()
    (root / "simple.yaml").write_text(
        "vehicle_sil_simulation: 1\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n"
        "  - name: Body\n    command: [echo, ok]\n",
        encoding="utf-8",
    )
    grpc_server = fake_control.FakeControl(
        {"Engine": fake_control.variables("Engine"), "Body": fake_control.variables("Body")}
    )
    addr = grpc_server.start()
    lib = control.load()

    async def main() -> None:
        loop = asyncio.get_running_loop()
        wait_queued_events: dict[int, asyncio.Event] = {}

        def wait_queued_event(seq: int) -> asyncio.Event:
            event = wait_queued_events.get(seq)
            if event is None:
                event = asyncio.Event()
                wait_queued_events[seq] = event
            return event

        def on_wait_queued_blocked(seq: int) -> None:
            def _notify() -> None:
                wait_queued_event(seq).set()

            if not loop.is_closed():
                with contextlib.suppress(RuntimeError):
                    loop.call_soon_threadsafe(_notify)

        async def await_wait_queued(seq: int, write_task: asyncio.Task[tuple[int, dict]]) -> None:
            arrived = asyncio.create_task(wait_queued_event(seq).wait())
            try:
                done, _ = await asyncio.wait(
                    (arrived, write_task),
                    timeout=scaled(5.0),
                    return_when=asyncio.FIRST_COMPLETED,
                )
            finally:
                if not arrived.done():
                    arrived.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await arrived
            assert arrived in done, f"operation {seq} did not reach WAIT_FOR_QUEUED while SENT"
            assert not write_task.done(), f"operation {seq} finished before WAIT_FOR_QUEUED blocked"

        grpc_server.on_wait_queued_blocked = on_wait_queued_blocked
        async with in_process_gui(
            root,
            variable_limits=VariableLimits(write_timeout_s=0.25),
            source=lambda _addr, _tok: control.GrpcSource(lib, addr, None),
        ) as app:
            sock = await app.client.ws()
            await sock.until(lambda m: m["type"] == "synced")
            status, started = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert status == 200
            run_id = started["run_id"]
            target = {"run_id": run_id, "instance": started["instance"]}
            run = app.runtime.runs[0]
            run.emit("control_server", address=addr, tls=False, credentials=True)
            await sock.until(lambda m: m["type"] == "variables" and m["variables"]["state"] == "ready")

            all_t = await app.client.targets(["Engine", "Body"])
            eng_t = {"Engine": all_t["Engine"]}
            body_t = {"Body": all_t["Body"]}
            # Hold Engine in SENT so its WaitOperation(WAIT_FOR_QUEUED) hangs; Body must still succeed concurrently!
            grpc_server.hold_sent.add("Engine")
            slow_engine = asyncio.create_task(
                app.client.post("api/write", {**target, "writes": {"Engine": {"engine.demand": 25}}, "targets": eng_t})
            )
            try:
                await await_wait_queued(1, slow_engine)
                assert not slow_engine.done()

                b_status, b_body = await app.client.post(
                    "api/write", {**target, "writes": {"Body": {"body.demand": 60}}, "targets": body_t}
                )
                assert (b_status, b_body) == (200, {
                    "run_id": run_id,
                    "operation": 2,
                    "all_queued": True,
                    "operation_record": {
                        "seq": 2,
                        "state": "queued",
                        "done": False,
                        "peers": {
                            "Body": {
                                "state": "queued",
                                "applied_at_ms": None,
                                "late": False,
                                "reason": None,
                                "applied_writes": None,
                                "failed_write": None,
                            },
                        },
                    },
                })
                assert not slow_engine.done()

                # Engine times out with 504 write-timeout and detail {operation: 1, state: "sent"}.
                e_status, e_body = await slow_engine
                assert e_status == 504
                assert e_body["error"]["code"] == "write-timeout"
                assert e_body["error"]["detail"] == {"operation": 1, "state": "sent"}
            finally:
                if not slow_engine.done():
                    slow_engine.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await slow_engine

            # Even though WaitOperation timed out, releasing Engine and stepping still records the applied write!
            grpc_server.hold_sent.clear()
            grpc_server.release_sent("Engine")
            grpc_server.step(0)
            while not all(
                any(m["type"] == "operation" and m["seq"] == s and m["done"] for m in sock.received)
                for s in (1, 2)
            ):
                await sock.until(lambda m: m["type"] == "operation" and m["done"])
            _, rec = await app.client.get("api/recording")
            assert rec["recording"]["writes"] == 2
            assert "Engine.engine.demand: 25.0" in rec["recording"]["yaml"]
            assert "Body.body.demand: 60.0" in rec["recording"]["yaml"]

            # A participant schema can change after server validation. The launcher now rejects Engine's
            # item while Body accepts it. This completes WAIT_FOR_QUEUED but does not confirm the whole edit.
            engine_variables = grpc_server.peers["Engine"]
            with grpc_server.changed:
                grpc_server.peers["Engine"] = [v for v in engine_variables if v["name"] != "engine.demand"]
            try:
                m_status, m_body = await app.client.post("api/write", {**target, "writes": {
                    "Engine": {"engine.demand": 35}, "Body": {"body.demand": 65},
                }, "targets": all_t})
                assert m_status == 200
                assert m_body["run_id"] == run_id and m_body["operation"] == 3 and m_body["all_queued"] is False
                rec3 = m_body["operation_record"]
                assert rec3["seq"] == 3 and rec3["state"] == "queued" and rec3["done"] is False
                assert rec3["peers"]["Body"]["state"] == "queued"
                assert rec3["peers"]["Engine"]["state"] == "invalid" and rec3["peers"]["Engine"]["reason"]
            finally:
                with grpc_server.changed:
                    grpc_server.peers["Engine"] = engine_variables

            # WaitOperation RPC failure after seq -> 502 write-failed with detail {operation: 4, state: "sent"}.
            grpc_server.hold_sent.add("Engine")
            grpc_server.wait_queued_error = (grpc_server.grpc.StatusCode.UNAVAILABLE, "control link lost")
            f_status, f_body = await app.client.post(
                "api/write", {**target, "writes": {"Engine": {"engine.demand": 10}}, "targets": eng_t}
            )
            assert f_status == 502
            assert f_body["error"]["code"] == "write-failed"
            assert f_body["error"]["detail"] == {"operation": 4, "state": "sent"}
            assert 4 not in wait_queued_events

            # Run closing mid-wait_queued while still 'sent' & done=False MUST return 502 write-failed (never HTTP 200).
            grpc_server.wait_queued_error = None
            active_vars = app.server.runs.current.variables
            orig_src_close = active_vars.source.close
            close_holding = asyncio.Event()
            release_close = asyncio.Event()
            close_gate_broken = False

            async def slow_src_close() -> None:
                nonlocal close_gate_broken
                try:
                    await orig_src_close()
                    close_holding.set()
                    await release_close.wait()
                except BaseException:
                    if not release_close.is_set():
                        close_gate_broken = True
                    raise

            active_vars.source.close = slow_src_close  # type: ignore[method-assign]
            closing_write = asyncio.create_task(
                app.client.post("api/write", {**target, "writes": {"Engine": {"engine.demand": 15}}, "targets": eng_t})
            )
            close_task: asyncio.Task[None] | None = None
            try:
                await await_wait_queued(5, closing_write)
                assert not closing_write.done()
                close_task = asyncio.create_task(active_vars.close())
                c_status, c_body = await closing_write
                assert c_status == 502
                assert c_body["error"]["code"] == "write-failed"
                assert c_body["error"]["detail"] == {"operation": 5, "state": "sent"}
                if not close_holding.is_set():
                    holding_wait = asyncio.create_task(close_holding.wait())
                    try:
                        await asyncio.wait(
                            (holding_wait, close_task),
                            timeout=scaled(5.0),
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                    finally:
                        if not holding_wait.done():
                            holding_wait.cancel()
                            with contextlib.suppress(asyncio.CancelledError):
                                await holding_wait
                assert close_holding.is_set()
                assert not close_gate_broken
                assert not close_task.done()
                assert active_vars.operations[5]["state"] == "sent"
                assert active_vars.operations[5]["done"] is False
            finally:
                release_close.set()
                if close_task is not None:
                    await close_task
                if not closing_write.done():
                    closing_write.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await closing_write
            assert close_holding.is_set()
            assert not close_gate_broken
            await sock.close()

    try:
        asyncio.run(main())
    finally:
        grpc_server.stop()


def test_watches_that_are_wrong_get_an_error_and_the_connection_goes_on(tmp_path: Path, control_env: dict) -> None:
    async def talk(c: Client) -> None:
        _, app = await c.get("api/app")
        ws, session = await start(c, start_paused=True)
        await ws.until(is_variables("ready"))
        for bad, code in (({"type": "watch", "id": 1, "variables": "all", "period_ms": 5}, "invalid-watch"),
                          ({"type": "watch", "variables": "all"}, "invalid-watch"),
                          ({"type": "watch", "id": 1, "variables": [["Engine", "engine.demand"]]}, "invalid-watch"),
                          ({"no": "type"}, "invalid-message"), ([1, 2], "invalid-message")):
            await ws.ws.send_str(json.dumps(bad))
            got = await ws.until(lambda m: m["type"] == "error")
            assert got[-1]["code"] == code and got[-1]["run_id"] is None, bad
        await ws.ws.send_str("not json")
        assert (await ws.until(lambda m: m["type"] == "error"))[-1]["code"] == "invalid-message"
        await ws.send({"type": "something-new", "id": 1})  # a type from a newer screen: ignored
        await ws.send({"type": "unwatch", "id": 77})  # not there: nothing
        for n in range(16):
            await ws.send({"type": "watch", "id": n, "variables": "all", "period_ms": 1000})
        await ws.send({"type": "watch", "id": 99, "variables": "all"})
        got = await ws.until(lambda m: m["type"] == "error")
        assert got[-1]["code"] == "too-many-watches" and got[-1]["detail"] == {"id": 99}
        seen = {m["watch_id"] for m in got if m["type"] == "values"}
        while seen != set(range(16)):  # each of the 16 gets its values
            seen.add((await ws.until(lambda m: m["type"] == "values"))[-1]["watch_id"])
        await ws.send({"type": "watch", "id": 3, "variables": [ENGINE], "period_ms": 20})  # replacing is not one more
        await ws.send({"type": "unwatch", "id": 4})
        await ws.send({"type": "watch", "id": 99, "variables": [ENGINE]})
        await ws.until(is_values(99))
        assert not [m for m in ws.received if m["type"] == "error" and m["code"] == "too-many-watches"][1:]
        # The watches of a connection end with it.
        await ws.close()
        other = await c.ws()
        await other.until(is_synced)
        await c.post("api/time", {"command": "step", "ms": 100, "run_id": session["id"], "instance": app["instance"]})
        await c.post("api/stop-session", {"run_id": session["id"], "instance": app["instance"], "force": False})
        got = await other.until(is_ended)
        assert not [m for m in got if m["type"] == "values"]
    run_stub_gui(talk, tmp_path, env=control_env)


def test_a_screen_that_does_not_read_gets_the_latest_values_when_it_reads_again(tmp_path: Path, control_env) -> None:
    # A run at full speed (Engine alone: the recording has time events for 2.5 s): the values change with every
    # time event, many times while the slow screen sleeps.
    async def talk(c: Client) -> None:
        slow = await c.ws()
        await slow.until(is_synced)
        fast = await c.ws()
        await fast.until(is_synced)
        _, r1 = await c.post("api/run", {"file": "forever.yaml", "speed": "max",
                                         "disable": ["Dashboard", "Logger"]})
        for ws in (slow, fast):
            await ws.send({"type": "watch", "id": 1, "variables": "all", "period_ms": 20})
        await slow.until(is_values(1))
        # The fast screen gets them about every period all the while (the slow one holds nobody up).
        got = []
        while len([m for m in got if m["type"] == "values"]) < 15:
            got += await fast.until(is_values(1))
        values = [m for m in got if m["type"] == "values"]
        assert len(values) >= 5, len(values)
        times = [m["peers"]["Engine"]["sample_ms"] for m in values]
        assert times == sorted(times) and times[-1] > times[0]
        newest = times[-1]
        # The slow screen now reads. What waits for it is what its connection's buffers took before they
        # were full, not one message per period: the server made no message while it could not send one.
        got = await slow.until(lambda m: m["type"] == "values" and m["peers"]["Engine"]["sample_ms"] >= newest)
        backlog = [m for m in got if m["type"] == "values"]
        assert len(backlog) < len(values), f"{len(backlog)} values messages had piled up"
        status, body = await c.post("api/write", {"run_id": r1["run_id"], "instance": r1["instance"], "writes": {"Engine": {"engine.demand": 7}}, "targets": await c.targets(["Engine"])})
        assert status == 200
        for ws in (slow, fast):  # a result is never dropped, for either
            await ws.until(is_operation(body["operation"], "applied"))
        await c.post("api/stop-session", {"run_id": r1["run_id"], "instance": r1["instance"], "force": False})
        await fast.until(is_ended)
    run_stub_gui(talk, tmp_path, env={**control_env, "REPLAY_TICK_MS": "30"})


# ---------------------------------------------------------------- before the first step


def test_a_run_that_stands_before_its_first_step_is_resumed_from_the_screen(tmp_path: Path, control_env) -> None:
    async def talk(c: Client) -> None:
        _, app = await c.get("api/app")
        ws, session = await start(c, file="simulation.yaml", start_paused=True, stop_at_ms=1000)
        target = {"run_id": session["id"], "instance": app["instance"]}
        await ws.until(is_variables("ready"))
        standing = "standing still before the first step"  # the launcher's log line, before or after ready
        if not any(m["type"] == "event" and m["event"]["event"] == "log" and m["event"]["line"].startswith(standing)
                   for m in ws.received):
            await ws.until(lambda m: m["type"] == "event" and m["event"]["event"] == "log"
                           and m["event"]["line"].startswith(standing))
        # A pause changes nothing; the phase stays waiting, and there is still no time event.
        await c.post("api/time", {"command": "pause", **target})
        await ws.until(lambda m: m["type"] == "event" and m["event"]["event"] == "command")
        _, body = await c.get("api/session")
        assert (body["session"]["phase"], body["session"]["time"]) == ("waiting", None)
        assert body["session"]["last_command"]["accepted"] is True
        status, _ = await c.post("api/time", {"command": "resume", **target})
        assert status == 200
        got = await ws.until(is_ended)
        assert got[-1]["session"]["result"]["result"] == "passed"
        phases = [m["event"]["phase"] for m in ws.received if m["type"] == "event" and m["event"]["event"] == "phase"]
        assert phases[phases.index("waiting"):] == ["waiting", "running", "stopping", "ended"]
    run_stub_gui(talk, tmp_path, env=control_env)


# ---------------------------------------------------------------- without the variables


def test_no_variables_flag_and_missing_stubs_are_rejected_at_startup(
    tmp_path: Path, control_env: dict, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from conftest import gui_server
    from vehicle_sil_gui import control
    from vehicle_sil_gui.launcher import Launcher
    from vehicle_sil_gui.preflight import StartupError
    from vehicle_sil_gui.server import GuiServer, Options

    # 1. --no-variables is completely removed (exit 2 as unknown argument, zero stdout).
    with gui_server(tmp_path, args=("--no-variables",), expect_start=False) as gui:
        assert gui.proc.returncode == 2
        assert "unrecognized arguments: --no-variables" in gui.stderr_text()

    # 2. Explicit VEHICLE_SIL_CONTROL_STUBS pointing to an empty directory fails startup (exit 2, no fallback).
    empty = tmp_path / "no-stubs"
    empty.mkdir()
    with gui_server(tmp_path, env={**control_env, "VEHICLE_SIL_CONTROL_STUBS": str(empty)},
                    expect_start=False) as gui:
        assert gui.proc.returncode == 2
        err = gui.stderr_text()
        assert "VEHICLE_SIL_CONTROL_STUBS" in err and "has no " in err

    # 3. Embedded GuiServer(Options(...)) runs the same preflight when no test source factory is injected.
    monkeypatch.setenv("VEHICLE_SIL_CONTROL_STUBS", str(empty))
    monkeypatch.setattr(control, "_loaded", None)
    with pytest.raises(StartupError) as exc:
        GuiServer(Options(root=tmp_path, launcher=Launcher(tmp_path / "vehicle_sil_launch"), port=0, token="t"))
    assert exc.value.code == "stubs-missing" and "VEHICLE_SIL_CONTROL_STUBS" in str(exc.value)


def test_a_watch_before_the_auth_is_not_taken(tmp_path: Path) -> None:
    async def talk(c: Client) -> None:
        ws = await c.ws(auth=False)
        await ws.send({"type": "watch", "id": 1, "variables": "all"})
        got = await ws.until(lambda m: m["type"] == "error")
        assert got[-1]["code"] == "unauthorized"
        with pytest.raises(ConnectionError):
            await ws.until(lambda m: False, timeout=5)
    run_stub_gui(talk, tmp_path)


def test_a_message_larger_than_the_limit_ends_the_connection(tmp_path: Path, control_env: dict) -> None:
    async def talk(c: Client) -> None:
        _, app = await c.get("api/app")
        ws, session = await start(c, start_paused=True)
        await ws.until(is_variables("ready"))
        names = [{"peer": "Engine", "name": "n" * 250 + str(n)} for n in range(1100)]  # more than 256 KiB
        await ws.send({"type": "watch", "id": 1, "variables": names})
        try:
            await ws.until(lambda m: False, timeout=10)
            closed = None
        except ConnectionError as e:
            closed = str(e)
        assert closed is not None and "1009" in closed, closed
        # The server and the run go on; a screen that connects again is served.
        again = await c.ws()
        await again.until(is_synced)
        await again.send({"type": "watch", "id": 1, "variables": "all"})
        await again.until(is_values(1))
        await c.post("api/stop-session", {"run_id": session["id"], "instance": app["instance"], "force": False})
        await again.until(is_ended)
    run_stub_gui(talk, tmp_path, env=control_env)


# ---------------------------------------------------------------- the stubs the server makes itself


def test_the_stubs_the_server_makes_are_removed_as_soon_as_they_are_imported(tmp_path: Path, control_stubs,
                                                                             monkeypatch) -> None:
    """A directory that waits for the process to exit stays behind when the process is killed (the tests of a stop
    do that on purpose): the server removes its own as soon as the stubs are imported."""
    import tempfile

    from vehicle_sil_gui import control

    monkeypatch.delenv("VEHICLE_SIL_CONTROL_STUBS", raising=False)
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    before = list(sys.path)
    assert control._load(None).pb.DESCRIPTOR.name.endswith("control.proto")  # made from the repository's proto file
    assert list(tmp_path.iterdir()) == [] and sys.path == before


def test_fake_control_makes_and_removes_stubs_when_env_is_unset(tmp_path: Path, control_stubs,
                                                                monkeypatch) -> None:
    import tempfile

    import fake_control

    monkeypatch.delenv("VEHICLE_SIL_CONTROL_STUBS", raising=False)
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    before = list(sys.path)
    _, pb, _ = fake_control.load()
    assert pb.DESCRIPTOR.name.endswith("control.proto")
    assert list(tmp_path.iterdir()) == [] and sys.path == before


def test_stubs_directory_outside_repository_without_env_is_unavailable(monkeypatch) -> None:
    from vehicle_sil_gui import control
    from vehicle_sil_gui.preflight import StartupError

    monkeypatch.delenv("VEHICLE_SIL_CONTROL_STUBS", raising=False)
    monkeypatch.setattr(control, "repository", lambda: None)
    with pytest.raises(StartupError) as exc:
        control._stubs_directory(None)
    assert exc.value.code == "stubs-missing" and "outside the vehicle-sil repository" in str(exc.value)


def test_variables_ending_predicate_before_result_arrives() -> None:
    from vehicle_sil_gui.run_manager import _variables_ending
    from vehicle_sil_gui.session import Session
    from vehicle_sil_gui.source import PeerInfo, TimeInfo
    from vehicle_sil_gui.variables import Variables

    def new_session() -> Session:
        return Session("1", "simulation.yaml", [], None, False)

    s = new_session()
    assert not _variables_ending(s)
    s.feed_event({"event": "run_start", "seq": 0, "t_ms": 0, "run": "r-1"}, 40)
    s.feed_event({"event": "phase", "seq": 1, "t_ms": 1, "phase": "running"}, 40)
    assert not _variables_ending(s)

    for setup in (
        lambda sess: setattr(sess, "phase", "stopping"),
        lambda sess: setattr(sess, "phase", "ended"),
        lambda sess: setattr(sess, "stop", "requested"),
        lambda sess: setattr(sess, "stop", "forced"),
        lambda sess: setattr(sess, "result", {"result": "passed"}),
        lambda sess: setattr(sess, "launcher_running", False),
    ):
        cand = new_session()
        cand.phase = "running"
        setup(cand)
        assert _variables_ending(cand)

    async def verify_on_lost(trigger) -> None:
        sess = new_session()
        sess.feed_event({"event": "run_start", "seq": 0, "t_ms": 0, "run": "r-1"}, 40)
        sess.feed_event({"event": "phase", "seq": 1, "t_ms": 1, "phase": "running"}, 40)
        sent: list[dict] = []
        v = Variables(sess.id, sent.extend, ending=lambda: _variables_ending(sess))
        v.on_peers([PeerInfo("Engine", "1", True, [])], [])
        v.on_time(TimeInfo(10_000_000, False, True, False))
        v.on_synced()
        assert v.state == "ready"
        sent.clear()
        trigger(sess)
        assert sess.result is None and sess.launcher_running is True
        v.on_lost("control server closed", False)
        assert v.state == "ended"
        states = [m["variables"]["state"] for m in sent if m["type"] == "variables"]
        assert states == ["ended"]
        await v.close()

    asyncio.run(verify_on_lost(lambda sess: sess.feed_event({"event": "phase", "seq": 2, "t_ms": 2, "phase": "ended"}, 40)))
    asyncio.run(verify_on_lost(lambda sess: sess.request_stop(False)))


def test_fake_control_flushes_ended_time_when_stopped(control_env: dict) -> None:
    import fake_control
    from vehicle_sil_gui import control
    from vehicle_sil_gui.variables import Variables

    # Deterministic _watch() generator test: set_time(ended=True) and stopped=True before the post-initial loop.
    server = fake_control.FakeControl({"Engine": fake_control.variables("Engine")})

    class FakeContext:
        def is_active(self) -> bool:
            return True

    req = server.pb.WatchRequest(values=False, events=False, operations=True, time=True, availability=True)
    gen = server._watch(req, FakeContext())
    while True:
        update = next(gen)
        if update.initial_done:
            break
    server.set_time(100, False, running=False, ended=True)
    with server.changed:
        server.stopped = True
    remaining = list(gen)
    assert any(u.WhichOneof("kind") == "time" and u.time.ended for u in remaining)

    # End-to-end GrpcSource + Variables test: even with ending=lambda: False, flushed TimeState(ended=True)
    # prevents emitting 'connecting' when FakeControl stops right after set_time(..., ended=True).
    grpc_server = fake_control.FakeControl({"Engine": fake_control.variables("Engine")})
    addr = grpc_server.start()

    async def main() -> None:
        sent: list[dict] = []
        ready_event = asyncio.Event()
        ended_event = asyncio.Event()

        def emit(messages: list[dict]) -> None:
            sent.extend(messages)
            for msg in messages:
                if msg["type"] == "variables":
                    state = msg["variables"]["state"]
                    if state == "ready":
                        ready_event.set()
                    if state in ("ended", "failed"):
                        ready_event.set()
                        ended_event.set()

        v = Variables(1, emit, ending=lambda: False)
        assert v.state == "connecting"
        src = control.GrpcSource(control.load(), addr, None)
        v.connect(src)
        async with asyncio.timeout(scaled(5.0)):
            await ready_event.wait()
        assert v.state == "ready", (v.state, v.reason)

        with grpc_server.changed:
            grpc_server.set_time(100, False, running=False, ended=True)
            grpc_server.stopped = True
            grpc_server.changed.notify_all()
        grpc_server.stop()

        async with asyncio.timeout(scaled(5.0)):
            await ended_event.wait()
        states = [m["variables"]["state"] for m in sent if m["type"] == "variables"]
        assert states == ["ready", "ended"]
        assert v.time is not None and v.time.ended is True
        await v.close()

    try:
        asyncio.run(main())
    finally:
        grpc_server.stop()


def test_builtin_metadata_propagates_across_grpc_source_and_variables(control_env: dict) -> None:
    import fake_control
    from vehicle_sil_gui import control
    from vehicle_sil_gui.source import PeerInfo
    from vehicle_sil_gui.variables import Variables

    def var(name: str, vtype: str = "integer", causality: str = "output", **extra: object) -> dict:
        return {"name": name, "type": vtype, "causality": causality, "unit": "", "min": None, "max": None,
                "step": None, "description": "", "items": [], **extra}

    schema = [
        var("ecu.connected", vtype="bool", causality="input", builtin=True),
        var("peer.steps", builtin=True),
        var("j1939.CAN1.frames_sent", builtin=True),
        var("can.CAN1.frames_rx", builtin=True),
        var("lin.LIN1.frames_tx", builtin=True),
        var("eth.ETH1.frames_rx", builtin=True),
        var("engine.demand", vtype="real", causality="input", builtin=False),
        var("engine.speed", builtin=False),
    ]
    grpc_server = fake_control.FakeControl({"Engine": schema})
    addr = grpc_server.start()

    async def main() -> None:
        ready = asyncio.Event()
        sent: list[dict] = []

        def emit(messages: list[dict]) -> None:
            sent.extend(messages)
            for msg in messages:
                if msg["type"] == "variables" and msg["variables"]["state"] == "ready":
                    ready.set()

        v = Variables("r-builtin", emit)
        v.connect(control.GrpcSource(control.load(), addr, None))
        async with asyncio.timeout(scaled(5.0)):
            await ready.wait()
        ws_msg = next(m for m in reversed(sent) if m["type"] == "variables" and m["variables"]["state"] == "ready")
        by_name = {item["name"]: item["builtin"] for item in ws_msg["variables"]["peers"][0]["variables"]}
        assert by_name == {
            "ecu.connected": True,
            "peer.steps": True,
            "j1939.CAN1.frames_sent": True,
            "can.CAN1.frames_rx": True,
            "lin.LIN1.frames_tx": True,
            "eth.ETH1.frames_rx": True,
            "engine.demand": False,
            "engine.speed": False,
        }
        await v.close()

    try:
        asyncio.run(main())
    finally:
        grpc_server.stop()

    # Non-boolean or omitted builtin from a source never silently becomes True.
    v_unit = Variables("r-defensive", lambda _: None)
    v_unit.on_peers([PeerInfo("Engine", "1", True, [
        {"name": "a", "type": "bool", "role": "input", "builtin": True},
        {"name": "b", "type": "bool", "role": "input", "builtin": False},
        {"name": "c", "type": "bool", "role": "input"},
        {"name": "d", "type": "bool", "role": "input", "builtin": "true"},
        {"name": "e", "type": "bool", "role": "input", "builtin": 1},
    ])], [])
    assert [(item["name"], item["builtin"]) for item in v_unit.summary()["peers"][0]["variables"]] == [
        ("a", True), ("b", False), ("c", False), ("d", False), ("e", False),
    ]


def test_ecu_bus_gate_builtins_schema_watch_and_batched_write(control_env: dict) -> None:
    import fake_control
    from vehicle_sil_gui import control
    from vehicle_sil_gui.contracts import VariablesSummary, WsValuesMessage
    from vehicle_sil_gui.variables import Rejected, Variables, Watch

    def gate_var(name: str) -> dict:
        return {"name": name, "type": "bool", "causality": "input", "unit": "", "min": None, "max": None,
                "step": None, "description": "", "items": [], "builtin": True}

    gate_names = (
        "ecu.connected",
        "ecu.bus.CAN1.connected",
        "ecu.bus.CAN1.tx",
        "ecu.bus.CAN1.rx",
        "ecu.bus.LIN1.connected",
        "ecu.bus.LIN1.tx",
        "ecu.bus.LIN1.rx",
    )
    grpc_server = fake_control.FakeControl({"Engine": [gate_var(n) for n in gate_names]})
    addr = grpc_server.start()

    async def main() -> None:
        ready = asyncio.Event()
        applied = asyncio.Event()
        sent: list[dict] = []

        def emit(messages: list[dict]) -> None:
            sent.extend(messages)
            for msg in messages:
                if msg["type"] == "variables" and msg["variables"]["state"] == "ready":
                    ready.set()
                if msg["type"] == "operation" and msg["done"] and msg["state"] == "applied":
                    applied.set()

        v = Variables("r-bus-gates", emit)
        v.connect(control.GrpcSource(control.load(), addr, None))
        try:
            async with asyncio.timeout(scaled(5.0)):
                await ready.wait()
            summary = v.summary()
            VariablesSummary.model_validate(summary)
            by_name = {item["name"]: item for item in summary["peers"][0]["variables"]}
            for name in gate_names:
                assert by_name[name]["type"] == "bool"
                assert by_name[name]["role"] == "input"
                assert by_name[name]["writable"] is True
                assert by_name[name]["builtin"] is True

            eng_conn = v.peers["Engine"]
            if eng_conn.connection_id == 0:
                eng_conn.connection_id = 1
            eng_target = {"Engine": {"incarnation": eng_conn.incarnation or "1", "connection_id": eng_conn.connection_id}}
            # Non-boolean values for bus gate variables are rejected before reaching the control server.
            for bad_val in (0, 1, "false", None):
                with pytest.raises(Rejected) as exc:
                    v.check_write({"writes": {"Engine": {"ecu.bus.CAN1.tx": bad_val}}, "targets": eng_target})
                assert (exc.value.status, exc.value.code) == (400, "invalid-field")

            # Batched write sets connected, tx, and rx in one operation.
            batch = {
                "writes": {
                    "Engine": {
                        "ecu.bus.CAN1.connected": True,
                        "ecu.bus.CAN1.tx": False,
                        "ecu.bus.CAN1.rx": True,
                        "ecu.bus.LIN1.connected": True,
                    }
                },
                "targets": eng_target,
            }
            writes, targets, at_ns, late = v.check_write(batch)
            assert at_ns is None and late == "reject"
            assert writes == [
                ("Engine", "ecu.bus.CAN1.connected", True),
                ("Engine", "ecu.bus.CAN1.tx", False),
                ("Engine", "ecu.bus.CAN1.rx", True),
                ("Engine", "ecu.bus.LIN1.connected", True),
            ]
            op_seq = await v.write(writes, at_ns, late, targets=targets)
            assert op_seq == 1

            grpc_server.step(10)
            grpc_server.set_time(10, paused=True)
            async with asyncio.timeout(scaled(5.0)):
                await applied.wait()

            op_msg = next(m for m in sent if m["type"] == "operation" and m["seq"] == op_seq and m["done"])
            assert op_msg["peers"]["Engine"]["applied_writes"] == 4
            assert op_msg["peers"]["Engine"]["failed_write"] is None

            watch = Watch(
                id=1,
                wanted=[
                    ("Engine", "ecu.bus.CAN1.connected"),
                    ("Engine", "ecu.bus.CAN1.tx"),
                    ("Engine", "ecu.bus.CAN1.rx"),
                ],
                period_s=0.05,
                now=0.0,
                render=lambda _: None,
            )
            await v.refresh({"Engine"})
            values_msg = v.values_message(watch)
            WsValuesMessage.model_validate(values_msg)
            assert values_msg["paused"] is True
            assert values_msg["sim_ms"] == 10
            assert values_msg["peers"]["Engine"]["values"] == {
                "ecu.bus.CAN1.connected": True,
                "ecu.bus.CAN1.tx": False,
                "ecu.bus.CAN1.rx": True,
            }
        finally:
            await v.close()

    try:
        asyncio.run(main())
    finally:
        grpc_server.stop()


def test_fast_run_flushes_final_values_to_ws_watchers_before_ended(tmp_path: Path) -> None:
    """Sub-second fast runs that end while Variables is still connecting (or between watch ticks)
    deliver final committed values to WS watch subscribers strictly before variables/session ended,
    and bounded timeouts prevent hung sources from stalling close()."""
    from fake_runtime import in_process_gui
    from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, TimeInfo
    from vehicle_sil_gui.variables import Limits as VariableLimits, Variables

    class _FastEndingSource:
        """Simulates a sub-10ms run where Watch has not delivered on_synced before phase=stopping/close,
        while ListPeers and GetSnapshot hold the final failure-triggering committed sample."""

        def __init__(self) -> None:
            self.sink = None
            self.closed = False
            self.read_peers_calls = 0
            self.read_snapshot_calls = 0

        def start(self, sink) -> None:
            self.sink = sink

        async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
            self.read_peers_calls += 1
            return [
                PeerInfo(
                    name="Engine",
                    incarnation="inc-fast-1",
                    connected=False,
                    variables=[
                        {"name": "ecu.connected", "type": "bool", "role": "input", "builtin": True},
                        {"name": "engine.demand", "type": "real", "role": "input", "min": 0, "max": 100},
                        {"name": "engine.speed", "type": "integer", "role": "output"},
                    ],
                )
            ]

        async def read_snapshot(self, peers: list[str], timeout_s: float) -> SnapshotInfo:
            self.read_snapshot_calls += 1
            return SnapshotInfo(
                time=TimeInfo(now_ns=50_000_000, paused=False, running=False, ended=True),
                samples={
                    name: ListSample("inc-fast-1", 50_000_000, 5, [True, 88.5, 4950])
                    for name in peers
                },
                consistent=False,
            )

        async def read_operation(self, seq: int, timeout_s: float):
            return None

        async def wait_queued(self, seq: int, timeout_s: float):
            return None

        async def write(self, writes, at_ns, late, timeout_s: float) -> int:
            raise AssertionError("unexpected write")

        async def close(self) -> None:
            self.closed = True

    root = tmp_path / "root"
    root.mkdir()
    (root / "fast.yaml").write_text("vehicle_sil_simulation: 3\nparticipants: []\n", encoding="utf-8")

    sources: list[_FastEndingSource] = []

    async def verify_ws_order() -> None:
        async with in_process_gui(
            root,
            source=lambda _addr, _tok: sources.append(_FastEndingSource()) or sources[-1],
        ) as app:
            c = app.client
            ws = await c.ws()
            await ws.until(is_synced)
            # Register a watch with a 1000 ms period so periodic polling cannot mask a missing end flush.
            await ws.send({"type": "watch", "id": 1, "variables": "all", "period_ms": 1000})

            before = len(ws.received)
            st, started = await c.post("api/run", {"file": "fast.yaml", "speed": "max"})
            assert st == 200, started
            run_id = started["run_id"]
            run = app.runtime.runs[0]
            run.emit("check", check={
                "result": "passed",
                "participants": [{
                    "name": "Engine",
                    "status": "described",
                    "manual": False,
                    "variables": [{"name": "engine.speed", "type": "integer", "causality": "output"}],
                }],
            })
            run.emit("control_server", address="127.0.0.1:43123", tls=False, credentials=True)
            run.emit("phase", phase="running")
            run.emit("phase", phase="stopping")
            run.emit("phase", phase="ended")
            run.emit(
                "result",
                status="failed",
                launcher_ends=True,
                result={
                    "result": "failed",
                    "end": "scenario_failed",
                    "simulation": "ended",
                    "timing": {"sim_ms": 50},
                },
            )
            await run.finish(returncode=1)
            if not any(is_ended(m) for m in ws.received[before:]):
                await ws.until(is_ended)

            frames = [
                m for m in ws.received[before:]
                if m.get("run_id") == run_id or (m.get("type") == "session" and m["session"]["id"] == run_id)
            ]
            idx_ready = next(
                i for i, m in enumerate(frames)
                if m["type"] == "variables" and m["variables"]["state"] == "ready"
            )
            val_indices = [i for i, m in enumerate(frames) if m["type"] == "values" and m["watch_id"] == 1]
            idx_vars_ended = next(
                i for i, m in enumerate(frames)
                if m["type"] == "variables" and m["variables"]["state"] == "ended"
            )
            idx_sess_ended = next(
                i for i, m in enumerate(frames)
                if m["type"] == "session" and m["session"]["state"] == "ended"
            )

            assert val_indices, f"expected final values frame before ended, got {[m['type'] for m in frames]}"
            assert idx_ready < val_indices[-1] < idx_vars_ended < idx_sess_ended, [
                (i, m["type"], m.get("variables", {}).get("state") or m.get("session", {}).get("state"))
                for i, m in enumerate(frames)
            ]
            final_val = frames[val_indices[-1]]
            assert final_val["paused"] is False
            assert final_val["sim_ms"] == 50
            assert final_val["peers"] == {
                "Engine": {
                    "sample_ms": 50,
                    "sample_ns": 50_000_000,
                    "sample_connection_id": 0,
                    "sample_seq": 5,
                    "values": {
                        "ecu.connected": True,
                        "engine.demand": 88.5,
                        "engine.speed": 4950,
                    },
                }
            }
            assert sources[0].closed is True
            await ws.close()

    asyncio.run(verify_ws_order())

    # Bounded timeout guarantee: a hung source during final snapshot drain never blocks close(),
    # never runs a duplicate final_task after last_read times out, propagates external cancellation
    # while still finalizing state/flush, and bounds hung source.close() / uncancellable tasks.
    class _HungSnapshotSource(_FastEndingSource):
        async def read_snapshot(self, peers: list[str], timeout_s: float) -> SnapshotInfo:
            self.read_snapshot_calls += 1
            await asyncio.Event().wait()
            raise AssertionError("unreachable")

    async def verify_bounded_close() -> None:
        # 1. Single shared budget (no 2x duplicate final_task when last_read already timed out).
        sent: list[dict] = []
        v = Variables("r-hung", sent.extend, limits=VariableLimits(read_timeout_s=0.12), ending=lambda: True)
        src = _HungSnapshotSource()
        v.connect(src)
        v.on_peers(await src.read_peers(0.1), [])
        v.on_synced()
        v.read_last()
        await asyncio.sleep(0)  # let last_read enter read_snapshot
        loop = asyncio.get_running_loop()
        t0 = loop.time()
        await v.close()
        elapsed = loop.time() - t0
        assert src.read_snapshot_calls == 1, f"expected single final read attempt, got {src.read_snapshot_calls}"
        assert elapsed < scaled(1.0), elapsed
        assert v.state == "ended" and src.closed is True

        # 2. External cancellation (e.g. asyncio.timeout / task.cancel) is NOT swallowed, yet finally:
        # still transitions state to ended and runs _flush_before_end().
        flushed_on_cancel: list[str] = []
        v_cancel = Variables(
            "r-cancel",
            lambda _msgs: None,
            limits=VariableLimits(read_timeout_s=scaled(2.0)),
            ending=lambda: True,
            on_before_end=lambda var: flushed_on_cancel.append(var.state),
        )
        src_cancel = _HungSnapshotSource()
        v_cancel.connect(src_cancel)
        v_cancel.on_peers(await src_cancel.read_peers(0.1), [])
        v_cancel.on_samples({"Engine": ListSample("inc-fast-1", 10_000_000, 1, [True, 10.0, 1200])})
        v_cancel.on_synced()
        with pytest.raises(TimeoutError):
            async with asyncio.timeout(0.05):
                await v_cancel.close()
        assert v_cancel.state == "ended"
        assert flushed_on_cancel == ["ended"]

        # 3. Hung source.close() + cancellation-ignoring background task remain bounded and still finalize.
        class _UncancellableHungSource(_FastEndingSource):
            async def read_snapshot(self, peers: list[str], timeout_s: float) -> SnapshotInfo:
                self.read_snapshot_calls += 1
                gate = asyncio.Event()
                while True:
                    try:
                        await gate.wait()
                    except asyncio.CancelledError:
                        await asyncio.sleep(5.0)
                        raise

            async def close(self) -> None:
                await asyncio.Event().wait()

        flushed_uncancel: list[str] = []
        v_stuck = Variables(
            "r-stuck",
            lambda _msgs: None,
            limits=VariableLimits(read_timeout_s=0.06),
            ending=lambda: True,
            on_before_end=lambda var: flushed_uncancel.append(var.state),
        )
        src_stuck = _UncancellableHungSource()
        v_stuck.connect(src_stuck)
        v_stuck.on_peers(await src_stuck.read_peers(0.1), [])
        v_stuck.on_samples({"Engine": ListSample("inc-fast-1", 20_000_000, 2, [True, 20.0, 2400])})
        v_stuck.on_synced()
        v_stuck.read_last()
        await asyncio.sleep(0)
        t1 = loop.time()
        await v_stuck.close()
        assert (loop.time() - t1) < scaled(1.5)
        assert v_stuck.state == "ended"
        assert flushed_uncancel == ["ended"]

    asyncio.run(verify_bounded_close())


def test_ws_gateway_flush_watches_isolates_per_watch_exception() -> None:
    """A broken watch/client in WsGateway.flush_watches() must not abort flushing remaining watchers."""
    from types import SimpleNamespace

    from vehicle_sil_gui.hub import Client, Outgoing
    from vehicle_sil_gui.source import ListSample, PeerInfo
    from vehicle_sil_gui.variables import Variables, Watch, check_watch
    from vehicle_sil_gui.ws_gateway import WsGateway

    async def _noop_send(_text: str) -> None:
        return None

    async def verify_isolation() -> None:
        runs = SimpleNamespace(next_stream_seq=lambda: 1)
        gw = WsGateway(runs, auth=False)  # type: ignore[arg-type]

        v = Variables("run-iso", lambda _msgs: None)
        v.on_peers(
            [
                PeerInfo(
                    name="Engine",
                    incarnation="inc-1",
                    connected=True,
                    variables=[{"name": "engine.speed", "type": "integer", "role": "output"}],
                )
            ],
            [],
        )
        v.on_samples({"Engine": ListSample("inc-1", 10_000_000, 1, [3200])})
        v.on_synced()

        bad_client = Client(_noop_send)
        good_client = Client(_noop_send)
        bad_client.variables_of = "run-iso"
        good_client.variables_of = "run-iso"
        gw.hub.clients.add(bad_client)
        gw.hub.clients.add(good_client)

        bad_watch = Watch(1, None, 1.0, 0.0, lambda _w: "")
        good_watch = Watch(2, None, 1.0, 0.0, lambda _w: "")
        gw._watching[bad_watch] = bad_client
        gw._watching[good_watch] = good_client

        orig_values_message = v.values_message

        def flaky_values_message(watch: Watch) -> dict:
            if watch is bad_watch:
                raise RuntimeError("boom on bad watch")
            return orig_values_message(watch)

        v.values_message = flaky_values_message  # type: ignore[method-assign]
        gw.flush_watches(v)

        good_msgs = [json.loads(it.text) for it in good_client.items if isinstance(it, Outgoing)]
        assert len(good_msgs) == 1
        assert good_msgs[0]["type"] == "values"
        assert good_msgs[0]["watch_id"] == 2
        assert good_msgs[0]["peers"]["Engine"]["values"] == {"engine.speed": 3200}

    asyncio.run(verify_isolation())


def test_ended_on_lost_then_close_preserves_watch_stamp_and_blocks_post_ended_values(tmp_path: Path) -> None:
    """When on_lost() already flushed final values and emitted variables(state='ended'), subsequent
    close() and late source/unsettle callbacks must keep watch.sent == stamp(watch) so _tick()
    never emits a duplicate values frame after variables(state='ended'), while new post-end watches
    still receive the final snapshot once."""
    from fake_runtime import in_process_gui
    from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, TimeInfo
    from vehicle_sil_gui.variables import Variables, Watch

    async def verify_unit() -> None:
        emitted: list[dict] = []
        watch = Watch(1, None, 1.0, 0.0, lambda _w: None)
        flushed: list[tuple[str, int, int]] = []

        def on_before_end(var: Variables) -> None:
            var.values_message(watch)
            flushed.append((var.state, var._epoch, var.state_version))

        v = Variables("run-lost-close", emitted.extend, ending=lambda: True, on_before_end=on_before_end)
        v.on_peers([
            PeerInfo(
                name="Engine",
                incarnation="inc-1",
                connected=True,
                variables=[
                    {"name": "engine.throttle", "type": "real", "role": "input", "availability": "active"},
                    {"name": "engine.speed", "type": "integer", "role": "output"},
                ],
            )
        ], [])
        v.on_synced()
        v.on_samples({"Engine": ListSample("inc-1", 50_000_000, 1, [50.0, 2400])})
        v.on_time(TimeInfo(now_ns=50_000_000, paused=False, running=False, ended=True))
        v.on_lost("eof", fatal=False)

        assert flushed == [("ended", v._epoch, v.state_version)]
        stamp_at_end = v.stamp(watch)
        assert watch.sent == stamp_at_end
        epoch_at_end = v._epoch

        # Late callbacks or commands between on_lost() and close() must not mutate ended state/stamp.
        v.on_lost("second-eof", fatal=False)
        v.on_time(TimeInfo(now_ns=60_000_000, paused=True, running=False, ended=False))
        v.on_samples({"Engine": ListSample("inc-1", 60_000_000, 2, [0.0, 0])})
        v.on_peers([PeerInfo(name="Brake", incarnation="inc-b", connected=True, variables=[])], ["Engine"])
        v.on_availability("Engine", "inc-1", ["inactive", "active"])
        v.on_synced()
        v.unsettle()
        assert v.state == "ended"
        assert v._epoch == epoch_at_end
        assert v.stamp(watch) == stamp_at_end == watch.sent

        await v.close()
        assert v.state == "ended"
        assert v._epoch == epoch_at_end
        assert v.stamp(watch) == stamp_at_end == watch.sent

    asyncio.run(verify_unit())

    class _StreamEndsBeforeCloseSource:
        def __init__(self) -> None:
            self.sink = None
            self.closed = False

        def start(self, sink) -> None:
            self.sink = sink

        def emit_and_drop_stream(self) -> None:
            assert self.sink is not None
            self.sink.on_peers([
                PeerInfo(
                    name="Engine",
                    incarnation="inc-race-1",
                    connected=True,
                    variables=[
                        {"name": "engine.throttle", "type": "real", "role": "input"},
                        {"name": "engine.speed", "type": "integer", "role": "output"},
                    ],
                )
            ], [])
            self.sink.on_synced()
            self.sink.on_samples({"Engine": ListSample("inc-race-1", 50_000_000, 3, [50.0, 2800])})
            self.sink.on_time(TimeInfo(now_ns=50_000_000, paused=False, running=False, ended=True))
            self.sink.on_lost("eof", fatal=False)

        async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
            return []

        async def read_snapshot(self, peers: list[str], timeout_s: float) -> SnapshotInfo:
            return SnapshotInfo(
                time=TimeInfo(now_ns=50_000_000, paused=False, running=False, ended=True),
                samples={
                    "Engine": ListSample("inc-race-1", 50_000_000, 3, [50.0, 2800]),
                },
                consistent=False,
            )

        async def read_operation(self, seq: int, timeout_s: float):
            return None

        async def wait_queued(self, seq: int, timeout_s: float):
            return None

        async def write(self, writes, at_ns, late, timeout_s: float) -> int:
            raise AssertionError("unexpected write")

        async def close(self) -> None:
            self.closed = True

    root = tmp_path / "root"
    root.mkdir()
    (root / "fast.yaml").write_text("vehicle_sil_simulation: 3\nparticipants: []\n", encoding="utf-8")
    sources: list[_StreamEndsBeforeCloseSource] = []

    async def verify_ws_no_post_ended_values() -> None:
        async with in_process_gui(
            root,
            source=lambda _addr, _tok: sources.append(_StreamEndsBeforeCloseSource()) or sources[-1],
        ) as app:
            c = app.client
            ws = await c.ws()
            await ws.until(is_synced)
            await ws.send({"type": "watch", "id": 1, "variables": "all", "period_ms": 1000})

            before = len(ws.received)
            st, started = await c.post("api/run", {"file": "fast.yaml", "speed": "max"})
            assert st == 200, started
            run_id = started["run_id"]
            run = app.runtime.runs[0]
            run.emit("control_server", address="127.0.0.1:43124", tls=False, credentials=True)
            run.emit("phase", phase="running")
            run.emit("phase", phase="stopping")
            run.emit("phase", phase="ended")
            run.emit(
                "result",
                status="failed",
                launcher_ends=True,
                result={
                    "result": "failed",
                    "end": "scenario_failed",
                    "simulation": "ended",
                    "timing": {"sim_ms": 50},
                },
            )
            # Source stream drops while ending BEFORE run.finish() calls Variables.close().
            sources[0].emit_and_drop_stream()
            # Yield once so wake_watches() / _tick() could observe any stamp mismatch if one existed.
            await asyncio.sleep(0)
            await run.finish(returncode=1)
            if not any(is_ended(m) for m in ws.received[before:]):
                await ws.until(is_ended)

            frames = [
                m for m in ws.received[before:]
                if m.get("run_id") == run_id or (m.get("type") == "session" and m["session"]["id"] == run_id)
            ]
            val_indices = [i for i, m in enumerate(frames) if m["type"] == "values" and m["watch_id"] == 1]
            idx_vars_ended = next(
                i for i, m in enumerate(frames)
                if m["type"] == "variables" and m["variables"]["state"] == "ended"
            )
            idx_sess_ended = next(
                i for i, m in enumerate(frames)
                if m["type"] == "session" and m["session"]["state"] == "ended"
            )
            assert val_indices, f"missing values frame before ended: {[m['type'] for m in frames]}"
            assert val_indices[-1] < idx_vars_ended < idx_sess_ended, [
                (i, m["type"], m.get("variables", {}).get("state") or m.get("session", {}).get("state"))
                for i, m in enumerate(frames)
            ]

            # A new watch registered after the run ended still receives the final values once.
            after_end = len(ws.received)
            await ws.send({"type": "watch", "id": 2, "variables": "all", "period_ms": 1000})
            got = await ws.until(is_values(2))
            post_end_vals = [
                m for m in ws.received[after_end:]
                if m["type"] == "values" and m["watch_id"] == 2
            ]
            assert len(post_end_vals) == 1, got
            assert post_end_vals[0]["peers"]["Engine"]["values"] == {
                "engine.throttle": 50.0,
                "engine.speed": 2800,
            }
            await ws.close()

    asyncio.run(verify_ws_no_post_ended_values())


def test_ws_gateway_flush_watches_drops_deferred_even_when_stamp_matches() -> None:
    """WsGateway.flush_watches() drops any already-queued deferred watch even when watch.sent already
    matches variables.stamp(watch), so no stale deferred render runs after variables(state='ended')."""
    from types import SimpleNamespace

    from vehicle_sil_gui.hub import Client, Outgoing
    from vehicle_sil_gui.source import ListSample, PeerInfo
    from vehicle_sil_gui.variables import Variables, Watch
    from vehicle_sil_gui.ws_gateway import WsGateway

    async def _noop_send(_text: str) -> None:
        return None

    async def verify_drop_deferred() -> None:
        runs = SimpleNamespace(next_stream_seq=lambda: 1)
        gw = WsGateway(runs, auth=False)  # type: ignore[arg-type]

        v = Variables("run-drop", lambda _msgs: None)
        v.on_peers(
            [
                PeerInfo(
                    name="Engine",
                    incarnation="inc-1",
                    connected=True,
                    variables=[{"name": "engine.speed", "type": "integer", "role": "output"}],
                )
            ],
            [],
        )
        v.on_samples({"Engine": ListSample("inc-1", 10_000_000, 1, [3200])})
        v.on_synced()

        client = Client(_noop_send)
        client.variables_of = "run-drop"
        gw.hub.clients.add(client)

        watch = Watch(1, None, 1.0, 0.0, lambda _w: "")
        gw._watching[watch] = client

        # Simulate watch.sent already matching stamp(watch) while watch is still in client's deferred queue.
        v.values_message(watch)
        assert v.stamp(watch) == watch.sent
        client.put_deferred(watch)
        assert watch in client.deferred and watch in client.items

        gw.flush_watches(v)

        assert watch not in client.deferred
        assert watch not in client.items
        assert [it for it in client.items if isinstance(it, Outgoing)] == []

    asyncio.run(verify_drop_deferred())


def test_running_never_exposes_ready_with_empty_peers(tmp_path: Path, control_env: dict) -> None:
    async def talk(c: Client) -> None:
        _, app = await c.get("api/app")
        ws = await c.ws()
        await ws.until(is_synced)
        status, started = await c.post("api/run", {"file": "forever.yaml", "speed": 1})
        assert status == 200, started
        await ws.until(lambda m: m["type"] == "event" and m["event"].get("event") == "phase"
                       and m["event"].get("phase") == "running")
        for m in ws.received:
            if m.get("type") == "variables" and m.get("run_id") == started["run_id"]:
                v = m["variables"]
                if v["state"] == "ready":
                    assert len(v["peers"]) > 0, v
        if not any(is_variables("ready")(m) for m in ws.received):
            await ws.until(is_variables("ready"))
        ready_msgs = [m for m in ws.received if m.get("type") == "variables"
                      and m.get("run_id") == started["run_id"] and m["variables"]["state"] == "ready"]
        assert ready_msgs and len(ready_msgs[0]["variables"]["peers"]) == 2
        await c.post("api/stop-session", {"run_id": started["run_id"], "instance": started["instance"], "force": False})
        await ws.until(is_ended)
        await ws.close()
    run_stub_gui(talk, tmp_path, env=control_env)


def test_variables_snapshot_projection_quarantine_trivial_standing_and_on_launcher_state(monkeypatch: pytest.MonkeyPatch) -> None:
    """Verifies per-peer settled/availability projection, settle quarantine, trivial standing, and on_launcher_state."""
    from vehicle_sil_gui import variables as variables_mod
    from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, TimeInfo
    from vehicle_sil_gui.variables import MAX_SETTLE_ATTEMPTS, Variables, Watch

    class _SnapshotMetadataSource:
        def __init__(self) -> None:
            self.sink = None
            self.calls: list[tuple[list[str], bool]] = []
            self.time = TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1)
            self.samples: dict[str, ListSample | None] = {
                "Engine": ListSample("e1", 10_000_000, 2, [1500]),
                "Manual": ListSample("m1", 0, 1, [100]),
                "Realtime": ListSample("r1", 5_000_000, 1, [42]),
                "Dropped": ListSample("d1", 0, 1, [7]),
            }
            self.peer_settled: dict[str, bool] = {
                "Engine": True,
                "Manual": False,
                "Realtime": False,  # ignored because virtual_time is False -> trivially settled
                "Dropped": False,   # ignored because connected is False -> trivially settled
            }
            self.peer_availability: dict[str, dict[str, str]] = {
                "Engine": {"rpm": "inactive"},
            }

        def start(self, sink) -> None:
            self.sink = sink

        async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
            return []

        async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            self.calls.append((list(peers), settle))
            return SnapshotInfo(
                time=self.time,
                samples={p: self.samples.get(p) for p in peers},
                consistent=self.time.paused and not self.time.ended,
                settled=all(self.peer_settled.get(p, True) for p in peers),
                peer_settled={p: self.peer_settled.get(p, True) for p in peers},
                peer_availability={p: dict(self.peer_availability[p]) for p in peers if p in self.peer_availability},
            )

        async def read_operation(self, seq: int, timeout_s: float):
            return None

        async def wait_queued(self, seq: int, timeout_s: float):
            return None

        async def write(self, writes, at_ns, late, timeout_s):
            return 1

        async def close(self) -> None:
            return None

    async def scenario() -> None:
        now_t = [100.0]
        loop = asyncio.get_running_loop()
        monkeypatch.setattr(loop, "time", lambda: now_t[0])

        wakes = [0]
        src = _SnapshotMetadataSource()
        v = Variables("run-1", lambda _msgs: None, on_wake=lambda: wakes.__setitem__(0, wakes[0] + 1))
        v.connect(src)
        v.on_peers([
            PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output", "availability": "active"}],
                     virtual_time=True, step_ns=10_000_000, sample_period_ns=10_000_000),
            PeerInfo("Manual", "m1", True, [{"name": "rpm", "type": "integer", "role": "output"}],
                     virtual_time=True, step_ns=10_000_000, sample_period_ns=0),
            PeerInfo("Realtime", "r1", True, [{"name": "rpm", "type": "integer", "role": "output"}],
                     virtual_time=False, step_ns=None, sample_period_ns=0),
            PeerInfo("Dropped", "d1", False, [{"name": "rpm", "type": "integer", "role": "output"}],
                     virtual_time=True, step_ns=10_000_000, sample_period_ns=0),
        ], [])
        v.on_time(src.time)
        v.on_synced()

        # Summary carries virtual_time, step_ns, sample_period_ns
        peers_by_name = {p["name"]: p for p in v.summary()["peers"]}
        assert peers_by_name["Engine"]["virtual_time"] is True
        assert peers_by_name["Engine"]["step_ns"] == 10_000_000
        assert peers_by_name["Engine"]["sample_period_ns"] == 10_000_000
        assert peers_by_name["Realtime"]["virtual_time"] is False

        # Single batch refresh (no N+1 individual probes): projects per-peer settled & point-in-time availability
        # without mutating Watch-owned variable metadata.
        await v.refresh()
        assert src.calls == [(["Engine", "Manual", "Realtime", "Dropped"], True)]
        assert v.peers["Engine"].index["rpm"]["availability"] == "active"
        api_merged = await v.read_snapshot_for_api()
        assert api_merged is not None
        snap_now = v.snapshot_payload(instance="inst-1", run_state="paused", snapshot=api_merged)
        assert snap_now["peers"]["Engine"]["availability"] == {"rpm": "inactive"}
        assert v.peers["Engine"].index["rpm"]["availability"] == "active"
        src.calls.clear()

        # Multi-ECU watch with healthy Engine + Realtime (!virtual_time) + Dropped (!connected) is paused=True
        w_healthy = Watch(1, [("Engine", "rpm"), ("Realtime", "rpm"), ("Dropped", "rpm")], 0.02, 0.0, lambda _: None)
        msg_healthy = v.values_message(w_healthy)
        assert msg_healthy["paused"] is True
        assert msg_healthy["sim_ms"] == 10
        assert msg_healthy["peers"]["Engine"]["sample_ns"] == 10_000_000
        assert msg_healthy["peers"]["Engine"]["sample_seq"] == 2

        # Watch including unsettled Manual is paused=False
        w_manual = Watch(2, [("Engine", "rpm"), ("Manual", "rpm")], 0.02, 0.0, lambda _: None)
        assert v.values_message(w_manual)["paused"] is False

        # Reach MAX_SETTLE_ATTEMPTS (3) consecutive unsettled reads for Manual -> quarantined
        # (refresh() + read_snapshot_for_api() above already counted 2 attempts at (10ms, epoch=1))
        await v.refresh()
        assert "Manual" in v._quarantined_peers
        assert "Engine" not in v._quarantined_peers

        # Next refresh queries unquarantined peers with settle=True and Manual with settle=False (0ms non-blocking)
        src.calls.clear()
        await v.refresh()
        assert (["Engine", "Realtime", "Dropped"], True) in src.calls
        assert (["Manual"], False) in src.calls

        # Late sample arrives for Manual -> settles and immediately clears quarantine
        src.samples["Manual"] = ListSample("m1", 10_000_000, 2, [555])
        src.peer_settled["Manual"] = True
        src.calls.clear()
        await v.refresh()
        assert "Manual" not in v._quarantined_peers
        assert v.values_message(w_manual)["paused"] is True

        # Within STANDING_READ_S (250ms), normal refresh skips; on_launcher_state(paused=True) sets _news and wakes
        now_t[0] += 0.01
        src.calls.clear()
        await v.refresh()
        assert src.calls == []

        prev_wakes = wakes[0]
        src.time = TimeInfo(20_000_000, True, True, False, holding=False, time_epoch=2)
        src.samples["Engine"] = ListSample("e1", 20_000_000, 3, [2000])
        v.on_launcher_state(paused=True, paused_at_ms=20, paused_at_ns=20_000_000, holding=False, time_epoch=2)
        assert wakes[0] == prev_wakes + 1
        assert v._news is True
        await v.refresh()
        assert src.calls == [(["Engine", "Manual", "Realtime", "Dropped"], True)]
        assert v.values_message(w_healthy)["sim_ms"] == 20

        # Quarantine on Manual at epoch=3 resets completely when paused=False arrives
        src.time = TimeInfo(30_000_000, True, True, False, holding=False, time_epoch=3)
        src.peer_settled["Manual"] = False
        v.on_launcher_state(paused=True, paused_at_ms=30, paused_at_ns=30_000_000, holding=False, time_epoch=3)
        for _ in range(MAX_SETTLE_ATTEMPTS):
            await v.refresh()
        assert "Manual" in v._quarantined_peers

        # on_launcher_state(paused=False) immediately unsettles and clears quarantine without waiting for Watch poll
        epoch_before = v._epoch
        v.on_launcher_state(paused=False, paused_at_ms=None, paused_at_ns=None, holding=False, time_epoch=4)
        assert v._epoch == epoch_before + 1
        assert "Manual" not in v._quarantined_peers
        assert v.values_message(w_healthy)["paused"] is False

    asyncio.run(scenario())


def test_watch_with_zero_connected_peers_emits_paused_false() -> None:
    """Watches covering zero connected peers (targeted or 'all') emit values(paused=False)."""
    from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, TimeInfo
    from vehicle_sil_gui.variables import Variables, Watch

    class _ZeroConnectedSource:
        def __init__(self, samples: dict[str, ListSample | None]) -> None:
            self.time = TimeInfo(10_000_000, True, False, False, holding=True, time_epoch=1)
            self.samples = samples

        def start(self, _sink) -> None:
            return None

        async def read_peers(self, _timeout_s: float) -> list[PeerInfo]:
            return []

        async def read_snapshot(self, peers: list[str], _timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            return SnapshotInfo(
                time=self.time,
                samples={p: self.samples.get(p) for p in peers},
                consistent=True,
                settled=True,
                peer_settled={p: True for p in peers},
                peer_availability={},
            )

        async def read_operation(self, _seq: int, _timeout_s: float):
            return None

        async def wait_queued(self, _seq: int, _timeout_s: float):
            return None

        async def write(self, _writes, _at_ns, _late, _timeout_s):
            return 1

        async def close(self) -> None:
            return None

    async def scenario() -> None:
        # 1. Mixed cluster: targeted watch covering only disconnected peer -> paused=False
        src_mixed = _ZeroConnectedSource({"Engine": ListSample("e1", 10_000_000, 1, [1200]), "Dropped": None})
        v1 = Variables("r1", lambda _msgs: None)
        v1.connect(src_mixed)
        v1.on_peers([
            PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
            PeerInfo("Dropped", "d1", False, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
        ], [])
        v1.on_time(src_mixed.time)
        v1.on_synced()
        await v1.refresh(force=True)

        w_dropped = Watch(10, [("Dropped", "rpm")], 0.1, 0.0, lambda _w: None)
        msg_dropped = v1.values_message(w_dropped)
        assert msg_dropped["paused"] is False
        assert "holding" not in msg_dropped

        w_engine = Watch(11, [("Engine", "rpm")], 0.1, 0.0, lambda _w: None)
        msg_engine = v1.values_message(w_engine)
        assert msg_engine["paused"] is True
        assert msg_engine.get("holding") is True

        # 2. All peers disconnected: both targeted and "all" watches emit paused=False
        src_none = _ZeroConnectedSource({"Dropped": None})
        v2 = Variables("r2", lambda _msgs: None)
        v2.connect(src_none)
        v2.on_peers([
            PeerInfo("Dropped", "d1", False, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
        ], [])
        v2.on_time(src_none.time)
        v2.on_synced()
        await v2.refresh(force=True)

        for watch in (
            Watch(12, None, 0.1, 0.0, lambda _w: None),
            Watch(13, [("Dropped", "rpm")], 0.1, 0.0, lambda _w: None),
        ):
            msg = v2.values_message(watch)
            assert msg["paused"] is False
            assert "holding" not in msg

    asyncio.run(scenario())


def test_snapshot_availability_isolated_from_watch_order_and_incarnation() -> None:
    """Snapshot availability stays point-in-time: never suppresses Watch WS diffs, rewinds Watch, or crosses incarnations."""
    from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, TimeInfo
    from vehicle_sil_gui.variables import Variables

    class _GatedAvailabilitySource:
        def __init__(self) -> None:
            self.time = TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1)
            self.samples: dict[str, ListSample | None] = {}
            self.peer_availability: dict[str, dict[str, str]] = {}
            self.peer_incarnation: dict[str, str] = {}
            self.entered = asyncio.Event()
            self.release = asyncio.Event()
            self.release.set()

        def start(self, _sink) -> None:
            return None

        async def read_peers(self, _timeout_s: float) -> list[PeerInfo]:
            return []

        async def read_snapshot(self, peers: list[str], _timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            self.entered.set()
            await self.release.wait()
            return SnapshotInfo(
                time=self.time,
                samples={p: self.samples.get(p) for p in peers},
                consistent=True,
                settled=True,
                peer_settled={p: True for p in peers},
                peer_availability={p: dict(self.peer_availability[p]) for p in peers if p in self.peer_availability},
                peer_incarnation={p: self.peer_incarnation[p] for p in peers if p in self.peer_incarnation},
            )

        async def read_operation(self, _seq: int, _timeout_s: float):
            return None

        async def wait_queued(self, _seq: int, _timeout_s: float):
            return None

        async def write(self, _writes, _at_ns, _late, _timeout_s):
            return 1

        async def close(self) -> None:
            return None

    schema = [
        {"name": "io.lamp", "type": "integer", "role": "input", "availability": "unknown"},
        {"name": "rpm", "type": "integer", "role": "output"},
    ]

    async def scenario() -> None:
        # 1. Snapshot -> Watch order: WS availability notification is NOT dropped, and non-reporting var stays active.
        sent: list[dict] = []
        src = _GatedAvailabilitySource()
        src.samples["Engine"] = ListSample("e1", 10_000_000, 1, [1, 1200])
        src.peer_availability["Engine"] = {"io.lamp": "inactive", "rpm": "inactive"}
        src.peer_incarnation["Engine"] = "e1"
        v = Variables("run-av", sent.extend)
        v.connect(src)
        v.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
        v.on_synced()
        sent.clear()

        merged = await v.refresh(force=True)
        assert merged is not None
        snap = v.snapshot_payload(instance="inst-1", run_state="paused", snapshot=merged)
        assert snap["peers"]["Engine"]["availability"] == {"io.lamp": "inactive", "rpm": "active"}
        # Watch-owned summary metadata is still "unknown" until Watch delivers the change.
        assert v.peers["Engine"].index["io.lamp"]["availability"] == "unknown"
        assert v.peers["Engine"].index["rpm"]["availability"] == "active"

        v.on_availability("Engine", "e1", ["inactive", "active"])
        v._tell_availability()
        av_msgs = [m for m in sent if m["type"] == "availability"]
        assert av_msgs == [{"type": "availability", "run_id": "run-av", "peers": {"Engine": {"io.lamp": "inactive"}}}]
        assert v.peers["Engine"].index["io.lamp"]["availability"] == "inactive"

        # 2. Watch -> stale in-flight Snapshot order: stale snapshot never rewinds newer Watch state.
        src.entered.clear()
        src.release.clear()
        src.peer_availability["Engine"] = {"io.lamp": "unknown"}
        inflight = asyncio.create_task(v.refresh(force=True))
        await src.entered.wait()

        sent.clear()
        v.on_availability("Engine", "e1", ["active", "active"])
        v._tell_availability()
        assert [m for m in sent if m["type"] == "availability"] == [
            {"type": "availability", "run_id": "run-av", "peers": {"Engine": {"io.lamp": "active"}}},
        ]
        assert v.peers["Engine"].index["io.lamp"]["availability"] == "active"

        src.release.set()
        await inflight
        assert v.peers["Engine"].index["io.lamp"]["availability"] == "active"
        summary_av = {x["name"]: x["availability"] for x in v.summary()["peers"][0]["variables"]}
        assert summary_av == {"io.lamp": "active", "rpm": "active"}

        # 3a. Incarnation change during in-flight Snapshot (with sample): old incarnation availability never leaks.
        src.entered.clear()
        src.release.clear()
        src.samples["Engine"] = ListSample("e1", 10_000_000, 2, [1, 1300])
        src.peer_availability["Engine"] = {"io.lamp": "inactive"}
        src.peer_incarnation["Engine"] = "e1"
        inflight_inc = asyncio.create_task(v.refresh(force=True))
        await src.entered.wait()

        v.on_peers([PeerInfo("Engine", "e2", True, schema, virtual_time=True)], [])
        assert v.peers["Engine"].index["io.lamp"]["availability"] == "unknown"

        from vehicle_sil_gui.variables_state import SnapshotProjectionError
        src.release.set()
        merged_inc = await inflight_inc
        assert v.peers["Engine"].index["io.lamp"]["availability"] == "unknown"
        assert v.peers["Engine"].read is None
        with pytest.raises(SnapshotProjectionError) as exc_inc:
            v.snapshot_payload(instance="inst-1", run_state="paused", snapshot=merged_inc)
        assert (exc_inc.value.http_status, exc_inc.value.code) == (409, "snapshot-inconsistent")

        # 3b. Incarnation change during in-flight Snapshot with sample=None (both with & without peer_incarnation).
        for carry_incarnation in (True, False):
            v.on_peers([PeerInfo("Engine", "e3", True, schema, virtual_time=True)], [])
            src.entered.clear()
            src.release.clear()
            src.samples["Engine"] = None
            src.peer_availability["Engine"] = {"io.lamp": "inactive"}
            src.peer_incarnation = {"Engine": "e3"} if carry_incarnation else {}
            inflight_none = asyncio.create_task(v.refresh(force=True))
            await src.entered.wait()

            v.on_peers([PeerInfo("Engine", "e4", True, schema, virtual_time=True)], [])
            src.release.set()
            merged_none = await inflight_none
            assert v.peers["Engine"].index["io.lamp"]["availability"] == "unknown"
            assert v.peers["Engine"].read is None
            with pytest.raises(SnapshotProjectionError) as exc_none:
                v.snapshot_payload(instance="inst-1", run_state="paused", snapshot=merged_none)
            assert (exc_none.value.http_status, exc_none.value.code) == (409, "snapshot-inconsistent")

        # 4. on_time() advancing epoch invalidates _last, and snapshot projection uses snapshot's own sample
        #    even if a newer on_samples arrived on the peer before projection.
        v.on_peers([PeerInfo("Engine", "e5", True, schema, virtual_time=True)], [])
        src.samples["Engine"] = ListSample("e5", 10_000_000, 1, [1, 1500])
        src.peer_availability["Engine"] = {"io.lamp": "active"}
        src.peer_incarnation = {"Engine": "e5"}
        src.time = TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1)
        merged_10 = await v.refresh(force=True)
        assert merged_10 is not None
        assert v._last == (True, 10_000_000, False, 1)
        v.on_samples({"Engine": ListSample("e5", 20_000_000, 2, [0, 2500])})
        snap_10 = v.snapshot_payload(instance="inst-1", run_state="paused", snapshot=merged_10)
        assert (snap_10["sim_ms"], snap_10["time_epoch"]) == (10, 1)
        assert snap_10["peers"]["Engine"]["sample_ms"] == 10
        assert snap_10["peers"]["Engine"]["values"] == {"io.lamp": 1, "rpm": 1500}

        epoch_before = v._epoch
        v.on_time(TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=2))
        assert v._epoch == epoch_before + 1
        assert v._last is None

    asyncio.run(scenario())


def test_variables_on_time_advances_epoch_after_inconsistent_read() -> None:
    """on_time() must invalidate _last and increment _epoch even when the preceding read had consistent=False."""
    from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, SourceError, TimeInfo
    from vehicle_sil_gui.variables import Variables

    class _Src:
        def __init__(self) -> None:
            self.time = TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1)
            self.consistent = False
            self.fail = False

        def start(self, _sink) -> None:
            return None

        async def read_snapshot(self, peers: list[str], _timeout: float, *, settle: bool = True) -> SnapshotInfo:
            if self.fail:
                raise SourceError("timeout", "DEADLINE_EXCEEDED: transient")
            return SnapshotInfo(
                time=self.time,
                samples={p: ListSample("e1", 10_000_000, 1, [1000]) for p in peers},
                consistent=self.consistent,
                settled=self.consistent,
                peer_settled={p: self.consistent for p in peers},
            )

        async def close(self) -> None:
            return None

    async def scenario() -> None:
        src = _Src()
        v = Variables("run-inconsistent", lambda _m: None)
        v.connect(src)
        v.on_peers([PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True)], [])
        v.on_synced()

        merged = await v.refresh(force=True)
        assert merged is not None and merged.consistent is False
        assert v._last == (False, 10_000_000, False, 1)
        assert v.peers["Engine"].read is not None
        epoch_before = v._epoch

        # Advancing Watch time must clear _last and bump _epoch; API read failure propagates SourceError instead of synthesizing.
        v.on_time(TimeInfo(20_000_000, True, True, False, holding=False, time_epoch=2))
        assert v._last is None
        assert v._epoch == epoch_before + 1

        src.fail = True
        assert await v.refresh(force=True) is None
        with pytest.raises(SourceError) as exc_info:
            await v.read_snapshot_for_api()
        assert exc_info.value.kind == "timeout"

    asyncio.run(scenario())


def test_variables_ended_snapshot_ignores_mismatched_read_availability() -> None:
    """In run_state='ended', earlier active snapshot availability never leaks; final ended snapshot availability is preserved."""
    from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, TimeInfo
    from vehicle_sil_gui.variables import Variables

    class _Src:
        def __init__(self) -> None:
            self.time = TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1)
            self.sample = ListSample("e1", 10_000_000, 1, [0, 1000])
            self.av = {"io.lamp": "inactive", "rpm": "active"}

        def start(self, _sink) -> None:
            return None

        async def read_snapshot(self, peers: list[str], _timeout: float, *, settle: bool = True) -> SnapshotInfo:
            return SnapshotInfo(
                time=self.time,
                samples={p: self.sample for p in peers},
                consistent=self.time.paused and not self.time.ended,
                settled=self.time.paused and not self.time.ended,
                peer_settled={p: self.time.paused and not self.time.ended for p in peers},
                peer_availability={p: dict(self.av) for p in peers},
                peer_incarnation={p: "e1" for p in peers},
                peer_connected={p: True for p in peers},
            )

        async def close(self) -> None:
            return None

    schema = [
        {"name": "io.lamp", "type": "integer", "role": "input", "availability": "active"},
        {"name": "rpm", "type": "integer", "role": "output"},
    ]

    async def scenario() -> None:
        src = _Src()
        v = Variables("run-ended-av", lambda _m: None)
        v.connect(src)
        v.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
        v.on_synced()
        # Active paused read at (10ms, e1) saw io.lamp="inactive" while Watch state is "active".
        merged_10 = await v.read_snapshot_for_api()
        assert merged_10 is not None
        snap_10 = v.snapshot_payload(instance="inst-1", run_state="paused", snapshot=merged_10)
        assert snap_10["peers"]["Engine"]["availability"] == {"io.lamp": "inactive", "rpm": "active"}

        # Run ends at (30ms, e3) without a final read succeeding: explicit snapshot-unavailable (never promotes Watch cache).
        from vehicle_sil_gui.variables_state import SnapshotProjectionError
        v.on_time(TimeInfo(30_000_000, False, False, True, holding=False, time_epoch=3))
        if v._last_read is not None:
            v._last_read.cancel()
        with pytest.raises(SnapshotProjectionError) as exc_unavail:
            v.snapshot_payload(instance="inst-1", run_state="ended")
        assert (exc_unavail.value.http_status, exc_unavail.value.code) == (409, "snapshot-unavailable")
        # Live Watch summary still retains Watch availability ("active").
        assert v.summary()["peers"][0]["variables"][0]["availability"] == "active"

        # When the final ended refresh succeeds at (30ms, e3), its point-in-time availability is frozen and preserved.
        src.time = TimeInfo(30_000_000, False, False, True, holding=False, time_epoch=3)
        src.sample = ListSample("e1", 30_000_000, 2, [0, 1500])
        await v.refresh(force=True)
        ended_match = v.snapshot_payload(instance="inst-1", run_state="ended")
        assert (ended_match["sim_ms"], ended_match["time_epoch"]) == (30, 3)
        assert ended_match["peers"]["Engine"]["availability"] == {"io.lamp": "inactive", "rpm": "active"}

    asyncio.run(scenario())


def test_variables_refresh_reresolves_peers_after_acquiring_reading_lock() -> None:
    """A refresh() waiting on _reading re-resolves peers and incarnations after acquiring the lock."""
    from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, TimeInfo
    from vehicle_sil_gui.variables import Variables

    class _QueuedSource:
        def __init__(self) -> None:
            self.calls: list[list[str]] = []
            self.first_entered = asyncio.Event()
            self.release_first = asyncio.Event()
            self.call_num = 0

        def start(self, _sink) -> None:
            return None

        async def read_snapshot(self, peers: list[str], _timeout: float, *, settle: bool = True) -> SnapshotInfo:
            self.call_num += 1
            self.calls.append(list(peers))
            if self.call_num == 1:
                self.first_entered.set()
                await self.release_first.wait()
                return SnapshotInfo(
                    time=TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1),
                    samples={p: ListSample("e1", 10_000_000, 1, [0, 1000]) for p in peers},
                    consistent=True,
                    settled=True,
                    peer_settled={p: True for p in peers},
                )
            # Legacy-style reply omitting peer_incarnation and sample (sample=None) for re-added incarnation e2.
            return SnapshotInfo(
                time=TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1),
                samples={p: None for p in peers},
                consistent=True,
                settled=True,
                peer_settled={p: True for p in peers},
                peer_availability={"Engine": {"io.lamp": "active", "rpm": "active"}},
                peer_incarnation={},
            )

        async def close(self) -> None:
            return None

    schema = [
        {"name": "io.lamp", "type": "integer", "role": "input", "availability": "unknown"},
        {"name": "rpm", "type": "integer", "role": "output"},
    ]

    async def scenario() -> None:
        src = _QueuedSource()
        v = Variables("run-lock-reresolve", lambda _m: None)
        v.connect(src)
        v.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
        v.on_synced()

        first = asyncio.create_task(v.refresh(force=True))
        await src.first_entered.wait()
        second = asyncio.create_task(v.refresh(force=True))
        # Yield once so `second` captures pre-lock state and parks on `async with self._reading:`.
        await asyncio.sleep(0)

        # Remove and re-add Engine with new incarnation e2 while `second` is waiting for `_reading`.
        v.on_peers([], ["Engine"])
        v.on_peers([PeerInfo("Engine", "e2", True, schema, virtual_time=True)], [])
        src.release_first.set()

        await first
        merged2 = await second
        assert merged2 is not None
        assert merged2.peer_incarnation == {"Engine": "e2"}
        assert v.peers["Engine"].read is not None
        snap = v.snapshot_payload(instance="inst-1", run_state="paused", snapshot=merged2)
        assert snap["peers"]["Engine"]["status"] == "waiting"
        assert snap["peers"]["Engine"]["availability"] == {"io.lamp": "active", "rpm": "active"}

        # If the targeted peer disappears while waiting on `_reading`, refresh returns None with zero extra RPCs.
        src.calls.clear()
        src.call_num = 0
        src.first_entered.clear()
        src.release_first.clear()
        third = asyncio.create_task(v.refresh({"Engine"}, force=True))
        await src.first_entered.wait()
        fourth = asyncio.create_task(v.refresh({"Engine"}, force=True))
        await asyncio.sleep(0)
        v.on_peers([], ["Engine"])
        src.release_first.set()
        await third
        assert await fourth is None
        assert len(src.calls) == 1

    asyncio.run(scenario())


def test_variables_snapshot_none_sample_does_not_leak_future_or_post_hold_samples() -> None:
    """When GetSnapshot returns snap_sample=None, peer.sample fallback forbids holding, future samples, and non-reconnects."""
    from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, TimeInfo
    from vehicle_sil_gui.variables import Variables

    class _GatedNullSampleSource:
        def __init__(self) -> None:
            self.entered = asyncio.Event()
            self.release = asyncio.Event()
            self.time = TimeInfo(0, True, False, False, holding=True, time_epoch=0)

        def start(self, _sink) -> None:
            return None

        async def read_snapshot(self, peers: list[str], _timeout: float, *, settle: bool = True) -> SnapshotInfo:
            self.entered.set()
            await self.release.wait()
            return SnapshotInfo(
                time=self.time,
                samples={p: None for p in peers},
                consistent=True,
                settled=True,
                peer_settled={p: True for p in peers},
                peer_incarnation={p: "e1" for p in peers},
            )

        async def close(self) -> None:
            return None

    schema = [{"name": "rpm", "type": "integer", "role": "output"}]

    async def scenario() -> None:
        # Case A: holding=True, epoch=0 GetSnapshot(sample=None) in flight while step-0 on_samples(0ms) arrives.
        src = _GatedNullSampleSource()
        v = Variables("run-none-sample", lambda _m: None)
        v.connect(src)
        v.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
        v.on_synced()

        inflight_hold = asyncio.create_task(v.refresh(force=True))
        await src.entered.wait()
        v.on_samples({"Engine": ListSample("e1", 0, 1, [999])})
        src.release.set()
        merged_hold = await inflight_hold
        assert merged_hold is not None
        assert v.peers["Engine"].read is None
        snap_hold = v.snapshot_payload(instance="inst-1", run_state="paused", snapshot=merged_hold)
        assert (snap_hold["holding"], snap_hold["time_epoch"]) == (True, 0)
        assert snap_hold["peers"]["Engine"]["status"] == "waiting"
        assert snap_hold["peers"]["Engine"]["sample_ms"] is None
        assert snap_hold["peers"]["Engine"]["values"] == {}

        # Case B: connected peer NOT awaiting live sample at non-holding 10ms with older peer.sample (0ms) still waits.
        src.entered.clear()
        src.release.set()
        src.time = TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1)
        merged_conn = await v.refresh(force=True)
        assert merged_conn is not None
        snap_conn = v.snapshot_payload(instance="inst-1", run_state="paused", snapshot=merged_conn)
        assert snap_conn["peers"]["Engine"]["status"] == "waiting"
        assert snap_conn["peers"]["Engine"]["sample_ms"] is None
        assert snap_conn["peers"]["Engine"]["values"] == {}

        # Case C: same-incarnation reconnect with authoritative GetSnapshot returning sample=None does NOT promote
        # old WS sample to 'observed' in snapshot_payload (returns 'waiting'), while live WS Watch retains last value.
        from vehicle_sil_gui.variables import Watch
        v.on_peers([PeerInfo("Engine", "e1", False, schema, virtual_time=True)], [])
        v.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
        merged_reconn = await v.refresh(force=True)
        assert merged_reconn is not None
        ws_msg = v.values_message(Watch(1, None, 0.05, 0.0, lambda _: None))
        assert ws_msg["peers"]["Engine"]["values"] == {"rpm": 999}
        api_reconn = await v.read_snapshot_for_api()
        assert api_reconn is not None
        snap_reconn = v.snapshot_payload(instance="inst-1", run_state="paused", snapshot=api_reconn)
        assert snap_reconn["peers"]["Engine"]["status"] == "waiting"
        assert snap_reconn["peers"]["Engine"]["sample_ms"] is None
        assert snap_reconn["peers"]["Engine"]["values"] == {}

        # Case D: 10ms/e1 GetSnapshot(sample=None) in flight while on_samples(20ms) arrives and ECU disconnects.
        src.entered.clear()
        src.release.clear()
        inflight_disc = asyncio.create_task(v.refresh(force=True))
        await src.entered.wait()
        v.on_samples({"Engine": ListSample("e1", 20_000_000, 2, [2222])})
        v.on_peers([PeerInfo("Engine", "e1", False, schema, virtual_time=True)], [])
        src.release.set()
        merged_disc = await inflight_disc
        assert merged_disc is not None
        assert v.peers["Engine"].read is None
        snap_disc = v.snapshot_payload(instance="inst-1", run_state="paused", snapshot=merged_disc)
        assert snap_disc["sim_ms"] == 10
        assert snap_disc["peers"]["Engine"]["status"] == "disconnected"
        assert snap_disc["peers"]["Engine"]["sample_ms"] is None
        assert snap_disc["peers"]["Engine"]["values"] == {}

    asyncio.run(scenario())


def test_variables_multichunk_inconsistent_future_sample_not_promoted_by_trivial_settled() -> None:
    """A virtual_time=False peer's future sample is never promoted to observed across normal, partial-failure, or full-failure paths, while non-future samples and initial waiting keep their settled contract."""
    from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, SourceError, TimeInfo
    from vehicle_sil_gui.variables import Variables

    class _SplitChunkSource:
        def __init__(self) -> None:
            self.fail_peers: set[str] = set()
            self.logger_time = TimeInfo(20_000_000, True, True, False, holding=False, time_epoch=2)
            self.logger_sample: ListSample | None = ListSample("l1", 20_000_000, 2, [77])

        def start(self, _sink) -> None:
            return None

        async def read_snapshot(self, peers: list[str], _timeout: float, *, settle: bool = True) -> SnapshotInfo:
            if any(p in self.fail_peers for p in peers):
                raise SourceError("unavailable", f"read failed for {peers}")
            if peers == ["Engine"]:
                return SnapshotInfo(
                    time=TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1),
                    samples={"Engine": ListSample("e1", 10_000_000, 1, [1000])},
                    consistent=True,
                    settled=True,
                    peer_settled={"Engine": True},
                    peer_incarnation={"Engine": "e1"},
                )
            if peers == ["Slow"]:
                return SnapshotInfo(
                    time=TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1),
                    samples={"Slow": ListSample("s1", 0, 1, [50])},
                    consistent=True,
                    settled=True,
                    peer_settled={"Slow": True},
                    peer_incarnation={"Slow": "s1"},
                )
            return SnapshotInfo(
                time=self.logger_time,
                samples={"Logger": self.logger_sample},
                consistent=True,
                settled=True,
                peer_settled={"Logger": True},
                peer_incarnation={"Logger": "l1"},
            )

        async def close(self) -> None:
            return None

    async def scenario() -> None:
        src = _SplitChunkSource()
        v = Variables("run-multichunk", lambda _m: None)
        v.connect(src)
        v.on_peers([
            PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
            PeerInfo(
                "Slow", "s1", True, [{"name": "temp", "type": "integer", "role": "output"}],
                virtual_time=True, step_ns=20_000_000, sample_period_ns=20_000_000,
            ),
            PeerInfo("Logger", "l1", True, [{"name": "cnt", "type": "integer", "role": "output"}], virtual_time=False),
        ], [])
        v.on_synced()
        v._per_call = 1

        # 1. Split snapshot: Engine/Slow at 10ms/e1, Logger (virtual_time=False) at 20ms/e2 -> consistent=False, not-settled.
        merged = await v.read_snapshot_for_api()
        assert merged is not None
        assert merged.consistent is False
        assert merged.time.now_ns == 10_000_000
        snap = v.snapshot_payload(instance="inst-1", run_state="paused", snapshot=merged)
        assert (snap["sim_ms"], snap["time_epoch"]) == (10, 1)
        assert snap["peers"]["Engine"]["status"] == "not-settled"
        assert snap["peers"]["Slow"]["status"] == "not-settled"
        assert snap["peers"]["Logger"]["status"] == "not-settled"

        # 2. Partial chunk failure: only Logger fails, Engine/Slow succeed -> read_snapshot_for_api raises SourceError
        #    (no partial cache synthesis mixing Engine 10ms and cached Logger).
        src.fail_peers = {"Logger"}
        with pytest.raises(SourceError) as exc_partial:
            await v.read_snapshot_for_api()
        assert exc_partial.value.kind == "unavailable"

        # 3. Full failure: all peers fail -> read_snapshot_for_api raises SourceError; paused snapshot_payload rejects None.
        src.fail_peers = {"Engine", "Slow", "Logger"}
        with pytest.raises(SourceError) as exc_full:
            await v.read_snapshot_for_api()
        assert exc_full.value.kind == "unavailable"
        with pytest.raises(ValueError):
            v.snapshot_payload(instance="inst-1", run_state="paused")

        # 4. Consistent read with multi-rate Slow (0ms <= 10ms, settled=True) and non-virtual-time Logger
        #    (past / same / waiting) preserves settled/waiting contract cleanly.
        for label, sample_ns in (("past", 5_000_000), ("same", 10_000_000), ("waiting", None)):
            src_ok = _SplitChunkSource()
            src_ok.logger_time = TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1)
            src_ok.logger_sample = None if sample_ns is None else ListSample("l1", sample_ns, 1, [42])
            v_ok = Variables(f"run-nonvt-{label}", lambda _m: None)
            v_ok.connect(src_ok)
            v_ok.on_peers([
                PeerInfo("Engine", "e1", True, [{"name": "rpm", "type": "integer", "role": "output"}], virtual_time=True),
                PeerInfo(
                    "Slow", "s1", True, [{"name": "temp", "type": "integer", "role": "output"}],
                    virtual_time=True, step_ns=20_000_000, sample_period_ns=20_000_000,
                ),
                PeerInfo("Logger", "l1", True, [{"name": "cnt", "type": "integer", "role": "output"}], virtual_time=False),
            ], [])
            v_ok.on_synced()
            v_ok._per_call = 1
            expected = "waiting" if sample_ns is None else "observed"

            m_ok = await v_ok.read_snapshot_for_api()
            assert m_ok is not None and m_ok.consistent is True
            projected = v_ok.snapshot_payload(instance="inst-1", run_state="paused", snapshot=m_ok)
            assert projected["peers"]["Engine"]["status"] == "observed"
            assert projected["peers"]["Slow"]["status"] == "observed"
            assert projected["peers"]["Slow"]["sample_ms"] == 0
            assert projected["peers"]["Logger"]["status"] == expected

            src_ok.fail_peers = {"Logger"}
            with pytest.raises(SourceError):
                await v_ok.read_snapshot_for_api()

            src_ok.fail_peers = {"Engine", "Slow", "Logger"}
            with pytest.raises(SourceError):
                await v_ok.read_snapshot_for_api()

    asyncio.run(scenario())


def test_variables_on_time_and_watch_time_reject_stale_paused_reads_when_last_is_none() -> None:
    """Advancing/ending on_time() bumps _epoch even with _last=None so in-flight paused reads never mark standing."""
    from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, TimeInfo
    from vehicle_sil_gui.variables import Variables, Watch

    class _GatedSource:
        def __init__(self) -> None:
            self.entered = asyncio.Event()
            self.release = asyncio.Event()
            self.release.set()
            self.time = TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1)
            self.consistent = True
            self.sample_seq = 1

        def start(self, _sink) -> None:
            return None

        async def read_snapshot(self, peers: list[str], _timeout: float, *, settle: bool = True) -> SnapshotInfo:
            self.entered.set()
            await self.release.wait()
            return SnapshotInfo(
                time=self.time,
                samples={p: ListSample("e1", self.time.now_ns, self.sample_seq, [1200]) for p in peers},
                consistent=self.consistent,
                settled=self.consistent,
                peer_settled={p: self.consistent for p in peers},
                peer_incarnation={p: "e1" for p in peers},
            )

        async def close(self) -> None:
            return None

    schema = [{"name": "rpm", "type": "integer", "role": "output"}]

    async def scenario() -> None:
        # Case A: _last is None, in-flight paused(10ms/e1) read while on_time(20ms, running, e2) arrives.
        src = _GatedSource()
        v = Variables("run-watch-mono", lambda _m: None)
        v.connect(src)
        v.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
        v.on_synced()
        v.unsettle()
        assert v._last is None

        src.entered.clear()
        src.release.clear()
        inflight = asyncio.create_task(v.refresh(force=True))
        await src.entered.wait()
        epoch_before = v._epoch
        v.on_time(TimeInfo(20_000_000, False, True, False, holding=False, time_epoch=2))
        assert v._epoch == epoch_before + 1
        src.release.set()
        await inflight

        w = Watch(1, None, 0.05, 0.0, lambda _: None)
        assert v.values_message(w)["paused"] is False
        assert v._last is None
        assert v.peers["Engine"].read is None

        # Case B: _last is None with prev_time=paused(10ms/e1); in-flight paused(10ms/e1) read while Watch jumps
        # directly to paused(20ms/e2) -> bumps _epoch and rejects stale standing read.
        v_jump = Variables("run-watch-jump", lambda _m: None)
        src_jump = _GatedSource()
        v_jump.connect(src_jump)
        v_jump.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
        v_jump.on_time(TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1))
        v_jump.on_synced()
        v_jump.unsettle()
        assert v_jump._last is None

        src_jump.entered.clear()
        src_jump.release.clear()
        inflight_jump = asyncio.create_task(v_jump.refresh(force=True))
        await src_jump.entered.wait()
        v_jump.on_time(TimeInfo(20_000_000, True, True, False, holding=False, time_epoch=2))
        src_jump.release.set()
        await inflight_jump
        assert v_jump.values_message(Watch(3, None, 0.05, 0.0, lambda _: None))["paused"] is False
        assert v_jump._last is None
        assert v_jump.peers["Engine"].read is None

        # Case C: _last is None, in-flight paused(10ms/e1) read while on_time(ended=True) arrives.
        v_end = Variables("run-watch-end", lambda _m: None)
        src_end = _GatedSource()
        v_end.connect(src_end)
        v_end.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
        v_end.on_synced()
        assert v_end._last is None

        src_end.entered.clear()
        src_end.release.clear()
        inflight_end = asyncio.create_task(v_end.refresh(force=True))
        await src_end.entered.wait()
        epoch_end = v_end._epoch
        v_end.on_time(TimeInfo(10_000_000, False, False, True, holding=False, time_epoch=2))
        assert v_end._epoch == epoch_end + 1
        src_end.release.set()
        await inflight_end
        if v_end._last_read is not None:
            v_end._last_read.cancel()
        assert v_end.values_message(Watch(2, None, 0.05, 0.0, lambda _: None))["paused"] is False
        assert v_end.peers["Engine"].read is None

        # Case D: legacy resume at same (10ms, e0) where self.time is still paused=True is accepted cleanly.
        v_leg = Variables("run-watch-legacy", lambda _m: None)
        src_leg = _GatedSource()
        v_leg.connect(src_leg)
        v_leg.on_peers([PeerInfo("Engine", "e1", True, schema, virtual_time=True)], [])
        v_leg.on_synced()
        v_leg.on_time(TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=0))
        src_leg.time = TimeInfo(10_000_000, False, True, False, holding=False, time_epoch=0)
        src_leg.consistent = False
        await v_leg.refresh(force=True)
        assert v_leg._last == (False, 10_000_000, False, 0)

    asyncio.run(scenario())


def test_variables_quarantine_monotonicity_and_partial_watch_end_read() -> None:
    """Covers quarantine monotonicity against stale notifications/Watch jumps, stale paused=False, and partial-watch end reads."""
    from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, TimeInfo
    from vehicle_sil_gui.variables import MAX_SETTLE_ATTEMPTS, Variables, Watch

    class _Src:
        def __init__(self) -> None:
            self.time = TimeInfo(20_500_000, True, True, False, holding=False, time_epoch=2)
            self.consistent = True
            self.samples: dict[str, ListSample | None] = {
                "Engine": ListSample("e1", 20_500_000, 2, [2000]),
                "Stuck": ListSample("s1", 0, 1, [100]),
            }
            self.peer_settled = {"Engine": True, "Stuck": False}
            self.entered = asyncio.Event()
            self.release = asyncio.Event()
            self.release.set()

        def start(self, _sink) -> None:
            return None

        async def read_peers(self, _timeout: float) -> list[PeerInfo]:
            return []

        async def read_snapshot(self, peers: list[str], _timeout: float, *, settle: bool = True) -> SnapshotInfo:
            self.entered.set()
            await self.release.wait()
            return SnapshotInfo(
                time=self.time,
                samples={p: self.samples.get(p) for p in peers},
                consistent=self.consistent,
                settled=self.consistent and all(self.peer_settled.get(p, True) for p in peers),
                peer_settled={p: self.peer_settled.get(p, True) for p in peers},
                peer_incarnation={
                    p: self.samples[p].incarnation
                    for p in peers
                    if self.samples.get(p) is not None
                },
                peer_connected={p: True for p in peers},
            )

        async def close(self) -> None:
            return None

    schema = [{"name": "rpm", "type": "integer", "role": "output"}]

    async def scenario() -> None:
        src = _Src()
        v = Variables("run-mono-quarantine", lambda _m: None)
        v.connect(src)
        v.on_peers([
            PeerInfo("Engine", "e1", True, schema, virtual_time=True),
            PeerInfo("Stuck", "s1", True, schema, virtual_time=True),
        ], [])
        v.on_synced()

        # Quarantine Stuck at sub-ms (20.5ms, e2) via read_snapshot_for_api().
        for _ in range(MAX_SETTLE_ATTEMPTS):
            await v.read_snapshot_for_api()
        assert v._settle_key == (20_500_000, 2)
        assert "Stuck" in v._quarantined_peers

        # 4a. Stale on_launcher_state(10ms, e1) must NOT wipe quarantine.
        v.on_launcher_state(paused=True, paused_at_ms=10, paused_at_ns=10_000_000, holding=False, time_epoch=1)
        assert v._settle_key == (20_500_000, 2) and "Stuck" in v._quarantined_peers

        # 4b. Legacy ms-only on_launcher_state(20ms, paused_at_ns=None) must NOT wipe sub-ms (20.5ms, e2) quarantine.
        v.on_launcher_state(paused=True, paused_at_ms=20, paused_at_ns=None, holding=False, time_epoch=None)
        assert v._settle_key == (20_500_000, 2) and "Stuck" in v._quarantined_peers

        # 4c. Delayed Watch on_time(10ms, e1) (paused=True or paused=False) must NOT wipe (20.5ms, e2) quarantine.
        v.on_time(TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1))
        assert v._settle_key == (20_500_000, 2) and "Stuck" in v._quarantined_peers
        v.on_time(TimeInfo(10_000_000, False, True, False, holding=False, time_epoch=1))
        assert v._settle_key == (20_500_000, 2) and "Stuck" in v._quarantined_peers

        # 4e. Delayed on_launcher_state(paused=False, e1) must NOT unsettle WS standing at (20.5ms, e2).
        src.peer_settled = {"Engine": True, "Stuck": True}
        assert await v.refresh(force=True) is not None
        w = Watch(1, None, 0.05, 0.0, lambda _: None)
        assert v.values_message(w)["paused"] is True
        v.on_launcher_state(paused=False, paused_at_ms=None, paused_at_ns=None, holding=False, time_epoch=1)
        assert v.values_message(w)["paused"] is True
        assert v._last == (True, 20_500_000, False, 2)

        # 4d. With _last=None, stale concurrent (10ms, e1) API reads completing after Watch jumped to (20ms, e2)
        #     must NOT rewind _settle_key or quarantine Stuck for the new stop point.
        v2 = Variables("run-watch-jump-q", lambda _m: None)
        src2 = _Src()
        src2.time = TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1)
        src2.peer_settled = {"Engine": True, "Stuck": False}
        v2.connect(src2)
        v2.on_peers([
            PeerInfo("Engine", "e1", True, schema, virtual_time=True),
            PeerInfo("Stuck", "s1", True, schema, virtual_time=True),
        ], [])
        v2.on_synced()
        v2.unsettle()
        assert v2._last is None

        src2.entered.clear()
        src2.release.clear()
        tasks = [asyncio.create_task(v2.read_snapshot_for_api()) for _ in range(MAX_SETTLE_ATTEMPTS)]
        await src2.entered.wait()
        await asyncio.sleep(0)
        # Watch jumps directly to (20ms, paused=True, e2) while stale (10ms, e1) API reads are in flight.
        v2.on_time(TimeInfo(20_000_000, True, True, False, holding=False, time_epoch=2))
        src2.release.set()
        await asyncio.gather(*tasks)
        assert v2._settle_key is None
        assert "Stuck" not in v2._quarantined_peers

        # 3a. Partial WS watch refresh({"Engine"}) observing ended=True must NOT set _last_read_ended or freeze
        #     partial _final_snapshot; subsequent close() reads all peers including unwatched Dashboard.
        v3 = Variables("run-partial-watch-end", lambda _m: None)
        src3 = _Src()
        src3.time = TimeInfo(30_000_000, False, False, True, holding=False, time_epoch=3)
        src3.consistent = False
        src3.samples = {
            "Engine": ListSample("e1", 30_000_000, 3, [3000]),
            "Dashboard": ListSample("d1", 30_000_000, 3, [300]),
        }
        src3.peer_settled = {"Engine": False, "Dashboard": False}
        v3.connect(src3)
        v3.on_peers([
            PeerInfo("Engine", "e1", True, schema, virtual_time=True),
            PeerInfo("Dashboard", "d1", True, schema, virtual_time=True),
        ], [])
        v3.on_synced()

        await v3.refresh({"Engine"}, force=True)
        assert v3._last_read_ended is False
        assert v3._final_snapshot is None

        v3.on_time(src3.time)
        await v3.close()
        ended_snap = v3.snapshot_payload(instance="inst-1", run_state="ended")
        assert ended_snap["peers"]["Engine"]["values"] == {"rpm": 3000}
        assert ended_snap["peers"]["Dashboard"]["values"] == {"rpm": 300}

    asyncio.run(scenario())


def test_read_chunks_too_large_bisection_uses_single_monotonic_deadline(monkeypatch) -> None:
    """`too-large` bisection retries draw from one monotonic deadline instead of resetting timeout_s each round."""
    from vehicle_sil_gui.source import ListSample, PeerInfo, SnapshotInfo, SourceError, TimeInfo
    from vehicle_sil_gui.variables import Variables

    async def scenario() -> None:
        loop = asyncio.get_running_loop()
        fake_now = [100.0]
        monkeypatch.setattr(loop, "time", lambda: fake_now[0])

        class _BisectSource:
            def __init__(self, advance_s: float) -> None:
                self.advance_s = advance_s
                self.timeouts: list[tuple[list[str], float]] = []

            def start(self, _sink) -> None:
                return None

            async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
                self.timeouts.append((list(peers), timeout_s))
                fake_now[0] += self.advance_s
                if len(peers) > 1:
                    raise SourceError("too-large", "reply too large")
                return SnapshotInfo(
                    time=TimeInfo(10_000_000, True, True, False, holding=False, time_epoch=1),
                    samples={p: ListSample(f"{p}-1", 10_000_000, 1, [1]) for p in peers},
                    consistent=True,
                    settled=True,
                    peer_settled={p: True for p in peers},
                    peer_incarnation={p: f"{p}-1" for p in peers},
                    peer_connected={p: True for p in peers},
                    peer_virtual_time={p: True for p in peers},
                )

            async def read_peers(self, _timeout: float) -> list[PeerInfo]:
                return []

            async def close(self) -> None:
                return None

        schema = [{"name": "rpm", "type": "integer", "role": "output"}]

        # 1. Successful bisection shrinks timeout on retry round to remaining deadline (total 0.9s < 1.0s).
        src = _BisectSource(advance_s=0.3)
        v = Variables("run-bisect-shrink", lambda _m: None)
        v.connect(src)
        v.on_peers([
            PeerInfo("A", "A-1", True, schema, virtual_time=True),
            PeerInfo("B", "B-1", True, schema, virtual_time=True),
        ], [])
        v.on_synced()
        merged = await v.read_snapshot_for_api(timeout_s=1.0)
        assert merged is not None
        assert src.timeouts[0] == (["A", "B"], pytest.approx(1.0))
        assert [t for _, t in src.timeouts[1:]] == [pytest.approx(0.7), pytest.approx(0.7)]

        # 2. Exhausted deadline before bisection retry raises SourceError("timeout") without issuing another RPC.
        src2 = _BisectSource(advance_s=1.2)
        v2 = Variables("run-bisect-expire", lambda _m: None)
        v2.connect(src2)
        v2.on_peers([
            PeerInfo("A", "A-1", True, schema, virtual_time=True),
            PeerInfo("B", "B-1", True, schema, virtual_time=True),
        ], [])
        v2.on_synced()
        with pytest.raises(SourceError) as exc_info:
            await v2.read_snapshot_for_api(timeout_s=1.0)
        assert exc_info.value.kind == "timeout"
        assert len(src2.timeouts) == 1

        # 3. Retry round whose completion crosses the deadline (0.4 + 0.4 + 0.4 = 1.2s > 1.0s) raises timeout.
        src3 = _BisectSource(advance_s=0.4)
        v3 = Variables("run-bisect-post-deadline", lambda _m: None)
        v3.connect(src3)
        v3.on_peers([
            PeerInfo("A", "A-1", True, schema, virtual_time=True),
            PeerInfo("B", "B-1", True, schema, virtual_time=True),
        ], [])
        v3.on_synced()
        with pytest.raises(SourceError) as exc_post:
            await v3.read_snapshot_for_api(timeout_s=1.0)
        assert exc_post.value.kind == "timeout"
        assert len(src3.timeouts) == 3

    asyncio.run(scenario())


def test_write_variables_operation_record_diagnostics_and_eviction(tmp_path: Path) -> None:
    """PR #830 follow-up Finding 2: POST /api/write returns per-ECU operation_record diagnostics
    for partial receipt, full rejection, and all-queued writes, preserves deepcopy immutability,
    and omits operation_record cleanly when the operation was evicted from bounded history."""
    from fake_runtime import FakeLauncher, FakeRuntime, default_check_result
    from vehicle_sil_gui import contracts as C
    from vehicle_sil_gui.config_service import ConfigService
    from vehicle_sil_gui.contracts import RunRequest
    from vehicle_sil_gui.run_manager import RunManager
    from vehicle_sil_gui.source import OperationInfo, PeerInfo, SnapshotInfo, TargetInfo, TimeInfo
    from vehicle_sil_gui.variables import Limits as VariableLimits
    from vehicle_sil_gui.ws_gateway import WsGateway

    class _WriteDiagSource:
        def __init__(self, handler) -> None:
            self._handler = handler
            self._seq = 0
            self.sink = None

        def start(self, sink) -> None:
            self.sink = sink
            sink.on_peers([
                PeerInfo("Engine", "1", True, [{
                    "name": "engine.demand", "type": "real", "role": "input", "writable": True,
                    "unit": "%", "min": 0.0, "max": 100.0, "step": None, "description": "", "enum": None,
                    "availability": None,
                }], connection_id=1),
                PeerInfo("Receiver", "1", True, [{
                    "name": "receiver.flag", "type": "bool", "role": "parameter", "writable": True,
                    "unit": "", "min": None, "max": None, "step": None, "description": "", "enum": None,
                    "availability": None,
                }], connection_id=2),
            ], [])
            sink.on_synced()

        async def write(self, writes, at_ns, late, timeout, *, targets=None):
            self._seq += 1
            return self._seq

        async def wait_queued(self, seq, timeout):
            return self._handler(seq, self.sink)

        async def read_snapshot(self, peers, timeout, *, settle=True):
            return SnapshotInfo(TimeInfo(0, True, False, False, holding=True), {p: None for p in peers}, True)

        async def close(self) -> None:
            return None

    async def main() -> None:
        (tmp_path / "simple.yaml").write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")

        async def fake_check(_argv, _req, descriptions=None, text=None):
            return 0, default_check_result("simple.yaml")

        mode = "partial"

        def on_wait_queued(seq: int, sink):
            if mode == "partial":
                return OperationInfo(seq, False, [
                    TargetInfo("Engine", "queued"),
                    TargetInfo("Receiver", "rejected", reason="queue full", applied_writes=0, failed_write=0),
                ])
            if mode == "full_reject":
                return OperationInfo(seq, True, [
                    TargetInfo("Engine", "rejected", reason="not writable now", applied_writes=0, failed_write=0),
                    TargetInfo("Receiver", "rejected", reason="queue full", applied_writes=0, failed_write=0),
                ])
            if mode == "all_queued":
                return OperationInfo(seq, False, [
                    TargetInfo("Engine", "queued"),
                    TargetInfo("Receiver", "applied", applied_at_ns=0, applied_writes=1),
                ])
            # Eviction case: seq completes and is immediately evicted by a newer completed operation
            # under bounded Limits(operations=1) before write_variables inspects operations.get(seq).
            assert sink is not None
            sink.on_operations([
                OperationInfo(seq, True, [
                    TargetInfo("Engine", "applied", applied_at_ns=0),
                    TargetInfo("Receiver", "applied", applied_at_ns=0),
                ]),
                OperationInfo(seq + 100, True, [
                    TargetInfo("Engine", "applied", applied_at_ns=10_000_000),
                ]),
            ])
            return None

        launcher = FakeLauncher()
        configs = ConfigService(tmp_path, launcher, check_runner=fake_check)
        runtime = FakeRuntime()
        src = _WriteDiagSource(on_wait_queued)
        runs = RunManager(
            instance="inst-wd", launcher=launcher, configs=configs, runtime=runtime,
            source_factory=lambda _a, _t, _r: src,
        )
        ws = WsGateway(runs, auth=False)
        runs.bind_hub(ws.hub, ws.wake_watches)
        try:
            started = await runs.start_run(RunRequest(file="simple.yaml"), {"file": "simple.yaml"})
            run = runs.current
            assert run is not None
            run.variables.connect(src)
            req_body = {
                "instance": "inst-wd",
                "run_id": started["run_id"],
                "writes": {"Engine": {"engine.demand": 50}, "Receiver": {"receiver.flag": True}},
                "targets": {
                    "Engine": {"incarnation": "1", "connection_id": 1},
                    "Receiver": {"incarnation": "1", "connection_id": 2},
                },
            }

            # 1. Partial receipt: Engine=queued, Receiver=rejected(queue full, applied_writes=0, failed_write=0).
            mode = "partial"
            resp1 = await runs.write_variables(req_body)
            C.WriteResponse.model_validate(resp1)
            assert resp1["all_queued"] is False
            rec1 = resp1["operation_record"]
            C.OperationRecord.model_validate(rec1)
            assert rec1 == {
                "seq": 1,
                "state": "queued",
                "done": False,
                "peers": {
                    "Engine": {
                        "state": "queued", "applied_at_ms": None, "late": False,
                        "reason": None, "applied_writes": None, "failed_write": None,
                    },
                    "Receiver": {
                        "state": "rejected", "applied_at_ms": None, "late": False,
                        "reason": "queue full", "applied_writes": 0, "failed_write": 0,
                    },
                },
            }
            # Deepcopy isolation: mutating live state must not mutate the returned response.
            run.variables.operations[1]["peers"]["Engine"]["state"] = "applied"
            assert resp1["operation_record"]["peers"]["Engine"]["state"] == "queued"

            # 2. Full rejection: both peers rejected -> done=True, state="rejected", per-peer reasons.
            mode = "full_reject"
            resp2 = await runs.write_variables(req_body)
            C.WriteResponse.model_validate(resp2)
            assert resp2["all_queued"] is False
            rec2 = resp2["operation_record"]
            assert rec2["seq"] == 2 and rec2["done"] is True and rec2["state"] == "rejected"
            assert rec2["peers"]["Engine"]["reason"] == "not writable now"
            assert rec2["peers"]["Receiver"]["reason"] == "queue full"

            # 3. All queued/applied -> all_queued=True AND operation_record present.
            mode = "all_queued"
            resp3 = await runs.write_variables(req_body)
            C.WriteResponse.model_validate(resp3)
            assert resp3["all_queued"] is True
            rec3 = resp3["operation_record"]
            assert rec3["seq"] == 3 and rec3["done"] is False and rec3["state"] == "queued"
            assert rec3["peers"]["Engine"]["state"] == "queued"
            assert rec3["peers"]["Receiver"]["state"] == "applied"
            assert rec3["peers"]["Receiver"]["applied_writes"] == 1

            # 4. Evicted from bounded history -> all_queued=False, operation_record omitted cleanly.
            run.variables.limits = VariableLimits(operations=1)
            mode = "evicted"
            resp4 = await runs.write_variables(req_body)
            C.WriteResponse.model_validate(resp4)
            assert resp4 == {"run_id": started["run_id"], "operation": 4, "all_queued": False}
            assert "operation_record" not in resp4
        finally:
            await runs.shutdown_runtime()
            await ws.shutdown()
            await runs.cleanup_timelines()
            await configs.cleanup()

    asyncio.run(main())


def test_cancelled_applied_writes_tri_state_and_multipeer_monotonic_merge() -> None:
    """Cancelled targets preserve applied_writes as None, 0, or positive int across merge_operation and multi-ECU completion."""
    from vehicle_sil_gui import contracts as C
    from vehicle_sil_gui.source import OperationInfo, TargetInfo
    from vehicle_sil_gui.variables_ops import merge_operation

    # 1. Single-peer tri-state preservation (None vs 0 vs positive k; failed_write remains None).
    for seq, applied in ((10, None), (11, 0), (12, 2)):
        rec = merge_operation(
            None,
            OperationInfo(
                seq,
                True,
                [TargetInfo("Engine", "cancelled", reason="the simulation ended", applied_writes=applied)],
            ),
            lambda s: s,
        )
        C.OperationRecord.model_validate(rec)
        assert rec["state"] == "cancelled"
        assert rec["done"] is True
        peer = rec["peers"]["Engine"]
        assert peer["state"] == "cancelled"
        assert peer["applied_writes"] is applied if applied is None else peer["applied_writes"] == applied
        assert peer["failed_write"] is None

    # 2. Multi-ECU monotonic merge: Engine settles cancelled (None / 0 / 1) while Brake is still queued;
    #    later update settles Brake as applied -> Engine's cancelled applied_writes must never be overwritten.
    for seq, applied in ((20, None), (21, 0), (22, 1)):
        first = merge_operation(
            None,
            OperationInfo(
                seq,
                False,
                [
                    TargetInfo("Engine", "cancelled", reason="the simulation ended", applied_writes=applied),
                    TargetInfo("Brake", "queued"),
                ],
            ),
            lambda s: s,
        )
        assert first["done"] is False
        assert first["peers"]["Engine"]["applied_writes"] == applied

        # Simulate a later update where Brake completes and Engine even carries a conflicting/stale value:
        # Engine is already FINAL so merge_operation must keep its settled record verbatim.
        second = merge_operation(
            first,
            OperationInfo(
                seq,
                True,
                [
                    TargetInfo("Engine", "cancelled", reason="stale", applied_writes=0 if applied != 0 else 99),
                    TargetInfo("Brake", "applied", applied_at_ns=10 * 1_000_000, applied_writes=1),
                ],
            ),
            lambda s: s,
        )
        C.OperationRecord.model_validate(second)
        assert second["done"] is True
        assert second["state"] == "mixed"
        assert second["peers"]["Engine"]["state"] == "cancelled"
        assert second["peers"]["Engine"]["reason"] == "the simulation ended"
        assert second["peers"]["Engine"]["applied_writes"] == applied
        assert second["peers"]["Engine"]["failed_write"] is None
        assert second["peers"]["Brake"]["state"] == "applied"
        assert second["peers"]["Brake"]["applied_writes"] == 1


def test_api_write_real_integer_and_scientific_notation_parity(tmp_path: Path) -> None:
    """G09 HTTP end-to-end: POST /api/write accepts equivalent integer and scientific literals for unbounded
    `real` inputs and rejects overflow cleanly with 400 invalid-field (never 500 OverflowError)."""
    import sys
    from vehicle_sil_gui.source import OperationInfo, PeerInfo, SnapshotInfo, TargetInfo, TimeInfo

    class _RealBoundSource:
        def __init__(self) -> None:
            self.sink = None
            self.written: list[list[tuple[str, str, object]]] = []
            self._seq = 0
            self._schema = [
                {"name": "free", "type": "real", "role": "input", "unit": "", "min": None, "max": None,
                 "step": None, "description": "", "enum": []},
                {"name": "count", "type": "integer", "role": "input", "unit": "", "min": None, "max": None,
                 "step": None, "description": "", "enum": []},
            ]

        def start(self, sink) -> None:
            self.sink = sink
            sink.on_peers([PeerInfo("Engine", "i1", True, self._schema, connection_id=1)], [])
            sink.on_time(TimeInfo(0, True, False, False, holding=True))
            sink.on_synced()

        async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
            return [PeerInfo("Engine", "i1", True, self._schema, connection_id=1)]

        async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            return SnapshotInfo(TimeInfo(0, True, False, False, holding=True), True, {p: None for p in peers})

        async def read_operation(self, seq: int, timeout_s: float) -> OperationInfo | None:
            return None

        async def wait_queued(self, seq: int, timeout_s: float) -> OperationInfo | None:
            return OperationInfo(seq, False, [TargetInfo("Engine", "queued")])

        async def write(self, writes: list[tuple[str, str, object]], at_ns: int | None, late: str,
                        timeout_s: float, *, targets=None) -> int:
            self._seq += 1
            self.written.append(list(writes))
            op = OperationInfo(self._seq, False, [TargetInfo("Engine", "queued")])
            assert self.sink is not None
            self.sink.on_operations([op])
            return self._seq

        async def close(self) -> None:
            return None

    source = _RealBoundSource()

    async def talk(c: Client) -> None:
        ws = await c.ws()
        await ws.until(is_synced)
        st, started = await c.post("api/run", {"file": "forever.yaml", "start_paused": True})
        assert st == 200, started
        sid = started["run_id"].encode("utf-8")
        inst = started["instance"].encode("utf-8")
        await ws.until(is_variables("ready"))

        def _raw(var: str, literal: bytes) -> bytes:
            return (
                b'{"run_id": "' + sid + b'", "instance": "' + inst
                + b'", "targets": {"Engine": {"incarnation": "i1", "connection_id": 1}}'
                + b', "writes": {"Engine": {"' + var.encode("utf-8") + b'": ' + literal + b'}}}'
            )

        for ok_literal in (
            b"1" + b"0" * 308,
            b"1e308",
            b"-1" + b"0" * 308,
            b"-1e308",
            b"17976931348623158" + b"0" * 292,
            b"1.7976931348623158e308",
        ):
            status, body = await c.post("api/write", raw=_raw("free", ok_literal))
            assert status == 200, (ok_literal[:30], body)

        assert [w[0][2] for w in source.written] == [
            1e308, 1e308, -1e308, -1e308, sys.float_info.max, sys.float_info.max,
        ]

        for bad_var, bad_literal in (
            ("free", b"1" + b"0" * 309),
            ("free", b"-1" + b"0" * 309),
            ("free", b"1.7976931348623159e308"),
            ("free", b"17976931348623159" + b"0" * 292),
            ("free", b"NaN"),
            ("free", b"Infinity"),
            ("count", b"1" + b"0" * 308),
        ):
            status, body = await c.post("api/write", raw=_raw(bad_var, bad_literal))
            assert (status, body["error"]["code"]) == (400, "invalid-field"), (bad_var, bad_literal[:30], body)

        await c.post("api/stop-session", {"run_id": started["run_id"], "instance": started["instance"], "force": False})
        await ws.until(is_ended)

    run_stub_gui(talk, tmp_path, env={"REPLAY_CONTROL": "1"}, source=lambda address, token: source)


def test_manual_write_acceptance_order_multi_actor_and_retained_gui_value(tmp_path: Path, control_env: dict) -> None:
    """Screen A=40 (seq 1), Screen B=50 (seq 2), direct SDK=60 (seq 3) under inverted reply order,
    plus trailing invalid seq 4: actual ECU value is 60, GUI retained recording value is 50."""
    import yaml
    from conftest import until_async
    import fake_control
    from fake_runtime import in_process_gui
    from vehicle_sil_control.grpc_helpers import build_write_request
    from vehicle_sil_gui import control
    from vehicle_sil_gui.variables import Limits as VariableLimits

    root = tmp_path / "root"
    root.mkdir()
    (root / "simple.yaml").write_text(
        "vehicle_sil_simulation: 1\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
        encoding="utf-8",
    )
    grpc_server = fake_control.FakeControl({"Engine": fake_control.variables("Engine")})
    addr = grpc_server.start()
    lib = control.load()

    async def main() -> None:
        async with in_process_gui(
            root,
            variable_limits=VariableLimits(write_timeout_s=5.0),
            source=lambda _addr, _tok: control.GrpcSource(lib, addr, None),
        ) as app:
            sock = await app.client.ws()
            await sock.until(lambda m: m["type"] == "synced")
            status, started = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert status == 200, started
            run_id, inst = started["run_id"], started["instance"]
            target = {"run_id": run_id, "instance": inst}
            run = app.runtime.runs[0]
            run.emit("control_server", address=addr, tls=False, credentials=True)
            await sock.until(lambda m: m["type"] == "variables" and m["variables"]["state"] == "ready")
            eng_t = await app.client.targets(["Engine"])

            # Hold Engine in SENT for Screen A (seq=1) so Screen B (seq=2) finishes its HTTP reply BEFORE Screen A.
            grpc_server.hold_sent.add("Engine")

            # Screen A writes 40 (accepted first -> seq=1), held in wait_queued until seq=2 & seq=3 return.
            task_a = asyncio.create_task(
                app.client.post("api/write", {**target, "writes": {"Engine": {"engine.demand": 40}}, "targets": eng_t})
            )
            assert await until_async(lambda: asyncio.sleep(0, result=1 in grpc_server.operations))
            grpc_server.hold_sent.clear()

            # Screen B writes 50 (accepted second -> seq=2) and gets its HTTP reply BEFORE Screen A!
            st_b, body_b = await app.client.post(
                "api/write", {**target, "writes": {"Engine": {"engine.demand": 50}}, "targets": eng_t}
            )
            assert st_b == 200 and body_b["operation"] == 2, body_b
            assert not task_a.done()

            # Direct SDK gRPC client writes 60 (accepted third -> seq=3) bypassing GUI.
            direct_req = build_write_request(
                [("Engine", "engine.demand", 60.0)],
                lib.pb,
                targets={"Engine": (eng_t["Engine"]["incarnation"], eng_t["Engine"]["connection_id"])},
            )
            with lib.grpc.insecure_channel(addr) as ch:
                sdk_reply = await asyncio.to_thread(lib.rpc.ControlServiceStub(ch).Write, direct_req, timeout=5.0)
            assert sdk_reply.seq == 3

            # Release Screen A's HTTP reply AFTER Screen B and direct SDK have already completed!
            grpc_server.release_sent("Engine")
            st_a, body_a = await task_a
            assert st_a == 200 and body_a["operation"] == 1, body_a

            # Trailing invalid write (seq=4) with stale connection_id must NOT pollute actual or GUI retained value.
            stale_t = {"Engine": {"incarnation": eng_t["Engine"]["incarnation"], "connection_id": 999}}
            st_bad, body_bad = await app.client.post(
                "api/write", {**target, "writes": {"Engine": {"engine.demand": 99}}, "targets": stale_t}
            )
            assert st_bad == 200 and body_bad["operation"] == 4 and body_bad["all_queued"] is False, body_bad
            assert body_bad["operation_record"]["peers"]["Engine"]["state"] == "invalid"

            # Step the simulation: actual value settles to 60 (seq 1->2->3), GUI retained recording settles to 50 (seq 1->2).
            grpc_server.step(0)
            while not all(
                any(m["type"] == "operation" and m["seq"] == s and m["done"] for m in sock.received)
                for s in (1, 2, 3, 4)
            ):
                await sock.until(lambda m: m["type"] == "operation" and m["done"])

            eng_idx = [v["name"] for v in grpc_server.peers["Engine"]].index("engine.demand")
            assert grpc_server.values["Engine"][eng_idx] == 60.0

            _, rec_body = await app.client.get("api/recording")
            rec = rec_body["recording"]
            assert rec["steps"] == 1 and rec["writes"] == 1, rec
            assert yaml.safe_load(rec["yaml"])["steps"] == [{"at_ms": 0, "set": {"Engine.engine.demand": 50.0}}]

            await app.client.post("api/stop-session", {**target, "force": False})
            await run.finish()

    try:
        asyncio.run(main())
    finally:
        grpc_server.stop()


def test_manual_write_target_binding_restart_reconnect_and_targetless_rejection(tmp_path: Path, control_env: dict) -> None:
    """Target-less HTTP requests are rejected (zero fallback); restart and same-process reconnect
    settle stale targets as invalid with zero delivery while valid sibling peers and new targets succeed."""
    import fake_control
    from fake_runtime import in_process_gui
    from vehicle_sil_gui import control
    from vehicle_sil_gui.variables import Limits as VariableLimits

    root = tmp_path / "root"
    root.mkdir()
    (root / "simple.yaml").write_text(
        "vehicle_sil_simulation: 1\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n"
        "  - name: Body\n    command: [echo, ok]\n",
        encoding="utf-8",
    )
    grpc_server = fake_control.FakeControl(
        {"Engine": fake_control.variables("Engine"), "Body": fake_control.variables("Body")}
    )
    addr = grpc_server.start()
    lib = control.load()

    async def main() -> None:
        async with in_process_gui(
            root,
            variable_limits=VariableLimits(write_timeout_s=5.0),
            source=lambda _addr, _tok: control.GrpcSource(lib, addr, None),
        ) as app:
            sock = await app.client.ws()
            await sock.until(lambda m: m["type"] == "synced")
            status, started = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert status == 200, started
            run_id, inst = started["run_id"], started["instance"]
            target = {"run_id": run_id, "instance": inst}
            run = app.runtime.runs[0]
            run.emit("control_server", address=addr, tls=False, credentials=True)
            await sock.until(lambda m: m["type"] == "variables" and m["variables"]["state"] == "ready")

            # 1. Target-less POST /api/write and write-bearing step-and-read rejected with 400 invalid-field (0 RPCs).
            for path, payload in (
                ("api/write", {**target, "writes": {"Engine": {"engine.demand": 10}}}),
                (f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10, "writes": {"Engine": {"engine.demand": 10}}}),
                (f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 10, "targets": {"Engine": {"incarnation": "1", "connection_id": 1}}}),
            ):
                st_bad, err_bad = await app.client.post(path, payload)
                assert (st_bad, err_bad["error"]["code"]) == (400, "invalid-field"), (path, st_bad, err_bad)
            assert grpc_server.write_requests == []

            # Capture live targets before Body restarts.
            before_restart = await app.client.targets(["Engine", "Body"])

            # 2. Restart Body (new incarnation + new connection_id): partial batch {Engine, old_Body}
            #    delivers to Engine only; old_Body settles invalid with applied_writes=0 and 0 delivery to new Body.
            new_inc, new_cid = grpc_server.restart_peer("Body", incarnation="inc-body-2")
            await sock.until(
                lambda m: m["type"] == "variables"
                and any(
                    p["name"] == "Body" and p["incarnation"] == new_inc and p["connection_id"] == new_cid
                    for p in m["variables"]["peers"]
                )
            )
            st_p, body_p = await app.client.post(
                "api/write",
                {
                    **target,
                    "writes": {"Engine": {"engine.demand": 30}, "Body": {"body.demand": 40}},
                    "targets": before_restart,
                },
            )
            assert st_p == 200 and body_p["all_queued"] is False, body_p
            rec_p = body_p["operation_record"]
            assert rec_p["peers"]["Engine"]["state"] == "queued"
            assert rec_p["peers"]["Body"]["state"] == "invalid"
            assert rec_p["peers"]["Body"]["applied_writes"] == 0
            assert not any(d[1] == "Body" and d[2] == new_inc for d in grpc_server.delivered_targets)

            # Writing to restarted Body with its new live target succeeds.
            body_live_t = await app.client.targets(["Body"])
            assert body_live_t["Body"] == {"incarnation": new_inc, "connection_id": new_cid}
            st_ok1, body_ok1 = await app.client.post(
                "api/write",
                {**target, "writes": {"Body": {"body.demand": 45}}, "targets": body_live_t},
            )
            assert st_ok1 == 200 and body_ok1["all_queued"] is True, body_ok1
            assert (body_ok1["operation"], "Body", new_inc, new_cid) in grpc_server.delivered_targets

            # 3. Same-process reconnect of Body (same incarnation, higher connection_id):
            #    old connection_id is rejected with 0 delivery; new connection_id succeeds.
            reconn_cid = grpc_server.replace_peer_connection("Body")
            await sock.until(
                lambda m: m["type"] == "variables"
                and any(
                    p["name"] == "Body" and p["incarnation"] == new_inc and p["connection_id"] == reconn_cid
                    for p in m["variables"]["peers"]
                )
            )
            st_stale_c, body_stale_c = await app.client.post(
                "api/write",
                {**target, "writes": {"Body": {"body.demand": 77}}, "targets": body_live_t},
            )
            assert st_stale_c == 200 and body_stale_c["all_queued"] is False, body_stale_c
            assert body_stale_c["operation_record"]["peers"]["Body"]["state"] == "invalid"
            assert body_stale_c["operation_record"]["peers"]["Body"]["applied_writes"] == 0
            assert not any(d[1] == "Body" and d[3] == reconn_cid for d in grpc_server.delivered_targets)

            body_reconn_t = await app.client.targets(["Body"])
            assert body_reconn_t["Body"] == {"incarnation": new_inc, "connection_id": reconn_cid}
            st_ok2, body_ok2 = await app.client.post(
                "api/write",
                {**target, "writes": {"Body": {"body.demand": 55}}, "targets": body_reconn_t},
            )
            assert st_ok2 == 200 and body_ok2["all_queued"] is True, body_ok2
            assert (body_ok2["operation"], "Body", new_inc, reconn_cid) in grpc_server.delivered_targets

            await app.client.post("api/stop-session", {**target, "force": False})
            await run.finish()

    try:
        asyncio.run(main())
    finally:
        grpc_server.stop()


def test_manual_write_unknown_response_never_resends_and_marks_recording(tmp_path: Path, control_env: dict) -> None:
    """Pre-seq write timeout/unavailable never auto-resends and surfaces unrecorded_unknown on Recording."""
    import fake_control
    from fake_runtime import in_process_gui
    from vehicle_sil_gui import control
    from vehicle_sil_gui.variables import Limits as VariableLimits

    root = tmp_path / "root"
    root.mkdir()
    (root / "simple.yaml").write_text(
        "vehicle_sil_simulation: 1\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
        encoding="utf-8",
    )
    grpc_server = fake_control.FakeControl({"Engine": fake_control.variables("Engine")})
    addr = grpc_server.start()
    lib = control.load()

    async def main() -> None:
        async with in_process_gui(
            root,
            variable_limits=VariableLimits(write_timeout_s=5.0),
            source=lambda _addr, _tok: control.GrpcSource(lib, addr, None),
        ) as app:
            sock = await app.client.ws()
            await sock.until(lambda m: m["type"] == "synced")
            status, started = await app.client.post("api/run", {"file": "simple.yaml", "start_paused": True})
            assert status == 200, started
            run_id, inst = started["run_id"], started["instance"]
            target = {"run_id": run_id, "instance": inst}
            run = app.runtime.runs[0]
            run.emit("control_server", address=addr, tls=False, credentials=True)
            await sock.until(lambda m: m["type"] == "variables" and m["variables"]["state"] == "ready")
            eng_t = await app.client.targets(["Engine"])

            # 1. Pre-seq DEADLINE_EXCEEDED and UNAVAILABLE -> 504 / 502, exact 1 WriteBound RPC per HTTP call (0 Write).
            for grpc_code, expected_http, expected_code in (
                (grpc_server.grpc.StatusCode.DEADLINE_EXCEEDED, 504, "write-timeout"),
                (grpc_server.grpc.StatusCode.UNAVAILABLE, 502, "write-failed"),
            ):
                grpc_server.write_error = (grpc_code, "simulated transport failure")
                before_calls = grpc_server.calls.count("WriteBound")
                st_u, err_u = await app.client.post(
                    "api/write",
                    {**target, "writes": {"Engine": {"engine.demand": 22}}, "targets": eng_t},
                )
                assert (st_u, err_u["error"]["code"], err_u["error"]["detail"]) == (expected_http, expected_code, None)
                assert grpc_server.calls.count("WriteBound") - before_calls == 1
                assert grpc_server.calls.count("Write") == 0
            grpc_server.write_error = None

            # Before any confirmed write applies, Recording explicitly surfaces unrecorded_unknown=2 and explains it.
            _, rec0_body = await app.client.get("api/recording")
            rec0 = rec0_body["recording"]
            assert rec0["yaml"] is None and rec0["steps"] == 0 and rec0["unrecorded_unknown"] == 2, rec0
            assert "unknown response" in (rec0["reason"] or "")

            # After a confirmed write applies, Recording still surfaces unrecorded_unknown=2 and annotates YAML.
            st_ok, body_ok = await app.client.post(
                "api/write",
                {**target, "writes": {"Engine": {"engine.demand": 33}}, "targets": eng_t},
            )
            assert st_ok == 200, body_ok
            grpc_server.step(0)
            await sock.until(lambda m: m["type"] == "operation" and m["seq"] == body_ok["operation"] and m["done"])
            _, rec1_body = await app.client.get("api/recording")
            rec1 = rec1_body["recording"]
            assert rec1["yaml"] is not None and rec1["steps"] == 1 and rec1["unrecorded_unknown"] == 2, rec1
            assert "unknown response" in rec1["yaml"]

            await app.client.post("api/stop-session", {**target, "force": False})
            await run.finish()

    try:
        asyncio.run(main())
    finally:
        grpc_server.stop()


def test_old_server_bound_write_refused_before_send_and_new_server_partial_rejection(
    tmp_path: Path, control_env: dict
) -> None:
    """Old 0.14.0/v1 servers (no bound-write-v1, WriteBound UNIMPLEMENTED, legacy Write name-only)
    refuse POST /api/write BEFORE sending any write RPC (0 Write, 0 WriteBound, unrecorded_unknown=0);
    new servers cache Ping once and apply valid targets while rejecting stale targets cleanly."""
    import fake_control
    from fake_runtime import in_process_gui
    from vehicle_sil_gui import control
    from vehicle_sil_gui.variables import Limits as VariableLimits

    root = tmp_path / "root"
    root.mkdir()
    (root / "dual.yaml").write_text(
        "vehicle_sil_simulation: 1\nparticipants:\n"
        "  - name: Engine\n    command: [echo, ok]\n"
        "  - name: Body\n    command: [echo, ok]\n",
        encoding="utf-8",
    )
    lib = control.load()

    # 1. Old server: Ping features=[], WriteBound UNIMPLEMENTED, legacy Write accepts name-only writes.
    old_srv = fake_control.FakeControl(
        {"Engine": fake_control.variables("Engine"), "Body": fake_control.variables("Body")},
        features=(),
        has_write_bound=False,
        allow_legacy_targetless_write=True,
    )
    old_srv.values["Engine"][1] = 20.0
    old_addr = old_srv.start()

    async def run_old() -> None:
        async with in_process_gui(
            root,
            variable_limits=VariableLimits(write_timeout_s=5.0),
            source=lambda _addr, _tok: control.GrpcSource(lib, old_addr, None),
        ) as app:
            sock = await app.client.ws()
            await sock.until(lambda m: m["type"] == "synced")
            status, started = await app.client.post("api/run", {"file": "dual.yaml", "start_paused": True})
            assert status == 200, started
            target = {"run_id": started["run_id"], "instance": started["instance"]}
            run = app.runtime.runs[0]
            run.emit("control_server", address=old_addr, tls=False, credentials=True)
            await sock.until(lambda m: m["type"] == "variables" and m["variables"]["state"] == "ready")
            eng_t = await app.client.targets(["Engine"])

            st_old, body_old = await app.client.post(
                "api/write",
                {**target, "writes": {"Engine": {"engine.demand": 66.0}}, "targets": eng_t},
            )
            assert st_old == 409 and body_old["error"]["code"] == "launcher-unsupported", (st_old, body_old)
            assert old_srv.calls.count("Ping") == 1
            assert old_srv.calls.count("Write") == 0
            assert old_srv.calls.count("WriteBound") == 0
            assert old_srv.values["Engine"][1] == 20.0

            _, rec_body = await app.client.get("api/recording")
            assert rec_body["recording"].get("unrecorded_unknown") in (None, 0), rec_body

            await app.client.post("api/stop-session", {**target, "force": False})
            await run.finish()

    try:
        asyncio.run(run_old())
    finally:
        old_srv.stop()

    # 2. New server: Ping once -> WriteBound happy control + partial rejection {Engine valid, Body stale}.
    new_srv = fake_control.FakeControl(
        {"Engine": fake_control.variables("Engine"), "Body": fake_control.variables("Body")},
        features=("bound-write-v1",),
        has_write_bound=True,
    )
    new_srv.values["Engine"][1] = 20.0
    new_srv.values["Body"][1] = 10.0
    new_addr = new_srv.start()

    async def run_new() -> None:
        async with in_process_gui(
            root,
            variable_limits=VariableLimits(write_timeout_s=5.0),
            source=lambda _addr, _tok: control.GrpcSource(lib, new_addr, None),
        ) as app:
            sock = await app.client.ws()
            await sock.until(lambda m: m["type"] == "synced")
            status, started = await app.client.post("api/run", {"file": "dual.yaml", "start_paused": True})
            assert status == 200, started
            target = {"run_id": started["run_id"], "instance": started["instance"]}
            run = app.runtime.runs[0]
            run.emit("control_server", address=new_addr, tls=False, credentials=True)
            await sock.until(lambda m: m["type"] == "variables" and m["variables"]["state"] == "ready")
            live_t = await app.client.targets(["Engine", "Body"])

            # Happy control write.
            st_ok, body_ok = await app.client.post(
                "api/write",
                {**target, "writes": {"Engine": {"engine.demand": 66.0}}, "targets": {"Engine": live_t["Engine"]}},
            )
            assert st_ok == 200 and body_ok["all_queued"] is True, (st_ok, body_ok)
            new_srv.step(0)
            await sock.until(lambda m: m["type"] == "operation" and m["seq"] == body_ok["operation"] and m["done"])
            assert new_srv.values["Engine"][1] == 66.0

            # Partial rejection: Engine valid, Body stale.
            st_part, body_part = await app.client.post(
                "api/write",
                {
                    **target,
                    "writes": {"Engine": {"engine.demand": 42.0}, "Body": {"body.demand": 99.0}},
                    "targets": {
                        "Engine": live_t["Engine"],
                        "Body": {"incarnation": "stale", "connection_id": live_t["Body"]["connection_id"] + 99},
                    },
                },
            )
            assert st_part == 200 and body_part["all_queued"] is False, (st_part, body_part)
            assert body_part["operation_record"]["peers"]["Body"]["state"] == "invalid"
            assert body_part["operation_record"]["peers"]["Body"]["applied_writes"] == 0
            new_srv.step(10)
            done_msg = (
                await sock.until(lambda m: m["type"] == "operation" and m["seq"] == body_part["operation"] and m["done"])
            )[-1]
            assert done_msg["peers"]["Engine"]["state"] == "applied"
            assert done_msg["peers"]["Body"]["state"] == "invalid"
            assert new_srv.values["Engine"][1] == 42.0
            assert new_srv.values["Body"][1] == 10.0

            # Verified once on first write: exact 1 Ping, 0 legacy Write, 2 WriteBound.
            assert new_srv.calls.count("Ping") == 1
            assert new_srv.calls.count("Write") == 0
            assert new_srv.calls.count("WriteBound") == 2

            await app.client.post("api/stop-session", {**target, "force": False})
            await run.finish()

    try:
        asyncio.run(run_new())
    finally:
        new_srv.stop()


def test_ending_on_lost_blocks_stray_watch_reconnect_during_final_read_and_close(control_env: dict) -> None:
    """After on_lost() on an ending or closing run, stray Watch reconnect callbacks (on_peers / on_synced)
    arriving while _ensure_final_read() or close() is in flight must not arm _schema_timer or emit a duplicate
    variables(state='ready', connected=False) frame before variables(state='ended'), while legitimate mid-run
    reconnects with a new peer generation remain observable."""
    import fake_control
    from vehicle_sil_gui.source import (
        PeerInfo, SnapshotInfo, StartCatalogInfo, StartCatalogRow, TimeInfo,
    )
    from vehicle_sil_gui.variables import Variables

    def make_peers(*, connected: bool = True, inc: str = "1", conn_base: int = 1) -> list[PeerInfo]:
        return [
            PeerInfo(
                "Engine", inc, connected,
                [{"name": "ecu.connected", "type": "bool", "role": "input", "builtin": True, "availability": "active"},
                 {"name": "engine.demand", "type": "real", "role": "input", "availability": "unknown"}],
                virtual_time=True, connection_id=conn_base, has_agent=True,
            ),
            PeerInfo(
                "Dashboard", inc, connected,
                [{"name": "ecu.connected", "type": "bool", "role": "input", "builtin": True, "availability": "active"},
                 {"name": "dashboard.speed", "type": "integer", "role": "output", "availability": "unknown"}],
                virtual_time=True, connection_id=conn_base + 1, has_agent=True,
            ),
        ]

    class _GatedFinalReadSource:
        def __init__(self) -> None:
            self.entered_snap = asyncio.Event()
            self.release_snap = asyncio.Event()
            self.closed = False

        def start(self, sink) -> None:
            self.sink = sink

        async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
            return make_peers(connected=False)

        async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
            self.entered_snap.set()
            await self.release_snap.wait()
            return SnapshotInfo(
                time=TimeInfo(200_000_000, False, False, True, holding=False, time_epoch=3),
                samples={},
                consistent=False,
                settled=False,
                peer_incarnation={"Engine": "1", "Dashboard": "1"},
                peer_connected={"Engine": False, "Dashboard": False},
                peer_virtual_time={"Engine": True, "Dashboard": True},
            )

        async def read_operation(self, seq: int, timeout_s: float):
            return None

        async def write(self, writes, at_ns, late, timeout_s: float, *, targets=None) -> int:
            raise AssertionError("unexpected write")

        async def wait_operation(self, seq: int, until: str, timeout_s: float):
            return None

        async def close(self) -> None:
            self.closed = True

    def prime_ready(v: Variables) -> None:
        with v.batch():
            v.on_peers(make_peers(connected=True), [])
            v.on_initial_catalog(StartCatalogInfo((StartCatalogRow("Engine", 1, ""), StartCatalogRow("Dashboard", 2, ""))))
            v.on_time(TimeInfo(0, True, False, False, holding=True, time_epoch=0))
            v.on_synced()

    async def scenario() -> None:
        # Case A: on_time(ended=True) starts _ensure_final_read(); on_lost(ending=True) arrives while
        # snapshot is in flight, followed by stray reconnect on_peers(connected=False) + on_synced().
        emitted_a: list[dict] = []
        ending_a = [False]
        src_a = _GatedFinalReadSource()
        va = Variables("run-a", emitted_a.extend, ending=lambda: ending_a[0])
        va.set_final_read_peers_hint(3)
        va.connect(src_a)
        prime_ready(va)
        assert [m["variables"]["state"] for m in emitted_a if m["type"] == "variables"] == ["ready"]

        ending_a[0] = True
        va.on_time(TimeInfo(200_000_000, False, False, True, holding=False, time_epoch=3))
        await asyncio.wait_for(src_a.entered_snap.wait(), timeout=scaled(5.0))
        va.on_lost("the control server ended the connection", False)
        assert va._lost_at_end is True
        # Stray Watch reconnect callbacks must be ignored once ending on_lost has been latched.
        va.on_peers(make_peers(connected=False), [])
        va.on_synced()
        assert va._schema_timer is None

        src_a.release_snap.set()
        assert va._last_read is not None
        await va._last_read
        await va.close()
        vars_a = [m["variables"] for m in emitted_a if m["type"] == "variables"]
        assert [x["state"] for x in vars_a] == ["ready", "ended"], vars_a
        assert all(p["connected"] is False for p in vars_a[-1]["peers"])

        # Case B (inverted order): close() enters _closing=True BEFORE on_lost() arrives, then stray
        # reconnect callbacks arrive while close() awaits _ensure_final_read().
        # When ending_flag=False, keep time.ended=False so on_lost() exercises the non-ending `_closing` branch.
        for ending_flag in (True, False):
            emitted_b: list[dict] = []
            src_b = _GatedFinalReadSource()
            vb = Variables(f"run-b-{ending_flag}", emitted_b.extend, ending=lambda f=ending_flag: f)
            vb.set_final_read_peers_hint(3)
            vb.connect(src_b)
            prime_ready(vb)

            if ending_flag:
                vb.on_time(TimeInfo(200_000_000, False, False, True, holding=False, time_epoch=3))
            else:
                vb.read_last()
                assert vb.time is not None and vb.time.ended is False
                assert vb._ending() is False
            await asyncio.wait_for(src_b.entered_snap.wait(), timeout=scaled(5.0))
            close_task = asyncio.create_task(vb.close())
            await asyncio.sleep(0)
            assert vb._closing is True
            vb.on_lost("the control server ended the connection", False)
            vb.on_peers(make_peers(connected=False), [])
            vb.on_synced()
            assert vb._schema_timer is None

            src_b.release_snap.set()
            await close_task
            vars_b = [m["variables"] for m in emitted_b if m["type"] == "variables"]
            assert [x["state"] for x in vars_b] == ["ready", "ended"], (ending_flag, vars_b)

        # Case E: unary read_peers() discovery inside _ensure_final_read() still merges missing peers
        # even if Watch on_lost() arrives before _ensure_final_read() runs (read_last, close, and 0-peer READY),
        # without emitting a duplicate second `ended` frame.
        from vehicle_sil_gui.source import ListSample

        class _DiscoverySource:
            def __init__(self, all_peers: list[PeerInfo]) -> None:
                self._all_peers = all_peers
                self.read_peers_calls = 0
                self.snapshot_peers: list[list[str]] = []

            def start(self, sink) -> None:
                self.sink = sink

            async def read_peers(self, timeout_s: float) -> list[PeerInfo]:
                self.read_peers_calls += 1
                return list(self._all_peers)

            async def read_snapshot(self, peers: list[str], timeout_s: float, *, settle: bool = True) -> SnapshotInfo:
                self.snapshot_peers.append(list(peers))
                return SnapshotInfo(
                    time=TimeInfo(200_000_000, False, False, True, holding=False, time_epoch=3),
                    samples={
                        p.name: ListSample(p.incarnation, 200_000_000, 5, [True, 777], origin=p.connection_id)
                        for p in self._all_peers
                        if p.name in peers
                    },
                    consistent=False,
                    settled=False,
                    peer_incarnation={p.name: p.incarnation for p in self._all_peers if p.name in peers},
                    peer_connected={p.name: False for p in self._all_peers if p.name in peers},
                    peer_virtual_time={p.name: True for p in self._all_peers if p.name in peers},
                )

            async def read_operation(self, seq: int, timeout_s: float):
                return None

            async def write(self, writes, at_ns, late, timeout_s: float, *, targets=None) -> int:
                raise AssertionError("unexpected write")

            async def wait_operation(self, seq: int, until: str, timeout_s: float):
                return None

            async def close(self) -> None:
                pass

        eng, dash = make_peers(connected=True)
        for path_name in ("read_last", "close", "zero_peer"):
            emitted_e: list[dict] = []
            flushed_e: list[list[str]] = []
            src_e = _DiscoverySource([eng, dash])
            ve = Variables(
                f"run-e-{path_name}",
                emitted_e.extend,
                ending=lambda: True,
                on_before_end=lambda vv, f=flushed_e: f.append(sorted(vv.peers)),
            )
            if path_name != "zero_peer":
                ve.set_final_read_peers_hint(2)
            ve.connect(src_e)
            with ve.batch():
                if path_name != "zero_peer":
                    ve.on_peers([eng], [])
                    ve.on_initial_catalog(StartCatalogInfo((StartCatalogRow("Engine", 1, ""),)))
                else:
                    ve.on_initial_catalog(StartCatalogInfo(()))
                ve.on_time(TimeInfo(0, True, False, False, holding=True, time_epoch=0))
                ve.on_synced()

            if path_name == "close":
                ct = asyncio.create_task(ve.close())
                asyncio.get_running_loop().call_soon(ve.on_lost, "the control server ended the connection", False)
                await ct
            else:
                ve.read_last()
                ve.on_lost("the control server ended the connection", False)
                assert ve._last_read is not None
                await ve._last_read
                await ve.close()

            assert src_e.read_peers_calls == 1, path_name
            assert sorted(ve.peers) == ["Dashboard", "Engine"], path_name
            assert sorted(src_e.snapshot_peers[-1]) == ["Dashboard", "Engine"], path_name
            assert ve.final_snapshot is not None
            assert sorted(ve.final_snapshot.samples) == ["Dashboard", "Engine"], path_name
            assert flushed_e == [["Dashboard", "Engine"]], path_name
            vars_e = [m["variables"] for m in emitted_e if m["type"] == "variables"]
            assert [x["state"] for x in vars_e] == ["ready", "ready", "ended"], (path_name, vars_e)
            assert all(p["connected"] is False for p in vars_e[-1]["peers"]), (path_name, vars_e[-1])

        # Case C: legitimate mid-run disconnect (ending=False) followed by a new peer generation
        # still publishes connecting -> ready (new generation) -> ended.
        emitted_c: list[dict] = []
        ending_c = [False]
        src_c = _GatedFinalReadSource()
        src_c.release_snap.set()
        vc = Variables("run-c", emitted_c.extend, ending=lambda: ending_c[0])
        vc.connect(src_c)
        prime_ready(vc)

        vc.on_lost("UNAVAILABLE: transient", False)
        with vc.batch():
            vc.on_peers(make_peers(connected=True, inc="2", conn_base=3), [])
            vc.on_synced()
        ending_c[0] = True
        vc.on_time(TimeInfo(200_000_000, False, False, True, holding=False, time_epoch=3))
        vc.on_lost("the control server ended the connection", False)
        await vc.close()
        vars_c = [m["variables"] for m in emitted_c if m["type"] == "variables"]
        assert [x["state"] for x in vars_c] == ["ready", "connecting", "ready", "ended"], vars_c
        assert [(p["name"], p["incarnation"], p["connection_id"]) for p in vars_c[2]["peers"]] == [
            ("Engine", "2", 3),
            ("Dashboard", "2", 4),
        ]

    asyncio.run(scenario())

    # Case D: FakeControl._watch() started after stopped=True returns empty immediately instead of
    # emitting a stale initial peer dump.
    srv = fake_control.FakeControl({"Engine": fake_control.variables("Engine")})
    with srv.changed:
        srv.stopped = True

    class _Ctx:
        def is_active(self) -> bool:
            return True

    req = srv.pb.WatchRequest(values=False, events=False, operations=True, time=True, availability=True)
    assert list(srv._watch(req, _Ctx())) == []

