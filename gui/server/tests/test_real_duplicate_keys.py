"""Real vehicle_sil_launch integration tests for duplicate JSON key rejection (T20 & G11).

Runs only when VEHICLE_SIL_GUI_LAUNCHER names a control-enabled vehicle_sil_launch
(scripts/verify-gui.py --launcher <path>) with ecu_main examples built next to it.
"""

from __future__ import annotations

import json
import os
import select
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import pytest
from conftest import Client, is_ended, is_synced, is_variables, run_stub_gui, scaled
from real_configs import examples_dir, usable, write

LAUNCHER = os.environ.get("VEHICLE_SIL_GUI_LAUNCHER")
EXAMPLES = examples_dir(LAUNCHER)
REASON = (
    "no real launcher: set VEHICLE_SIL_GUI_LAUNCHER to build/<preset>/tools/launch/vehicle_sil_launch"
    if not LAUNCHER or not Path(LAUNCHER).is_file()
    else f"no ecu_main example executables in {EXAMPLES}: build them, or set VEHICLE_SIL_GUI_EXAMPLES"
    if not usable(EXAMPLES)
    else "Linux only"
    if sys.platform != "linux"
    else None
)
pytestmark = pytest.mark.skipif(REASON is not None, reason=REASON or "")

RUN_TIMEOUT_S = scaled(60)


def _is_operation(seq: int, state: str):
    return lambda m: m["type"] == "operation" and m["seq"] == seq and m["state"] == state


class _LineReader:
    """Timeout-bounded line reader over an unbuffered binary pipe."""

    def __init__(self, stream) -> None:
        self._fd = stream.fileno()
        self._buf = bytearray()

    def readline(self, timeout_s: float) -> str:
        deadline = time.monotonic() + timeout_s
        while True:
            nl = self._buf.find(b"\n")
            if nl != -1:
                line = bytes(self._buf[: nl + 1])
                del self._buf[: nl + 1]
                return line.decode("utf-8")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"launcher stdout line timed out after {timeout_s:g} s")
            ready, _, _ = select.select([self._fd], [], [], remaining)
            if not ready:
                raise TimeoutError(f"launcher stdout line timed out after {timeout_s:g} s")
            chunk = os.read(self._fd, 4096)
            if not chunk:
                if self._buf:
                    line = bytes(self._buf)
                    self._buf.clear()
                    return line.decode("utf-8")
                return ""
            self._buf.extend(chunk)


def test_real_launcher_serve_rejects_duplicate_keys_with_zero_side_effects() -> None:
    assert LAUNCHER is not None and EXAMPLES is not None
    with tempfile.TemporaryDirectory(prefix="vsil-dup-serve-") as td:
        configs = Path(td) / "configs"
        write(configs, EXAMPLES)
        cfg = configs / "forever.yaml"
        proc = subprocess.Popen(
            [LAUNCHER, "serve", str(cfg)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
            env={**os.environ, "TMPDIR": td, "TEMP": td, "TMP": td},
        )
        assert proc.stdin is not None and proc.stdout is not None
        reader = _LineReader(proc.stdout)
        events: list[dict] = []

        def send(line: str) -> None:
            proc.stdin.write((line + "\n").encode("utf-8"))
            proc.stdin.flush()

        def read_until(pred) -> dict:
            deadline = time.monotonic() + RUN_TIMEOUT_S
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise AssertionError(f"timeout waiting for event; tail={events[-5:]}")
                line = reader.readline(remaining)
                if not line:
                    break
                ev = json.loads(line)
                events.append(ev)
                if pred(ev):
                    return ev
            raise AssertionError(f"EOF waiting for event; tail={events[-5:]}")

        try:
            read_until(lambda e: e.get("event") == "status" and e.get("launcher_state") == "unprepared")

            # Duplicate key in run.intent (including UTF-16 surrogate pair vs literal UTF-8) -> rejected, 0 runs started.
            for cid, bad_run in (
                (1, '{"command":"run","id":1,"intent":{"start_paused":true,"start_paused":false}}'),
                (101, '{"command":"run","id":101,"intent":{"\\ud83d\\ude00":1,"😀":2}}'),
            ):
                send(bad_run)
                ev_bad_run = read_until(lambda e, cid=cid: e.get("event") == "command" and e.get("id") == cid)
                assert ev_bad_run["accepted"] is False and ev_bad_run["reason"] == "invalid-argument"

            # Valid run starts run #1 (proving rejected runs did not allocate run #1).
            send('{"command":"run","id":2,"intent":{"start_paused":true,"speed":1}}')
            rs = read_until(lambda e: e.get("event") == "run_start" and e.get("id") == 2)
            run_id = rs["run"]
            assert run_id.endswith("-1")
            read_until(
                lambda e: e.get("event") == "state"
                and e.get("phase") == "running"
                and e.get("paused") is True
                and e.get("paused_at_ms") == 0
            )

            # Duplicate ms, command, run, force (both orders, same value, escaped) -> all rejected.
            cases = [
                (10, f'{{"command":"step","run":"{run_id}","ms":10,"ms":50,"id":10}}', "invalid-argument", run_id),
                (11, f'{{"command":"step","run":"{run_id}","ms":50,"ms":10,"id":11}}', "invalid-argument", run_id),
                (12, f'{{"command":"step","run":"{run_id}","m\\u0073":10,"ms":10,"id":12}}', "invalid-argument", run_id),
                (13, f'{{"com\\u006dand":"pause","command":"resume","run":"{run_id}","id":13}}', "invalid-command", run_id),
                (14, f'{{"command":"stop","run":"{run_id}","run":"bogus","force":false,"id":14}}', "invalid-argument", None),
                (15, f'{{"command":"stop","run":"{run_id}","\\u0066orce":true,"force":false,"id":15}}', "invalid-argument", run_id),
                (16, f'{{"command":"stop","run":"{run_id}","force":false,"force":true,"id":16}}', "invalid-argument", run_id),
            ]
            for cid, raw, expected_reason, expected_asked in cases:
                send(raw)
                ev = read_until(lambda e, cid=cid: e.get("event") == "command" and e.get("id") == cid)
                assert ev["accepted"] is False, ev
                assert ev["reason"] == expected_reason, ev
                assert ev.get("asked_run") == expected_asked, ev

            # Status confirms 0 stops, 0 time advances, time_epoch == 0.
            send('{"command":"status","id":20}')
            st = read_until(lambda e: e.get("event") == "status" and e.get("id") == 20)
            rs_state = st["run_state"]
            assert rs_state["paused_at_ms"] == 0
            assert rs_state["time_epoch"] == 0
            assert rs_state["stop"]["requests"] == 0

            # Immediately following valid step executes once (advances to 20 ms, time_epoch == 1).
            send(f'{{"command":"step","run":"{run_id}","ms":20,"id":21}}')
            ev_step = read_until(lambda e: e.get("event") == "command" and e.get("id") == 21)
            assert ev_step["accepted"] is True
            st_step = read_until(
                lambda e: e.get("event") == "state" and e.get("paused") is True and e.get("paused_at_ms") == 20
            )
            assert st_step["time_epoch"] == 1

            # Immediately following valid stop ends the run cleanly.
            send(f'{{"command":"stop","run":"{run_id}","force":false,"id":22}}')
            res = read_until(lambda e: e.get("event") == "result" and e.get("run") == run_id)
            assert res["result"]["result"] == "stopped"
            assert res["result"]["timing"]["sim_ms"] == 20

            proc.stdin.close()
            assert proc.wait(timeout=RUN_TIMEOUT_S) == 0
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=10)


def test_real_gui_server_rejects_duplicate_keys_with_zero_side_effects(tmp_path: Path) -> None:
    assert LAUNCHER is not None and EXAMPLES is not None
    with tempfile.TemporaryDirectory(prefix="vsil-dup-gui-") as td:
        temp = Path(td)
        configs = temp / "configs"
        write(configs, EXAMPLES)
        env = {"TMPDIR": str(temp), "TEMP": str(temp), "TMP": str(temp)}

        async def talk(c: Client) -> None:
            ws = await c.ws()
            await ws.until(is_synced)
            st, started = await c.post("api/run", {"file": "forever.yaml", "start_paused": True})
            assert st == 200, started
            sid, inst = started["run_id"], started["instance"]

            await ws.until(is_variables("ready"))
            if not any(
                m["type"] == "variables"
                and len(m["variables"]["peers"]) == 2
                and all(p["connected"] and p["variables"] for p in m["variables"]["peers"])
                for m in ws.received
            ):
                await ws.until(
                    lambda m: m["type"] == "variables"
                    and len(m["variables"]["peers"]) == 2
                    and all(p["connected"] and p["variables"] for p in m["variables"]["peers"])
                )
            await ws.until_stands(0)

            # Duplicate write, time, and stop requests -> 400 invalid-json, 0 side effects.
            for path, raw in (
                (
                    "api/write",
                    f'{{"run_id":"{sid}","instance":"{inst}","writes":{{"Engine":{{"engine.throttle":10,"engine.throttle":80}}}}}}',
                ),
                (
                    "api/write",
                    f'{{"run_id":"{sid}","instance":"{inst}","writes":{{"Engine":{{"engine.\\u0074hrottle":80,"engine.throttle":10}}}}}}',
                ),
                (
                    "api/time",
                    f'{{"run_id":"{sid}","instance":"{inst}","command":"step","ms":20,"ms":50}}',
                ),
                (
                    "api/stop-session",
                    f'{{"run_id":"{sid}","instance":"{inst}","\\u0066orce":true,"force":false}}',
                ),
            ):
                status, body = await c.post(path, raw=raw.encode("utf-8"))
                assert status == 400 and body["error"]["code"] == "invalid-json", (path, body)

            _, sess = await c.get("api/session")
            assert sess["session"]["state"] == "running"
            assert sess["session"]["launcher_state"]["paused_at_ms"] == 0
            assert sess["session"]["launcher_state"]["stop"]["requests"] == 0
            assert sess["session"]["variables"]["operations"] == []

            # Immediately following valid write, step, and stop each execute once.
            st_w, w_ok = await c.post(
                "api/write",
                {"run_id": sid, "instance": inst, "writes": {"Engine": {"engine.throttle": 45.0}}, "targets": await c.targets(["Engine"])},
            )
            assert st_w == 200 and isinstance(w_ok["operation"], int) and w_ok["operation"] >= 1, w_ok
            await ws.until(_is_operation(w_ok["operation"], "queued"))

            st_t, t_ok = await c.post("api/time", {"run_id": sid, "instance": inst, "command": "step", "ms": 20})
            assert st_t == 200, t_ok
            await ws.until_stands(20)

            _, sess_after = await c.get("api/session")
            assert sess_after["session"]["launcher_state"]["paused_at_ms"] == 20
            assert len(sess_after["session"]["variables"]["operations"]) == 1

            st_s, s_ok = await c.post("api/stop-session", {"run_id": sid, "instance": inst, "force": False})
            assert st_s == 200, s_ok
            got = await ws.until(is_ended)
            assert got[-1]["session"]["state"] == "ended"
            assert got[-1]["session"]["launcher_state"]["stop"]["requests"] == 1

        run_stub_gui(talk, tmp_path, root=configs, launcher=Path(LAUNCHER).resolve(), env=env)
