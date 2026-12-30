"""Real GUI server + real vehicle_sil_launch tests for static YAML ECU start/stop lifecycle scenarios.

Verifies:
1. Running a static lifecycle scenario (Engine stop -> wait -> Engine restart) through GuiServer
   completes and passes cleanly.
2. While a static lifecycle scenario is active (including during the stopped gap), external HTTP
   api/peers/start, api/peers/stop, and api/write are rejected (scenario-running) while global
   api/stop-session terminates the run cleanly with zero lingering child processes.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import pytest

from conftest import Client, is_ended, is_synced, run_stub_gui
from real_configs import examples_dir, usable, write as write_real_configs

LAUNCHER = os.environ.get("VEHICLE_SIL_GUI_LAUNCHER")
EXAMPLES = examples_dir(LAUNCHER) if LAUNCHER else None
REASON = (
    None
    if LAUNCHER and Path(LAUNCHER).is_file() and usable(EXAMPLES)
    else "requires VEHICLE_SIL_GUI_LAUNCHER with built ecu_main examples"
)
pytestmark = pytest.mark.skipif(REASON is not None, reason=REASON or "")


def test_real_gui_server_scenario_peer_lifecycle_and_external_rejection(tmp_path: Path) -> None:
    assert LAUNCHER is not None and EXAMPLES is not None
    configs = tmp_path / "configs"
    write_real_configs(configs, EXAMPLES)

    # 1. Owner 8-step stop/restart scenario passes cleanly through GuiServer.
    restart_yaml = (
        "vehicle_sil_scenario: 2\n"
        "name: engine stop and restart\n"
        "steps:\n"
        "  - at_ms: 100\n"
        "    set: { Engine.engine.throttle: 60 }\n"
        "  - at_ms: 1000\n"
        "    expect:\n"
        "      Engine.engine.speed: 2000\n"
        "      Dashboard.dashboard.engine_speed: 2000\n"
        "      Dashboard.dashboard.engine_lost: false\n"
        "  - at_ms: 5000\n"
        "    stop: Engine\n"
        "  - expect: { Dashboard.dashboard.engine_lost: true }\n"
        "    within_ms: 1200\n"
        "  - after_ms: 3000\n"
        "    start: Engine\n"
        "  - expect: { Engine.engine.throttle: 20, Engine.engine.speed: 1200 }\n"
        "    within_ms: 1400\n"
        "  - after_ms: 50\n"
        "    set: { Engine.engine.throttle: 80 }\n"
        "  - after_ms: 700\n"
        "    expect:\n"
        "      Engine.engine.speed: 2400\n"
        "      Dashboard.dashboard.engine_lost: false\n"
        "      Dashboard.dashboard.engine_speed: 2400\n"
    )
    scenarios_dir = configs / "scenarios"
    scenarios_dir.mkdir(exist_ok=True)
    (scenarios_dir / "engine_restart.yaml").write_text(restart_yaml, encoding="utf-8")

    # 2. Paced scenario with a wide stopped gap so GUI HTTP rejections can be verified inside the gap.
    gap_yaml = (
        "vehicle_sil_scenario: 2\n"
        "name: engine stop gap rejection\n"
        "steps:\n"
        "  - at_ms: 400\n"
        "    stop: Engine\n"
        "  - after_ms: 15000\n"
        "    start: Engine\n"
    )
    (scenarios_dir / "engine_gap.yaml").write_text(gap_yaml, encoding="utf-8")

    async def talk(c: Client) -> None:
        ws = await c.ws()
        await ws.until(is_synced)

        # A. Run engine_restart.yaml to completion and verify it passes.
        st, started = await c.post(
            "api/run",
            {"file": "forever.yaml", "scenario": "scenarios/engine_restart.yaml", "speed": "max"},
        )
        assert st == 200, started
        run_id = started["run_id"]
        ended_msgs = await ws.until(lambda m: is_ended(m) and m["session"]["id"] == run_id, timeout=60)
        ended = ended_msgs[-1]
        session = ended["session"]
        assert (session.get("scenario") or {}).get("status") == "passed", ended
        assert session.get("timeline_url"), ended
        tl_st, tl_doc = await c.get(session["timeline_url"])
        assert tl_st == 200 and tl_doc.get("vehicle_sil_timeline") == 4, (tl_st, tl_doc)
        throttle_sampled_gaps = [
            g for s in tl_doc.get("series", [])
            if s.get("variable") == "Engine.engine.throttle" and s.get("source") == "sampled"
            for g in s.get("gaps", [])
            if g.get("kind") == "ecu_stopped"
        ]
        throttle_written_gaps = [
            g for s in tl_doc.get("series", [])
            if s.get("variable") == "Engine.engine.throttle" and s.get("source") == "written"
            for g in s.get("gaps", [])
            if g.get("kind") == "ecu_stopped"
        ]
        assert len(throttle_sampled_gaps) == 1 and len(throttle_written_gaps) == 1, tl_doc.get("series")

        # B. Run engine_gap.yaml at speed 1, verify external peer/write ops rejected during active & stopped gap,
        #    and verify global stop-session succeeds cleanly.
        before_gap = len(ws.received)
        st2, started2 = await c.post(
            "api/run",
            {"file": "forever.yaml", "scenario": "scenarios/engine_gap.yaml", "speed": 1},
        )
        assert st2 == 200, started2
        run_id2, inst2 = started2["run_id"], started2["instance"]

        def _peers_live(_: dict[str, Any] | None = None) -> bool:
            latest_vars = next(
                (
                    m.get("variables")
                    for m in reversed(ws.received[before_gap:])
                    if m.get("type") == "variables" and m.get("run_id") == run_id2
                ),
                None,
            )
            return (
                isinstance(latest_vars, dict)
                and latest_vars.get("state") == "ready"
                and any(
                    isinstance(p, dict) and p.get("name") == "Dashboard" and p.get("connected") is True
                    for p in (latest_vars.get("peers") or ())
                )
            )

        if not _peers_live():
            await ws.until(_peers_live)

        # Wait until Engine has stopped in the gap (Engine disconnected while Dashboard stays connected).
        def _engine_stopped_in_gap(_: dict[str, Any] | None = None) -> bool:
            latest_vars = next(
                (
                    m.get("variables")
                    for m in reversed(ws.received[before_gap:])
                    if m.get("type") == "variables" and m.get("run_id") == run_id2
                ),
                None,
            )
            if not isinstance(latest_vars, dict):
                return False
            peers = {p["name"]: p for p in (latest_vars.get("peers") or ()) if isinstance(p, dict)}
            return (
                peers.get("Dashboard", {}).get("connected") is True
                and peers.get("Engine", {}).get("connected") is False
            )

        if not _engine_stopped_in_gap():
            await ws.until(_engine_stopped_in_gap)

        dash_targets = await c.targets(["Dashboard"])
        dash_t = dash_targets["Dashboard"]

        # External StartPeer, StopPeer, and Write MUST all be rejected while the static lifecycle scenario runs.
        st_start, body_start = await c.post(
            f"api/runs/{run_id2}/peers/start",
            {"instance": inst2, "peer": "Engine"},
        )
        assert (st_start, body_start["error"]["code"]) == (409, "scenario-running"), (st_start, body_start)

        st_stop, body_stop = await c.post(
            f"api/runs/{run_id2}/peers/stop",
            {
                "instance": inst2,
                "target": {
                    "peer": "Dashboard",
                    "connection_id": dash_t["connection_id"],
                    "incarnation": dash_t["incarnation"],
                },
            },
        )
        assert (st_stop, body_stop["error"]["code"]) == (409, "scenario-running"), (st_stop, body_stop)

        st_write, body_write = await c.post(
            "api/write",
            {
                "run_id": run_id2,
                "instance": inst2,
                "writes": {"Engine": {"engine.throttle": 50}},
                "targets": {"Engine": dash_t},
            },
        )
        assert (st_write, body_write["error"]["code"]) == (409, "scenario-running"), (st_write, body_write)

        # Global stop-session MUST still succeed and end the run cleanly.
        st_gs, body_gs = await c.post("api/stop-session", {"run_id": run_id2, "instance": inst2})
        assert st_gs == 200, (st_gs, body_gs)
        await ws.until(lambda m: is_ended(m) and m["session"]["id"] == run_id2, timeout=60)
        await ws.close()

    run_stub_gui(talk, tmp_path, root=configs, launcher=Path(LAUNCHER))
