"""Real-launcher contract tests for `POST /api/runs/{run_id}/step-and-read` and C++ `if_time_epoch` CAS.

Runs only when `VEHICLE_SIL_GUI_LAUNCHER` names a `vehicle_sil_launch` built with `control-server`
and the `ecu_main` example ECUs next to it; otherwise skipped with the reason.
"""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
from pathlib import Path

import aiohttp
import pytest
from conftest import BoundTestServer, Client, Gui, is_ended, is_synced, is_variables, run_stub_gui
from real_configs import examples_dir, usable, write

from vehicle_sil_gui.contracts import StepAndReadErrorDetail, StepAndReadResponse
from vehicle_sil_gui.launcher import Launcher
from vehicle_sil_gui.server import GuiServer, Options

LAUNCHER = os.environ.get("VEHICLE_SIL_GUI_LAUNCHER")
EXAMPLES = examples_dir(LAUNCHER)


def _launcher_control_error() -> str | None:
    if not LAUNCHER or not Path(LAUNCHER).is_file():
        return None
    try:
        version = subprocess.run([LAUNCHER, "version", "--json"], capture_output=True, text=True, timeout=30)
    except OSError as exc:
        return f"VEHICLE_SIL_GUI_LAUNCHER={LAUNCHER} cannot run version --json: {exc}"
    if version.returncode != 0:
        return f"VEHICLE_SIL_GUI_LAUNCHER={LAUNCHER} version --json failed (exit {version.returncode})"
    try:
        data = json.loads(version.stdout)
    except ValueError as exc:
        return f"VEHICLE_SIL_GUI_LAUNCHER={LAUNCHER} version --json returned invalid JSON: {exc}"
    features = data.get("features") if isinstance(data, dict) else None
    if not isinstance(features, list):
        return (
            f"VEHICLE_SIL_GUI_LAUNCHER={LAUNCHER} reported invalid features list "
            "(mandatory for GUI; build with -DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON)"
        )
    for required_feature in ("control-server", "initial-control-v1"):
        if required_feature not in features:
            return (
                f"VEHICLE_SIL_GUI_LAUNCHER={LAUNCHER} has no {required_feature!r} feature "
                "(mandatory for GUI; build with -DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON)"
            )
    return None


CONTROL_ERROR = _launcher_control_error()


def _reason() -> str | None:
    if CONTROL_ERROR is not None:
        return None  # do not skip: fail explicitly via _require_control_launcher
    if not LAUNCHER or not Path(LAUNCHER).is_file():
        return "no real launcher: scripts/verify-gui.py --launcher <path>"
    if not usable(EXAMPLES):
        return f"no ecu_main example executables in {EXAMPLES}"
    return None


REASON = _reason()
pytestmark = pytest.mark.skipif(REASON is not None, reason=REASON or "")


@pytest.fixture(scope="module", autouse=True)
def _require_control_launcher() -> None:
    if CONTROL_ERROR is not None:
        pytest.fail(CONTROL_ERROR)


async def _wait_ready_and_paused(c: Client, ws) -> None:
    _, s_init = await c.get("api/session")
    if s_init["session"]["variables"]["state"] != "ready":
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
    if not any(
        m["type"] == "event"
        and m["event"].get("event") == "state"
        and m["event"].get("paused") is True
        and m["event"].get("holding") is True
        and m["event"].get("paused_at_ms") == 0
        for m in ws.received
    ):
        await ws.until(
            lambda m: m["type"] == "event"
            and m["event"].get("event") == "state"
            and m["event"].get("paused") is True
            and m["event"].get("holding") is True
            and m["event"].get("paused_at_ms") == 0
        )


def test_real_launcher_step_and_read_write_recording_snapshot_and_interrupts(tmp_path: Path) -> None:
    """Verifies real C++ step-and-read, staged_operation_seq, recording, snapshot parity, and pause/stop interrupts."""
    configs = tmp_path / "configs"
    write(configs, EXAMPLES)

    async def talk(c: Client) -> None:
        ws = await c.ws()
        await ws.until(is_synced)

        # Start paused at max speed for fast deterministic stepping
        st, started = await c.post("api/run", {"file": "forever.yaml", "start_paused": True, "speed": "max"})
        assert st == 200, started
        run_id, inst = started["run_id"], started["instance"]
        await _wait_ready_and_paused(c, ws)

        eng_t = await c.targets(["Engine"])
        # 1. Stage a Step-0 write (throttle = 50%), then step 500ms with staged_operation_seq
        w_st, w_body = await c.post(
            "api/write",
            {"run_id": run_id, "instance": inst, "writes": {"Engine": {"engine.throttle": 50}}, "targets": eng_t},
        )
        assert w_st == 200, w_body
        staged_seq = w_body["operation"]

        code1, res1 = await c.post(
            f"api/runs/{run_id}/step-and-read",
            {
                "instance": inst,
                "step_ms": 500,
                "staged_operation_seq": staged_seq,
                "read": {
                    "rpm": "Engine.engine.speed",
                    "thr": "Engine.engine.throttle",
                },
            },
        )
        assert code1 == 200, res1
        StepAndReadResponse.model_validate(res1)
        assert res1["status"] == "ok"
        assert res1["all_writes_applied"] is True
        assert set(res1["time"].keys()) == {"from_ms", "to_ms", "delta_ms", "from_ns", "to_ns", "initial_hold"}
        assert res1["time"] == {
            "from_ms": 0,
            "to_ms": 500,
            "delta_ms": 500,
            "from_ns": 0,
            "to_ns": 500_000_000,
            "initial_hold": True,
        }
        assert res1["staged_writes"]["Engine"]["engine.throttle"]["status"] == "applied"
        assert res1["readings"]["rpm"]["status"] == "observed"
        assert res1["readings"]["rpm"]["value"] == 1800
        assert res1["readings"]["thr"]["value"] == 50.0

        # 2. Coordinated write (throttle = 0%) + step 100ms + read + recording + GET /snapshot parity
        code2, res2 = await c.post(
            f"api/runs/{run_id}/step-and-read",
            {
                "instance": inst,
                "step_ms": 100,
                "writes": {"Engine": {"engine.throttle": 0}},
                "targets": eng_t,
                "read": {
                    "rpm": "Engine.engine.speed",
                    "thr": "Engine.engine.throttle",
                },
            },
        )
        assert code2 == 200, res2
        StepAndReadResponse.model_validate(res2)
        assert res2["status"] == "ok"
        assert res2["all_writes_applied"] is True
        assert res2["time"]["initial_hold"] is False
        assert res2["time"]["from_ms"] == 500
        assert res2["time"]["to_ms"] == 600
        assert res2["time_epoch"] > res1["time_epoch"]
        assert res2["writes"]["Engine"]["engine.throttle"]["status"] == "applied"
        assert res2["readings"]["thr"]["value"] == 0.0
        assert res2["readings"]["rpm"]["value"] < 1800

        # GET /snapshot matches step-and-read time_epoch and values
        sn_code, snap = await c.get(f"api/runs/{run_id}/snapshot?instance={inst}")
        assert sn_code == 200, snap
        assert snap["run_state"] == "paused"
        assert snap["sim_ms"] == 600
        assert snap["time_epoch"] == res2["time_epoch"]
        assert snap["peers"]["Engine"]["values"]["engine.speed"] == res2["readings"]["rpm"]["value"]

        # GET /recording captured both writes (staged + step-and-read)
        rec_code, rec = await c.get("api/recording")
        assert rec_code == 200, rec
        assert rec["recording"]["writes"] == 2
        assert "Engine.engine.throttle: 50.0" in rec["recording"]["yaml"]
        assert "Engine.engine.throttle: 0.0" in rec["recording"]["yaml"]

        # 3. Slow step-and-read -> conflict 409 step-in-progress, speed passthrough, and pause interrupt
        sp_st, _ = await c.post("api/time", {"run_id": run_id, "instance": inst, "command": "speed", "value": 0.02})
        assert sp_st == 200
        seen_before = len(ws.received)
        long_task = asyncio.create_task(
            c.post(
                f"api/runs/{run_id}/step-and-read",
                {"instance": inst, "step_ms": 5000, "timeout_ms": 30_000},
            )
        )
        # Wait deterministically until launcher confirms it accepted our 5000ms step command
        await ws.until(
            lambda m: m["type"] == "event"
            and m["event"].get("event") == "command"
            and m["event"].get("command") == "step"
            and m["event"].get("ms") == 5000
            and m["event"].get("accepted") is True
            and m not in ws.received[:seen_before]
        )

        # Conflicting write and time(step) are immediately rejected with 409 step-in-progress
        cw, ew = await c.post(
            "api/write",
            {"run_id": run_id, "instance": inst, "writes": {"Engine": {"engine.throttle": 10}}, "targets": eng_t},
        )
        assert cw == 409 and ew["error"]["code"] == "step-in-progress"
        assert ew["error"]["detail"]["mutated"] is False

        ct, et = await c.post("api/time", {"run_id": run_id, "instance": inst, "command": "step", "ms": 10})
        assert ct == 409 and et["error"]["code"] == "step-in-progress"
        assert et["error"]["detail"]["mutated"] is False

        # speed command passes unconditionally without breaking the in-progress step
        sp2, _ = await c.post("api/time", {"run_id": run_id, "instance": inst, "command": "speed", "value": 0.01})
        assert sp2 == 200
        assert not long_task.done()

        # pause interrupts the long step cleanly and releases slot
        p_st, _ = await c.post("api/time", {"run_id": run_id, "instance": inst, "command": "pause"})
        assert p_st == 200
        lc, le = await long_task
        assert lc == 409 and le["error"]["code"] == "interrupted", (lc, le)
        StepAndReadErrorDetail.model_validate(le["error"]["detail"])
        assert le["error"]["detail"]["mutated"] is True
        assert le["error"]["detail"]["reason"] == "pause-interrupted"

        # Immediately follow up with a short step at max speed -> succeeds
        sp3, _ = await c.post("api/time", {"run_id": run_id, "instance": inst, "command": "speed", "value": "max"})
        assert sp3 == 200
        c_after, b_after = await c.post(
            f"api/runs/{run_id}/step-and-read",
            {"instance": inst, "step_ms": 20, "read": {"rpm": "Engine.engine.speed"}},
        )
        assert c_after == 200 and b_after["status"] == "ok", b_after

        # 4. Stop interruption while slow step is in progress
        sp4, _ = await c.post("api/time", {"run_id": run_id, "instance": inst, "command": "speed", "value": 0.01})
        assert sp4 == 200
        seen_before2 = len(ws.received)
        stop_step = asyncio.create_task(
            c.post(
                f"api/runs/{run_id}/step-and-read",
                {"instance": inst, "step_ms": 5000, "timeout_ms": 30_000},
            )
        )
        await ws.until(
            lambda m: m["type"] == "event"
            and m["event"].get("event") == "command"
            and m["event"].get("command") == "step"
            and m["event"].get("ms") == 5000
            and m["event"].get("accepted") is True
            and m not in ws.received[:seen_before2]
        )
        st_stop, _ = await c.post("api/stop-session", {"run_id": run_id, "instance": inst})
        assert st_stop == 200
        sc, se = await stop_step
        assert sc == 409 and se["error"]["code"] == "interrupted", (sc, se)
        assert se["error"]["detail"]["mutated"] is True
        assert se["error"]["detail"]["reason"] in ("stop-requested", "run-ended")

        await ws.until(is_ended)
        await ws.close()

    run_stub_gui(talk, tmp_path, root=configs, launcher=Path(LAUNCHER))


def test_real_launcher_if_time_epoch_cas_rejection(tmp_path: Path) -> None:
    """Verifies real C++ `if_time_epoch` CAS rejects a stale epoch with `epoch-mismatch` without advancing time."""
    configs = tmp_path / "configs"
    write(configs, EXAMPLES)

    async def scenario() -> None:
        server = GuiServer(
            Options(
                root=configs,
                launcher=Launcher(Path(LAUNCHER)),
                port=0,
                token="real-cas-token",
                stop_timeout_s=2.0,
            )
        )
        test_server = BoundTestServer(server)
        await test_server.start_server()
        assert test_server.port is not None
        http = aiohttp.ClientSession()
        gui = Gui(
            proc=None,
            port=test_server.port,
            token="real-cas-token",
            url=f"http://127.0.0.1:{test_server.port}/#token=real-cas-token",
            stderr=tmp_path / "unused.err",
        )
        c = Client(gui, http)
        try:
            ws = await c.ws()
            await ws.until(is_synced)
            st, started = await c.post("api/run", {"file": "forever.yaml", "start_paused": True, "speed": "max"})
            assert st == 200, started
            run_id, inst = started["run_id"], started["instance"]
            await _wait_ready_and_paused(c, ws)

            # Advance once so C++ time_epoch > 0
            c1, b1 = await c.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 20})
            assert c1 == 200, b1
            real_epoch = b1["time_epoch"]
            assert real_epoch >= 1

            # Simulate a stale cached epoch (0) so StepCoordinator sends real if_time_epoch=0 to C++ launcher
            assert server.runs.current is not None
            assert server.runs.current.session.launcher_state is not None
            server.runs.current.session.launcher_state["time_epoch"] = 0

            c2, e2 = await c.post(f"api/runs/{run_id}/step-and-read", {"instance": inst, "step_ms": 20})
            assert c2 == 409 and e2["error"]["code"] == "interrupted", (c2, e2)
            StepAndReadErrorDetail.model_validate(e2["error"]["detail"])
            assert e2["error"]["detail"]["reason"] == "epoch-mismatch"
            assert e2["error"]["detail"]["mutated"] is False
            assert e2["error"]["detail"]["operation"] is None

            # Confirm virtual time did NOT advance (still 20ms)
            sn_code, snap = await c.get(f"api/runs/{run_id}/snapshot?instance={inst}")
            assert sn_code == 200 and snap["sim_ms"] == 20
            assert snap["time_epoch"] == real_epoch

            await c.post("api/stop-session", {"run_id": run_id, "instance": inst})
            await ws.until(is_ended)
            await ws.close()
        finally:
            await http.close()
            await server.shutdown()
            await test_server.close()

    asyncio.run(scenario())
