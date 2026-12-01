"""Real vehicle_sil_launch end-to-end live CAN trace tests (including unmodified standard SIL Kit participant)."""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from conftest import Client, gui_server, is_ended, run_async, scaled
from real_configs import examples_dir, executables, usable

LAUNCHER = os.environ.get("VEHICLE_SIL_GUI_LAUNCHER")
EXAMPLES = examples_dir(LAUNCHER)
STD_PEER = (
    Path(LAUNCHER).resolve().parents[2]
    / "examples"
    / "standard_silkit_participant"
    / ("standard_silkit_participant" + (".exe" if os.name == "nt" else ""))
    if LAUNCHER
    else None
)
REASON = (
    "no real launcher: set VEHICLE_SIL_GUI_LAUNCHER to build/<preset>/tools/launch/vehicle_sil_launch"
    if not LAUNCHER or not Path(LAUNCHER).is_file()
    else f"no ecu_main example executables in {EXAMPLES}"
    if not usable(EXAMPLES)
    else f"no standard_silkit_participant executable at {STD_PEER}"
    if STD_PEER is None or not STD_PEER.is_file()
    else None
)
pytestmark = pytest.mark.skipif(REASON is not None, reason=REASON or "")

RUN_TIMEOUT_S = scaled(60)


def test_real_live_can_stream_observes_unmodified_standard_silkit_participant(tmp_path: Path) -> None:
    """GUI server streams real virtual-time CAN frames from Engine and an unmodified standard SIL Kit participant."""
    assert LAUNCHER is not None and EXAMPLES is not None and STD_PEER is not None
    engine, _ = executables(EXAMPLES)
    configs = tmp_path / "configs"
    configs.mkdir()
    (configs / "standard_peer_can.yaml").write_text(
        "vehicle_sil_simulation: 2\n"
        "time_step_ms: 5\n"
        "networks:\n"
        "  - name: J1939_CAN\n"
        "    kind: can\n"
        "participants:\n"
        "  - name: Engine\n"
        f"    command: ['{engine.as_posix()}']\n"
        "    step_ms: 10\n"
        "  - name: StandardPeer\n"
        "    describe: false\n"
        f"    command: ['{STD_PEER.as_posix()}', '--name', '{{name}}', '--registry-uri', '{{registry_uri}}',"
        " '--network', 'J1939_CAN', '--step-ms', '25', '--tx-id', '0x200', '--tx-period-ms', '25']\n",
        encoding="utf-8",
    )

    async def talk(c: Client) -> None:
        ws = await c.ws()
        await ws.send({"type": "watch_can", "after_seq": 0, "period_ms": 50})
        st, body = await c.post(
            "api/run",
            {"file": "standard_peer_can.yaml", "stop_at_ms": 250, "speed": "max", "record_can": True},
        )
        assert st == 200, body
        run_id = body["run_id"]

        seen_frames: list[list] = []
        seen_networks: list[str] = []
        seen_recording = False
        seen_ended = False
        expected_total: int | None = None
        session_ended = False

        def handle_msg(msg: dict) -> bool:
            nonlocal seen_networks, seen_recording, seen_ended, expected_total, session_ended
            mtype = msg.get("type")
            if mtype == "can_status" and msg.get("run_id") == run_id:
                state = msg["can"]["state"]
                if state == "recording":
                    seen_recording = True
                elif state == "ended":
                    seen_ended = True
                    expected_total = msg["can"]["total_frames"]
            elif mtype == "can_frames" and msg.get("run_id") == run_id:
                seen_networks = msg["networks"]
                seen_frames.extend(msg["frames"])
                assert msg["client_dropped"] == 0
                assert msg["dropped"]["total"] == 0
            elif is_ended(msg):
                session_ended = True
                if expected_total is None and isinstance(msg.get("session"), dict):
                    can_info = msg["session"].get("can")
                    if isinstance(can_info, dict) and isinstance(can_info.get("total_frames"), int):
                        expected_total = can_info["total_frames"]
            return (
                session_ended
                and seen_ended
                and expected_total is not None
                and len(seen_frames) >= expected_total
                and any(f[3] == 0x200 for f in seen_frames)
            )

        await ws.until(handle_msg, timeout=RUN_TIMEOUT_S)
        await ws.send({"type": "unwatch_can"})
        await ws.close()

        assert seen_recording is True
        assert seen_ended is True
        assert seen_networks == ["J1939_CAN"]
        # Monotonic server frame_seq starting at 1, non-negative virtual timestamps.
        seqs = [f[0] for f in seen_frames]
        assert seqs == list(range(1, len(seen_frames) + 1))
        assert all(isinstance(f[1], (int, float)) and f[1] >= 0.0 for f in seen_frames)

        # StandardPeer sends 11-bit standard CAN ID 0x200 every 25 ms across [0, 250].
        std_frames = [f for f in seen_frames if f[3] == 0x200 and (f[4] & 1) == 0]
        assert len(std_frames) >= 10, f"expected >= 10 StandardPeer 0x200 frames, got {len(std_frames)}"
        # Engine sends 29-bit extended J1939 frames (e.g., AddressClaimed 0x18EEFF00 / 0x18FF1000).
        ext_frames = [f for f in seen_frames if (f[4] & 1) != 0]
        assert len(ext_frames) >= 2, f"expected >= 2 Engine 29-bit frames, got {len(ext_frames)}"

        _, sess = await c.get("api/session")
        can_summary = sess["session"]["can"]
        assert can_summary["state"] == "ended"
        assert can_summary["total_frames"] == len(seen_frames)
        assert can_summary["dropped"]["total"] == 0

    with gui_server(tmp_path, root=configs, launcher=Path(LAUNCHER)) as gui:
        run_async(talk, gui)
