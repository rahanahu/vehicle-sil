"""Real vehicle_sil_launch end-to-end live CAN trace tests (including unmodified standard SIL Kit participant)."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest
from conftest import REPOSITORY, Client, in_process_stub_gui, is_ended, run_stub_gui, scaled
from real_configs import dual_bus_peer_executable, examples_dir, executables, usable, write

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
        "vehicle_sil_simulation: 3\n"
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

    run_stub_gui(talk, tmp_path, root=configs, launcher=Path(LAUNCHER))


def test_real_dual_bus_standard_silkit_peer_same_id(tmp_path: Path) -> None:
    """Acceptance 1: unmodified standard SIL Kit peer with same CAN ID differs cleanly across two virtual buses."""
    assert LAUNCHER is not None and EXAMPLES is not None
    if dual_bus_peer_executable(EXAMPLES) is None:
        pytest.skip("no standard_silkit_dual_bus_peer executable built next to launcher")
    configs = tmp_path / "configs"
    write(configs, EXAMPLES)

    async def talk(c: Client) -> None:
        ws = await c.ws()
        await ws.send({"type": "watch_can", "after_seq": 0, "period_ms": 50})
        st, body = await c.post(
            "api/run",
            {"file": "dual_bus_can.yaml", "stop_at_ms": 800, "speed": "max", "record_can": True},
        )
        assert st == 200, body
        run_id = body["run_id"]

        seen_frames: list[list] = []
        seen_networks: list[str] = []
        seen_ended = False
        expected_total: int | None = None
        session_ended = False

        def handle_msg(msg: dict) -> bool:
            nonlocal seen_networks, seen_ended, expected_total, session_ended
            mtype = msg.get("type")
            if mtype == "can_status" and msg.get("run_id") == run_id:
                if msg["can"]["state"] == "ended":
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
            )

        await ws.until(handle_msg, timeout=RUN_TIMEOUT_S)
        await ws.send({"type": "unwatch_can"})
        await ws.close()

        assert seen_networks == ["CAN_A", "CAN_B"]
        net_a = seen_networks.index("CAN_A")
        net_b = seen_networks.index("CAN_B")

        can_a_200 = [f for f in seen_frames if f[2] == net_a and f[3] == 0x200 and (f[4] & 1) == 0]
        can_b_200 = [f for f in seen_frames if f[2] == net_b and f[3] == 0x200 and (f[4] & 1) == 0]
        can_b_201 = [f for f in seen_frames if f[2] == net_b and f[3] == 0x201 and (f[4] & 1) == 0]

        # CAN_A 0x200: steady 50 ms period and constant 10 20 30 40 payload through 800 ms.
        assert len(can_a_200) >= 15
        assert all(f[6].upper() == "10203040" for f in can_a_200)
        assert all(b[1] - a[1] == pytest.approx(50.0) for a, b in zip(can_a_200, can_a_200[1:]))

        # CAN_B 0x200: 50 ms constant before 150 ms, then 20 ms with byte 2 incrementing and bytes 0,1,3 fixed.
        pre_change = [f for f in can_b_200 if f[1] < 150.0]
        post_change = [f for f in can_b_200 if f[1] >= 150.0]
        assert len(pre_change) == 3
        assert all(f[6].upper() == "10203040" for f in pre_change)
        assert len(post_change) >= 30
        assert all(b[1] - a[1] == pytest.approx(20.0) for a, b in zip(post_change, post_change[1:]))
        for prev, curr in zip(post_change, post_change[1:]):
            p_bytes = [prev[6][i : i + 2].upper() for i in range(0, 8, 2)]
            c_bytes = [curr[6][i : i + 2].upper() for i in range(0, 8, 2)]
            assert c_bytes[0] == p_bytes[0] == "10"
            assert c_bytes[1] == p_bytes[1] == "20"
            assert c_bytes[3] == p_bytes[3] == "40"
            assert c_bytes[2] != p_bytes[2]

        # CAN_B 0x201: stops after 100 ms (3 frames at 0, 50, 100 ms).
        assert len(can_b_201) == 3
        assert all(f[1] <= 100.0 for f in can_b_201)

    run_stub_gui(talk, tmp_path, root=configs, launcher=Path(LAUNCHER))


def test_real_failing_scenario_timeline_can_and_cli_extraction(tmp_path: Path) -> None:
    """Acceptance 2: failing scenario records CAN around failure at 50 ms and extracts cleanly via CLI."""
    assert LAUNCHER is not None and EXAMPLES is not None
    configs = tmp_path / "configs"
    write(configs, EXAMPLES)
    saved_timeline = tmp_path / "fail.timeline.json"

    async def talk(c: Client) -> None:
        ws = await c.ws()
        st, body = await c.post(
            "api/run",
            {
                "file": "simulation.yaml",
                "scenario": "scenarios/fails.yaml",
                "speed": "max",
                "record_can": True,
                "record_after_fail_ms": 50,
            },
        )
        assert st == 200, body
        run_id = body["run_id"]

        ended_events = await ws.until(
            lambda m: is_ended(m) and m["session"].get("id") == run_id and bool(m["session"].get("timeline_url")),
            timeout=RUN_TIMEOUT_S,
        )
        await ws.close()

        st_tl, timeline_doc = await c.get(f"api/timeline/{run_id}")
        assert st_tl == 200, timeline_doc
        saved_timeline.write_text(json.dumps(timeline_doc), encoding="utf-8")

        from vehicle_sil_gui.timelines import can_log_path_for

        ended_session = next(m["session"] for m in reversed(ended_events) if is_ended(m))
        server_tl_path = Path(ended_session["result"]["timeline"])
        server_canlog = can_log_path_for(server_tl_path)
        assert server_canlog.is_file(), f"expected server .canlog sidecar at {server_canlog}"
        can_log_path_for(saved_timeline).write_bytes(server_canlog.read_bytes())

        failed_steps = [s for s in timeline_doc["steps"] if s.get("status") == "failed"]
        assert len(failed_steps) == 1
        assert failed_steps[0]["at_ms"] == 50

        frames = timeline_doc.get("can_frames")
        assert isinstance(frames, list) and len(frames) >= 3
        assert timeline_doc.get("limits", {}).get("can_dropped") == []
        j1939_times = [f["at_ms"] for f in frames if f.get("network") == "J1939_CAN"]
        assert any(t < 50 for t in j1939_times), f"expected pre-failure frames, got {j1939_times}"
        assert any(t >= 50 for t in j1939_times), f"expected at/post-failure frames, got {j1939_times}"

    run_stub_gui(talk, tmp_path, root=configs, launcher=Path(LAUNCHER))

    env = dict(os.environ)
    py_dir = str(REPOSITORY / "python")
    env["PYTHONPATH"] = f"{py_dir}{os.pathsep}{env['PYTHONPATH']}" if env.get("PYTHONPATH") else py_dir
    proc = subprocess.run(
        [
            sys.executable,
            "-S",
            "-m",
            "vehicle_sil_control",
            "timeline",
            "can",
            str(saved_timeline),
            "--network",
            "J1939_CAN",
            "--pgn",
            "0xFF10",
            "--from-ms",
            "0",
            "--to-ms",
            "100",
            "--json",
        ],
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    assert proc.returncode == 0, f"stderr={proc.stderr}\nstdout={proc.stdout}"
    extracted = json.loads(proc.stdout)
    assert extracted["total"] >= 2
    assert len(extracted["items"]) >= 2
    for fr in extracted["items"]:
        assert fr["network"] == "J1939_CAN"
        assert 0.0 <= fr["at_ms"] <= 100.0
        assert fr["j1939"]["pgn"] == 0xFF10

    # Removing the declared sibling .canlog sidecar must fail loudly with missing-sidecar error.
    from vehicle_sil_gui.timelines import can_log_path_for

    can_log_path_for(saved_timeline).unlink()
    proc_missing = subprocess.run(
        [sys.executable, "-S", "-m", "vehicle_sil_control", "timeline", "can", str(saved_timeline), "--json"],
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    assert proc_missing.returncode != 0
    assert "missing sibling CAN log sidecar" in (proc_missing.stderr + proc_missing.stdout)


def test_real_live_grpc_can_queries_and_post_run_canlog_transition(tmp_path: Path) -> None:
    """End-to-end GUI server CAN REST API: live GrpcSource -> C++ CanRingLog, then seamless .canlog after run end."""
    from vehicle_sil_gui import contracts as C

    assert LAUNCHER is not None and EXAMPLES is not None
    configs = tmp_path / "configs"
    write(configs, EXAMPLES)

    async def talk(c: Client) -> None:
        ws = await c.ws()
        st, body = await c.post(
            "api/run",
            {
                "file": "simulation.yaml",
                "start_paused": True,
                "stop_at_ms": 200,
                "speed": "max",
                "record_can": True,
                "can_max_bytes": 65_536,
            },
        )
        assert st == 200, body
        run_id = body["run_id"]
        instance = body["instance"]

        # Wait until control server initial catalog is ready AND simulation is holding (paused at t=0)
        def _init_ready(m: dict) -> bool:
            return (
                m.get("type") == "variables"
                and m.get("run_id") == run_id
                and m.get("variables", {}).get("state") == "ready"
                and m.get("variables", {}).get("initial", {}).get("state") == "ready"
            )

        def _holding_t0(m: dict) -> bool:
            return (
                m.get("type") == "event"
                and m.get("run_id") == run_id
                and m.get("event", {}).get("event") == "state"
                and m["event"].get("paused") is True
                and m["event"].get("holding") is True
                and m["event"].get("paused_at_ms") == 0
            )

        while not (any(_init_ready(m) for m in ws.received) and any(_holding_t0(m) for m in ws.received)):
            await ws.until(lambda m: _init_ready(m) or _holding_t0(m), timeout=RUN_TIMEOUT_S)

        # Step 100 ms while paused so CAN frames accumulate in live C++ CanRingLog
        st_step, step_ack = await c.post(
            "api/time",
            {"command": "step", "ms": 100, "id": 1, "run_id": run_id, "instance": instance},
        )
        assert st_step == 200, step_ack
        await ws.until(
            lambda m: (
                m.get("type") == "event"
                and m.get("event", {}).get("event") == "time"
                and m["event"].get("sim_ms", 0) >= 100
            ),
            timeout=RUN_TIMEOUT_S,
        )

        # Live queries while running -> routed through live GrpcSource to C++ CanRingLog
        st_s, live_sum = await c.get(f"api/runs/{run_id}/can/summary")
        assert st_s == 200, live_sum
        C.CanRunSummaryResponse.model_validate(live_sum)
        assert live_sum["format"] == 1
        assert live_sum["retention"]["available"] is True
        assert live_sum["retention"]["recording"] is True
        assert live_sum["retention"]["max_bytes"] == 65_536
        live_total = live_sum["retention"]["total_frames"]
        assert live_total >= 2

        st_f, live_frames = await c.get(f"api/runs/{run_id}/can/frames?network=J1939_CAN&limit=2")
        assert st_f == 200, live_frames
        C.CanFramesQueryResponse.model_validate(live_frames)
        assert len(live_frames["items"]) == 2
        assert [it["seq"] for it in live_frames["items"]] == [1, 2]

        st_b, live_buckets = await c.get(f"api/runs/{run_id}/can/buckets?bucket_count=4")
        assert st_b == 200, live_buckets
        C.CanBucketsResponse.model_validate(live_buckets)
        assert sum(b["count"] for b in live_buckets["buckets"]) == live_buckets["retention"]["retained_frames"]
        assert live_buckets["retention"]["retained_frames"] >= live_sum["retention"]["retained_frames"]

        # Resume to completion (stop_at_ms=200) and wait for timeline + .canlog flush
        st_res, res_ack = await c.post(
            "api/time",
            {"command": "resume", "id": 2, "run_id": run_id, "instance": instance},
        )
        assert st_res == 200, res_ack
        await ws.until(
            lambda m: is_ended(m) and m["session"].get("id") == run_id and bool(m["session"].get("timeline_url")),
            timeout=RUN_TIMEOUT_S,
        )
        await ws.close()

        # Post-run queries -> seamlessly routed to persisted .canlog sidecar!
        st_ps, post_sum = await c.get(f"api/runs/{run_id}/can/summary")
        assert st_ps == 200, post_sum
        C.CanRunSummaryResponse.model_validate(post_sum)
        assert post_sum["format"] == 1
        assert post_sum["retention"]["closed"] is True
        assert post_sum["retention"]["clean_close"] is True
        assert post_sum["retention"]["max_bytes"] == 65_536
        assert post_sum["retention"]["total_frames"] >= live_total

        st_pf, post_frames = await c.get(f"api/runs/{run_id}/can/frames?network=J1939_CAN&limit=2")
        assert st_pf == 200, post_frames
        C.CanFramesQueryResponse.model_validate(post_frames)
        # First 2 frames from post-run .canlog match live gRPC frames bit-for-bit!
        assert post_frames["items"] == live_frames["items"]

        st_pb, post_back = await c.get(
            f"api/runs/{run_id}/can/frames?direction=backward&before_seq={post_sum['retention']['latest_seq'] + 1}&limit=2"
        )
        assert st_pb == 200, post_back
        C.CanFramesQueryResponse.model_validate(post_back)
        assert post_back["items"][-1]["seq"] == post_sum["retention"]["latest_seq"]

        st_pbk, post_buckets = await c.get(f"api/runs/{run_id}/can/buckets?bucket_count=4")
        assert st_pbk == 200, post_buckets
        C.CanBucketsResponse.model_validate(post_buckets)
        assert sum(b["count"] for b in post_buckets["buckets"]) == post_sum["retention"]["retained_frames"]

    run_stub_gui(talk, tmp_path, root=configs, launcher=Path(LAUNCHER))


def test_real_5000_frame_latest_parity_and_ring_vs_ws_eviction_distinction(tmp_path: Path) -> None:
    """5,000-frame (1x 0x123 + 4,999x 0x456 at fixed virtual time) parity across live gRPC, saved REST,
    Python Timeline/CanLogReader (native_c_abi), and C++ `can-log latest --json`, plus small-ring eviction
    (`dropped_frames > 0`) vs 4,000-frame live WS tail window (`dropped_frames == 0`) distinction.
    """
    from vehicle_sil_control.can_log import CanLogReader
    from vehicle_sil_control.timeline import Timeline
    from vehicle_sil_gui import contracts as C

    assert LAUNCHER is not None and EXAMPLES is not None
    build_root = Path(LAUNCHER).resolve().parents[2]
    suffix = ".exe" if os.name == "nt" else ""
    peer_path = build_root / "tests" / "launch" / f"silkit_can_demo_peer{suffix}"
    if not peer_path.is_file():
        pytest.skip(f"missing built silkit_can_demo_peer under {build_root}")

    configs = tmp_path / "configs"
    configs.mkdir()
    (configs / "burst_5000.yaml").write_text(
        "vehicle_sil_simulation: 3\n"
        "time_step_ms: 5\n"
        "networks:\n"
        "  - name: CAN1\n"
        "    kind: can\n"
        "participants:\n"
        "  - name: BurstWriter\n"
        "    describe: false\n"
        f"    command: ['{peer_path.as_posix()}', '--role', 'writer', '--mode', 'coordinated-sync',"
        " '--name', '{name}', '--registry-uri', '{registry_uri}', '--network', 'CAN1',"
        " '--step-ms', '10', '--burst-at-step-ms', '10', '--burst-seq', '0x123:1,0x456:4999']\n",
        encoding="utf-8",
    )
    (configs / "burst_evict.yaml").write_text(
        "vehicle_sil_simulation: 3\n"
        "time_step_ms: 5\n"
        "networks:\n"
        "  - name: CAN1\n"
        "    kind: can\n"
        "participants:\n"
        "  - name: EvictWriter\n"
        "    describe: false\n"
        f"    command: ['{peer_path.as_posix()}', '--role', 'writer', '--mode', 'coordinated-sync',"
        " '--name', '{name}', '--registry-uri', '{registry_uri}', '--network', 'CAN1',"
        " '--step-ms', '10', '--burst-at-step-ms', '10', '--burst-seq', '0x123:1,0x456:2000', '--burst-fd-64']\n",
        encoding="utf-8",
    )

    run_5000_id_holder: list[str] = []

    async def talk(c: Client) -> None:
        # --- Part A: 5,000-frame full retention (1x 0x123 + 4,999x 0x456 at fixed virtual time 10.0 ms) ---
        ws = await c.ws()
        await ws.send({"type": "watch_can", "after_seq": 0, "period_ms": 50})
        st, body = await c.post(
            "api/run",
            {
                "file": "burst_5000.yaml",
                "start_paused": True,
                "stop_at_ms": 50,
                "speed": "max",
                "record_can": True,
                "can_max_bytes": 16 * 1024 * 1024,
            },
        )
        assert st == 200, body
        run_id = body["run_id"]
        run_5000_id_holder.append(run_id)
        instance = body["instance"]

        # Wait until BOTH gRPC control (`variables.state == "ready"`) AND the launcher's `start_paused` hold
        # (`session.state.step.ok is True`) are ready. Because BurstWriter has `describe: false` (0 expected
        # control peers), `variables.state` reaches `"ready"` as soon as gRPC binds—before BurstWriter finishes
        # joining SIL Kit on loaded CI runners!
        hold_deadline = time.monotonic() + RUN_TIMEOUT_S
        while time.monotonic() < hold_deadline:
            st_h, sess_h = await c.get("api/session")
            assert st_h == 200, sess_h
            s_doc = sess_h["session"]
            lstate = s_doc.get("launcher_state")
            lallowed = lstate.get("allowed") if isinstance(lstate, dict) else None
            if (
                s_doc.get("id") == run_id
                and isinstance(s_doc.get("variables"), dict)
                and s_doc["variables"].get("state") == "ready"
                and isinstance(lallowed, dict)
                and isinstance(lallowed.get("step"), dict)
                and lallowed["step"].get("ok") is True
            ):
                break
            await asyncio.sleep(0.05)
        else:
            raise AssertionError(f"timed out waiting for paused hold on {run_id}: {sess_h}")

        # Step 20 ms -> BurstWriter emits 1x 0x123 + 4,999x 0x456 at fixed t = 10.0 ms.
        st_step, step_ack = await c.post(
            "api/time",
            {"command": "step", "ms": 20, "id": 1, "run_id": run_id, "instance": instance},
        )
        assert st_step == 200, step_ack
        await ws.until(
            lambda m: (
                m.get("type") == "event"
                and m.get("event", {}).get("event") == "time"
                and m["event"].get("sim_ms", 0) >= 20
            ),
            timeout=RUN_TIMEOUT_S,
        )

        # Poll live /can/latest until all 5,000 frames are observed in the C++ ring.
        deadline = time.monotonic() + RUN_TIMEOUT_S
        live_lat: dict | None = None
        while time.monotonic() < deadline:
            st_l, cand = await c.get(f"api/runs/{run_id}/can/latest")
            assert st_l == 200, cand
            if cand["retention"]["total_frames"] == 5000:
                live_lat = cand
                break
            await asyncio.sleep(0.05)
        assert live_lat is not None, "timed out waiting for 5,000 frames in live C++ ring"
        C.CanLatestResponse.model_validate(live_lat)

        # Wait for WS stream / session CAN summary to reflect total_frames == 5000 while WS tail is bounded to 4,000!
        ws_can_status: dict | None = None
        while time.monotonic() < deadline:
            st_sess, sess_doc = await c.get("api/session")
            assert st_sess == 200, sess_doc
            can_doc = sess_doc["session"]["can"]
            if can_doc["total_frames"] == 5000:
                ws_can_status = can_doc
                break
            await asyncio.sleep(0.05)
        assert ws_can_status is not None
        assert ws_can_status["ring_log_backed"] is True
        assert ws_can_status["kept_frames"] == 4000  # 4,000-frame live WS display window
        assert live_lat["retention"]["retained_frames"] == 5000  # Full C++ ring retained all 5,000!
        assert live_lat["retention"]["dropped_frames"] == 0

        assert live_lat["overflow"] == 0
        assert len(live_lat["entries"]) == 2
        e123, e456 = live_lat["entries"]
        assert e123["latest"]["id"] == 0x123
        assert e123["count"] == 1
        assert e123["latest"]["at_ms"] == pytest.approx(10.0)
        assert e123["latest"]["at_ns"] == 10_000_000
        assert e123["latest"]["data"] == "12300001"
        assert e123["prev_data"] is None
        assert e123["prev_dlc"] is None
        assert e123["last_interval_ms"] is None

        assert e456["latest"]["id"] == 0x456
        assert e456["count"] == 4999
        assert e456["latest"]["at_ms"] == pytest.approx(10.0)
        assert e456["latest"]["at_ns"] == 10_000_000
        assert e456["latest"]["data"] == "45601387"  # 4999 == 0x1387
        assert e456["prev_data"] == "45601386"
        assert e456["prev_dlc"] == 4
        assert e456["last_interval_ms"] == 0.0

        # Resume to completion so .canlog sidecar is written and closed cleanly.
        st_res, res_ack = await c.post(
            "api/time",
            {"command": "resume", "id": 2, "run_id": run_id, "instance": instance},
        )
        assert st_res == 200, res_ack
        await ws.until(
            lambda m: is_ended(m) and m["session"].get("id") == run_id and bool(m["session"].get("timeline_url")),
            timeout=RUN_TIMEOUT_S,
        )

        # Post-run saved REST /can/latest matches live gRPC GetCanLatest identically!
        st_post, post_lat = await c.get(f"api/runs/{run_id}/can/latest")
        assert st_post == 200, post_lat
        C.CanLatestResponse.model_validate(post_lat)
        assert post_lat["retention"]["retained_frames"] == 5000
        assert post_lat["retention"]["dropped_frames"] == 0
        assert post_lat["entries"] == live_lat["entries"]

        # --- Part B: Small-ring recording eviction (can_max_bytes=65536 with 64B FD frames) ---
        st2, body2 = await c.post(
            "api/run",
            {
                "file": "burst_evict.yaml",
                "stop_at_ms": 40,
                "speed": "max",
                "record_can": True,
                "can_max_bytes": 65_536,
            },
        )
        assert st2 == 200, body2
        evict_run_id = body2["run_id"]
        await ws.until(
            lambda m: is_ended(m) and m["session"].get("id") == evict_run_id and bool(m["session"].get("timeline_url")),
            timeout=RUN_TIMEOUT_S,
        )
        await ws.send({"type": "unwatch_can"})
        await ws.close()

        st_ev, ev_lat = await c.get(f"api/runs/{evict_run_id}/can/latest")
        assert st_ev == 200, ev_lat
        C.CanLatestResponse.model_validate(ev_lat)
        assert ev_lat["retention"]["total_frames"] == 2001
        assert ev_lat["retention"]["dropped_frames"] > 0
        assert ev_lat["retention"]["retained_frames"] < 2001
        # Early 0x123 frame was permanently evicted from the C++ recording ring!
        assert [e["latest"]["id"] for e in ev_lat["entries"]] == [0x456]
        assert ev_lat["entries"][0]["count"] == ev_lat["retention"]["retained_frames"]

    import shutil
    import tempfile

    gui_tmp = Path(tempfile.mkdtemp(prefix="vsl5k-"))
    try:
        async def main() -> None:
            async with in_process_stub_gui(
                tmp_path, root=configs, launcher=Path(LAUNCHER), env={"TMPDIR": str(gui_tmp)},
            ) as (_gui, _server, c):
                await talk(c)
                # Inspect saved .canlog of the 5,000-frame run via Python Timeline/CanLogReader AND C++ CLI!
                canlogs = sorted(gui_tmp.glob("vehicle-sil-gui-timelines-*/*.canlog"))
                assert len(canlogs) == 2, f"expected 2 .canlog files under {gui_tmp}, got {canlogs}"

                def _total_of(path: Path) -> int:
                    with CanLogReader(path) as r:
                        return int(r.summary()["retention"]["total_frames"])

                canlog_path = next(p for p in canlogs if _total_of(p) == 5000)
                tl_path = canlog_path.with_name(canlog_path.stem + ".json")
                assert tl_path.is_file()

                with CanLogReader(canlog_path) as reader:
                    assert reader.latest_backend == "native_c_abi"
                    py_reader_lat = reader.latest()
                with Timeline.load(tl_path) as tl:
                    assert tl.can_log is not None and tl.can_log["total_frames"] == 5000
                    py_tl_lat = tl.can_latest()

                cli_proc = subprocess.run(
                    [str(LAUNCHER), "can-log", "latest", str(canlog_path), "--json"],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    check=True,
                )
                cpp_cli_lat = json.loads(cli_proc.stdout)

                for label, lat_doc in (
                    ("CanLogReader.latest", py_reader_lat),
                    ("Timeline.can_latest", py_tl_lat),
                    ("vehicle_sil_launch can-log latest", cpp_cli_lat),
                ):
                    assert lat_doc["overflow"] == 0, label
                    assert len(lat_doc["entries"]) == 2, label
                    c123, c456 = lat_doc["entries"]
                    assert c123["latest"]["id"] == 0x123 and c123["count"] == 1, label
                    assert c123["latest"]["at_ns"] == 10_000_000, label
                    assert c123["latest"]["data"] == "12300001", label
                    assert c123["prev_data"] is None and c123["prev_dlc"] is None, label
                    assert c456["latest"]["id"] == 0x456 and c456["count"] == 4999, label
                    assert c456["latest"]["at_ns"] == 10_000_000, label
                    assert c456["latest"]["data"] == "45601387", label
                    assert c456["prev_data"] == "45601386" and c456["prev_dlc"] == 4, label

        asyncio.run(main())
    finally:
        shutil.rmtree(gui_tmp, ignore_errors=True)


def test_real_standalone_external_can_monitor_autonomous_and_untimed(tmp_path: Path) -> None:
    """GUI server attaches passively to a standalone SIL Kit registry without a Run and streams untimed CAN FD frames."""
    assert LAUNCHER is not None and EXAMPLES is not None
    build_root = Path(LAUNCHER).resolve().parents[2]
    suffix = ".exe" if os.name == "nt" else ""
    reg_candidates = list(build_root.glob(f"**/sil-kit-registry{suffix}"))
    peer_path = build_root / "tests" / "launch" / f"silkit_can_demo_peer{suffix}"
    if not reg_candidates or not peer_path.is_file():
        pytest.skip(f"missing built sil-kit-registry or silkit_can_demo_peer under {build_root}")
    registry_exe = reg_candidates[0]

    silkit_cfg = tmp_path / "loopback_silkit.json"
    silkit_cfg.write_text(
        '{"Middleware":{"AcceptorUris":["tcp://127.0.0.1:0"],"EnableDomainSockets":false}}\n',
        encoding="utf-8",
    )
    reg_log = tmp_path / "ext-reg.log"
    with open(reg_log, "wb") as log_fp:
        reg_proc = subprocess.Popen(
            [str(registry_exe), "--listen-uri", "silkit://127.0.0.1:0"],
            stdin=subprocess.DEVNULL,
            stdout=log_fp,
            stderr=subprocess.STDOUT,
        )
    writer_proc: subprocess.Popen[bytes] | None = None
    try:
        ext_uri = ""
        deadline = time.monotonic() + scaled(15)
        while time.monotonic() < deadline:
            text = reg_log.read_text(encoding="utf-8", errors="replace")
            for line in text.splitlines():
                if "SIL Kit Registry listening on " in line:
                    ext_uri = line.split("SIL Kit Registry listening on ", 1)[1].strip()
                    break
            if ext_uri:
                break
            assert reg_proc.poll() is None, text
            time.sleep(0.05)
        assert ext_uri.startswith("silkit://127.0.0.1:"), reg_log.read_text(encoding="utf-8", errors="replace")

        writer_proc = subprocess.Popen(
            [
                str(peer_path),
                "--role",
                "writer",
                "--mode",
                "autonomous-async",
                "--name",
                "CanWriter",
                "--registry-uri",
                ext_uri,
                "--network",
                "CAN1",
                "--period-ms",
                "5",
                "--silkit-config",
                str(silkit_cfg),
                "--stdin-control",
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        assert writer_proc.stdout is not None and writer_proc.stdin is not None
        ready_deadline = time.monotonic() + scaled(15)
        ready = False
        while time.monotonic() < ready_deadline:
            line_bytes = writer_proc.stdout.readline()
            if not line_bytes:
                break
            if line_bytes.decode("utf-8", errors="replace").strip() == "READY":
                ready = True
                break
        assert ready, "silkit_can_demo_peer writer failed to become READY"

        configs = tmp_path / "configs"
        write(configs, EXAMPLES)

        async def talk(c: Client) -> None:
            ws = await c.ws()
            await ws.send({"type": "watch_can", "after_seq": 0, "period_ms": 50})
            st, body = await c.post(
                "api/can-monitor",
                {"registry_uri": ext_uri, "networks": ["CAN1"]},
            )
            assert st == 200, body
            monitor_id = body["monitor"]["id"]

            # Wait until monitor participant finishes subscribing before sending frames.
            await ws.until(
                lambda m: m.get("type") == "can_status"
                and m.get("run_id") == monitor_id
                and m["can"]["state"] == "recording",
                timeout=RUN_TIMEOUT_S,
            )

            # Mutual exclusion: cannot start a Run while external CAN monitor is attached.
            st_conflict, conflict_body = await c.post("api/run", {"file": "simulation.yaml"})
            assert st_conflict == 409, conflict_body

            assert writer_proc is not None and writer_proc.stdin is not None
            writer_proc.stdin.write(b"send 10\n")
            writer_proc.stdin.flush()

            seen_frames: list[list] = []

            def collect(m: dict) -> bool:
                if m.get("type") == "can_frames" and m.get("run_id") == monitor_id:
                    seen_frames.extend(m["frames"])
                return len(seen_frames) >= 10

            await ws.until(collect, timeout=RUN_TIMEOUT_S)
            assert all(f[1] is None for f in seen_frames), f"autonomous frames must carry at_ms=None: {seen_frames[:2]}"
            assert all(f[3] == 3 and (f[4] & 4) != 0 and f[5] == 9 for f in seen_frames)

            st_stop, stop_body = await c.post("api/can-monitor/stop", {})
            assert st_stop == 200, stop_body
            assert stop_body["monitor"]["state"] in ("ended", "recording")

            await ws.until(
                lambda m: m.get("type") == "can_status"
                and m.get("run_id") == monitor_id
                and m["can"]["state"] == "ended",
                timeout=RUN_TIMEOUT_S,
            )
            assert writer_proc.poll() is None, "external writer should remain running after monitor detaches"
            await ws.send({"type": "unwatch_can"})
            await ws.close()

        run_stub_gui(talk, tmp_path, root=configs, launcher=Path(LAUNCHER))
    finally:
        if writer_proc is not None:
            if writer_proc.stdin is not None:
                try:
                    writer_proc.stdin.write(b"stop\n")
                    writer_proc.stdin.flush()
                    writer_proc.stdin.close()
                except OSError:
                    pass
            try:
                writer_proc.wait(timeout=scaled(5))
            except subprocess.TimeoutExpired:
                writer_proc.kill()
                writer_proc.wait(timeout=scaled(5))
        reg_proc.terminate()
        try:
            reg_proc.wait(timeout=scaled(5))
        except subprocess.TimeoutExpired:
            reg_proc.kill()
            reg_proc.wait(timeout=scaled(5))


def test_real_can_log_ownership_run_a_b_c_across_sdk_cli_and_gui_server(tmp_path: Path) -> None:
    """Real launcher Run A (--record-can) -> Run B (no CAN) -> Run C (--record-can) to the exact same --timeline path."""
    import hashlib
    from vehicle_sil_control import Timeline
    from vehicle_sil_control.can_log import CanLogReader
    from vehicle_sil_gui.run_manager import RunManager
    from vehicle_sil_gui.timelines import Timelines, can_log_path_for

    assert LAUNCHER is not None and EXAMPLES is not None
    configs = tmp_path / "configs"
    write(configs, EXAMPLES)
    shared_tl = tmp_path / "shared.timeline.json"
    shared_canlog = can_log_path_for(shared_tl)

    py_dir = str(REPOSITORY / "python")
    cli_env = dict(os.environ)
    cli_env["PYTHONPATH"] = f"{py_dir}{os.pathsep}{cli_env['PYTHONPATH']}" if cli_env.get("PYTHONPATH") else py_dir

    def run_launcher(*extra: str) -> None:
        proc = subprocess.run(
            [str(LAUNCHER), "run", "simulation.yaml", "--stop-at-ms", "300",
             "--record", "Engine.engine.speed",
             "--timeline", str(shared_tl), *extra],
            cwd=configs,
            capture_output=True,
            text=True,
            timeout=RUN_TIMEOUT_S,
            check=False,
        )
        assert proc.returncode == 0, f"launcher failed:\nstdout={proc.stdout[-1500:]}\nstderr={proc.stderr[-1500:]}"

    def run_cli(*args: str) -> dict:
        proc = subprocess.run(
            [sys.executable, "-S", "-m", "vehicle_sil_control", "--json", *args],
            capture_output=True,
            text=True,
            env=cli_env,
            timeout=30,
            check=False,
        )
        assert proc.returncode == 0, f"CLI {args} failed:\nstdout={proc.stdout}\nstderr={proc.stderr}"
        return json.loads(proc.stdout)

    # Run A: CAN recording enabled
    run_launcher("--record-can")
    assert shared_tl.is_file() and shared_canlog.is_file()
    raw_a = shared_canlog.read_bytes()
    sha_a = hashlib.sha256(raw_a).hexdigest()
    doc_a = json.loads(shared_tl.read_text(encoding="utf-8"))
    assert doc_a["can_log"]["bytes"] == len(raw_a)
    assert doc_a["can_log"]["sha256"] == sha_a
    assert doc_a["can_log"]["total_frames"] > 0

    with CanLogReader(shared_canlog) as pinned_a:
        assert pinned_a.file_size == len(raw_a)
        assert pinned_a.file_sha256() == sha_a

        # Run B: CAN recording disabled to the EXACT SAME path
        run_launcher()
        doc_b = json.loads(shared_tl.read_text(encoding="utf-8"))
        assert "can_log" not in doc_b and "can_frames" not in doc_b
        # Run B must NOT delete or alter Run A's pre-existing .canlog
        assert shared_canlog.is_file() and shared_canlog.read_bytes() == raw_a
        assert not pinned_a.has_changed_on_disk()

        # (a) Python SDK on Run B
        with Timeline.load(shared_tl) as tl_b:
            assert tl_b.can_log is None and tl_b.can_log_path is None
            assert tl_b.can_frames()["items"] == []
            assert tl_b.can_latest()["entries"] == []
            assert tl_b.can_summary()["retention"]["total_frames"] == 0
            assert tl_b.window(from_ms=0.0, to_ms=1000.0, include_can=True)["can_frames"]["items"] == []
            assert tl_b.summary()["can"]["total"] == 0

        # (b) Offline CLI (-S) on Run B
        assert run_cli("timeline", "summary", str(shared_tl))["can"]["total"] == 0
        assert run_cli("timeline", "window", str(shared_tl), "--from-ms", "0", "--to-ms", "1000", "--can")["can_frames"]["items"] == []
        assert run_cli("timeline", "can", str(shared_tl))["items"] == []
        assert run_cli("timeline", "can", str(shared_tl), "--summary")["retention"]["total_frames"] == 0

        # (c) GUI Server Timelines + RunManager._query_can_run on Run B
        timelines = Timelines(kept=4)
        try:
            b_copy = timelines.new_file()
            b_copy.write_bytes(shared_tl.read_bytes())
            can_log_path_for(b_copy).write_bytes(raw_a)
            assert timelines.finish("run-b", b_copy, True, "throttle.yaml") is True
            assert timelines.can_log_path("run-b") is None
            assert timelines.query_can_log("run-b", "summary") is None
            assert can_log_path_for(b_copy).is_file()

            class _FakeRunManager:
                def __init__(self, tl_store: Timelines) -> None:
                    self.timelines = tl_store

                def _find_run_by_id(self, run_id: str):
                    return None

                _query_inline_timeline = staticmethod(RunManager._query_inline_timeline)
                _is_missing_timeline_error = staticmethod(RunManager._is_missing_timeline_error)

            rm_fake = _FakeRunManager(timelines)

            def query_rm(rid: str, op: str) -> dict:
                return asyncio.run(
                    RunManager._query_can_run(
                        rm_fake,
                        rid,
                        op=op,
                        rpc_method=None,
                        params={},
                        from_trace=lambda _t, _p: {},
                    )
                )

            assert query_rm("run-b", "summary")["retention"]["total_frames"] == 0
            assert query_rm("run-b", "query")["items"] == []
            assert query_rm("run-b", "latest")["entries"] == []

            # Run C: CAN recording enabled again with distinct max_bytes to the EXACT SAME path
            run_launcher("--record-can", "--can-max-bytes", "65536")
            raw_c = shared_canlog.read_bytes()
            sha_c = hashlib.sha256(raw_c).hexdigest()
            doc_c = json.loads(shared_tl.read_text(encoding="utf-8"))
            assert doc_c["can_log"]["max_bytes"] == 65536
            assert doc_c["can_log"]["bytes"] == len(raw_c)
            assert doc_c["can_log"]["sha256"] == sha_c
            assert sha_c != sha_a

            # Open reader from Run A stays pinned to Run A while reporting disk change
            assert pinned_a.has_changed_on_disk()
            assert pinned_a.file_size == len(raw_a)
            assert pinned_a.file_sha256() == sha_a

            # SDK, CLI, and GUI Server all see Run C cleanly
            with Timeline.load(shared_tl) as tl_c:
                assert tl_c.can_log_path == shared_canlog
                assert tl_c.can_summary()["retention"]["max_bytes"] == 65536
                assert len(tl_c.can_frames()["items"]) > 0
            assert run_cli("timeline", "can", str(shared_tl), "--summary")["retention"]["max_bytes"] == 65536

            c_copy = timelines.new_file()
            c_copy.write_bytes(shared_tl.read_bytes())
            can_log_path_for(c_copy).write_bytes(raw_c)
            assert timelines.finish("run-c", c_copy, True, "throttle.yaml") is True
            assert timelines.can_log_path("run-c") == can_log_path_for(c_copy)
            assert query_rm("run-c", "summary")["retention"]["max_bytes"] == 65536
            assert len(query_rm("run-c", "query")["items"]) > 0
        finally:
            timelines.remove_all()


def test_real_j1939_tp_live_to_saved_replay_parity(tmp_path: Path) -> None:
    """Real launcher live gRPC -> saved .canlog replay parity for J1939 BAM, RTS/CTS, single, and aborted messages."""
    assert LAUNCHER is not None
    build_root = Path(LAUNCHER).resolve().parents[2]
    peer_exe = (
        build_root
        / "tests"
        / "launch"
        / ("silkit_can_demo_peer" + (".exe" if os.name == "nt" else ""))
    )
    if not peer_exe.is_file():
        pytest.skip(f"no silkit_can_demo_peer executable at {peer_exe}")

    configs = tmp_path / "configs"
    configs.mkdir()
    (configs / "j1939_tp_demo.yaml").write_text(
        "vehicle_sil_simulation: 3\n"
        "time_step_ms: 5\n"
        "networks:\n"
        "  - name: CAN1\n"
        "    kind: can\n"
        "participants:\n"
        "  - name: J1939TpDemo\n"
        "    describe: false\n"
        f"    command: ['{peer_exe.as_posix()}', '--role', 'writer', '--mode', 'coordinated-sync',"
        " '--name', '{name}', '--registry-uri', '{registry_uri}', '--network', 'CAN1',"
        " '--step-ms', '5', '--j1939-tp-demo']\n",
        encoding="utf-8",
    )

    async def talk(c: Client) -> None:
        ws = await c.ws()
        st, started = await c.post(
            "api/run",
            {
                "file": "j1939_tp_demo.yaml",
                "start_paused": True,
                "stop_at_ms": 75,
                "speed": "max",
                "record_can": True,
            },
        )
        assert st == 200, started
        run_id = started["run_id"]
        instance = started["instance"]

        # Wait until launcher Control Server is ready & paused
        deadline = time.monotonic() + RUN_TIMEOUT_S
        while True:
            _, sess = await c.get("api/session")
            s = sess.get("session") or {}
            if (
                s.get("id") == run_id
                and (s.get("variables") or {}).get("state") == "ready"
                and (((s.get("launcher_state") or {}).get("allowed") or {}).get("step") or {}).get("ok") is True
            ):
                break
            assert time.monotonic() < deadline, f"timed out waiting for paused ready session: {sess}"
            await asyncio.sleep(0.1)

        # Step to 70 ms so all 14 J1939 frames (single + 20B BAM + 20B RTS/CTS + aborted) sit in live CanRingLog
        st_step, step_body = await c.post(
            "api/time",
            {"command": "step", "ms": 70, "id": 1, "run_id": run_id, "instance": instance},
        )
        assert st_step == 200, step_body

        # Wait for the 70 ms step to finish and pause before checking live J1939 messages
        while True:
            _, sess = await c.get("api/session")
            s = sess.get("session") or {}
            if (
                s.get("id") == run_id
                and ((s.get("time") or {}).get("sim_ms") or 0) >= 70
                and (((s.get("launcher_state") or {}).get("allowed") or {}).get("step") or {}).get("ok") is True
            ):
                break
            assert time.monotonic() < deadline, f"timed out waiting for 70 ms step pause: {sess}"
            await asyncio.sleep(0.05)

        # Poll live /can/j1939/messages until all 5 reconstructed messages are settled (no in_progress)
        live_msgs: dict = {}
        while True:
            st_live, live_msgs = await c.get(f"api/runs/{run_id}/can/j1939/messages?direction=forward&limit=50")
            assert st_live == 200, live_msgs
            if len(live_msgs["items"]) >= 5 and all(m.get("status") != "in_progress" for m in live_msgs["items"]):
                break
            assert time.monotonic() < deadline, f"timed out waiting for 5 settled live J1939 messages: {live_msgs}"
            await asyncio.sleep(0.05)

        by_pgn_live = {m["pgn_hex"]: m for m in live_msgs["items"]}
        assert set(by_pgn_live.keys()) == {"0xF004", "0xEF00", "0xFECA", "0xFECE", "0xFEEB"}
        assert by_pgn_live["0xFECA"]["transport"] == "bam"
        assert by_pgn_live["0xFECA"]["da_kind"] == "global"
        assert by_pgn_live["0xFECA"]["length"] == 20
        assert by_pgn_live["0xFECA"]["data"] == "101112131415161718191A1B1C1D1E1F20212223"
        assert by_pgn_live["0xFECE"]["transport"] == "rts_cts"
        assert by_pgn_live["0xFECE"]["length"] == 20
        assert by_pgn_live["0xFECE"]["at_ms"] == 45.0
        assert by_pgn_live["0xFECE"]["ack_at_ms"] == 55.0
        assert by_pgn_live["0xFEEB"]["status"] == "aborted_by_receiver"
        assert by_pgn_live["0xFEEB"]["data"] == ""

        st_dl, live_bam_detail = await c.get(
            f"api/runs/{run_id}/can/j1939/messages/{by_pgn_live['0xFECA']['seq']}"
        )
        assert st_dl == 200, live_bam_detail
        assert [f["role"] for f in live_bam_detail["frames"]] == ["bam", "dt", "dt", "dt"]

        # Resume to end run so .canlog is finalized on disk
        st_res, res_body = await c.post(
            "api/time",
            {"command": "resume", "id": 2, "run_id": run_id, "instance": instance},
        )
        assert st_res == 200, res_body
        await ws.until(is_ended, timeout=RUN_TIMEOUT_S)
        await ws.close()

        # Query saved .canlog replay -> exact parity with live gRPC!
        st_rep, replay_msgs = await c.get(f"api/runs/{run_id}/can/j1939/messages?direction=forward&limit=50")
        assert st_rep == 200, replay_msgs
        assert replay_msgs["items"] == live_msgs["items"]

        st_dr, replay_bam_detail = await c.get(
            f"api/runs/{run_id}/can/j1939/messages/{by_pgn_live['0xFECA']['seq']}"
        )
        assert st_dr == 200, replay_bam_detail
        assert replay_bam_detail["message"] == live_bam_detail["message"]
        assert replay_bam_detail["frames"] == live_bam_detail["frames"]

    run_stub_gui(talk, tmp_path, root=configs, launcher=Path(LAUNCHER))



