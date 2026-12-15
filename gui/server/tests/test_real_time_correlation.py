"""End-to-end real-launcher tests for `POST /api/time` command correlation (R1/R2/R3).

Runs only when `VEHICLE_SIL_GUI_LAUNCHER` names a compiled `vehicle_sil_launch` with the
`ecu_main` example ECUs next to it; otherwise skipped with the reason.
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
from typing import Any

import aiohttp
import pytest
from conftest import BoundTestServer, Client, Gui, is_ended, is_synced
from real_configs import examples_dir, usable, write as write_real_configs

from vehicle_sil_gui.contracts import TimeCommandAck
from vehicle_sil_gui.launcher import Launcher
from vehicle_sil_gui.server import GuiServer, Options

LAUNCHER = os.environ.get("VEHICLE_SIL_GUI_LAUNCHER")
EXAMPLES = examples_dir(LAUNCHER)


def _real_launcher_skip_reason() -> str | None:
    if not LAUNCHER or not Path(LAUNCHER).is_file():
        return "no real launcher: set VEHICLE_SIL_GUI_LAUNCHER=build/linux-gcc-release/tools/launch/vehicle_sil_launch"
    if not usable(EXAMPLES):
        return f"no ecu_main example executables in {EXAMPLES}"
    return None


REAL_SKIP = _real_launcher_skip_reason()


async def _ws_wait(ws, pred) -> dict[str, Any]:
    for m in ws.received:
        if pred(m):
            return m
    got = await ws.until(pred)
    return got[-1]


async def _run_with_real_launcher(tmp_path: Path, talk) -> None:
    assert LAUNCHER is not None and EXAMPLES is not None
    configs = tmp_path / "real-configs"
    write_real_configs(configs, EXAMPLES)
    token = "proto-real-token"
    server = GuiServer(
        Options(
            root=configs,
            launcher=Launcher(Path(LAUNCHER)),
            port=0,
            token=token,
            variables=False,
            stop_timeout_s=5.0,
        )
    )
    test_server = BoundTestServer(server)
    await test_server.start_server()
    assert test_server.port is not None
    http = aiohttp.ClientSession()
    gui = Gui(
        proc=None,
        port=test_server.port,
        token=token,
        url=f"http://127.0.0.1:{test_server.port}/#token={token}",
        stderr=configs / ".unused.err",
    )
    try:
        await talk(Client(gui, http), server)
    finally:
        await http.close()
        await server.shutdown()
        await test_server.close()


@pytest.mark.skipif(REAL_SKIP is not None, reason=REAL_SKIP or "")
def test_real_launcher_probes_1_8_9_cas_future_pause_and_post_stop(tmp_path: Path) -> None:
    """Real C++ `vehicle_sil_launch` (#796): Probes 1, 8, and 9 (`if_time_epoch` 0 vs null, `epoch-mismatch`, `future-pause`, post-stop `not-running`)."""

    async def talk(c: Client, server: GuiServer) -> None:
        ws = await c.ws()
        await ws.until(is_synced)
        st, started = await c.post("api/run", {"file": "forever.yaml", "start_paused": True, "speed": "max"})
        assert st == 200, started
        rid, inst = started["run_id"], started["instance"]
        target = {"run_id": rid, "instance": inst}

        # Wait for real Runner to reach paused state at t=0, time_epoch=0.
        await _ws_wait(
            ws,
            lambda m: m["type"] == "event"
            and m["event"].get("event") == "state"
            and m["event"].get("paused") is True
            and m["event"].get("paused_at_ms") == 0,
        )

        # Probe 9a: `if_time_epoch: null` and `if_time_epoch` on `pause` rejected locally with 400 invalid-field.
        for bad in (
            {"command": "step", "ms": 10, "if_time_epoch": None, "wait": True, **target},
            {"command": "pause", "if_time_epoch": 0, "wait": True, **target},
            {"command": "step", "ms": 10, "wait_timeout_ms": 1000, **target},
        ):
            bad_st, bad_body = await c.post("api/time", bad)
            assert bad_st == 400 and bad_body["error"]["code"] == "invalid-field", (bad, bad_body)

        # Probe 9b: `if_time_epoch: 0` (valid zero!) succeeds on real Runner -> epoch 0 -> 1, at_ms == 20.
        st0, body0 = await c.post(
            "api/time",
            {"command": "step", "ms": 20, "if_time_epoch": 0, "wait": True, **target},
        )
        assert st0 == 200, body0
        TimeCommandAck.model_validate(body0)
        assert body0["decision"]["accepted"] is True
        assert body0["decision"]["at_ms"] == 20
        assert body0["decision"]["time_epoch"] == 1
        await _ws_wait(
            ws,
            lambda m: m["type"] == "event"
            and m["event"].get("event") == "state"
            and m["event"].get("paused") is True
            and m["event"].get("holding") is False
            and m["event"].get("paused_at_ms") == 20
            and m["event"].get("time_epoch") == 1,
        )

        # Probe 9c: Stale `if_time_epoch: 0` -> real Runner refuses with `epoch-mismatch` (epoch stays 1).
        st_em, body_em = await c.post(
            "api/time",
            {"command": "step", "ms": 20, "if_time_epoch": 0, "wait": True, **target},
        )
        assert st_em == 200, body_em
        assert body_em["decision"]["accepted"] is False
        assert body_em["decision"]["reason"] == "epoch-mismatch"
        assert body_em["decision"]["time_epoch"] == 1

        # Probe 1 (real launcher): Two concurrent tabs both sending `id: 1` get distinct wire IDs & both succeed.
        r_a, r_b = await asyncio.gather(
            c.post("api/time", {"command": "speed", "value": 0.01, "id": 1, "wait": True, **target}),
            c.post("api/time", {"command": "speed", "value": 0.02, "id": 1, "wait": True, **target}),
        )
        assert r_a[0] == 200 and r_b[0] == 200
        assert r_a[1]["decision"]["accepted"] is True and r_b[1]["decision"]["accepted"] is True
        assert r_a[1]["decision"]["id"] != r_b[1]["decision"]["id"]

        # Probe 8 (real launcher): Legacy fire-and-forget client with explicit `id: 77` keeps exact `{run_id, command}`
        # and WS echoes `id: 77`.
        leg_st, leg_body = await c.post("api/time", {"command": "speed", "value": 0.005, "id": 77, **target})
        assert leg_st == 200 and leg_body == {"run_id": rid, "command": {"command": "speed", "value": 0.005, "id": 77}}
        await _ws_wait(
            ws,
            lambda m: m["type"] == "event"
            and m["event"].get("event") == "command"
            and m["event"].get("id") == 77
            and m["event"].get("accepted") is True,
        )

        # Probe 9d: Reserve a future pause via slow `run_until(at_ms=5000, if_time_epoch=1)` -> epoch 2,
        # then conditional `step(ms=10, if_time_epoch=2)` -> real Runner (#796) refuses with `future-pause`!
        st_ru, body_ru = await c.post(
            "api/time",
            {"command": "run_until", "at_ms": 5000, "if_time_epoch": 1, "wait": True, **target},
        )
        assert st_ru == 200 and body_ru["decision"]["accepted"] is True and body_ru["decision"]["time_epoch"] == 2
        st_fp, body_fp = await c.post(
            "api/time",
            {"command": "step", "ms": 10, "if_time_epoch": 2, "wait": True, **target},
        )
        assert st_fp == 200, body_fp
        assert body_fp["decision"]["accepted"] is False
        assert body_fp["decision"]["reason"] == "future-pause", body_fp
        assert body_fp["decision"]["time_epoch"] == 2

        # Probe 9e: Post-stop progression -> after `POST /api/stop-session`, `step` with latest epoch 2 is refused with `not-running`.
        stop_st, _ = await c.post("api/stop-session", {**target, "force": False})
        assert stop_st == 200
        st_ps, body_ps = await c.post(
            "api/time",
            {"command": "step", "ms": 10, "if_time_epoch": 2, "wait": True, **target},
        )
        # Depending on whether launcher_state(stopping) already arrived at gui/server, either:
        # - gui/server refuses immediately with 409 not-running, OR
        # - Runner refuses with HTTP 200 decision {accepted: False, reason: "not-running"}.
        if st_ps == 409:
            assert body_ps["error"]["code"] == "not-running"
        else:
            assert st_ps == 200 and body_ps["decision"]["accepted"] is False
            assert body_ps["decision"]["reason"] == "not-running", body_ps

        await _ws_wait(ws, is_ended)
        assert server.runs.time_waiters.pending_count() == 0
        await ws.close()

    asyncio.run(_run_with_real_launcher(tmp_path, talk))


@pytest.mark.skipif(REAL_SKIP is not None, reason=REAL_SKIP or "")
def test_real_launcher_probe7b_waiting_phase_pause_step_stop_non_blocking(tmp_path: Path) -> None:
    """Real C++ `vehicle_sil_launch`: Probe 7b in `waiting` phase (`not-joined.yaml`): `pause` and `step` decided immediately, `stop`/`GET` non-blocking."""

    async def talk(c: Client, server: GuiServer) -> None:
        ws = await c.ws()
        await ws.until(is_synced)
        st, started = await c.post("api/run", {"file": "not-joined.yaml"})
        assert st == 200, started
        rid, inst = started["run_id"], started["instance"]
        target = {"run_id": rid, "instance": inst}

        # Wait until real Runner is in `waiting` (Logger=`sleep 100` never joins).
        await _ws_wait(
            ws,
            lambda m: m["type"] == "event"
            and m["event"].get("event") == "phase"
            and m["event"].get("phase") == "waiting",
        )

        # In real C++ `vehicle_sil_launch`, `SimulationController` is already attached before `Phase::Waiting`:
        # 1. `pause` (`wait: true`) is ACCEPTED immediately (does NOT block waiting for participants to join!).
        p_st, p_body = await c.post("api/time", {"command": "pause", "wait": True, **target})
        assert p_st == 200, p_body
        assert p_body["decision"]["accepted"] is True
        assert p_body["decision"]["time_epoch"] == 1

        # 2. Conditional `step` (`wait: true, if_time_epoch: 1`) is ALSO decided immediately (accepted with at_ms=10, epoch=2),
        #    and a follow-up conditional `step` (`if_time_epoch: 2`) hits `future-pause` immediately!
        s_st, s_body = await c.post("api/time", {"command": "step", "ms": 10, "if_time_epoch": 1, "wait": True, **target})
        assert s_st == 200, s_body
        assert s_body["decision"]["accepted"] is True
        assert s_body["decision"]["at_ms"] == 10 and s_body["decision"]["time_epoch"] == 2

        fp_st, fp_body = await c.post("api/time", {"command": "step", "ms": 10, "if_time_epoch": 2, "wait": True, **target})
        assert fp_st == 200, fp_body
        assert fp_body["decision"]["accepted"] is False
        assert fp_body["decision"]["reason"] == "future-pause"

        # 3. `GET /api/session` and `stop` complete cleanly without blocking.
        g_st, g_body = await c.get("api/session")
        assert g_st == 200 and g_body["session"]["phase"] == "waiting"

        stop_st, _ = await c.post("api/stop-session", {**target, "force": False})
        assert stop_st == 200
        await _ws_wait(ws, is_ended)
        assert server.runs.time_waiters.pending_count() == 0
        await ws.close()

    asyncio.run(_run_with_real_launcher(tmp_path, talk))
